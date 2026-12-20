import { createHash } from "node:crypto";
import { loadArchivistConfig } from "../config/config.js";
import { createLayer2Fingerprint } from "../config/fingerprint.js";
import { ensureCorpusProfile } from "../config/profile.js";
import {
	createLayout,
	resolveHome,
	type ArchivistLayout,
} from "../config/layout.js";
import type {
	CorpusRegistry,
	EmbeddingProvider,
	IndexFingerprint,
	StableError,
} from "../domain/contracts.js";
import { CorpusHealthService } from "./corpus-health.js";
import { SearchRebuildGate } from "./search-rebuild-gate.js";
import { CleanupService } from "../documents/cleanup-service.js";
import { CorpusAdminService } from "../documents/corpus-admin-service.js";
import { ImportService } from "../documents/import-service.js";
import {
	DoclingWorkerChunker,
	type DocumentChunker,
} from "../documents/docling-worker-client.js";
import { RecoveryService } from "../documents/recovery-service.js";
import { ManagedSourceStore } from "../documents/managed-source.js";
import {
	DeferredOpenAiEmbeddingProvider,
	hasUsableIsolatedOpenAiApiKey,
} from "../embeddings/openai.js";
import { AnswerPublicationService } from "../evidence/publication.js";
import { RunEvidenceStore } from "../evidence/run-store.js";
import { DenseRetrievalService } from "../retrieval/dense-retrieval-service.js";
import { SearchService } from "../retrieval/search-service.js";
import { LanceChunkIndex } from "../storage/lance-index.js";
import { SqliteCorpusRegistry } from "../storage/registry.js";
import { IsolatedCredentialStore } from "../pi/credential-store.js";
import { readIsolatedPiSettingsSelection } from "../pi/isolated-config.js";
import { ProcessTraceStore } from "../trace/trace.js";
import {
	loadMnemonicIdentity,
	type MnemonicIdentity,
} from "../identity/mnemonic.js";

export interface ContainerOptions {
	readonly home?: string;
	readonly embeddingProvider?: EmbeddingProvider;
	readonly documentChunker?: DocumentChunker;
}

export type HealthStatus = "ready" | "unavailable";
export type CredentialState = "missing" | "ready" | "unsupported" | "not_required";

export type ConfigurationHealth = "ready" | "missing" | "invalid";

export interface HealthReport {
	readonly home: "archivist-home";
	readonly embeddingProvider: EmbeddingProvider["provider"];
	readonly embeddingModel: string;
	readonly registry: HealthStatus;
	readonly index: HealthStatus;
	readonly fingerprint: string;
	readonly credential: CredentialState;
	readonly embeddingCredential: ConfigurationHealth;
	readonly conversationalSelection: ConfigurationHealth;
	readonly conversationalCredential: ConfigurationHealth;
}

export interface ArchivistContainer {
	readonly layout: ArchivistLayout;
	readonly mnemonics: MnemonicIdentity;
	readonly registry: CorpusRegistry;
	readonly health: CorpusHealthService;
	readonly cleanup: CleanupService;
	readonly corpus: CorpusAdminService;
	readonly recovery: RecoveryService;
	readonly imports: ImportService;
	readonly search: SearchService;
	readonly denseRetrieval: DenseRetrievalService;
	readonly evidence: RunEvidenceStore;
	readonly answers: AnswerPublicationService;
	readonly traces: ProcessTraceStore;
	check(): Promise<HealthReport>;
	dispose(): Promise<void>;
}

function safeEmbeddingModel(provider: EmbeddingProvider["provider"]): string {
	return provider === "fake" ? "archivist-fake-v1" : "text-embedding-3-small";
}

async function credentialState(authPath: string): Promise<CredentialState> {
	return (await hasUsableIsolatedOpenAiApiKey(authPath)) ? "ready" : "missing";
}

function isKnownConfigurationError(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		((error.code === "ARCHIVIST_PI_AUTH_INVALID") ||
			(error.code === "ARCHIVIST_PI_SETTINGS_INVALID"))
	);
}

function isLanceIndexOpenRace(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		error.code === "ARCHIVIST_LANCE_INDEX_ERROR"
	);
}

async function openLanceIndex(
	path: string,
	fingerprint: IndexFingerprint | undefined,
): Promise<LanceChunkIndex> {
	try {
		return await LanceChunkIndex.open(path, fingerprint);
	} catch (error) {
		if (fingerprint === undefined || !isLanceIndexOpenRace(error)) throw error;
		return LanceChunkIndex.open(path, fingerprint);
	}
}

function isLiteralApiKey(credential: unknown): boolean {
	return (
		typeof credential === "object" &&
		credential !== null &&
		"type" in credential &&
		credential.type === "api_key" &&
		"key" in credential &&
		typeof credential.key === "string" &&
		credential.key.trim() !== "" &&
		!credential.key.startsWith("!") &&
		!credential.key.includes("$")
	);
}

async function healthStatus(operation: () => Promise<void>): Promise<HealthStatus> {
	try {
		await operation();
		return "ready";
	} catch {
		return "unavailable";
	}
}

class ComposedArchivistContainer implements ArchivistContainer {
	private disposed = false;

	constructor(
		readonly layout: ArchivistLayout,
		readonly mnemonics: MnemonicIdentity,
		readonly registry: SqliteCorpusRegistry,
		private readonly index: LanceChunkIndex,
		readonly health: CorpusHealthService,
		readonly cleanup: CleanupService,
		readonly corpus: CorpusAdminService,
		readonly recovery: RecoveryService,
		readonly imports: ImportService,
		readonly search: SearchService,
		readonly denseRetrieval: DenseRetrievalService,
		readonly evidence: RunEvidenceStore,
		readonly answers: AnswerPublicationService,
		readonly traces: ProcessTraceStore,
		private readonly fingerprint: IndexFingerprint,
		private readonly embeddings: EmbeddingProvider,
		private readonly injectedEmbeddings: boolean,
	) {}

	async check(): Promise<HealthReport> {
		let credentials: IsolatedCredentialStore | undefined;
		let authState: ConfigurationHealth;
		try {
			credentials = IsolatedCredentialStore.load(this.layout);
			authState = "ready";
		} catch (error) {
			if (!isKnownConfigurationError(error)) throw error;
			authState = "invalid";
		}

		let selectedProvider: string | undefined;
		let selectionState: ConfigurationHealth;
		try {
			const selection = readIsolatedPiSettingsSelection(this.layout);
			if (selection !== undefined) {
				selectedProvider = selection.provider;
				selectionState = "ready";
			} else {
				selectionState = "missing";
			}
		} catch (error) {
			if (!isKnownConfigurationError(error)) throw error;
			selectionState = "invalid";
		}

		const embeddingCredential = this.injectedEmbeddings
			? "missing"
			: authState === "invalid"
				? "invalid"
				: isLiteralApiKey(await credentials?.read("openai"))
					? "ready"
					: "missing";
		const conversationalCredential =
			authState === "invalid"
				? "invalid"
				: selectedProvider === undefined
					? "missing"
					: (await credentials?.hasUsableCredential(selectedProvider))
						? "ready"
						: "missing";
		const [registry, index, credential] = await Promise.all([
			healthStatus(async () => {
				await this.registry.listActive();
			}),
			healthStatus(() => this.index.assertFingerprint(this.fingerprint)),
			this.injectedEmbeddings
				? Promise.resolve<CredentialState>("not_required")
				: credentialState(this.layout.piAuth),
		]);
		return {
			home: "archivist-home",
			embeddingProvider: this.embeddings.provider,
			embeddingModel: safeEmbeddingModel(this.embeddings.provider),
			registry,
			index,
			fingerprint: this.fingerprint.value,
			credential,
			embeddingCredential,
			conversationalSelection: selectionState,
			conversationalCredential,
		};
	}

	async dispose(): Promise<void> {
		if (this.disposed) return;
		this.disposed = true;
		let firstFailure: unknown;
		try {
			this.index.close();
		} catch (error) {
			firstFailure = error;
		}
		try {
			this.registry.close();
		} catch (error) {
			firstFailure ??= error;
		}
		if (firstFailure !== undefined) throw firstFailure;
	}
}

export async function createArchivistContainer(
	options: ContainerOptions = {},
): Promise<ArchivistContainer> {
	const home = options.home ?? resolveHome(process.env);
	const layout = await createLayout(home);
	await loadArchivistConfig(layout);
	const currentFingerprint = createLayer2Fingerprint();
	const mnemonics = await loadMnemonicIdentity();
	let profileFingerprint: IndexFingerprint | undefined;
	let initialIntegrityError: StableError | undefined;
	try {
		profileFingerprint = await ensureCorpusProfile(layout, currentFingerprint);
	} catch (error) {
		if (
			typeof error === "object" &&
			error !== null &&
			"code" in error &&
			error.code === "ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN"
		) {
			initialIntegrityError = error as StableError;
		} else {
			throw error;
		}
	}
	let registry: SqliteCorpusRegistry | undefined;
	let index: LanceChunkIndex | undefined;
	try {
		registry = await SqliteCorpusRegistry.open(layout.registryPath, mnemonics, profileFingerprint);
		index = await openLanceIndex(layout.lanceDbDir, profileFingerprint);
		const embeddings =
			options.embeddingProvider ?? new DeferredOpenAiEmbeddingProvider(layout.piAuth);
		const chunker = options.documentChunker ?? new DoclingWorkerChunker();
		const sources = new ManagedSourceStore(layout.sourcesDir);
		const health = new CorpusHealthService({
			layout,
			registry,
			index,
			...(initialIntegrityError === undefined ? {} : { initialIntegrityError }),
		});
		const cleanup = new CleanupService({ registry, index, sources });
		const rebuildGate = new SearchRebuildGate();
		const corpus = new CorpusAdminService({
			layout,
			mnemonics,
			registry,
			index,
			sources,
			embeddings,
			chunker,
			health,
			cleanup,
			rebuildGate,
		});
		const recovery = new RecoveryService({
			layout,
			mnemonics,
			registry,
			index,
			sources,
			chunker,
			cleanup,
		});
		await recovery.recover();
		const imports = new ImportService({
			mnemonics,
			registry,
			sources,
			embeddings,
			chunker,
			index,
			fingerprint: currentFingerprint,
			health,
			cleanup,
		});
		const evidence = new RunEvidenceStore();
		const traces = new ProcessTraceStore();
		const searchRegistry = registry;
		const search = new SearchService({
			registry,
			async verifySource(documentId, versionId) {
				const active = await searchRegistry.getActive(documentId);
				if (active?.versionId !== versionId) throw new Error("Search candidate is no longer active.");
				const bytes = await sources.readFinal(documentId, versionId);
				if (createHash("sha256").update(bytes).digest("hex") !== active.contentHash) {
					throw new Error("Managed source failed verification.");
				}
			},
			embeddings,
			index,
			health,
			evidence,
			traces,
			fingerprint: currentFingerprint,
			rebuildGate,
		});
		const denseRetrieval = new DenseRetrievalService({
			embeddings,
			index,
			health,
			fingerprint: currentFingerprint,
		});
		const answers = new AnswerPublicationService({ evidence });
		return new ComposedArchivistContainer(
			layout,
			mnemonics,
			registry,
			index,
			health,
			cleanup,
			corpus,
			recovery,
			imports,
			search,
			denseRetrieval,
			evidence,
			answers,
			traces,
			currentFingerprint,
			embeddings,
			options.embeddingProvider !== undefined,
		);
	} catch (error) {
		try {
			index?.close();
		} catch {
			// Preserve the startup failure while closing the index.
		}
		try {
			registry?.close();
		} catch {
			// Preserve the startup failure while closing the registry.
		}
		throw error;
	}
}

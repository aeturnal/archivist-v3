import { readStoredCredential } from "@earendil-works/pi-coding-agent";
import { loadArchivistConfig } from "../config/config.js";
import { createFingerprint } from "../config/fingerprint.js";
import { ensureCorpusProfile } from "../config/profile.js";
import {
	createLayout,
	resolveHome,
	type ArchivistLayout,
} from "../config/layout.js";
import type { CorpusRegistry, EmbeddingProvider } from "../domain/contracts.js";
import { ImportService } from "../documents/import-service.js";
import { ManagedSourceStore } from "../documents/managed-source.js";
import { DeferredOpenAiEmbeddingProvider } from "../embeddings/openai.js";
import { AnswerPublicationService } from "../evidence/publication.js";
import { RunEvidenceStore } from "../evidence/run-store.js";
import { SearchService } from "../retrieval/search-service.js";
import { LanceChunkIndex } from "../storage/lance-index.js";
import { SqliteCorpusRegistry } from "../storage/registry.js";
import { ProcessTraceStore } from "../trace/trace.js";

export interface ContainerOptions {
	readonly home?: string;
	readonly embeddingProvider?: EmbeddingProvider;
}

export type HealthStatus = "ready" | "unavailable";
export type CredentialState = "missing" | "ready" | "unsupported" | "not_required";

export interface HealthReport {
	readonly home: "archivist-home";
	readonly embeddingProvider: EmbeddingProvider["provider"];
	readonly embeddingModel: string;
	readonly registry: HealthStatus;
	readonly index: HealthStatus;
	readonly fingerprint: string;
	readonly credential: CredentialState;
}

export interface ArchivistContainer {
	readonly layout: ArchivistLayout;
	readonly registry: CorpusRegistry;
	readonly imports: ImportService;
	readonly search: SearchService;
	readonly evidence: RunEvidenceStore;
	readonly answers: AnswerPublicationService;
	readonly traces: ProcessTraceStore;
	check(): Promise<HealthReport>;
	dispose(): Promise<void>;
}

function safeEmbeddingModel(provider: EmbeddingProvider["provider"]): string {
	return provider === "fake" ? "archivist-fake-v1" : "text-embedding-3-small";
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function credentialState(authPath: string): CredentialState {
	const credential: unknown = readStoredCredential("openai", authPath);
	if (!isRecord(credential)) return "missing";
	if (credential.type !== "api_key") return "unsupported";
	return typeof credential.key === "string" && credential.key.trim() !== ""
		? "ready"
		: "missing";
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
		readonly registry: SqliteCorpusRegistry,
		private readonly index: LanceChunkIndex,
		readonly imports: ImportService,
		readonly search: SearchService,
		readonly evidence: RunEvidenceStore,
		readonly answers: AnswerPublicationService,
		readonly traces: ProcessTraceStore,
		private readonly fingerprint: ReturnType<typeof createFingerprint>,
		private readonly embeddings: EmbeddingProvider,
		private readonly injectedEmbeddings: boolean,
	) {}

	async check(): Promise<HealthReport> {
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
	const fingerprint = createFingerprint();
	await ensureCorpusProfile(layout, fingerprint);
	let registry: SqliteCorpusRegistry | undefined;
	let index: LanceChunkIndex | undefined;
	try {
		registry = await SqliteCorpusRegistry.open(layout.registryPath, fingerprint);
		index = await LanceChunkIndex.open(layout.lanceDbDir, fingerprint);
		await index.assertFingerprint(fingerprint);
		const embeddings =
			options.embeddingProvider ?? new DeferredOpenAiEmbeddingProvider(layout.piAuth);
		const sources = new ManagedSourceStore(layout.sourcesDir);
		const imports = new ImportService({
			registry,
			sources,
			embeddings,
			index,
			fingerprint,
		});
		const evidence = new RunEvidenceStore();
		const traces = new ProcessTraceStore();
		const search = new SearchService({
			registry,
			embeddings,
			index,
			evidence,
			traces,
			fingerprint,
		});
		const answers = new AnswerPublicationService({ evidence, traces });
		return new ComposedArchivistContainer(
			layout,
			registry,
			index,
			imports,
			search,
			evidence,
			answers,
			traces,
			fingerprint,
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

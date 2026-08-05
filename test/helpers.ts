import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { onTestFinished } from "vitest";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
	createArchivistContainer,
	type ArchivistContainer,
} from "../src/app/container.js";
import {
	createFingerprint,
	createLayer1Fingerprint,
} from "../src/config/fingerprint.js";
import { createLayout, type ArchivistLayout } from "../src/config/layout.js";
import type {
	DocumentId,
	EmbeddingProvider,
	GroundedAnswer,
	IndexFingerprint,
	IndexFingerprintV1,
	NewDocumentVersion,
	PendingDocumentVersion,
	ReadyDocumentVersion,
	StableError,
	VersionId,
} from "../src/domain/contracts.js";
import { ImportService } from "../src/documents/import-service.js";
import { ManagedSourceStore } from "../src/documents/managed-source.js";
import { DeterministicFakeEmbeddingProvider } from "../src/embeddings/fake.js";
import { AnswerPublicationService } from "../src/evidence/publication.js";
import { RunEvidenceStore } from "../src/evidence/run-store.js";
import { SearchService } from "../src/retrieval/search-service.js";
import { LanceChunkIndex } from "../src/storage/lance-index.js";
import { SqliteCorpusRegistry } from "../src/storage/registry.js";
import { ProcessTraceStore } from "../src/trace/trace.js";

export async function temporaryDirectory(
	prefix = "archivist-",
	parent = tmpdir(),
): Promise<string> {
	const directory = await mkdtemp(join(parent, prefix));
	onTestFinished(() => rm(directory, { recursive: true, force: true }));
	return directory;
}

export async function temporaryLayout(): Promise<
	ArchivistLayout & { readonly fingerprint: IndexFingerprint }
> {
	const layout = await createLayout(await temporaryDirectory());
	return Object.assign(layout, { fingerprint: createFingerprint() });
}

export function stable(code: string): StableError {
	return { code, message: "A stable test error." };
}

export interface RegistryFixture {
	readonly layout: ArchivistLayout;
	readonly registry: SqliteCorpusRegistry;
	readonly fingerprint: IndexFingerprint;
}

export async function createSchema1RegistryFixture(
	path: string,
	fingerprint: IndexFingerprintV1,
): Promise<void> {
	const database = new DatabaseSync(path, { enableForeignKeyConstraints: true });
	try {
		database.exec(`
			PRAGMA foreign_keys = ON;
			CREATE TABLE schema_meta (
				id INTEGER PRIMARY KEY CHECK (id = 1),
				version INTEGER NOT NULL
			) STRICT;
			CREATE TABLE profile_fingerprint (
				id INTEGER PRIMARY KEY CHECK (id = 1),
				value TEXT NOT NULL
			) STRICT;
			CREATE TABLE documents (
				document_id TEXT PRIMARY KEY,
				normalized_name TEXT NOT NULL UNIQUE,
				display_name TEXT NOT NULL,
				active_version_id TEXT,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				FOREIGN KEY (document_id, active_version_id)
					REFERENCES document_versions(document_id, version_id)
			) STRICT;
			CREATE TABLE document_versions (
				version_id TEXT PRIMARY KEY,
				document_id TEXT NOT NULL REFERENCES documents(document_id),
				content_hash TEXT NOT NULL,
				media_type TEXT NOT NULL
					CHECK (media_type IN ('text/markdown', 'text/plain')),
				state TEXT NOT NULL
					CHECK (state IN ('pending', 'copied', 'chunking', 'embedding', 'indexed', 'ready', 'failed')),
				expected_chunk_count INTEGER NOT NULL CHECK (expected_chunk_count >= 0),
				actual_chunk_count INTEGER CHECK (actual_chunk_count >= 0),
				index_fingerprint TEXT NOT NULL,
				stable_error_code TEXT,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				UNIQUE (document_id, version_id)
			) STRICT;
		`);
		database.prepare("INSERT INTO schema_meta (id, version) VALUES (1, 1)").run();
		database
			.prepare("INSERT INTO profile_fingerprint (id, value) VALUES (1, ?)")
			.run(fingerprint.value);
	} finally {
		database.close();
	}
}

export async function makeRegistryFixture(
	fingerprint: IndexFingerprint,
): Promise<RegistryFixture> {
	const layout = await temporaryLayout();
	const registry = await SqliteCorpusRegistry.open(layout.registryPath, fingerprint);
	onTestFinished(() => {
		try {
			registry.close();
		} catch {
			// Tests may close the fixture early to inspect SQLite directly.
		}
	});
	return { layout, registry, fingerprint };
}

function fixtureVersion(
	fixture: RegistryFixture,
	identity: { readonly documentId: DocumentId; readonly versionId: VersionId },
): NewDocumentVersion {
	return {
		documentId: identity.documentId,
		versionId: identity.versionId,
		normalizedName: `${identity.documentId}.md`,
		displayName: `${identity.documentId}.md`,
		contentHash: `hash_${identity.versionId}`,
		mediaType: "text/markdown",
		expectedChunkCount: 1,
		indexFingerprint: fixture.fingerprint.value,
	};
}

export async function seedIndexedVersion(
	fixture: RegistryFixture,
	identity: { readonly documentId: DocumentId; readonly versionId: VersionId },
): Promise<PendingDocumentVersion> {
	const version = await fixture.registry.createPending(fixtureVersion(fixture, identity));
	await fixture.registry.markState(version.versionId, "copied");
	await fixture.registry.markState(version.versionId, "chunking");
	await fixture.registry.recordExpectedChunks(version.versionId, [{
		chunkId: `chunk_${version.versionId}`,
		rowId: `${version.versionId}_chunk_${version.versionId}`,
	}]);
	await fixture.registry.markState(version.versionId, "embedding");
	await fixture.registry.markState(
		version.versionId,
		"indexed",
		fixture.fingerprint.schemaVersion === 1 ? { actualChunkCount: 1 } : undefined,
	);
	return { ...version, state: "indexed" };
}

export async function seedReadyVersion(
	fixture: RegistryFixture,
	identity: { readonly documentId: DocumentId; readonly versionId: VersionId },
): Promise<ReadyDocumentVersion> {
	const version = await seedIndexedVersion(fixture, identity);
	if (fixture.fingerprint.schemaVersion === 2) {
		await fixture.registry.recordVerification(version.versionId, 1);
	}
	const activated = await fixture.registry.activateReady(version.versionId);
	return "ready" in activated ? activated.ready : activated;
}

export async function makeOfflineContainer(options: {
	readonly embeddings?: EmbeddingProvider;
} = {}): Promise<ArchivistContainer> {
	const layout = await temporaryLayout();
	const app = await createArchivistContainer({
		home: layout.home,
		embeddingProvider:
			options.embeddings ?? new DeterministicFakeEmbeddingProvider(),
	});
	onTestFinished(() => app.dispose());
	return app;
}

export interface OfflineImportService {
	readonly layout: ArchivistLayout & { readonly fingerprint: IndexFingerprint };
	readonly registry: SqliteCorpusRegistry;
	readonly sources: ManagedSourceStore;
	readonly embeddings: EmbeddingProvider;
	readonly index: LanceChunkIndex;
	readonly imports: ImportService;
}

export async function makeOfflineImportService(options: {
	readonly embeddings?: EmbeddingProvider;
} = {}): Promise<OfflineImportService> {
	const layout = await temporaryLayout();
	const registry = await SqliteCorpusRegistry.open(
		layout.registryPath,
		layout.fingerprint,
	);
	const sources = new ManagedSourceStore(layout.sourcesDir);
	const embeddings = options.embeddings ?? new DeterministicFakeEmbeddingProvider();
	const index = await LanceChunkIndex.open(layout.lanceDbDir, layout.fingerprint);
	const imports = new ImportService({
		registry,
		sources,
		embeddings,
		index,
		fingerprint: layout.fingerprint,
	});
	onTestFinished(() => {
		index.close();
		registry.close();
	});
	return { layout, registry, sources, embeddings, index, imports };
}

export interface OfflineSearchService extends OfflineImportService {
	readonly evidence: RunEvidenceStore;
	readonly traces: ProcessTraceStore;
	readonly search: SearchService;
}

export async function makeOfflineSearchService(): Promise<OfflineSearchService> {
	const app = await makeOfflineImportService();
	const evidence = new RunEvidenceStore();
	const traces = new ProcessTraceStore();
	const search = new SearchService({
		registry: app.registry,
		embeddings: app.embeddings,
		index: app.index,
		evidence,
		traces,
		fingerprint: app.layout.fingerprint,
	});
	return { ...app, evidence, traces, search };
}

export interface OfflinePublicationServices extends OfflineSearchService {
	readonly answers: AnswerPublicationService;
}

export async function makeOfflinePublicationServices(): Promise<OfflinePublicationServices> {
	const app = await makeOfflineSearchService();
	const answers = new AnswerPublicationService({
		evidence: app.evidence,
		traces: app.traces,
	});
	return { ...app, answers };
}

export async function importGuide(
	app: OfflineImportService,
	text: string,
): Promise<void> {
	const path = await writeFixture(app.layout.home, "guide.md", text);
	await app.imports.import({ paths: [path], confirmReplacement: false });
}

export async function executeTool(
	tools: readonly ToolDefinition[],
	name: string,
	input: unknown,
	signal?: AbortSignal,
): Promise<AgentToolResult<unknown>> {
	const tool = tools.find((candidate) => candidate.name === name);
	if (tool === undefined) throw new Error(`Tool ${name} is not registered.`);
	return tool.execute("test-call", input, signal, undefined, undefined as never);
}

export async function validSubmissionFixture(app: ArchivistContainer): Promise<{
	readonly queryRunId: string;
	readonly answer: GroundedAnswer;
}> {
	const path = await writeFixture(
		app.layout.home,
		"submission-fixture.md",
		"# Fixture\nExact fixture evidence.",
	);
	await app.imports.import({ paths: [path], confirmReplacement: false });
	const search = await app.search.search("fixture evidence");
	if (search.kind !== "success" || search.results[0] === undefined) {
		throw new Error("Expected fixture search evidence.");
	}
	const evidence = search.results[0];
	return {
		queryRunId: search.queryRunId,
		answer: {
			status: "grounded",
			sections: [{
				heading: "Answer",
				claims: [{
					text: "Exact fixture evidence.",
					citations: [{ evidenceId: evidence.evidenceId, quote: "Exact fixture evidence." }],
				}],
			}],
			limitations: [],
		},
	};
}

export async function writeFixture(
	root: string,
	relativePath: string,
	contents: string | Uint8Array,
): Promise<string> {
	const path = join(root, relativePath);
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, contents);
	return path;
}

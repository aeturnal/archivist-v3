import { createHash } from "node:crypto";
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
	createLayer2Fingerprint,
} from "../src/config/fingerprint.js";
import { createLayout, type ArchivistLayout } from "../src/config/layout.js";
import { ensureCorpusProfile } from "../src/config/profile.js";
import type {
	DocumentId,
	EmbeddingProvider,
	ExpectedChunkIdentity,
	GroundedAnswer,
	IndexedChunk,
	IndexFingerprint,
	IndexFingerprintV1,
	NewDocumentVersion,
	PendingDocumentVersion,
	ReadyDocumentVersion,
	StableError,
	VersionId,
} from "../src/domain/contracts.js";
import { CorpusHealthService } from "../src/app/corpus-health.js";
import { SearchRebuildGate } from "../src/app/search-rebuild-gate.js";
import { CleanupService } from "../src/documents/cleanup-service.js";
import { CorpusAdminService } from "../src/documents/corpus-admin-service.js";
import { ImportService } from "../src/documents/import-service.js";
import type { DoclingChunkDraft } from "../src/documents/docling-chunks.js";
import type { DocumentChunker } from "../src/documents/docling-worker-client.js";
import { FixedDocumentChunker, fixedDoclingDraft } from "./fixtures/fixed-document-chunker.js";
export { fixedDoclingDraft } from "./fixtures/fixed-document-chunker.js";
import { RecoveryService } from "../src/documents/recovery-service.js";
import { ManagedSourceStore } from "../src/documents/managed-source.js";
import { normalizeText } from "../src/documents/text.js";
import { DeterministicFakeEmbeddingProvider } from "../src/embeddings/fake.js";
import { AnswerPublicationService } from "../src/evidence/publication.js";
import { RunEvidenceStore } from "../src/evidence/run-store.js";
import { SearchService } from "../src/retrieval/search-service.js";
import { LanceChunkIndex } from "../src/storage/lance-index.js";
import { nonVectorChunkPayloadDigest } from "../src/storage/chunk-payload.js";
import { connect } from "@lancedb/lancedb";
import { SqliteCorpusRegistry } from "../src/storage/registry.js";
import { ProcessTraceStore } from "../src/trace/trace.js";
import {
	loadMnemonicIdentity,
	type MnemonicIdentity,
} from "../src/identity/mnemonic.js";

export const mnemonicIdentity = loadMnemonicIdentity();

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

export function lanceVector(
	...entries: readonly [number, number][]
): Float32Array {
	const value = new Float32Array(1536);
	for (const [index, component] of entries) value[index] = component;
	return value;
}

export function indexedChunk(
	fingerprint: IndexFingerprint,
	versionId: VersionId,
	suffix: string,
	overrides: Partial<IndexedChunk> = {},
): IndexedChunk {
	return {
		rowId: `${versionId}_chunk_${suffix}`,
		documentId: `doc_${suffix}`,
		versionId,
		chunkId: `chunk_${suffix}`,
		text: `text ${suffix}`,
		vector: lanceVector([0, 1]),
		headingPath: ["Guide", suffix],
		characterStart: 0,
		characterEnd: 1,
		lineStart: 1,
		lineEnd: 1,
		contentHash: `hash_${suffix}`,
		chunkingVersion: fingerprint.chunkingVersion,
		indexFingerprint: fingerprint.value,
		...overrides,
	};
}

export function expectedIdentity(chunk: IndexedChunk): ExpectedChunkIdentity {
	const { vector: _vector, ...payload } = chunk;
	return {
		chunkId: chunk.chunkId,
		rowId: chunk.rowId,
		payloadDigest: nonVectorChunkPayloadDigest(payload),
	};
}

export interface LanceFixture {
	readonly layout: ArchivistLayout;
	readonly index: LanceChunkIndex;
	readonly fingerprint: IndexFingerprint;
}

export async function makeLanceFixture(
	fingerprint: IndexFingerprint = createLayer2Fingerprint(),
): Promise<LanceFixture> {
	const layout = await temporaryLayout();
	const index = await LanceChunkIndex.open(layout.lanceDbDir, fingerprint);
	onTestFinished(() => {
		try {
			index.close();
		} catch {
			// Tests can close an index before reopening it against the same database.
		}
	});
	return { layout, index, fingerprint };
}

type LanceVectorCorruption =
	| "wrong_dimensions"
	| "nan"
	| "infinite"
	| "zero"
	| "not_normalized";

function corruptVector(corruption: LanceVectorCorruption): readonly unknown[] {
	const value = Array.from(lanceVector([0, 1]));
	switch (corruption) {
		case "wrong_dimensions":
			return value.slice(0, -1);
		case "nan":
			// LanceDB rejects NaN writes, but stores a null component from raw Arrow input.
			return [null, ...value.slice(1)];
		case "infinite":
			return [Number.POSITIVE_INFINITY, ...value.slice(1)];
		case "zero":
			return Array(1536).fill(0);
		case "not_normalized":
			return [2, ...value.slice(1)];
	}
}

export async function makeCorruptLanceFixture(
	corruption: LanceVectorCorruption,
): Promise<LanceFixture & { readonly expected: readonly ExpectedChunkIdentity[] }> {
	const app = await makeLanceFixture(createLayer2Fingerprint());
	app.index.close();
	const connection = await connect(app.layout.lanceDbDir);
	try {
		const table = await connection.openTable("chunks");
		try {
			await table.add([{
				row_id: "ver_bad_chunk_bad",
				document_id: "doc_bad",
				version_id: "ver_bad",
				chunk_id: "chunk_bad",
				text: "bad",
				vector: corruptVector(corruption),
				heading_path_json: JSON.stringify(["Bad"]),
				character_start: 0,
				character_end: 1,
				line_start: 1,
				line_end: 1,
				content_hash: "hash_bad",
				chunking_version: createLayer2Fingerprint().chunkingVersion,
				index_fingerprint: createLayer2Fingerprint().value,
			}]);
		} finally {
			table.close();
		}
	} finally {
		connection.close();
	}
	const index = await LanceChunkIndex.open(app.layout.lanceDbDir);
	onTestFinished(() => index.close());
	return {
		layout: app.layout,
		index,
		fingerprint: createLayer2Fingerprint(),
		expected: [expectedIdentity(indexedChunk(createLayer2Fingerprint(), "ver_bad", "bad", {
			text: "bad",
			headingPath: ["Bad"],
		}))],
	};
}

export async function replaceLanceChunk(
	uri: string,
	chunk: IndexedChunk,
	corruption: Partial<IndexedChunk>,
): Promise<void> {
	const stored = { ...chunk, ...corruption };
	const connection = await connect(uri);
	try {
		const table = await connection.openTable("chunks");
		try {
			await table.delete(`version_id = '${chunk.versionId}'`);
			await table.add([{
				row_id: stored.rowId,
				document_id: stored.documentId,
				version_id: stored.versionId,
				chunk_id: stored.chunkId,
				text: stored.text,
				vector: Array.from(stored.vector),
				heading_path_json: JSON.stringify(stored.headingPath),
				character_start: stored.characterStart,
				character_end: stored.characterEnd,
				line_start: stored.lineStart,
				line_end: stored.lineEnd,
				content_hash: stored.contentHash,
				chunking_version: stored.chunkingVersion,
				index_fingerprint: stored.indexFingerprint,
			}]);
		} finally {
			table.close();
		}
	} finally {
		connection.close();
	}
}

export async function indexedVersionRowCount(uri: string, versionId: VersionId): Promise<number> {
	if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(versionId)) throw new Error("Invalid fixture version ID.");
	const connection = await connect(uri);
	try {
		const table = await connection.openTable("chunks");
		try {
			return await table.countRows(`version_id = '${versionId}'`);
		} finally {
			table.close();
		}
	} finally {
		connection.close();
	}
}

export async function tableNames(uri: string): Promise<readonly string[]> {
	const connection = await connect(uri);
	try {
		return await connection.tableNames();
	} finally {
		connection.close();
	}
}

export interface RegistryFixture {
	readonly layout: ArchivistLayout;
	readonly mnemonics: MnemonicIdentity;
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

export async function createSchema2RegistryFixture(
	path: string,
	fingerprint: IndexFingerprintV1,
): Promise<void> {
	await createSchema1RegistryFixture(path, fingerprint);
	const database = new DatabaseSync(path, { enableForeignKeyConstraints: true });
	try {
		database.exec(`
			ALTER TABLE profile_fingerprint ADD COLUMN fingerprint_json TEXT;
			ALTER TABLE document_versions ADD COLUMN verification_completed_at INTEGER;
			CREATE TABLE expected_chunk_identities (
				version_id TEXT NOT NULL REFERENCES document_versions(version_id) ON DELETE CASCADE,
				ordinal INTEGER NOT NULL CHECK (ordinal >= 0), chunk_id TEXT NOT NULL, row_id TEXT NOT NULL,
				payload_digest TEXT NOT NULL,
				PRIMARY KEY (version_id, ordinal), UNIQUE (version_id, chunk_id), UNIQUE (version_id, row_id)
			) STRICT;
			CREATE TABLE cleanup_records (
				cleanup_id TEXT PRIMARY KEY,
				kind TEXT NOT NULL CHECK (kind IN ('superseded_version','removed_document','failed_version')),
				document_id TEXT NOT NULL, version_id TEXT NOT NULL,
				step TEXT NOT NULL CHECK (step IN ('pending','vectors_deleted','source_deleted')),
				created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE (kind, version_id)
			) STRICT;
			CREATE INDEX cleanup_pending_idx ON cleanup_records(created_at, cleanup_id);
			CREATE TABLE rebuild_operation (
				id INTEGER PRIMARY KEY CHECK (id = 1), operation_id TEXT NOT NULL UNIQUE,
				state TEXT NOT NULL CHECK (state IN ('running','failed')), target_fingerprint_json TEXT NOT NULL,
				stable_error_code TEXT, updated_at INTEGER NOT NULL
			) STRICT;
		`);
		database
			.prepare("UPDATE profile_fingerprint SET fingerprint_json = ? WHERE id = 1")
			.run(JSON.stringify(fingerprint));
		database.prepare("UPDATE schema_meta SET version = 2 WHERE id = 1").run();
	} finally {
		database.close();
	}
}

export async function createSchema1InterruptedRegistryFixture(
	path: string,
	fingerprint: IndexFingerprintV1,
): Promise<void> {
	await createSchema1RegistryFixture(path, fingerprint);
	const database = new DatabaseSync(path, { enableForeignKeyConstraints: true });
	try {
		database.prepare(`INSERT INTO documents (
			document_id, normalized_name, display_name, active_version_id, created_at, updated_at
		) VALUES ('doc_interrupted', 'interrupted.md', 'interrupted.md', NULL, 1, 1)`).run();
		database.prepare(`INSERT INTO document_versions (
			version_id, document_id, content_hash, media_type, state, expected_chunk_count,
			actual_chunk_count, index_fingerprint, stable_error_code, created_at, updated_at
		) VALUES ('ver_interrupted', 'doc_interrupted', 'hash_interrupted', 'text/markdown',
			'copied', 0, NULL, ?, NULL, 1, 1)`).run(fingerprint.value);
	} finally {
		database.close();
	}
}

export async function createSchema1InterruptedCorpusFixture(
	layout: ArchivistLayout,
	fingerprint: IndexFingerprintV1,
): Promise<{
	readonly documentId: "doc_interrupted";
	readonly versionId: "ver_interrupted";
	readonly contents: string;
	readonly expected: { readonly chunkId: "chunk_interrupted"; readonly rowId: "ver_interrupted_chunk_interrupted" };
}> {
	const documentId = "doc_interrupted" as const;
	const versionId = "ver_interrupted" as const;
	const contents = "# Interrupted\nlegacy residue";
	await ensureCorpusProfile(layout, fingerprint);
	await createSchema1InterruptedRegistryFixture(layout.registryPath, fingerprint);
	const sources = new ManagedSourceStore(layout.sourcesDir);
	const originalPath = await writeFixture(layout.home, "fixture/interrupted.md", contents);
	const copy = await sources.stageFromOriginal({
		originalPath,
		documentId,
		versionId,
		mediaType: "text/markdown",
	});
	const database = new DatabaseSync(layout.registryPath);
	try {
		database.prepare("UPDATE document_versions SET content_hash = ? WHERE version_id = ?")
			.run(copy.contentHash, versionId);
	} finally {
		database.close();
	}
	const index = await LanceChunkIndex.open(layout.lanceDbDir, fingerprint);
	try {
		await index.index([indexedChunk(fingerprint, versionId, "interrupted", {
			documentId,
			text: contents,
			contentHash: copy.contentHash,
		})]);
	} finally {
		index.close();
	}
	return {
		documentId,
		versionId,
		contents,
		expected: {
			chunkId: "chunk_interrupted",
			rowId: "ver_interrupted_chunk_interrupted",
		},
	};
}

export async function makeRegistryFixture(
	fingerprint: IndexFingerprint,
): Promise<RegistryFixture> {
	const layout = await temporaryLayout();
	const mnemonics = await mnemonicIdentity;
	const registry = await SqliteCorpusRegistry.open(layout.registryPath, mnemonics, fingerprint);
	onTestFinished(() => {
		try {
			registry.close();
		} catch {
			// Tests may close the fixture early to inspect SQLite directly.
		}
	});
	return { layout, mnemonics, registry, fingerprint };
}

function fixtureVersion(
	fixture: RegistryFixture,
	identity: Pick<NewDocumentVersion, "documentId" | "versionId" | "expectedActiveVersionId"> & Partial<Pick<NewDocumentVersion, "batch" | "normalizedName" | "displayName">>,
): NewDocumentVersion {
	return {
		documentId: identity.documentId,
		versionId: identity.versionId,
		contentHash: createHash("sha256").update(`fixture:${identity.versionId}`).digest("hex"),
		mnemonic: fixture.mnemonics.fromContentHash(
			createHash("sha256").update(`fixture:${identity.versionId}`).digest("hex"),
		),
		normalizedName: identity.normalizedName ?? `${identity.documentId}.md`,
		displayName: identity.displayName ?? `${identity.documentId}.md`,
		mediaType: "text/markdown",
		expectedChunkCount: 1,
		indexFingerprint: fixture.fingerprint.value,
		batch: identity.batch ?? { kind: "supplied", label: "Fixture" },
		...(identity.expectedActiveVersionId === undefined
			? {}
			: { expectedActiveVersionId: identity.expectedActiveVersionId }),
	};
}

export async function seedIndexedVersion(
	fixture: RegistryFixture,
	identity: Parameters<typeof fixtureVersion>[1],
): Promise<PendingDocumentVersion> {
	const version = await fixture.registry.createPending(fixtureVersion(fixture, identity));
	await fixture.registry.markState(version.versionId, "copied");
	await fixture.registry.markState(version.versionId, "chunking");
	await fixture.registry.recordExpectedChunks(version.versionId, [{
		chunkId: `chunk_${version.versionId}`,
		rowId: `${version.versionId}_chunk_${version.versionId}`,
		payloadDigest: "0".repeat(64),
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
	identity: Omit<Parameters<typeof fixtureVersion>[1], "expectedActiveVersionId">,
): Promise<ReadyDocumentVersion> {
	const version = await seedIndexedVersion(fixture, identity);
	if (fixture.fingerprint.schemaVersion === 2) {
		await fixture.registry.recordVerification(version.versionId, 1);
	}
	const activated = await fixture.registry.activateReady(version.versionId);
	return "ready" in activated ? activated.ready : activated;
}

export class CountingFakeEmbeddingProvider extends DeterministicFakeEmbeddingProvider {
	calls = 0;

	override async embed(texts: readonly string[]): Promise<Float32Array[]> {
		this.calls += 1;
		return super.embed(texts);
	}
}

export async function makeLegacyLayer1Container(options: {
	readonly embeddings?: EmbeddingProvider;
	readonly documentChunker?: DocumentChunker;
} = {}): Promise<ArchivistContainer & {
	readonly index: LanceChunkIndex;
	readonly embeddings: EmbeddingProvider;
	readonly chunker: DocumentChunker;
	readonly sources: ManagedSourceStore;
	seedLegacyActive(name: string, contents: string): Promise<ReadyDocumentVersion>;
}> {
	const layout = await temporaryLayout();
	const fingerprint = createLayer1Fingerprint();
	const mnemonics = await mnemonicIdentity;
	await ensureCorpusProfile(layout, fingerprint);
	const registry = await SqliteCorpusRegistry.open(layout.registryPath, mnemonics, fingerprint);
	const index = await LanceChunkIndex.open(layout.lanceDbDir, fingerprint);
	registry.close();
	index.close();
	const embeddings = options.embeddings ?? new DeterministicFakeEmbeddingProvider();
	const chunker = options.documentChunker ?? new FixedDocumentChunker();
	const app = await createArchivistContainer({
		home: layout.home,
		embeddingProvider: embeddings,
		documentChunker: chunker,
	});
	const sources = new ManagedSourceStore(layout.sourcesDir);
	const activeIndex = (app as unknown as { readonly index: LanceChunkIndex }).index;
	let seed = 0;
	const seeded = Object.assign(app, {
		sources,
		index: activeIndex,
		embeddings,
		chunker,
		async seedLegacyActive(name: string, contents: string): Promise<ReadyDocumentVersion> {
			seed += 1;
			const documentId = `doc_legacy_${seed}`;
			const versionId = `ver_legacy_${seed}`;
			const originalPath = await writeFixture(layout.home, `legacy/${name}`, contents);
			const copy = await sources.stageFromOriginal({
				originalPath,
				documentId,
				versionId,
				mediaType: "text/markdown",
			});
			const pending = await app.registry.createPending({
				batch: { kind: "supplied", label: "Fixture" },
				documentId,
				versionId,
				mnemonic: mnemonics.fromContentHash(copy.contentHash),
				normalizedName: name,
				displayName: name,
				contentHash: copy.contentHash,
				mediaType: "text/markdown",
				expectedChunkCount: 0,
				indexFingerprint: fingerprint.value,
			});
			await app.registry.markState(versionId, "copied");
			await app.registry.markState(versionId, "chunking");
			const chunks = [fixedDoclingDraft({
				text: contents,
				mediaType: "text/markdown",
				versionId,
				maxTokens: 1024,
			}, {
				chunkId: "legacy-fixture-chunk" as DoclingChunkDraft["chunkId"],
				headingPath: ["Guide"],
			})];
			await app.registry.setExpectedChunkCount(versionId, chunks.length);
			await app.registry.markState(versionId, "embedding");
			const vectors = await embeddings.embed(chunks.map((chunk) => chunk.text));
			await activeIndex.index(chunks.map((chunk, index) => ({
				rowId: `${versionId}_${chunk.chunkId}`,
				documentId,
				versionId,
				chunkId: chunk.chunkId,
				text: chunk.text,
				vector: vectors[index]!,
				headingPath: chunk.headingPath,
				characterStart: chunk.characterStart,
				characterEnd: chunk.characterEnd,
				lineStart: chunk.lineStart,
				lineEnd: chunk.lineEnd,
				contentHash: copy.contentHash,
				chunkingVersion: fingerprint.chunkingVersion,
				indexFingerprint: fingerprint.value,
			})));
			await app.registry.markState(versionId, "indexed", { actualChunkCount: chunks.length });
			await sources.finalize(documentId, versionId);
			const activation = await app.registry.activateReady(pending.versionId);
			return activation.ready;
		},
	});
	onTestFinished(() => app.dispose());
	return seeded;
}

export async function makeOfflineContainer(options: {
	readonly embeddings?: EmbeddingProvider;
	readonly documentChunker?: DocumentChunker;
} = {}): Promise<ArchivistContainer> {
	const layout = await temporaryLayout();
	const app = await createArchivistContainer({
		home: layout.home,
		embeddingProvider:
			options.embeddings ?? new DeterministicFakeEmbeddingProvider(),
		documentChunker:
			options.documentChunker ?? new FixedDocumentChunker(),
	});
	onTestFinished(() => app.dispose());
	return app;
}

export interface OfflineImportService {
	readonly mnemonics: MnemonicIdentity;
	readonly layout: ArchivistLayout & { readonly fingerprint: IndexFingerprint };
	readonly registry: SqliteCorpusRegistry;
	readonly sources: ManagedSourceStore;
	readonly embeddings: EmbeddingProvider;
	readonly chunker: DocumentChunker;
	readonly index: LanceChunkIndex;
	readonly health: CorpusHealthService;
	readonly cleanup: CleanupService;
	readonly imports: ImportService;
}

export async function makeOfflineImportService(options: {
	readonly embeddings?: EmbeddingProvider;
	readonly mnemonics?: MnemonicIdentity;
	readonly documentChunker?: DocumentChunker;
} = {}): Promise<OfflineImportService> {
	const base = await temporaryLayout();
	const layout = Object.assign(base, { fingerprint: createLayer2Fingerprint() });
	await ensureCorpusProfile(layout, layout.fingerprint);
	const mnemonics = options.mnemonics ?? await mnemonicIdentity;
	const registry = await SqliteCorpusRegistry.open(
		layout.registryPath,
		mnemonics,
		layout.fingerprint,
	);
	const sources = new ManagedSourceStore(layout.sourcesDir);
	const embeddings = options.embeddings ?? new DeterministicFakeEmbeddingProvider();
	const chunker = options.documentChunker ?? new FixedDocumentChunker();
	const index = await LanceChunkIndex.open(layout.lanceDbDir, layout.fingerprint);
	const health = new CorpusHealthService({ layout, registry, index });
	const cleanup = new CleanupService({ registry, index, sources });
	const imports = new ImportService({
		mnemonics,
		registry,
		sources,
		embeddings,
		chunker,
		index,
		fingerprint: layout.fingerprint,
		health,
		cleanup,
	});
	onTestFinished(() => {
		index.close();
		registry.close();
	});
	return {
		mnemonics,
		layout,
		registry,
		sources,
		embeddings,
		chunker,
		index,
		health,
		cleanup,
		imports,
	};
}

export async function previewReplacement(
	imports: ImportService, path: string, mnemonic: DocumentMnemonic, batchLabel?: string,
): Promise<ImportRequest> {
	const request = { paths: [path], replacement: { mnemonic }, ...(batchLabel === undefined ? {} : { batchLabel }) };
	const [item] = (await imports.import(request)).items;
	if (item?.outcome !== "replacement_confirmation_required") {
		throw new Error(`Expected a replacement preview: ${JSON.stringify(item)}`);
	}
	return { ...request, replacement: { mnemonic, previewRef: item.previewRef } };
}

export async function replaceDocument(imports: ImportService, path: string, mnemonic: DocumentMnemonic) {
	return imports.import(await previewReplacement(imports, path, mnemonic));
}

export interface Layer2ImportService {
	readonly mnemonics: MnemonicIdentity;
	readonly layout: ArchivistLayout & { readonly fingerprint: IndexFingerprint };
	readonly registry: SqliteCorpusRegistry;
	readonly sources: ManagedSourceStore;
	readonly embeddings: EmbeddingProvider;
	readonly chunker: DocumentChunker;
	readonly index: LanceChunkIndex;
	readonly health: CorpusHealthService;
	readonly cleanup: CleanupService;
	readonly corpus: CorpusAdminService;
	readonly recovery: RecoveryService;
	readonly imports: ImportService;
	readonly search: SearchService;
	makeImportService(overrides?: Partial<ConstructorParameters<typeof ImportService>[0]>): ImportService;
	seedActive(name: string, contents: string): Promise<void>;
}

export async function seedIndexedNeverActive(
	app: Layer2ImportService,
	name: string,
	contents: string,
	finalize = false,
	mediaType: "text/markdown" | "text/plain" = "text/markdown",
	replacement?: { documentId: DocumentId; expectedActiveVersionId: VersionId; documentName: string },
): Promise<{ readonly documentId: string; readonly versionId: VersionId }> {
	const documentId = replacement?.documentId ?? `doc_${name.replace(/\W/g, "_")}`;
	const versionId = `ver_${name.replace(/\W/g, "_")}` as VersionId;
	const original = await writeFixture(app.layout.home, `original/${name}`, contents);
	const copy = await app.sources.stageFromOriginal({
		originalPath: original,
		documentId,
		versionId,
		mediaType,
	});
	await app.registry.createPending({
		batch: { kind: "supplied", label: "Fixture" },
		documentId,
		versionId,
		mnemonic: app.mnemonics.fromContentHash(copy.contentHash),
		normalizedName: replacement?.documentName ?? name,
		displayName: replacement?.documentName ?? name,
		contentHash: copy.contentHash,
		mediaType,
		expectedChunkCount: 0,
		indexFingerprint: app.layout.fingerprint.value,
		...(replacement ? { expectedActiveVersionId: replacement.expectedActiveVersionId } : {}),
	});
	await app.registry.markState(versionId, "copied");
	await app.registry.markState(versionId, "chunking");
	const session = app.chunker.openSession();
	let chunks: readonly DoclingChunkDraft[];
	try {
		chunks = await session.chunk({
			text: normalizeText(await app.sources.readStaged(documentId, versionId)).text,
			mediaType,
			versionId,
			maxTokens: 1024,
		});
	} finally {
		await session.close();
	}
	const indexed = chunks.map((chunk) => ({
		rowId: `${versionId}_${chunk.chunkId}`,
		documentId,
		versionId,
		chunkId: chunk.chunkId,
		text: chunk.text,
		vector: new Float32Array([1, ...Array(1535).fill(0)]),
		headingPath: chunk.headingPath,
		characterStart: chunk.characterStart,
		characterEnd: chunk.characterEnd,
		lineStart: chunk.lineStart,
		lineEnd: chunk.lineEnd,
		contentHash: copy.contentHash,
		chunkingVersion: app.layout.fingerprint.chunkingVersion,
		indexFingerprint: app.layout.fingerprint.value,
	}));
	const expected = indexed.map(({ vector: _vector, ...chunk }) => ({
		chunkId: chunk.chunkId,
		rowId: chunk.rowId,
		payloadDigest: nonVectorChunkPayloadDigest(chunk),
	}));
	await app.registry.recordExpectedChunks(versionId, expected);
	await app.registry.markState(versionId, "embedding");
	await app.index.index(indexed);
	await app.registry.markState(versionId, "indexed", { actualChunkCount: chunks.length });
	if (finalize) await app.sources.finalize(documentId, versionId);
	return { documentId, versionId };
}

export async function makeLayer2Container(options: {
	readonly embeddings?: EmbeddingProvider;
	readonly mnemonics?: MnemonicIdentity;
	readonly documentChunker?: DocumentChunker;
} = {}): Promise<Layer2ImportService> {
	const base = await temporaryLayout();
	const layout = Object.assign(base, { fingerprint: createLayer2Fingerprint() });
	await ensureCorpusProfile(layout, layout.fingerprint);
	const mnemonics = options.mnemonics ?? await mnemonicIdentity;
	const registry = await SqliteCorpusRegistry.open(layout.registryPath, mnemonics, layout.fingerprint);
	const sources = new ManagedSourceStore(layout.sourcesDir);
	const embeddings = options.embeddings ?? new DeterministicFakeEmbeddingProvider();
	const chunker = options.documentChunker ?? new FixedDocumentChunker();
	const index = await LanceChunkIndex.open(layout.lanceDbDir, layout.fingerprint);
	const health = new CorpusHealthService({ layout, registry, index });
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
	const makeImportService = (
		overrides: Partial<ConstructorParameters<typeof ImportService>[0]> = {},
	): ImportService => new ImportService({
		mnemonics,
		registry,
		sources,
		embeddings,
		chunker,
		index,
		fingerprint: layout.fingerprint,
		health,
		cleanup,
		...overrides,
	});
	const imports = makeImportService();
	const evidence = new RunEvidenceStore();
	const traces = new ProcessTraceStore();
	const search = new SearchService({
		registry,
		embeddings,
		index,
		health,
		evidence,
		traces,
		fingerprint: layout.fingerprint,
		rebuildGate,
	});
	onTestFinished(() => {
		try {
			index.close();
		} catch {
			// Tests may close the fixture early before reopening it.
		}
		try {
			registry.close();
		} catch {
			// Tests may close the fixture early before reopening it.
		}
	});
	return {
		mnemonics,
		layout,
		registry,
		sources,
		embeddings,
		chunker,
		index,
		health,
		cleanup,
		corpus,
		recovery,
		imports,
		search,
		makeImportService,
		async seedActive(name, contents) {
			const path = await writeFixture(layout.home, `seed/${name}`, contents);
			await imports.import({ paths: [path] });
		},
	};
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
		health: app.health,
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
	});
	return { ...app, answers };
}

export async function importGuide(
	app: OfflineImportService,
	text: string,
): Promise<void> {
	const path = await writeFixture(app.layout.home, "guide.md", text);
	await app.imports.import({ paths: [path] });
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
	await app.imports.import({ paths: [path] });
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

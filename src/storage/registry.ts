import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { Value } from "typebox/value";
import {
	createLayer1Fingerprint,
	createLayer2Fingerprint,
} from "../config/fingerprint.js";
import {
	ExpectedChunkIdentitySchema,
	IndexFingerprintSchema,
	IndexFingerprintV2Schema,
	MANAGED_SOURCE_DESTINATION_OCCUPIED,
	type ActivationResult,
	type CleanupRecord,
	type CleanupStep,
	type CorpusRegistry,
	type DocumentMnemonic,
	type DocumentId,
	type DocumentInspection,
	type DocumentSummary,
	type DocumentVersionState,
	type ExpectedChunkIdentity,
	type ImportBatchLabel,
	type IncompleteVersion,
	type IndexFingerprint,
	type IndexFingerprintV2,
	type NewDocumentVersion,
	type PendingDocumentVersion,
	type ReadyDocumentVersion,
	type RebuildOperation,
	type RebuildPreview,
	type RebuildStart,
	type RegistryCounts,
	type StableError,
	type VersionId,
	type VersionPatch,
} from "../domain/contracts.js";
import type { MnemonicIdentity } from "../identity/mnemonic.js";

const SCHEMA_VERSION = 4;
const TRANSITIONS: Record<DocumentVersionState, readonly DocumentVersionState[]> = {
	pending: ["copied", "failed"],
	copied: ["chunking", "failed"],
	chunking: ["embedding", "failed"],
	embedding: ["indexed", "failed"],
	indexed: ["ready", "failed"],
	ready: [],
	failed: [],
};
type SqlRow = Record<string, string | number | bigint | null | Uint8Array>;

class MalformedExpectedIdentityError extends Error {}

function registryError(): StableError {
	return { code: "ARCHIVIST_REGISTRY_ERROR", message: "The corpus registry operation failed." };
}
function incompatibleSchema(): StableError {
	return {
		code: "ARCHIVIST_REGISTRY_SCHEMA_INCOMPATIBLE",
		message: "The corpus registry schema is incompatible; create a fresh corpus.",
	};
}
function invalidState(): StableError {
	return { code: "ARCHIVIST_INVALID_DOCUMENT_STATE", message: "The document version state does not permit this operation." };
}
function invalidChunkCount(): StableError {
	return { code: "ARCHIVIST_INVALID_CHUNK_COUNT", message: "The chunk count must be a non-negative integer." };
}
function fingerprintMismatch(): StableError {
	return { code: "ARCHIVIST_FINGERPRINT_MISMATCH", message: "The index fingerprint does not match the corpus registry." };
}
function integrityError(): StableError {
	return { code: "ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN", message: "The corpus fingerprint could not be verified." };
}
function duplicateDocument(): StableError {
	return {
		code: "ARCHIVIST_DOCUMENT_DUPLICATE",
		message: "The document content is already registered.",
	};
}
function mnemonicCollision(): StableError {
	return {
		code: "ARCHIVIST_MNEMONIC_COLLISION",
		message: "The document mnemonic collides with different content.",
	};
}
function mnemonicIntegrityError(): StableError {
	return {
		code: "ARCHIVIST_MNEMONIC_INTEGRITY_ERROR",
		message: "The document mnemonic could not be verified.",
	};
}
function rebuildInProgress(): StableError {
	return { code: "ARCHIVIST_REBUILD_IN_PROGRESS", message: "A corpus rebuild is in progress." };
}
function hasCode(error: unknown, code: string): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === code;
}
function isStableError(error: unknown): error is StableError {
	return typeof error === "object" && error !== null && "code" in error &&
		typeof error.code === "string" && error.code.startsWith("ARCHIVIST_") &&
		"message" in error && typeof error.message === "string";
}
function publicError(error: unknown): StableError { return isStableError(error) ? error : registryError(); }
function requiredString(row: SqlRow, field: string): string {
	const value = row[field];
	if (typeof value !== "string") throw registryError();
	return value;
}
function requiredNumber(row: SqlRow, field: string): number {
	const value = row[field];
	if (typeof value !== "number") throw registryError();
	return value;
}
function readState(row: SqlRow): DocumentVersionState {
	switch (requiredString(row, "state")) {
		case "pending": case "copied": case "chunking": case "embedding":
		case "indexed": case "ready": case "failed": return requiredString(row, "state") as DocumentVersionState;
		default: throw registryError();
	}
}
function readMediaType(row: SqlRow): "text/markdown" | "text/plain" {
	const value = requiredString(row, "media_type");
	if (value === "text/markdown" || value === "text/plain") return value;
	throw registryError();
}
function readBatchLabel(row: SqlRow): string {
	// node:sqlite truncates TEXT reads at embedded NULs; read the UTF-8 bytes instead.
	if (!(row.batch_label instanceof Uint8Array)) throw registryError();
	return Buffer.from(row.batch_label).toString("utf8");
}
function readPendingVersion(row: SqlRow): PendingDocumentVersion {
	return { documentId: requiredString(row, "document_id"), versionId: requiredString(row, "version_id"), mnemonic: requiredString(row, "mnemonic"), normalizedName: requiredString(row, "normalized_name"), displayName: requiredString(row, "display_name"), contentHash: requiredString(row, "content_hash"), mediaType: readMediaType(row), expectedChunkCount: requiredNumber(row, "expected_chunk_count"), indexFingerprint: requiredString(row, "index_fingerprint"), state: readState(row), batchLabel: readBatchLabel(row) };
}
function readReadyVersion(row: SqlRow): ReadyDocumentVersion {
	const version = readPendingVersion(row);
	if (version.state !== "ready") throw registryError();
	return { ...version, state: "ready", actualChunkCount: requiredNumber(row, "actual_chunk_count") };
}
function readSummary(row: SqlRow): DocumentSummary {
	return { documentId: requiredString(row, "document_id"), mnemonic: requiredString(row, "mnemonic"), displayName: requiredString(row, "display_name"), normalizedName: requiredString(row, "normalized_name"), activeVersionId: requiredString(row, "active_version_id"), batchLabel: readBatchLabel(row), mediaType: readMediaType(row), chunkCount: requiredNumber(row, "chunk_count") };
}
function readInspection(row: SqlRow): DocumentInspection { return { ...readSummary(row), state: readState(row) }; }
function assertChunkCount(count: number): void { if (!Number.isInteger(count) || count < 0) throw invalidChunkCount(); }
function parseFingerprint(value: string | null): IndexFingerprint {
	if (value === null) throw integrityError();
	try {
		const parsed: unknown = JSON.parse(value);
		if (!Value.Check(IndexFingerprintSchema, parsed)) throw integrityError();
		return Value.Clone(parsed) as IndexFingerprint;
	} catch (error) { throw isStableError(error) ? error : integrityError(); }
}
function validateV2Fingerprint(value: unknown): IndexFingerprintV2 {
	if (!Value.Check(IndexFingerprintV2Schema, value)) throw registryError();
	return Value.Clone(value) as IndexFingerprintV2;
}
function parseV2Fingerprint(value: string): IndexFingerprintV2 {
	return validateV2Fingerprint(parseFingerprint(value));
}
function sameV2Fingerprint(first: IndexFingerprintV2, second: IndexFingerprintV2): boolean {
	return [
		"value", "provider", "model", "dimensions", "normalization", "metric",
		"embeddingImplementation", "chunkingVersion", "workerProtocolVersion",
		"conversionVersion", "doclingVersion", "doclingCoreVersion", "tiktokenVersion",
		"semchunkVersion", "tokenizerEncoding", "maxChunkTokens", "mergePeers",
		"repeatTableHeader", "omitHeaderOnOverflow", "alwaysEmitHeadings", "overlapTokens",
		"contextualizationVersion", "canonicalStreamSeparator", "schemaVersion",
	].every((field) => first[field as keyof IndexFingerprintV2] === second[field as keyof IndexFingerprintV2]);
}
function canAdvanceCleanup(from: CleanupStep, to: CleanupStep): boolean {
	return (from === "pending" && to === "vectors_deleted") ||
		(from === "vectors_deleted" && to === "source_deleted");
}
function fingerprintForValue(value: string): IndexFingerprint | undefined {
	const v1 = createLayer1Fingerprint();
	if (value === v1.value) return v1;
	const v2 = createLayer2Fingerprint();
	return value === v2.value ? v2 : undefined;
}
const cleanupSelect = `SELECT c.cleanup_id, c.kind, c.document_id, c.version_id, c.step, v.stable_error_code
	FROM cleanup_records AS c LEFT JOIN document_versions AS v
	ON c.version_id = v.version_id AND c.document_id = v.document_id`;

function readCleanup(row: SqlRow): CleanupRecord {
	const kind = requiredString(row, "kind");
	const step = requiredString(row, "step");
	if ((kind !== "superseded_version" && kind !== "removed_document" && kind !== "failed_version" && kind !== "staged_source") ||
		(step !== "pending" && step !== "vectors_deleted" && step !== "source_deleted")) throw registryError();
	return {
		cleanupId: requiredString(row, "cleanup_id"), kind,
		documentId: requiredString(row, "document_id"), versionId: requiredString(row, "version_id"), step,
		...(kind === "failed_version" && row.stable_error_code === MANAGED_SOURCE_DESTINATION_OCCUPIED
			? { preserveFinal: true as const } : {}),
	};
}
function readOperation(row: SqlRow): RebuildOperation {
	const state = requiredString(row, "state");
	const fingerprint = parseV2Fingerprint(requiredString(row, "target_fingerprint_json"));
	if (state !== "running" && state !== "failed") throw registryError();
	const stableErrorCode = row.stable_error_code;
	if (stableErrorCode !== null && typeof stableErrorCode !== "string") throw registryError();
	return stableErrorCode === null
		? { operationId: requiredString(row, "operation_id"), state, targetFingerprint: fingerprint }
		: { operationId: requiredString(row, "operation_id"), state, targetFingerprint: fingerprint, stableErrorCode };
}

async function assertFileIdentity(path: string, handle: FileHandle): Promise<void> {
	const [opened, entry] = await Promise.all([handle.stat(), lstat(path)]);
	if (!opened.isFile() || entry.isSymbolicLink() || !entry.isFile() || opened.dev !== entry.dev || opened.ino !== entry.ino) throw registryError();
}
async function openRegistryFile(path: string): Promise<FileHandle> {
	const flags = constants.O_RDWR | constants.O_NOFOLLOW;
	let handle: FileHandle;
	try { handle = await open(path, flags); }
	catch (error) {
		if (!hasCode(error, "ENOENT")) throw error;
		try { handle = await open(path, flags | constants.O_CREAT | constants.O_EXCL, 0o600); }
		catch (createError) { if (!hasCode(createError, "EEXIST")) throw createError; handle = await open(path, flags); }
	}
	try { await assertFileIdentity(path, handle); if (process.platform !== "win32") await handle.chmod(0o600); return handle; }
	catch (error) { await handle.close(); throw error; }
}
async function secureExistingSidecar(path: string): Promise<void> {
	let handle: FileHandle;
	try { handle = await open(path, constants.O_RDWR | constants.O_NOFOLLOW); }
	catch (error) { if (hasCode(error, "ENOENT")) return; throw error; }
	try { await assertFileIdentity(path, handle); if (process.platform !== "win32") await handle.chmod(0o600); }
	finally { await handle.close(); }
}
async function secureSqliteSidecars(path: string): Promise<void> { await secureExistingSidecar(`${path}-wal`); await secureExistingSidecar(`${path}-shm`); }

export class SqliteCorpusRegistry implements CorpusRegistry {
	private constructor(
		private readonly database: DatabaseSync,
		private readonly mnemonics: MnemonicIdentity,
	) {}

	static async open(path: string, mnemonics: MnemonicIdentity, initialFingerprint?: IndexFingerprint): Promise<SqliteCorpusRegistry> {
		let database: DatabaseSync | undefined;
		let file: FileHandle | undefined;
		try {
			file = await openRegistryFile(path);
			await secureSqliteSidecars(path);
			database = new DatabaseSync(path, { enableForeignKeyConstraints: true, enableDoubleQuotedStringLiterals: false });
			await assertFileIdentity(path, file);
			database.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;");
			database.exec("BEGIN IMMEDIATE;");
			try {
				database.exec("CREATE TABLE IF NOT EXISTS schema_meta (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL) STRICT;");
				const schema = database.prepare("SELECT version FROM schema_meta WHERE id = 1").get() as SqlRow | undefined;
				if (schema !== undefined && requiredNumber(schema, "version") !== SCHEMA_VERSION) {
					throw incompatibleSchema();
				}
				if (schema === undefined && initialFingerprint === undefined) throw registryError();
				database.exec(`
					CREATE TABLE IF NOT EXISTS profile_fingerprint (
						id INTEGER PRIMARY KEY CHECK (id = 1), value TEXT NOT NULL, fingerprint_json TEXT
					) STRICT;
					CREATE TABLE IF NOT EXISTS documents (
						document_id TEXT PRIMARY KEY, normalized_name TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL,
						active_version_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
						FOREIGN KEY (document_id, active_version_id) REFERENCES document_versions(document_id, version_id)
					) STRICT;
					CREATE TABLE IF NOT EXISTS document_versions (
						version_id TEXT PRIMARY KEY, document_id TEXT NOT NULL REFERENCES documents(document_id),
						mnemonic TEXT NOT NULL UNIQUE, content_hash TEXT NOT NULL UNIQUE,
						batch_label TEXT NOT NULL, generated_batch_id TEXT,
						media_type TEXT NOT NULL CHECK (media_type IN ('text/markdown', 'text/plain')),
						state TEXT NOT NULL CHECK (state IN ('pending', 'copied', 'chunking', 'embedding', 'indexed', 'ready', 'failed')),
						expected_chunk_count INTEGER NOT NULL CHECK (expected_chunk_count >= 0), actual_chunk_count INTEGER CHECK (actual_chunk_count >= 0),
						index_fingerprint TEXT NOT NULL, stable_error_code TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
						verification_completed_at INTEGER, expected_active_version_id TEXT, UNIQUE (document_id, version_id)
					) STRICT;
					CREATE INDEX IF NOT EXISTS document_versions_batch_label_idx ON document_versions(batch_label);
					CREATE INDEX IF NOT EXISTS document_versions_generated_batch_id_idx ON document_versions(generated_batch_id);
					CREATE TABLE IF NOT EXISTS expected_chunk_identities (
						version_id TEXT NOT NULL REFERENCES document_versions(version_id) ON DELETE CASCADE,
						ordinal INTEGER NOT NULL CHECK (ordinal >= 0), chunk_id TEXT NOT NULL, row_id TEXT NOT NULL,
						payload_digest TEXT NOT NULL,
						PRIMARY KEY (version_id, ordinal), UNIQUE (version_id, chunk_id), UNIQUE (version_id, row_id)
					) STRICT;
					CREATE TABLE IF NOT EXISTS cleanup_records (
						cleanup_id TEXT PRIMARY KEY,
						kind TEXT NOT NULL CHECK (kind IN ('superseded_version','removed_document','failed_version','staged_source')),
						document_id TEXT NOT NULL, version_id TEXT NOT NULL,
						step TEXT NOT NULL CHECK (step IN ('pending','vectors_deleted','source_deleted')),
						created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE (kind, version_id)
					) STRICT;
					CREATE INDEX IF NOT EXISTS cleanup_pending_idx ON cleanup_records(created_at, cleanup_id);
					CREATE TABLE IF NOT EXISTS rebuild_operation (
						id INTEGER PRIMARY KEY CHECK (id = 1), operation_id TEXT NOT NULL UNIQUE,
						state TEXT NOT NULL CHECK (state IN ('running','failed')), target_fingerprint_json TEXT NOT NULL,
						stable_error_code TEXT, updated_at INTEGER NOT NULL
					) STRICT;
				`);
				if (schema === undefined) {
					database.prepare("INSERT INTO schema_meta (id, version) VALUES (1, ?)").run(SCHEMA_VERSION);
					database.prepare("INSERT INTO profile_fingerprint (id, value, fingerprint_json) VALUES (1, ?, ?)").run(initialFingerprint!.value, JSON.stringify(initialFingerprint));
				}
				database.exec("COMMIT;");
			} catch (error) { database.exec("ROLLBACK;"); throw error; }
			await assertFileIdentity(path, file); await secureSqliteSidecars(path); await file.close(); file = undefined;
			database.exec("PRAGMA busy_timeout = 5000;");
			return new SqliteCorpusRegistry(database, mnemonics);
		} catch (error) {
			const sanitized = publicError(error);
			try { database?.close(); } catch { /* preserve opening error */ }
			try { await file?.close(); } catch { /* preserve opening error */ }
			throw sanitized;
		}
	}


	close(): void { try { this.database.close(); } catch (error) { throw publicError(error); } }
	async readFingerprint(): Promise<IndexFingerprint> { try { return this.profileFingerprint(); } catch (error) { throw publicError(error); } }

	async createPending(input: NewDocumentVersion): Promise<PendingDocumentVersion> {
		try {
			assertChunkCount(input.expectedChunkCount);
			const { batch, ...version } = input;
			return this.transaction(() => {
				this.assertNoRunningRebuild();
				if (this.database.prepare("SELECT 1 FROM document_versions WHERE content_hash = ? LIMIT 1").get(input.contentHash) !== undefined) {
					throw duplicateDocument();
				}
				if (this.database.prepare("SELECT 1 FROM document_versions WHERE mnemonic = ? AND content_hash <> ? LIMIT 1").get(input.mnemonic, input.contentHash) !== undefined) {
					throw mnemonicCollision();
				}
				const existing = this.database.prepare(`
					SELECT d.active_version_id, v.state AS active_state
					FROM documents AS d
					LEFT JOIN document_versions AS v
						ON v.document_id = d.document_id AND v.version_id = d.active_version_id
					WHERE d.document_id = ?
				`).get(input.documentId) as SqlRow | undefined;
				if (input.expectedActiveVersionId === undefined) {
					if (existing !== undefined) throw registryError();
				} else if (
					existing === undefined ||
					existing.active_version_id !== input.expectedActiveVersionId ||
					existing.active_state !== "ready"
				) {
					throw registryError();
				}
				const batchLabel = this.allocateBatchLabel(batch);
				const now = Date.now();
				this.database.prepare(`INSERT INTO documents (document_id, normalized_name, display_name, active_version_id, created_at, updated_at)
					VALUES (?, ?, ?, NULL, ?, ?) ON CONFLICT(document_id) DO UPDATE SET normalized_name = excluded.normalized_name, display_name = excluded.display_name, updated_at = excluded.updated_at`)
					.run(input.documentId, input.normalizedName, input.displayName, now, now);
				this.database.prepare(`INSERT INTO document_versions (version_id, document_id, mnemonic, content_hash, media_type, state, expected_chunk_count, actual_chunk_count, index_fingerprint, stable_error_code, created_at, updated_at, verification_completed_at, expected_active_version_id, batch_label, generated_batch_id)
					VALUES (?, ?, ?, ?, ?, 'pending', ?, NULL, ?, NULL, ?, ?, NULL, ?, ?, ?)`)
					.run(input.versionId, input.documentId, input.mnemonic, input.contentHash, input.mediaType, input.expectedChunkCount, input.indexFingerprint, now, now, input.expectedActiveVersionId ?? null, batchLabel, batch.kind === "generated" ? batch.batchId : null);
				return { ...version, state: "pending", batchLabel };
			});
		} catch (error) { throw publicError(error); }
	}

	async setExpectedChunkCount(versionId: VersionId, count: number): Promise<void> {
		try { assertChunkCount(count); this.transaction(() => {
			const row = this.database.prepare("SELECT state FROM document_versions WHERE version_id = ?").get(versionId) as SqlRow | undefined;
			if (row === undefined || readState(row) !== "chunking") throw invalidState();
			this.database.prepare("UPDATE document_versions SET expected_chunk_count = ?, updated_at = ? WHERE version_id = ?").run(count, Date.now(), versionId);
		}); } catch (error) { throw publicError(error); }
	}

	async recordExpectedChunks(versionId: VersionId, expected: readonly ExpectedChunkIdentity[]): Promise<void> {
		try { this.assertExpected(expected); this.transaction(() => {
			const row = this.database.prepare("SELECT state FROM document_versions WHERE version_id = ?").get(versionId) as SqlRow | undefined;
			if (row === undefined || readState(row) !== "chunking") throw invalidState();
			this.database.prepare("DELETE FROM expected_chunk_identities WHERE version_id = ?").run(versionId);
			const insert = this.database.prepare("INSERT INTO expected_chunk_identities (version_id, ordinal, chunk_id, row_id, payload_digest) VALUES (?, ?, ?, ?, ?)");
			expected.forEach((identity, ordinal) => insert.run(versionId, ordinal, identity.chunkId, identity.rowId, identity.payloadDigest));
			this.database.prepare("UPDATE document_versions SET expected_chunk_count = ?, updated_at = ? WHERE version_id = ?").run(expected.length, Date.now(), versionId);
		}); } catch (error) { throw publicError(error); }
	}

	async recordVerification(versionId: VersionId, actualChunkCount: number): Promise<void> {
		try { assertChunkCount(actualChunkCount); this.transaction(() => {
			const row = this.database.prepare(`SELECT v.state, v.expected_chunk_count, COUNT(e.ordinal) AS identity_count
				FROM document_versions AS v LEFT JOIN expected_chunk_identities AS e ON e.version_id = v.version_id WHERE v.version_id = ? GROUP BY v.version_id`).get(versionId) as SqlRow | undefined;
			if (row === undefined || readState(row) !== "indexed" || actualChunkCount <= 0 || actualChunkCount !== requiredNumber(row, "expected_chunk_count") || actualChunkCount !== requiredNumber(row, "identity_count")) throw invalidState();
			this.database.prepare("UPDATE document_versions SET actual_chunk_count = ?, verification_completed_at = ?, updated_at = ? WHERE version_id = ?").run(actualChunkCount, Date.now(), Date.now(), versionId);
		}); } catch (error) { throw publicError(error); }
	}

	async discardFailedNeverActiveVersion(versionId: VersionId): Promise<void> {
		try { this.transaction(() => {
			const row = this.database.prepare(`SELECT v.document_id, v.state, d.active_version_id FROM document_versions AS v JOIN documents AS d ON d.document_id = v.document_id WHERE v.version_id = ?`).get(versionId) as SqlRow | undefined;
			if (row === undefined || readState(row) !== "failed" || row.active_version_id !== null) throw invalidState();
			const documentId = requiredString(row, "document_id");
			if (this.database.prepare("DELETE FROM document_versions WHERE version_id = ? AND state = 'failed'").run(versionId).changes !== 1) throw invalidState();
			this.deleteEmptyDocument(documentId);
		}); } catch (error) { throw publicError(error); }
	}

	async markState(versionId: VersionId, state: DocumentVersionState, patch?: VersionPatch): Promise<void> {
		try {
			if (patch?.actualChunkCount !== undefined) assertChunkCount(patch.actualChunkCount);
			this.transaction(() => {
				const row = this.database.prepare("SELECT state FROM document_versions WHERE version_id = ?").get(versionId) as SqlRow | undefined;
				if (row === undefined || !TRANSITIONS[readState(row)].includes(state)) throw invalidState();
				this.database.prepare("UPDATE document_versions SET state = ?, actual_chunk_count = COALESCE(?, actual_chunk_count), stable_error_code = COALESCE(?, stable_error_code), updated_at = ? WHERE version_id = ?")
					.run(state, patch?.actualChunkCount ?? null, patch?.stableErrorCode ?? null, Date.now(), versionId);
			});
		} catch (error) { throw publicError(error); }
	}

	async activateReady(versionId: VersionId): Promise<ActivationResult> {
		try { return this.transaction(() => {
			const row = this.versionRow(versionId);
			if (row === undefined || readState(row) !== "indexed") throw invalidState();
			const fingerprint = this.profileFingerprint();
			const expected = requiredNumber(row, "expected_chunk_count");
			const actual = row.actual_chunk_count;
			if (expected <= 0 || typeof actual !== "number" || actual !== expected || actual <= 0) throw invalidState();
			if (requiredString(row, "index_fingerprint") !== fingerprint.value) throw fingerprintMismatch();
			if (fingerprint.schemaVersion === 2) {
				const verified = row.verification_completed_at;
				const identities = this.expectedFor(versionId);
				if (typeof verified !== "number" || identities.length !== expected) throw invalidState();
			}
			const now = Date.now();
			const documentId = requiredString(row, "document_id");
			const previous = this.database.prepare("SELECT active_version_id FROM documents WHERE document_id = ?").get(documentId) as SqlRow | undefined;
			if (previous === undefined) throw registryError();
			if (previous.active_version_id !== row.expected_active_version_id) throw {
				code: "ARCHIVIST_REPLACEMENT_STALE",
				message: "The replacement preview is stale; choose the current citation ID and preview again.",
			};
			this.database.prepare("UPDATE document_versions SET state = 'ready', updated_at = ? WHERE version_id = ? AND state = 'indexed'").run(now, versionId);
			this.database.prepare("UPDATE documents SET active_version_id = ?, updated_at = ? WHERE document_id = ?").run(versionId, now, documentId);
			let cleanupId: string | undefined;
			if (typeof previous.active_version_id === "string" && previous.active_version_id !== versionId) {
				cleanupId = randomUUID();
				this.database.prepare("INSERT INTO cleanup_records (cleanup_id, kind, document_id, version_id, step, created_at, updated_at) VALUES (?, 'superseded_version', ?, ?, 'pending', ?, ?)").run(cleanupId, documentId, previous.active_version_id, now, now);
			}
			const ready = this.readReadyVersion({ ...row, state: "ready" });
			return cleanupId === undefined ? { ready } : { ready, cleanupId };
		}); } catch (error) { throw publicError(error); }
	}

	async getActive(documentId: DocumentId): Promise<ReadyDocumentVersion | undefined> { try { const row = this.activeVersionRow(documentId); return row === undefined ? undefined : this.readReadyVersion(row); } catch (error) { throw publicError(error); } }
	async countActiveDocuments(): Promise<number> { try { return requiredNumber(this.database.prepare("SELECT COUNT(*) AS count FROM documents WHERE active_version_id IS NOT NULL").get() as SqlRow, "count"); } catch (error) { throw publicError(error); } }
	async listActive(): Promise<readonly DocumentSummary[]> { try { return this.activeSummaries().map((row) => this.readSummary(row)); } catch (error) { throw publicError(error); } }
	async listActiveVersionIds(): Promise<readonly VersionId[]> { try { return this.activeSummaries().map((row) => this.readSummary(row).activeVersionId); } catch (error) { throw publicError(error); } }
	async findByNormalizedName(normalizedName: string): Promise<DocumentSummary | undefined> { try { const row = this.database.prepare(`${this.activeSummarySql()} WHERE d.normalized_name = ? LIMIT 1`).get(normalizedName) as SqlRow | undefined; return row === undefined ? undefined : this.readSummary(row); } catch (error) { throw publicError(error); } }
	async findActiveByContentHash(contentHash: string): Promise<ReadyDocumentVersion | undefined> { try { const row = this.database.prepare(`${this.versionSql()} WHERE d.active_version_id = v.version_id AND v.state = 'ready' AND v.content_hash = ? LIMIT 1`).get(contentHash) as SqlRow | undefined; return row === undefined ? undefined : this.readReadyVersion(row); } catch (error) { throw publicError(error); } }
	async findActiveByMnemonic(mnemonic: DocumentMnemonic): Promise<ReadyDocumentVersion | undefined> { try { const row = this.database.prepare(`${this.versionSql()} WHERE d.active_version_id = v.version_id AND v.state = 'ready' AND v.mnemonic = ? LIMIT 1`).get(mnemonic) as SqlRow | undefined; return row === undefined ? undefined : this.readReadyVersion(row); } catch (error) { throw publicError(error); } }
	async inspect(documentId: DocumentId): Promise<DocumentInspection | undefined> { try { const row = this.database.prepare(`SELECT d.document_id, v.mnemonic, v.content_hash, d.display_name, d.normalized_name, d.active_version_id, v.media_type, v.actual_chunk_count AS chunk_count, CAST(v.batch_label AS BLOB) AS batch_label, v.state FROM documents AS d JOIN document_versions AS v ON v.document_id = d.document_id AND v.version_id = d.active_version_id AND v.state = 'ready' WHERE d.document_id = ? LIMIT 1`).get(documentId) as SqlRow | undefined; return row === undefined ? undefined : this.readInspection(row); } catch (error) { throw publicError(error); } }

	async expectedChunks(versionId: VersionId): Promise<readonly ExpectedChunkIdentity[]> { try { return this.expectedFor(versionId); } catch (error) { throw publicError(error); } }
	async getCleanup(cleanupId: string): Promise<CleanupRecord | undefined> { try { const row = this.database.prepare(`${cleanupSelect} WHERE c.cleanup_id = ?`).get(cleanupId) as SqlRow | undefined; return row === undefined ? undefined : readCleanup(row); } catch (error) { throw publicError(error); } }
	async listPendingCleanup(limit: number): Promise<readonly CleanupRecord[]> { try { if (!Number.isInteger(limit) || limit < 0) throw registryError(); return this.database.prepare(`${cleanupSelect} ORDER BY c.created_at, c.cleanup_id LIMIT ?`).all(limit).map((row) => readCleanup(row as SqlRow)); } catch (error) { throw publicError(error); } }
	async advanceCleanup(cleanupId: string, from: CleanupStep, to: CleanupStep): Promise<void> { try { if (!canAdvanceCleanup(from, to)) throw registryError(); this.transaction(() => { if (this.database.prepare("UPDATE cleanup_records SET step = ?, updated_at = ? WHERE cleanup_id = ? AND step = ?").run(to, Date.now(), cleanupId, from).changes !== 1) throw registryError(); }); } catch (error) { throw publicError(error); } }
	async finishCleanup(cleanupId: string): Promise<void> { try { this.transaction(() => {
		const row = this.database.prepare("SELECT cleanup_id, kind, document_id, version_id, step FROM cleanup_records WHERE cleanup_id = ?").get(cleanupId) as SqlRow | undefined;
		if (row === undefined) return;
		if (requiredString(row, "step") !== "source_deleted") throw registryError();
		const versionId = requiredString(row, "version_id"); const documentId = requiredString(row, "document_id");
		const active = this.database.prepare("SELECT 1 FROM documents WHERE active_version_id = ? LIMIT 1").get(versionId);
		if (active !== undefined) throw registryError();
		if (requiredString(row, "kind") === "staged_source") {
			if (this.database.prepare("SELECT 1 FROM document_versions WHERE version_id = ? LIMIT 1").get(versionId) !== undefined) throw registryError();
		} else {
			this.database.prepare("DELETE FROM document_versions WHERE version_id = ?").run(versionId);
			this.deleteEmptyDocument(documentId);
		}
		this.database.prepare("DELETE FROM cleanup_records WHERE cleanup_id = ?").run(cleanupId);
	}); } catch (error) { throw publicError(error); } }

	async getActiveByVersionIds(versionIds: readonly VersionId[]): Promise<readonly DocumentSummary[]> { try {
		if (versionIds.length > 12 || new Set(versionIds).size !== versionIds.length) throw registryError();
		if (versionIds.length === 0) return [];
		const placeholders = versionIds.map(() => "?").join(", ");
		return this.database.prepare(`${this.activeSummarySql()} WHERE d.active_version_id IN (${placeholders}) ORDER BY d.normalized_name, d.document_id`).all(...versionIds).map((row) => this.readSummary(row as SqlRow));
	} catch (error) { throw publicError(error); } }
	async counts(): Promise<RegistryCounts> { try {
		const incomplete = requiredNumber(this.database.prepare("SELECT COUNT(*) AS count FROM document_versions WHERE state NOT IN ('ready', 'failed')").get() as SqlRow, "count");
		const cleanup = requiredNumber(this.database.prepare("SELECT COUNT(*) AS count FROM cleanup_records").get() as SqlRow, "count");
		return { incompleteVersionCount: incomplete, pendingCleanupCount: cleanup };
	} catch (error) { throw publicError(error); } }
	async listManagedActiveVersions(): Promise<readonly ReadyDocumentVersion[]> { try { return this.database.prepare(`${this.versionSql()} WHERE d.active_version_id = v.version_id AND v.state = 'ready' ORDER BY d.normalized_name, d.document_id`).all().map((row) => this.readReadyVersion(row as SqlRow)); } catch (error) { throw publicError(error); } }
	async listIncomplete(limit: number): Promise<readonly IncompleteVersion[]> { try {
		if (!Number.isInteger(limit) || limit < 0) throw registryError();
		return this.database.prepare(`${this.versionSql()} WHERE v.state NOT IN ('ready', 'failed') ORDER BY v.created_at, v.version_id LIMIT ?`).all(limit).map((row) => {
			const version = readPendingVersion(row as SqlRow); const fingerprint = fingerprintForValue(version.indexFingerprint);
			const raw = row as SqlRow; const actual = raw.actual_chunk_count; const verified = raw.verification_completed_at;
			const base = { documentId: version.documentId, versionId: version.versionId, mnemonic: version.mnemonic, state: version.state as IncompleteVersion["state"], contentHash: version.contentHash, mediaType: version.mediaType, verificationCompleted: typeof verified === "number" };
			let expected: readonly ExpectedChunkIdentity[] | undefined;
			try {
				expected = this.expectedFor(version.versionId);
			} catch (error) {
				if (!(error instanceof MalformedExpectedIdentityError)) throw error;
			}
			const withExpected = expected === undefined ? base : { ...base, expected };
			const withFingerprint = fingerprint === undefined ? withExpected : { ...withExpected, fingerprint };
			return typeof actual === "number" ? { ...withFingerprint, actualChunkCount: actual } : withFingerprint;
		});
	} catch (error) { throw publicError(error); } }

	async failAndScheduleCleanup(versionId: VersionId, error: StableError): Promise<string> { try { return this.transaction(() => {
		const row = this.versionRow(versionId); if (row === undefined || readState(row) === "ready") throw invalidState();
		// Retrying a failure must not grant cleanup permission to remove an occupied destination.
		this.database.prepare(`UPDATE document_versions SET state = 'failed',
			stable_error_code = CASE WHEN stable_error_code = ? THEN stable_error_code ELSE ? END,
			updated_at = ? WHERE version_id = ?`)
			.run(MANAGED_SOURCE_DESTINATION_OCCUPIED, error.code, Date.now(), versionId);
		const existing = this.database.prepare("SELECT cleanup_id FROM cleanup_records WHERE kind = 'failed_version' AND version_id = ?").get(versionId) as SqlRow | undefined;
		if (existing !== undefined) return requiredString(existing, "cleanup_id");
		const cleanupId = randomUUID(); const now = Date.now();
		this.database.prepare("INSERT INTO cleanup_records (cleanup_id, kind, document_id, version_id, step, created_at, updated_at) VALUES (?, 'failed_version', ?, ?, 'pending', ?, ?)").run(cleanupId, requiredString(row, "document_id"), versionId, now, now);
		return cleanupId;
	}); } catch (error) { throw publicError(error); } }

	async scheduleStagedSourceCleanup(documentId: DocumentId, versionId: VersionId): Promise<string> { try { return this.transaction(() => {
		this.assertNoRunningRebuild();
		if (this.database.prepare("SELECT 1 FROM document_versions WHERE version_id = ? LIMIT 1").get(versionId) !== undefined ||
			this.database.prepare("SELECT 1 FROM documents WHERE active_version_id = ? LIMIT 1").get(versionId) !== undefined) throw registryError();
		const existing = this.database.prepare("SELECT cleanup_id, document_id FROM cleanup_records WHERE kind = 'staged_source' AND version_id = ?").get(versionId) as SqlRow | undefined;
		if (existing !== undefined) {
			if (requiredString(existing, "document_id") !== documentId) throw registryError();
			return requiredString(existing, "cleanup_id");
		}
		const cleanupId = randomUUID(); const now = Date.now();
		this.database.prepare("INSERT INTO cleanup_records (cleanup_id, kind, document_id, version_id, step, created_at, updated_at) VALUES (?, 'staged_source', ?, ?, 'pending', ?, ?)").run(cleanupId, documentId, versionId, now, now);
		return cleanupId;
	}); } catch (error) { throw publicError(error); } }

	async deactivateDocuments(documentIds: readonly DocumentId[]): Promise<{ readonly displayNames: readonly string[]; readonly cleanupIds: readonly string[] }> { try { return this.transaction(() => {
		this.assertNoRunningRebuild();
		if (documentIds.length === 0 || new Set(documentIds).size !== documentIds.length) throw registryError();
		const targets = documentIds.map((documentId) => this.database.prepare(`
			SELECT d.document_id, d.display_name, d.active_version_id,
				(SELECT COUNT(*) FROM document_versions AS v
				 WHERE v.document_id = d.document_id AND v.state NOT IN ('ready', 'failed')) AS incomplete_count
			FROM documents AS d WHERE d.document_id = ?
		`).get(documentId) as SqlRow | undefined);
		if (targets.some((target) =>
			target === undefined ||
			typeof target.active_version_id !== "string" ||
			requiredNumber(target, "incomplete_count") !== 0,
		)) throw registryError();
		const now = Date.now(); const cleanupIds: string[] = []; const displayNames: string[] = [];
		for (const target of targets as SqlRow[]) {
			const documentId = requiredString(target, "document_id"); const versionId = requiredString(target, "active_version_id");
			this.database.prepare("UPDATE documents SET active_version_id = NULL, updated_at = ? WHERE document_id = ?").run(now, documentId);
			const cleanupId = randomUUID();
			this.database.prepare("INSERT INTO cleanup_records (cleanup_id, kind, document_id, version_id, step, created_at, updated_at) VALUES (?, 'removed_document', ?, ?, 'pending', ?, ?)").run(cleanupId, documentId, versionId, now, now);
			cleanupIds.push(cleanupId); displayNames.push(requiredString(target, "display_name"));
		}
		return { displayNames, cleanupIds };
	}); } catch (error) { throw publicError(error); } }

	async rebuildPreview(): Promise<RebuildPreview> { try {
		const incomplete = this.incompleteRows();
		const fingerprint = this.profileFingerprint();
		const legacyFingerprint = createLayer1Fingerprint();
		if (
			incomplete.length > 0 &&
			(fingerprint.value !== legacyFingerprint.value || incomplete.some((row) =>
				row.active_version_id === row.version_id ||
				requiredString(row, "index_fingerprint") !== legacyFingerprint.value,
			))
		) throw registryError();
		return {
			documentCount: requiredNumber(this.database.prepare("SELECT COUNT(*) AS count FROM documents WHERE active_version_id IS NOT NULL").get() as SqlRow, "count"),
			legacyIncompleteCount: incomplete.length,
		};
	} catch (error) { throw publicError(error); } }

	async beginRebuild(target: IndexFingerprintV2): Promise<RebuildStart> { try {
		const fingerprint = validateV2Fingerprint(target);
		return this.transaction(() => {
			if (this.database.prepare("SELECT 1 FROM cleanup_records LIMIT 1").get() !== undefined) throw registryError();
			const existing = this.database.prepare("SELECT state FROM rebuild_operation WHERE id = 1").get() as SqlRow | undefined;
			if (existing !== undefined && requiredString(existing, "state") === "running") throw rebuildInProgress();
			const registryFingerprint = this.profileFingerprint();
			const legacyFingerprint = createLayer1Fingerprint();
			const incomplete = this.incompleteRows();
			if (incomplete.length > 0 && registryFingerprint.value !== legacyFingerprint.value) throw registryError();
			const now = Date.now();
			const cleanupIds: string[] = [];
			for (const row of incomplete) {
				const versionId = requiredString(row, "version_id");
				if (row.active_version_id === versionId || requiredString(row, "index_fingerprint") !== legacyFingerprint.value) throw registryError();
				const cleanupId = randomUUID();
				if (this.database.prepare("UPDATE document_versions SET state = 'failed', stable_error_code = 'ARCHIVIST_REBUILD_REQUIRED', updated_at = ? WHERE version_id = ? AND state NOT IN ('ready', 'failed')").run(now, versionId).changes !== 1) throw registryError();
				this.database.prepare("INSERT INTO cleanup_records (cleanup_id, kind, document_id, version_id, step, created_at, updated_at) VALUES (?, 'failed_version', ?, ?, 'pending', ?, ?)").run(cleanupId, requiredString(row, "document_id"), versionId, now, now);
				cleanupIds.push(cleanupId);
			}
			const operation: RebuildStart = { operationId: randomUUID(), state: "running", targetFingerprint: fingerprint, cleanupIds, legacyIncompleteCount: incomplete.length };
			this.database.prepare("INSERT INTO rebuild_operation (id, operation_id, state, target_fingerprint_json, stable_error_code, updated_at) VALUES (1, ?, 'running', ?, NULL, ?) ON CONFLICT(id) DO UPDATE SET operation_id = excluded.operation_id, state = excluded.state, target_fingerprint_json = excluded.target_fingerprint_json, stable_error_code = NULL, updated_at = excluded.updated_at").run(operation.operationId, JSON.stringify(fingerprint), now);
			return operation;
		});
	} catch (error) { throw publicError(error); } }
	async readRebuildOperation(): Promise<RebuildOperation | undefined> { try { const row = this.database.prepare("SELECT operation_id, state, target_fingerprint_json, stable_error_code FROM rebuild_operation WHERE id = 1").get() as SqlRow | undefined; return row === undefined ? undefined : readOperation(row); } catch (error) { throw publicError(error); } }
	async markInterruptedRebuildFailed(): Promise<boolean> { try { return this.transaction(() => this.database.prepare("UPDATE rebuild_operation SET state = 'failed', stable_error_code = 'ARCHIVIST_REBUILD_INTERRUPTED', updated_at = ? WHERE id = 1 AND state = 'running'").run(Date.now()).changes === 1); } catch (error) { throw publicError(error); } }
	async failRebuild(operationId: string, error: StableError): Promise<void> { try { this.transaction(() => { if (this.database.prepare("UPDATE rebuild_operation SET state = 'failed', stable_error_code = ?, updated_at = ? WHERE id = 1 AND operation_id = ? AND state = 'running'").run(error.code, Date.now(), operationId).changes !== 1) throw registryError(); }); } catch (error) { throw publicError(error); } }
	async completeRebuild(operationId: string, input: readonly { readonly versionId: VersionId; readonly expected: readonly ExpectedChunkIdentity[]; readonly actualChunkCount: number; }[], fingerprint: IndexFingerprintV2): Promise<void> { try {
		const validatedFingerprint = validateV2Fingerprint(fingerprint);
		this.transaction(() => {
		const operation = this.database.prepare("SELECT operation_id, state, target_fingerprint_json FROM rebuild_operation WHERE id = 1").get() as SqlRow | undefined;
		if (operation === undefined || requiredString(operation, "operation_id") !== operationId || requiredString(operation, "state") !== "running") throw registryError();
		const target = parseV2Fingerprint(requiredString(operation, "target_fingerprint_json"));
		if (!sameV2Fingerprint(target, validatedFingerprint)) throw registryError();
		const active = this.database.prepare("SELECT active_version_id FROM documents WHERE active_version_id IS NOT NULL ORDER BY active_version_id").all().map((row) => requiredString(row as SqlRow, "active_version_id"));
		if (active.length !== input.length || new Set(input.map((item) => item.versionId)).size !== input.length || !input.every((item) => active.includes(item.versionId))) throw registryError();
		for (const item of input) {
			this.assertExpected(item.expected); if (!Number.isInteger(item.actualChunkCount) || item.actualChunkCount <= 0 || item.actualChunkCount !== item.expected.length) throw registryError();
			this.database.prepare("DELETE FROM expected_chunk_identities WHERE version_id = ?").run(item.versionId);
			const insert = this.database.prepare("INSERT INTO expected_chunk_identities (version_id, ordinal, chunk_id, row_id, payload_digest) VALUES (?, ?, ?, ?, ?)"); item.expected.forEach((identity, ordinal) => insert.run(item.versionId, ordinal, identity.chunkId, identity.rowId, identity.payloadDigest));
			if (this.database.prepare("UPDATE document_versions SET expected_chunk_count = ?, actual_chunk_count = ?, index_fingerprint = ?, verification_completed_at = ?, updated_at = ? WHERE version_id = ? AND state = 'ready'").run(item.expected.length, item.actualChunkCount, validatedFingerprint.value, Date.now(), Date.now(), item.versionId).changes !== 1) throw registryError();
		}
		this.database.prepare("UPDATE profile_fingerprint SET value = ?, fingerprint_json = ? WHERE id = 1").run(validatedFingerprint.value, JSON.stringify(validatedFingerprint));
		});
	} catch (error) { throw publicError(error); } }
	async finishRebuild(operationId: string, fingerprint: IndexFingerprintV2): Promise<void> { try {
		const validatedFingerprint = validateV2Fingerprint(fingerprint);
		this.transaction(() => {
			const operation = this.database.prepare("SELECT operation_id, state, target_fingerprint_json FROM rebuild_operation WHERE id = 1").get() as SqlRow | undefined;
			if (operation === undefined || requiredString(operation, "operation_id") !== operationId || requiredString(operation, "state") !== "running") throw registryError();
			if (!sameV2Fingerprint(parseV2Fingerprint(requiredString(operation, "target_fingerprint_json")), validatedFingerprint) || !sameV2Fingerprint(this.profileFingerprint() as IndexFingerprintV2, validatedFingerprint)) throw registryError();
			const counts = this.database.prepare("SELECT (SELECT COUNT(*) FROM document_versions WHERE state NOT IN ('ready', 'failed')) AS incomplete_count, (SELECT COUNT(*) FROM cleanup_records) AS cleanup_count").get() as SqlRow;
			if (requiredNumber(counts, "incomplete_count") !== 0 || requiredNumber(counts, "cleanup_count") !== 0) throw registryError();
			const active = this.database.prepare(`SELECT v.state, v.expected_chunk_count, v.actual_chunk_count, v.verification_completed_at, v.index_fingerprint, COUNT(e.ordinal) AS identity_count
				FROM documents AS d JOIN document_versions AS v ON v.version_id = d.active_version_id LEFT JOIN expected_chunk_identities AS e ON e.version_id = v.version_id
				WHERE d.active_version_id IS NOT NULL GROUP BY v.version_id`).all() as SqlRow[];
			if (active.some((version) => requiredString(version, "state") !== "ready" || requiredNumber(version, "expected_chunk_count") <= 0 || requiredNumber(version, "actual_chunk_count") !== requiredNumber(version, "expected_chunk_count") || typeof version.verification_completed_at !== "number" || requiredString(version, "index_fingerprint") !== validatedFingerprint.value || requiredNumber(version, "identity_count") !== requiredNumber(version, "expected_chunk_count"))) throw registryError();
			if (this.database.prepare("DELETE FROM rebuild_operation WHERE id = 1 AND operation_id = ? AND state = 'running'").run(operationId).changes !== 1) throw registryError();
		});
	} catch (error) { throw publicError(error); } }

	private allocateBatchLabel(batch: ImportBatchLabel): string {
		if (batch.kind === "supplied") return batch.label;
		const labelInUse = this.database.prepare("SELECT 1 FROM document_versions WHERE batch_label = ? LIMIT 1");
		const existing = this.database.prepare("SELECT CAST(batch_label AS BLOB) AS batch_label FROM document_versions WHERE generated_batch_id = ? LIMIT 1")
			.get(batch.batchId) as SqlRow | undefined;
		if (existing !== undefined) {
			const label = readBatchLabel(existing);
			if (batch.allocatedLabel === undefined || batch.allocatedLabel === label) return label;
		} else if (batch.allocatedLabel === undefined) {
			let label = batch.base;
			for (let suffix = 2; labelInUse.get(label) !== undefined; suffix++) label = `${batch.base} (${suffix})`;
			return label;
		} else if (labelInUse.get(batch.allocatedLabel) === undefined) {
			return batch.allocatedLabel;
		}
		throw { code: "ARCHIVIST_IMPORT_FAILED", message: "The document import could not be completed." };
	}

	private assertMnemonicIntegrity(row: SqlRow): void {
		const contentHash = requiredString(row, "content_hash");
		const mnemonic = requiredString(row, "mnemonic");
		try {
			if (this.mnemonics.fromContentHash(contentHash) !== mnemonic) throw mnemonicIntegrityError();
		} catch (error) {
			throw isStableError(error) && error.code === "ARCHIVIST_MNEMONIC_INTEGRITY_ERROR"
				? error
				: mnemonicIntegrityError();
		}
	}
	private readReadyVersion(row: SqlRow): ReadyDocumentVersion {
		this.assertMnemonicIntegrity(row);
		return readReadyVersion(row);
	}
	private readSummary(row: SqlRow): DocumentSummary {
		this.assertMnemonicIntegrity(row);
		return readSummary(row);
	}
	private readInspection(row: SqlRow): DocumentInspection {
		this.assertMnemonicIntegrity(row);
		return readInspection(row);
	}
	private profileFingerprint(): IndexFingerprint { const row = this.database.prepare("SELECT fingerprint_json FROM profile_fingerprint WHERE id = 1").get() as SqlRow | undefined; if (row === undefined) throw registryError(); return parseFingerprint(row.fingerprint_json as string | null); }
	private incompleteRows(): SqlRow[] { return this.database.prepare(`
		SELECT v.version_id, v.document_id, v.index_fingerprint, d.active_version_id
		FROM document_versions AS v
		JOIN documents AS d ON d.document_id = v.document_id
		WHERE v.state NOT IN ('ready', 'failed')
		ORDER BY v.created_at, v.version_id
	`).all() as SqlRow[]; }
	private assertNoRunningRebuild(): void { const row = this.database.prepare("SELECT state FROM rebuild_operation WHERE id = 1").get() as SqlRow | undefined; if (row !== undefined && requiredString(row, "state") === "running") throw rebuildInProgress(); }
	private assertExpected(expected: readonly ExpectedChunkIdentity[]): void { if (expected.length === 0) throw invalidState(); const chunks = new Set<string>(); const rows = new Set<string>(); for (const identity of expected) { if (!Value.Check(ExpectedChunkIdentitySchema, identity) || chunks.has(identity.chunkId) || rows.has(identity.rowId)) throw invalidState(); chunks.add(identity.chunkId); rows.add(identity.rowId); } }
	private expectedFor(versionId: VersionId): readonly ExpectedChunkIdentity[] {
		return this.database.prepare("SELECT chunk_id, row_id, payload_digest FROM expected_chunk_identities WHERE version_id = ? ORDER BY ordinal").all(versionId).map((row) => {
			const value = row as SqlRow;
			const chunkId = value.chunk_id;
			const rowId = value.row_id;
			const payloadDigest = value.payload_digest;
			if (
				typeof chunkId !== "string" ||
				typeof rowId !== "string" ||
				typeof payloadDigest !== "string"
			) throw new MalformedExpectedIdentityError();
			const identity = { chunkId, rowId, payloadDigest };
			if (!Value.Check(ExpectedChunkIdentitySchema, identity)) {
				throw new MalformedExpectedIdentityError();
			}
			return identity;
		});
	}
	private deleteEmptyDocument(documentId: string): void { this.database.prepare("DELETE FROM documents WHERE document_id = ? AND active_version_id IS NULL AND NOT EXISTS (SELECT 1 FROM document_versions WHERE document_id = ?)").run(documentId, documentId); }
	private transaction<Value>(operation: () => Value): Value { this.database.exec("BEGIN IMMEDIATE;"); try { const value = operation(); this.database.exec("COMMIT;"); return value; } catch (error) { this.database.exec("ROLLBACK;"); throw error; } }
	private versionSql(): string { return `SELECT v.version_id, v.document_id, v.mnemonic, d.normalized_name, d.display_name, v.content_hash, v.media_type, v.state, v.expected_chunk_count, v.actual_chunk_count, v.index_fingerprint, v.verification_completed_at, v.expected_active_version_id, CAST(v.batch_label AS BLOB) AS batch_label FROM document_versions AS v JOIN documents AS d ON d.document_id = v.document_id`; }
	private versionRow(versionId: VersionId): SqlRow | undefined { return this.database.prepare(`${this.versionSql()} WHERE v.version_id = ? LIMIT 1`).get(versionId) as SqlRow | undefined; }
	private activeSummarySql(): string { return `SELECT d.document_id, v.mnemonic, v.content_hash, d.display_name, d.normalized_name, d.active_version_id, v.media_type, v.actual_chunk_count AS chunk_count, CAST(v.batch_label AS BLOB) AS batch_label FROM documents AS d JOIN document_versions AS v ON v.document_id = d.document_id AND v.version_id = d.active_version_id AND v.state = 'ready'`; }
	private activeSummaries(): SqlRow[] { return this.database.prepare(`${this.activeSummarySql()} ORDER BY d.normalized_name, d.document_id`).all() as SqlRow[]; }
	private activeVersionRow(documentId: DocumentId): SqlRow | undefined { return this.database.prepare(`${this.versionSql()} WHERE d.document_id = ? AND d.active_version_id = v.version_id AND v.state = 'ready' LIMIT 1`).get(documentId) as SqlRow | undefined; }
}

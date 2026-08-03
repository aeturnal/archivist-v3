import { constants } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import type {
	CorpusRegistry,
	DocumentId,
	DocumentInspection,
	DocumentSummary,
	DocumentVersionState,
	IndexFingerprint,
	NewDocumentVersion,
	PendingDocumentVersion,
	ReadyDocumentVersion,
	RecoveryReport,
	StableError,
	VersionId,
	VersionPatch,
} from "../domain/contracts.js";

const SCHEMA_VERSION = 1;

const TRANSITIONS: Record<
	DocumentVersionState,
	readonly DocumentVersionState[]
> = {
	pending: ["copied", "failed"],
	copied: ["chunking", "failed"],
	chunking: ["embedding", "failed"],
	embedding: ["indexed", "failed"],
	indexed: ["ready", "failed"],
	ready: [],
	failed: [],
};

type SqlRow = Record<string, string | number | bigint | null | Uint8Array>;

function registryError(): StableError {
	return {
		code: "ARCHIVIST_REGISTRY_ERROR",
		message: "The corpus registry operation failed.",
	};
}

function hasCode(error: unknown, code: string): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		error.code === code
	);
}

async function assertFileIdentity(
	path: string,
	handle: FileHandle,
): Promise<void> {
	const [openedDetails, pathDetails] = await Promise.all([
		handle.stat(),
		lstat(path),
	]);
	if (
		!openedDetails.isFile() ||
		pathDetails.isSymbolicLink() ||
		!pathDetails.isFile() ||
		openedDetails.dev !== pathDetails.dev ||
		openedDetails.ino !== pathDetails.ino
	) {
		throw registryError();
	}
}

async function openRegistryFile(path: string): Promise<FileHandle> {
	const flags = constants.O_RDWR | constants.O_NOFOLLOW;
	let handle: FileHandle;
	try {
		handle = await open(path, flags);
	} catch (error) {
		if (!hasCode(error, "ENOENT")) {
			throw error;
		}
		try {
			handle = await open(
				path,
				flags | constants.O_CREAT | constants.O_EXCL,
				0o600,
			);
		} catch (createError) {
			if (!hasCode(createError, "EEXIST")) {
				throw createError;
			}
			handle = await open(path, flags);
		}
	}

	try {
		await assertFileIdentity(path, handle);
		if (process.platform !== "win32") {
			await handle.chmod(0o600);
		}
		return handle;
	} catch (error) {
		await handle.close();
		throw error;
	}
}

async function secureExistingSidecar(path: string): Promise<void> {
	let handle: FileHandle;
	try {
		handle = await open(path, constants.O_RDWR | constants.O_NOFOLLOW);
	} catch (error) {
		if (hasCode(error, "ENOENT")) {
			return;
		}
		throw error;
	}

	try {
		await assertFileIdentity(path, handle);
		if (process.platform !== "win32") {
			await handle.chmod(0o600);
		}
	} finally {
		await handle.close();
	}
}

async function secureSqliteSidecars(path: string): Promise<void> {
	await secureExistingSidecar(`${path}-wal`);
	await secureExistingSidecar(`${path}-shm`);
}

function invalidState(): StableError {
	return {
		code: "ARCHIVIST_INVALID_DOCUMENT_STATE",
		message: "The document version state does not permit this operation.",
	};
}

function invalidChunkCount(): StableError {
	return {
		code: "ARCHIVIST_INVALID_CHUNK_COUNT",
		message: "The chunk count must be a non-negative integer.",
	};
}

function fingerprintMismatch(): StableError {
	return {
		code: "ARCHIVIST_FINGERPRINT_MISMATCH",
		message: "The index fingerprint does not match the corpus registry.",
	};
}

function isStableError(error: unknown): error is StableError {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		typeof error.code === "string" &&
		error.code.startsWith("ARCHIVIST_") &&
		"message" in error &&
		typeof error.message === "string"
	);
}

function publicError(error: unknown): StableError {
	return isStableError(error) ? error : registryError();
}

function requiredString(row: SqlRow, field: string): string {
	const value = row[field];
	if (typeof value !== "string") {
		throw registryError();
	}
	return value;
}

function requiredNumber(row: SqlRow, field: string): number {
	const value = row[field];
	if (typeof value !== "number") {
		throw registryError();
	}
	return value;
}

function readState(row: SqlRow): DocumentVersionState {
	switch (requiredString(row, "state")) {
		case "pending":
			return "pending";
		case "copied":
			return "copied";
		case "chunking":
			return "chunking";
		case "embedding":
			return "embedding";
		case "indexed":
			return "indexed";
		case "ready":
			return "ready";
		case "failed":
			return "failed";
		default:
			throw registryError();
	}
}

function readMediaType(row: SqlRow): "text/markdown" | "text/plain" {
	switch (requiredString(row, "media_type")) {
		case "text/markdown":
			return "text/markdown";
		case "text/plain":
			return "text/plain";
		default:
			throw registryError();
	}
}

function readPendingVersion(row: SqlRow): PendingDocumentVersion {
	return {
		documentId: requiredString(row, "document_id"),
		versionId: requiredString(row, "version_id"),
		normalizedName: requiredString(row, "normalized_name"),
		displayName: requiredString(row, "display_name"),
		contentHash: requiredString(row, "content_hash"),
		mediaType: readMediaType(row),
		expectedChunkCount: requiredNumber(row, "expected_chunk_count"),
		indexFingerprint: requiredString(row, "index_fingerprint"),
		state: readState(row),
	};
}

function readReadyVersion(row: SqlRow): ReadyDocumentVersion {
	const version = readPendingVersion(row);
	if (version.state !== "ready") {
		throw registryError();
	}
	return {
		...version,
		state: "ready",
		actualChunkCount: requiredNumber(row, "actual_chunk_count"),
	};
}

function readSummary(row: SqlRow): DocumentSummary {
	return {
		documentId: requiredString(row, "document_id"),
		displayName: requiredString(row, "display_name"),
		normalizedName: requiredString(row, "normalized_name"),
		activeVersionId: requiredString(row, "active_version_id"),
		mediaType: readMediaType(row),
		chunkCount: requiredNumber(row, "chunk_count"),
	};
}

function readInspection(row: SqlRow): DocumentInspection {
	return { ...readSummary(row), state: readState(row) };
}

function assertChunkCount(count: number): void {
	if (!Number.isInteger(count) || count < 0) {
		throw invalidChunkCount();
	}
}

export class SqliteCorpusRegistry implements CorpusRegistry {
	private constructor(
		private readonly database: DatabaseSync,
		private readonly fingerprint: IndexFingerprint,
	) {}

	static async open(
		path: string,
		fingerprint: IndexFingerprint,
	): Promise<SqliteCorpusRegistry> {
		let database: DatabaseSync | undefined;
		let registryFile: FileHandle | undefined;
		try {
			registryFile = await openRegistryFile(path);
			await secureSqliteSidecars(path);
			database = new DatabaseSync(path, {
				enableForeignKeyConstraints: true,
				enableDoubleQuotedStringLiterals: false,
			});
			await assertFileIdentity(path, registryFile);
			database.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;");
			database.exec("BEGIN IMMEDIATE;");
			try {
				database.exec(`
					CREATE TABLE IF NOT EXISTS schema_meta (
						id INTEGER PRIMARY KEY CHECK (id = 1),
						version INTEGER NOT NULL
					) STRICT;
					CREATE TABLE IF NOT EXISTS profile_fingerprint (
						id INTEGER PRIMARY KEY CHECK (id = 1),
						value TEXT NOT NULL
					) STRICT;
					CREATE TABLE IF NOT EXISTS documents (
						document_id TEXT PRIMARY KEY,
						normalized_name TEXT NOT NULL UNIQUE,
						display_name TEXT NOT NULL,
						active_version_id TEXT,
						created_at INTEGER NOT NULL,
						updated_at INTEGER NOT NULL,
						FOREIGN KEY (document_id, active_version_id)
							REFERENCES document_versions(document_id, version_id)
					) STRICT;
					CREATE TABLE IF NOT EXISTS document_versions (
						version_id TEXT PRIMARY KEY,
						document_id TEXT NOT NULL REFERENCES documents(document_id),
						content_hash TEXT NOT NULL,
						media_type TEXT NOT NULL
							CHECK (media_type IN ('text/markdown', 'text/plain')),
						state TEXT NOT NULL
							CHECK (state IN ('pending', 'copied', 'chunking', 'embedding', 'indexed', 'ready', 'failed')),
						expected_chunk_count INTEGER NOT NULL
							CHECK (expected_chunk_count >= 0),
						actual_chunk_count INTEGER CHECK (actual_chunk_count >= 0),
						index_fingerprint TEXT NOT NULL,
						stable_error_code TEXT,
						created_at INTEGER NOT NULL,
						updated_at INTEGER NOT NULL,
						UNIQUE (document_id, version_id)
					) STRICT;
				`);

				const schema = database
					.prepare("SELECT version FROM schema_meta WHERE id = 1")
					.get();
				if (schema === undefined) {
					database
						.prepare("INSERT INTO schema_meta (id, version) VALUES (1, ?)")
						.run(SCHEMA_VERSION);
				} else if (schema.version !== SCHEMA_VERSION) {
					throw registryError();
				}

				const profile = database
					.prepare("SELECT value FROM profile_fingerprint WHERE id = 1")
					.get();
				if (profile === undefined) {
					database
						.prepare(
							"INSERT INTO profile_fingerprint (id, value) VALUES (1, ?)",
						)
						.run(fingerprint.value);
				} else if (profile.value !== fingerprint.value) {
					throw fingerprintMismatch();
				}
				database.exec("COMMIT;");
			} catch (error) {
				database.exec("ROLLBACK;");
				throw error;
			}
			await assertFileIdentity(path, registryFile);
			await secureSqliteSidecars(path);
			await registryFile.close();
			registryFile = undefined;
			return new SqliteCorpusRegistry(database, fingerprint);
		} catch (error) {
			const sanitized = publicError(error);
			try {
				database?.close();
			} catch {
				// Preserve the original sanitized open failure.
			}
			try {
				await registryFile?.close();
			} catch {
				// Preserve the original sanitized open failure.
			}
			throw sanitized;
		}
	}

	close(): void {
		try {
			this.database.close();
		} catch (error) {
			throw publicError(error);
		}
	}

	async createPending(
		input: NewDocumentVersion,
	): Promise<PendingDocumentVersion> {
		try {
			assertChunkCount(input.expectedChunkCount);
			this.transaction(() => {
				const now = Date.now();
				this.database
					.prepare(`
						INSERT INTO documents (
							document_id, normalized_name, display_name,
							active_version_id, created_at, updated_at
						) VALUES (?, ?, ?, NULL, ?, ?)
						ON CONFLICT(document_id) DO UPDATE SET
							normalized_name = excluded.normalized_name,
							display_name = excluded.display_name,
							updated_at = excluded.updated_at
					`)
					.run(
						input.documentId,
						input.normalizedName,
						input.displayName,
						now,
						now,
					);
				this.database
					.prepare(`
						INSERT INTO document_versions (
							version_id, document_id, content_hash, media_type, state,
							expected_chunk_count, actual_chunk_count, index_fingerprint,
							stable_error_code, created_at, updated_at
						) VALUES (?, ?, ?, ?, 'pending', ?, NULL, ?, NULL, ?, ?)
					`)
					.run(
						input.versionId,
						input.documentId,
						input.contentHash,
						input.mediaType,
						input.expectedChunkCount,
						input.indexFingerprint,
						now,
						now,
					);
			});
			return { ...input, state: "pending" };
		} catch (error) {
			throw publicError(error);
		}
	}

	async setExpectedChunkCount(
		versionId: VersionId,
		count: number,
	): Promise<void> {
		try {
			assertChunkCount(count);
			this.transaction(() => {
				const row = this.database
					.prepare("SELECT state FROM document_versions WHERE version_id = ?")
					.get(versionId);
				if (row === undefined || readState(row) !== "chunking") {
					throw invalidState();
				}
				this.database
					.prepare(`
						UPDATE document_versions
						SET expected_chunk_count = ?, updated_at = ?
						WHERE version_id = ? AND state = 'chunking'
					`)
					.run(count, Date.now(), versionId);
			});
		} catch (error) {
			throw publicError(error);
		}
	}

	async discardFailedNeverActiveVersion(versionId: VersionId): Promise<void> {
		try {
			this.transaction(() => {
				const row = this.database
					.prepare(`
						SELECT v.document_id, v.state, d.active_version_id
						FROM document_versions AS v
						JOIN documents AS d ON d.document_id = v.document_id
						WHERE v.version_id = ?
						LIMIT 1
					`)
					.get(versionId);
				if (
					row === undefined ||
					readState(row) !== "failed" ||
					row.active_version_id !== null
				) {
					throw invalidState();
				}
				const documentId = requiredString(row, "document_id");
				const deleted = this.database
					.prepare(`
						DELETE FROM document_versions
						WHERE version_id = ? AND document_id = ? AND state = 'failed'
					`)
					.run(versionId, documentId);
				if (deleted.changes !== 1) throw invalidState();
				this.database
					.prepare(`
						DELETE FROM documents
						WHERE document_id = ?
							AND active_version_id IS NULL
							AND NOT EXISTS (
								SELECT 1 FROM document_versions
								WHERE document_id = ?
							)
					`)
					.run(documentId, documentId);
			});
		} catch (error) {
			throw publicError(error);
		}
	}

	async markState(
		versionId: VersionId,
		state: DocumentVersionState,
		patch?: VersionPatch,
	): Promise<void> {
		try {
			if (patch?.actualChunkCount !== undefined) {
				assertChunkCount(patch.actualChunkCount);
			}
			this.transaction(() => {
				const row = this.database
					.prepare("SELECT state FROM document_versions WHERE version_id = ?")
					.get(versionId);
				if (row === undefined || !TRANSITIONS[readState(row)].includes(state)) {
					throw invalidState();
				}
				this.database
					.prepare(`
						UPDATE document_versions
						SET state = ?,
							actual_chunk_count = COALESCE(?, actual_chunk_count),
							stable_error_code = COALESCE(?, stable_error_code),
							updated_at = ?
						WHERE version_id = ?
					`)
					.run(
						state,
						patch?.actualChunkCount ?? null,
						patch?.stableErrorCode ?? null,
						Date.now(),
						versionId,
					);
			});
		} catch (error) {
			throw publicError(error);
		}
	}

	async activateReady(versionId: VersionId): Promise<ReadyDocumentVersion> {
		try {
			return this.transaction(() => {
				const row = this.versionRow(versionId);
				if (row === undefined || readState(row) !== "indexed") {
					throw invalidState();
				}
				const expected = requiredNumber(row, "expected_chunk_count");
				const actualValue = row.actual_chunk_count;
				if (
					expected <= 0 ||
					typeof actualValue !== "number" ||
					actualValue <= 0 ||
					actualValue !== expected
				) {
					throw invalidState();
				}
				if (
					requiredString(row, "index_fingerprint") !== this.fingerprint.value
				) {
					throw fingerprintMismatch();
				}

				const now = Date.now();
				this.database
					.prepare(`
						UPDATE document_versions
						SET state = 'ready', updated_at = ?
						WHERE version_id = ? AND state = 'indexed'
					`)
					.run(now, versionId);
				this.database
					.prepare(`
						UPDATE documents
						SET active_version_id = ?, updated_at = ?
						WHERE document_id = ?
					`)
					.run(versionId, now, requiredString(row, "document_id"));
				return readReadyVersion({ ...row, state: "ready" });
			});
		} catch (error) {
			throw publicError(error);
		}
	}

	async getActive(
		documentId: DocumentId,
	): Promise<ReadyDocumentVersion | undefined> {
		try {
			const row = this.activeVersionRow(documentId);
			return row === undefined ? undefined : readReadyVersion(row);
		} catch (error) {
			throw publicError(error);
		}
	}

	async listActive(): Promise<readonly DocumentSummary[]> {
		try {
			return this.database
				.prepare(`
					SELECT d.document_id, d.display_name, d.normalized_name,
						d.active_version_id, v.media_type,
						v.actual_chunk_count AS chunk_count
					FROM documents AS d
					JOIN document_versions AS v
						ON v.document_id = d.document_id
						AND v.version_id = d.active_version_id
						AND v.state = 'ready'
					ORDER BY d.normalized_name, d.document_id
				`)
				.all()
				.map(readSummary);
		} catch (error) {
			throw publicError(error);
		}
	}

	async listActiveVersionIds(): Promise<readonly VersionId[]> {
		try {
			return this.database
				.prepare(`
					SELECT d.active_version_id
					FROM documents AS d
					JOIN document_versions AS v
						ON v.document_id = d.document_id
						AND v.version_id = d.active_version_id
						AND v.state = 'ready'
					ORDER BY d.normalized_name, d.document_id
				`)
				.all()
				.map((row) => requiredString(row, "active_version_id"));
		} catch (error) {
			throw publicError(error);
		}
	}

	async findByNormalizedName(
		normalizedName: string,
	): Promise<DocumentSummary | undefined> {
		try {
			const row = this.database
				.prepare(`
					SELECT d.document_id, d.display_name, d.normalized_name,
						d.active_version_id, v.media_type,
						v.actual_chunk_count AS chunk_count
					FROM documents AS d
					JOIN document_versions AS v
						ON v.document_id = d.document_id
						AND v.version_id = d.active_version_id
						AND v.state = 'ready'
					WHERE d.normalized_name = ?
					LIMIT 1
				`)
				.get(normalizedName);
			return row === undefined ? undefined : readSummary(row);
		} catch (error) {
			throw publicError(error);
		}
	}

	async inspect(
		documentId: DocumentId,
	): Promise<DocumentInspection | undefined> {
		try {
			const row = this.database
				.prepare(`
					SELECT d.document_id, d.display_name, d.normalized_name,
						d.active_version_id, v.media_type,
						v.actual_chunk_count AS chunk_count, v.state
					FROM documents AS d
					JOIN document_versions AS v
						ON v.document_id = d.document_id
						AND v.version_id = d.active_version_id
						AND v.state = 'ready'
					WHERE d.document_id = ?
					LIMIT 1
				`)
				.get(documentId);
			return row === undefined ? undefined : readInspection(row);
		} catch (error) {
			throw publicError(error);
		}
	}

	async recover(): Promise<RecoveryReport> {
		return { resumed: [], failed: [], cleanupRequired: [] };
	}

	private transaction<Value>(operation: () => Value): Value {
		this.database.exec("BEGIN IMMEDIATE;");
		try {
			const value = operation();
			this.database.exec("COMMIT;");
			return value;
		} catch (error) {
			this.database.exec("ROLLBACK;");
			throw error;
		}
	}

	private versionRow(versionId: VersionId): SqlRow | undefined {
		return this.database
			.prepare(`
				SELECT v.version_id, v.document_id, d.normalized_name,
					d.display_name, v.content_hash, v.media_type, v.state,
					v.expected_chunk_count, v.actual_chunk_count,
					v.index_fingerprint
				FROM document_versions AS v
				JOIN documents AS d ON d.document_id = v.document_id
				WHERE v.version_id = ?
				LIMIT 1
			`)
			.get(versionId);
	}

	private activeVersionRow(documentId: DocumentId): SqlRow | undefined {
		return this.database
			.prepare(`
				SELECT v.version_id, v.document_id, d.normalized_name,
					d.display_name, v.content_hash, v.media_type, v.state,
					v.expected_chunk_count, v.actual_chunk_count,
					v.index_fingerprint
				FROM documents AS d
				JOIN document_versions AS v
					ON v.document_id = d.document_id
					AND v.version_id = d.active_version_id
					AND v.state = 'ready'
				WHERE d.document_id = ?
				LIMIT 1
			`)
			.get(documentId);
	}
}

import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { chmod, stat, symlink } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type {
	DocumentVersionState,
	IndexFingerprint,
	NewDocumentVersion,
	VersionId,
} from "../../src/domain/contracts.js";
import {
	createLayer1Fingerprint,
	createLayer2Fingerprint,
} from "../../src/config/fingerprint.js";
import { SqliteCorpusRegistry } from "../../src/storage/registry.js";
import { mnemonicIdentity, temporaryDirectory, temporaryLayout } from "../helpers.js";

const mnemonics = await mnemonicIdentity;
const openRegistries = new Set<SqliteCorpusRegistry>();

afterEach(() => {
	for (const registry of openRegistries) {
		registry.close();
	}
	openRegistries.clear();
});

async function openRegistry(
	path: string,
	fingerprint: IndexFingerprint,
): Promise<SqliteCorpusRegistry> {
	const registry = await SqliteCorpusRegistry.open(path, await mnemonicIdentity, fingerprint);
	openRegistries.add(registry);
	return registry;
}

function closeRegistry(registry: SqliteCorpusRegistry): void {
	registry.close();
	openRegistries.delete(registry);
}

function contentHash(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function versionInput(
	suffix: string,
	fingerprint: IndexFingerprint,
	overrides: Partial<NewDocumentVersion> = {},
): NewDocumentVersion {
	const hash = overrides.contentHash ?? contentHash(suffix);
	return {
		documentId: `doc_${suffix}`,
		versionId: `ver_${suffix}`,
		mnemonic: overrides.mnemonic ?? mnemonics.fromContentHash(hash),
		normalizedName: `${suffix}.md`,
		displayName: `${suffix}.md`,
		contentHash: hash,
		mediaType: "text/markdown",
		expectedChunkCount: 1,
		indexFingerprint: fingerprint.value,
		batch: { kind: "supplied", label: "Fixture" },
		...overrides,
	};
}

it("retains a recorded destination collision across another failure", async () => {
	const layout = await temporaryLayout();
	const fingerprint = createLayer2Fingerprint();
	const registry = await openRegistry(layout.registryPath, fingerprint);
	const version = await registry.createPending(versionInput("occupied", fingerprint));
	const cleanupId = await registry.failAndScheduleCleanup(version.versionId, {
		code: "ARCHIVIST_MANAGED_SOURCE_DESTINATION_OCCUPIED",
		message: "Managed source already exists.",
	});
	expect(await registry.failAndScheduleCleanup(version.versionId, {
		code: "ARCHIVIST_RECOVERY_FAILED", message: "Recovery could not complete this version.",
	})).toBe(cleanupId);
	expect(await registry.getCleanup(cleanupId)).toMatchObject({ preserveFinal: true });
});

const VERSION_STATES = [
	"pending",
	"copied",
	"chunking",
	"embedding",
	"indexed",
	"ready",
	"failed",
] as const satisfies readonly DocumentVersionState[];

const LEGAL_TRANSITIONS: Record<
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

async function advanceToIndexed(
	registry: SqliteCorpusRegistry,
	versionId: VersionId,
	actualChunkCount?: number,
): Promise<void> {
	await registry.markState(versionId, "copied");
	await registry.markState(versionId, "chunking");
	await registry.markState(versionId, "embedding");
	if (actualChunkCount === undefined) {
		await registry.markState(versionId, "indexed");
	} else {
		await registry.markState(versionId, "indexed", { actualChunkCount });
	}
}

async function captureRejection(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error("Expected the operation to reject.");
}

it("activates an indexed version and exposes it through active listing", async () => {
	const layout = await temporaryLayout();
	const registry = await openRegistry(layout.registryPath, layout.fingerprint);
	await registry.createPending({
		documentId: "doc_a",
		versionId: "ver_a",
		mnemonic: mnemonics.fromContentHash(contentHash("ver_a")),
		normalizedName: "notes.md",
		displayName: "Notes.md",
		batch: { kind: "supplied", label: "Fixture" },
		contentHash: contentHash("ver_a"),
		mediaType: "text/markdown",
		expectedChunkCount: 1,
		indexFingerprint: layout.fingerprint.value,
	});
	await registry.markState("ver_a", "copied");
	await registry.markState("ver_a", "chunking");
	await registry.markState("ver_a", "embedding");
	await registry.markState("ver_a", "indexed", { actualChunkCount: 1 });

	expect(await registry.listActive()).toEqual([]);
	await registry.activateReady("ver_a");
	expect((await registry.listActive())[0]?.activeVersionId).toBe("ver_a");
});

it.skipIf(process.platform === "win32")(
	"rejects a registry-path symlink",
	async () => {
		const layout = await temporaryLayout();
		const target = join(await temporaryDirectory(), "outside.sqlite3");
		new DatabaseSync(target).close();
		await symlink(target, layout.registryPath);

		const outcome = await SqliteCorpusRegistry.open(
			layout.registryPath,
			await mnemonicIdentity,
			layout.fingerprint,
		).then(
			(registry) => {
				registry.close();
				return undefined;
			},
			(error: unknown) => error,
		);

		expect(outcome).toEqual({
			code: "ARCHIVIST_REGISTRY_ERROR",
			message: "The corpus registry operation failed.",
		});
	},
);

it.skipIf(process.platform === "win32")(
	"creates and repairs the database and existing sidecars to mode 0600",
	async () => {
		const previousUmask = process.umask(0);
		try {
			const layout = await temporaryLayout();
			await openRegistry(layout.registryPath, layout.fingerprint);
			const paths = [
				layout.registryPath,
				`${layout.registryPath}-wal`,
				`${layout.registryPath}-shm`,
			];

			for (const path of paths) {
				expect((await stat(path)).mode & 0o777).toBe(0o600);
				await chmod(path, 0o666);
			}

			await openRegistry(layout.registryPath, layout.fingerprint);
			for (const path of paths) {
				expect((await stat(path)).mode & 0o777).toBe(0o600);
			}
		} finally {
			process.umask(previousUmask);
		}
	},
);

it("rejects schema 3 and opens and reopens schema 4", async () => {
	const rejectedLayout = await temporaryLayout();
	const oldRegistry = await openRegistry(rejectedLayout.registryPath, rejectedLayout.fingerprint);
	closeRegistry(oldRegistry);
	const oldDatabase = new DatabaseSync(rejectedLayout.registryPath);
	oldDatabase.prepare("UPDATE schema_meta SET version = 3 WHERE id = 1").run();
	oldDatabase.close();

	const rejectedOpen = await SqliteCorpusRegistry.open(
		rejectedLayout.registryPath,
		await mnemonicIdentity,
		rejectedLayout.fingerprint,
	).then(
		(opened) => { opened.close(); return undefined; },
		(error: unknown) => error,
	);
	expect(rejectedOpen).toMatchObject({ code: "ARCHIVIST_REGISTRY_SCHEMA_INCOMPATIBLE" });

	const layout = await temporaryLayout();
	const registry = await openRegistry(layout.registryPath, layout.fingerprint);
	const database = new DatabaseSync(layout.registryPath);
	expect(database.prepare("SELECT version FROM schema_meta WHERE id = 1").get()).toEqual({ version: 4 });
	database.close();
	closeRegistry(registry);

	const reopened = await SqliteCorpusRegistry.open(layout.registryPath, await mnemonicIdentity);
	openRegistries.add(reopened);
	expect(await reopened.readFingerprint()).toEqual(layout.fingerprint);
});

it("persists schema version 4, unique identities, and WAL with configured foreign keys", async () => {
	const layout = await temporaryLayout();
	await openRegistry(layout.registryPath, layout.fingerprint);
	const database = new DatabaseSync(layout.registryPath);

	try {
		expect(
			database.prepare("SELECT version FROM schema_meta WHERE id = 1").get(),
		).toEqual({ version: 4 });
		expect(
			database
				.prepare("PRAGMA index_list('document_versions')")
				.all()
				.filter((index) => index.unique === 1)
				.map((index) => database.prepare(`PRAGMA index_info('${index.name}')`).all()[0]?.name),
		).toEqual(expect.arrayContaining(["mnemonic", "content_hash"]));
		expect(
			database.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'cleanup_records'").get(),
		).toMatchObject({ sql: expect.stringContaining("'staged_source'") });
		expect(database.prepare("PRAGMA journal_mode").get()).toEqual({
			journal_mode: "wal",
		});
		expect(database.prepare("PRAGMA foreign_keys").get()).toEqual({
			foreign_keys: 1,
		});
		expect(
			database
				.prepare("PRAGMA foreign_key_list('documents')")
				.all()
				.map((row) => [row.table, row.from, row.to]),
		).toEqual([
			["document_versions", "document_id", "document_id"],
			["document_versions", "active_version_id", "version_id"],
		]);
		expect(
			database
				.prepare("PRAGMA foreign_key_list('document_versions')")
				.all()
				.map((row) => [row.table, row.from, row.to]),
		).toEqual([["documents", "document_id", "document_id"]]);
	} finally {
		database.close();
	}
});

it("enforces foreign keys on registry writes", async () => {
	const layout = await temporaryLayout();
	const registry = await openRegistry(layout.registryPath, layout.fingerprint);
	const database = new DatabaseSync(layout.registryPath);
	try {
		database.exec(`
			CREATE TRIGGER force_invalid_active_version
			AFTER INSERT ON documents
			BEGIN
				UPDATE documents
				SET active_version_id = 'missing_version'
				WHERE document_id = NEW.document_id;
			END;
		`);
	} finally {
		database.close();
	}

	const input = versionInput("foreign_key", layout.fingerprint);
	await expect(registry.createPending(input)).rejects.toMatchObject({
		code: "ARCHIVIST_REGISTRY_ERROR",
	});

	const inspection = new DatabaseSync(layout.registryPath);
	try {
		expect(
			inspection
				.prepare("SELECT document_id FROM documents WHERE document_id = ?")
				.get(input.documentId),
		).toBeUndefined();
	} finally {
		inspection.close();
	}
});

it("enforces the exact complete legal and illegal state-transition matrix", async () => {
	const layout = await temporaryLayout();
	const registry = await openRegistry(layout.registryPath, layout.fingerprint);
	const database = new DatabaseSync(layout.registryPath);
	const setState = database.prepare(
		"UPDATE document_versions SET state = ? WHERE version_id = ?",
	);
	const getState = database.prepare(
		"SELECT state FROM document_versions WHERE version_id = ?",
	);

	try {
		for (const source of VERSION_STATES) {
			for (const target of VERSION_STATES) {
				const input = versionInput(`${source}_${target}`, layout.fingerprint);
				await registry.createPending(input);
				setState.run(source, input.versionId);

				if (LEGAL_TRANSITIONS[source].includes(target)) {
					await expect(
						registry.markState(input.versionId, target),
					).resolves.toBeUndefined();
					expect(getState.get(input.versionId)).toEqual({ state: target });
				} else {
					await expect(
						registry.markState(input.versionId, target),
					).rejects.toMatchObject({
						code: "ARCHIVIST_INVALID_DOCUMENT_STATE",
					});
					expect(getState.get(input.versionId)).toEqual({ state: source });
				}
			}
		}
	} finally {
		database.close();
	}
});

it("rolls activation back when the document pointer update fails", async () => {
	const layout = await temporaryLayout();
	const registry = await openRegistry(layout.registryPath, layout.fingerprint);
	const input = versionInput("activation_rollback", layout.fingerprint);
	await registry.createPending(input);
	await advanceToIndexed(registry, input.versionId, 1);

	const database = new DatabaseSync(layout.registryPath);
	try {
		database.exec(`
			CREATE TRIGGER abort_document_activation
			BEFORE UPDATE OF active_version_id ON documents
			WHEN NEW.document_id = 'doc_activation_rollback'
			BEGIN
				SELECT RAISE(ABORT, 'forced document pointer failure');
			END;
		`);
	} finally {
		database.close();
	}

	await expect(registry.activateReady(input.versionId)).rejects.toMatchObject({
		code: "ARCHIVIST_REGISTRY_ERROR",
	});

	const inspection = new DatabaseSync(layout.registryPath);
	try {
		expect(
			inspection
				.prepare("SELECT state FROM document_versions WHERE version_id = ?")
				.get(input.versionId),
		).toEqual({ state: "indexed" });
		expect(
			inspection
				.prepare(
					"SELECT active_version_id FROM documents WHERE document_id = ?",
				)
				.get(input.documentId),
		).toEqual({ active_version_id: null });
	} finally {
		inspection.close();
	}
});

it("sets a non-negative integer chunk count only while chunking", async () => {
	const layout = await temporaryLayout();
	const registry = await openRegistry(layout.registryPath, layout.fingerprint);
	const input = versionInput("count", layout.fingerprint, {
		expectedChunkCount: 4,
	});
	await registry.createPending(input);

	await expect(
		registry.setExpectedChunkCount(input.versionId, 1),
	).rejects.toMatchObject({ code: "ARCHIVIST_INVALID_DOCUMENT_STATE" });
	await registry.markState(input.versionId, "copied");
	await registry.markState(input.versionId, "chunking");
	await expect(
		registry.setExpectedChunkCount(input.versionId, -1),
	).rejects.toMatchObject({ code: "ARCHIVIST_INVALID_CHUNK_COUNT" });
	await expect(
		registry.setExpectedChunkCount(input.versionId, 1.5),
	).rejects.toMatchObject({ code: "ARCHIVIST_INVALID_CHUNK_COUNT" });
	await registry.setExpectedChunkCount(input.versionId, 1);
	await registry.markState(input.versionId, "embedding");
	await registry.markState(input.versionId, "indexed", { actualChunkCount: 1 });

	expect((await registry.activateReady(input.versionId)).ready.actualChunkCount).toBe(
		1,
	);
});

it.each([
	["missing actual count", 1, undefined],
	["zero chunks", 0, 0],
	["unequal counts", 2, 1],
] as const)("rejects activation with %s", async (_name, expected, actual) => {
	const layout = await temporaryLayout();
	const registry = await openRegistry(layout.registryPath, layout.fingerprint);
	const input = versionInput(
		`activation_${expected}_${String(actual)}`,
		layout.fingerprint,
		{
			expectedChunkCount: expected,
		},
	);
	await registry.createPending(input);
	await advanceToIndexed(registry, input.versionId, actual);

	await expect(registry.activateReady(input.versionId)).rejects.toMatchObject({
		code: "ARCHIVIST_INVALID_DOCUMENT_STATE",
	});
	expect(await registry.listActive()).toEqual([]);
});

it("rejects activation with a mismatched version fingerprint without exposing it", async () => {
	const layout = await temporaryLayout();
	const registry = await openRegistry(layout.registryPath, layout.fingerprint);
	const privateFingerprint = "private-version-fingerprint";
	const input = versionInput("fingerprint", layout.fingerprint, {
		indexFingerprint: privateFingerprint,
	});
	await registry.createPending(input);
	await advanceToIndexed(registry, input.versionId, 1);

	const error = await captureRejection(registry.activateReady(input.versionId));
	expect(error).toMatchObject({ code: "ARCHIVIST_FINGERPRINT_MISMATCH" });
	expect(JSON.stringify(error)).not.toContain(privateFingerprint);
	expect(JSON.stringify(error)).not.toContain(layout.registryPath);
	expect(await registry.listActive()).toEqual([]);
});

it("returns records only through ready active joins", async () => {
	const layout = await temporaryLayout();
	const registry = await openRegistry(layout.registryPath, layout.fingerprint);
	const inactive = versionInput("inactive", layout.fingerprint);
	await registry.createPending(inactive);
	await advanceToIndexed(registry, inactive.versionId, 1);
	await registry.markState(inactive.versionId, "ready");

	const active = await registry.createPending(versionInput("active", layout.fingerprint, {
		displayName: "Active.md",
		contentHash: contentHash("active-private-hash"),
		batch: { kind: "supplied", label: "Notes\0😀 end" },
	}));
	await advanceToIndexed(registry, active.versionId, 1);
	await registry.activateReady(active.versionId);

	const summary = {
		documentId: "doc_active",
		mnemonic: mnemonics.fromContentHash(contentHash("active-private-hash")),
		displayName: "Active.md",
		normalizedName: "active.md",
		activeVersionId: "ver_active",
		batchLabel: "Notes\0😀 end",
		mediaType: "text/markdown",
		chunkCount: 1,
	} as const;
	expect(await registry.getActive(inactive.documentId)).toBeUndefined();
	expect(await registry.getActive(active.documentId)).toEqual({
		...active,
		state: "ready",
		actualChunkCount: 1,
		batchLabel: "Notes\0😀 end",
	});
	expect(await registry.listActive()).toEqual([summary]);
	expect(await registry.getActiveByVersionIds([active.versionId])).toEqual([summary]);
	expect(await registry.listActiveVersionIds()).toEqual(["ver_active"]);
	expect(await registry.getActive(inactive.documentId)).toBeUndefined();
	expect(await registry.inspect(inactive.documentId)).toBeUndefined();
	expect(await registry.inspect(active.documentId)).toEqual({
		...summary,
		state: "ready",
	});
	expect(
		Object.hasOwn((await registry.listActive())[0] ?? {}, "contentHash"),
	).toBe(false);
});

it("preserves the sanitized open error when failed-open close throws", async () => {
	const layout = await temporaryLayout();
	const malformed = new DatabaseSync(layout.registryPath);
	malformed.exec("CREATE TABLE schema_meta (wrong_column INTEGER) STRICT;");
	malformed.close();

	const closeDatabase = DatabaseSync.prototype.close;
	const close = vi
		.spyOn(DatabaseSync.prototype, "close")
		.mockImplementationOnce(function (this: DatabaseSync) {
			closeDatabase.call(this);
			throw new Error("private failed-open close error");
		});
	try {
		const error = await captureRejection(
			SqliteCorpusRegistry.open(layout.registryPath, await mnemonicIdentity, layout.fingerprint),
		);

		expect(error).toEqual({
			code: "ARCHIVIST_REGISTRY_ERROR",
			message: "The corpus registry operation failed.",
		});
		expect(JSON.stringify(error)).not.toContain(
			"private failed-open close error",
		);
		expect(close).toHaveBeenCalledTimes(1);
	} finally {
		close.mockRestore();
	}
});

it("opens an existing valid registry with a different initial fingerprint", async () => {
	const layout = await temporaryLayout();
	const registry = await openRegistry(layout.registryPath, layout.fingerprint);
	closeRegistry(registry);

	const reopened = await openRegistry(
		layout.registryPath,
		createLayer2Fingerprint(),
	);
	expect(await reopened.readFingerprint()).toEqual(layout.fingerprint);
});

it("round-trips the exact Docling fingerprint while preserving Layer 1 reading", async () => {
	const legacyLayout = await temporaryLayout();
	const legacy = await openRegistry(
		legacyLayout.registryPath,
		createLayer1Fingerprint(),
	);
	const doclingLayout = await temporaryLayout();
	const doclingFingerprint = createLayer2Fingerprint();
	const docling = await openRegistry(doclingLayout.registryPath, doclingFingerprint);

	for (const [registry, path, fingerprint] of [
		[legacy, legacyLayout.registryPath, createLayer1Fingerprint()],
		[docling, doclingLayout.registryPath, doclingFingerprint],
	] as const) {
		expect(await registry.readFingerprint()).toEqual(fingerprint);
		const database = new DatabaseSync(path);
		try {
			expect(
				JSON.parse((database.prepare("SELECT fingerprint_json FROM profile_fingerprint WHERE id = 1").get() as { fingerprint_json: string }).fingerprint_json),
			).toEqual(fingerprint);
		} finally {
			database.close();
		}
	}
});

const invalidPersistedDoclingFingerprints: readonly [string, Record<string, unknown>][] = [
	["a missing Docling field", (() => {
		const { doclingVersion: _doclingVersion, ...fingerprint } = createLayer2Fingerprint();
		return fingerprint;
	})()],
	["an extra field", { ...createLayer2Fingerprint(), untrusted: true }],
	["a changed Docling field", { ...createLayer2Fingerprint(), doclingVersion: "2.118.2" }],
	["the former Layer 2 JSON", {
		value: "eb6de14a4cf1d3f515624edfff69a49fff4574b2737b3a091d8670c11972397f",
		provider: "openai",
		model: "text-embedding-3-small",
		dimensions: 1536,
		normalization: "l2-v1",
		metric: "cosine",
		embeddingImplementation: "openai-v1",
		chunkingVersion: ["markdown", "atomic", "v2"].join("-"),
		targetChunkCharacters: 1800,
		overlapCharacters: 0,
		schemaVersion: 2,
	}],
];

it.each(invalidPersistedDoclingFingerprints)(
	"rejects persisted Layer 2 JSON with %s",
	async (_name, fingerprint) => {
		const layout = await temporaryLayout();
		const registry = await openRegistry(layout.registryPath, createLayer2Fingerprint());
		const database = new DatabaseSync(layout.registryPath);
		try {
			database.prepare("UPDATE profile_fingerprint SET fingerprint_json = ? WHERE id = 1")
				.run(JSON.stringify(fingerprint));
		} finally {
			database.close();
		}

		await expect(registry.readFingerprint()).rejects.toEqual({
			code: "ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN",
			message: "The corpus fingerprint could not be verified.",
		});
	},
);

it("rolls back createPending and sanitizes SQLite errors", async () => {
	const layout = await temporaryLayout();
	const registry = await openRegistry(layout.registryPath, layout.fingerprint);
	const original = versionInput("transaction", layout.fingerprint, {
		displayName: "Original.md",
		contentHash: contentHash("original-private-hash"),
	});
	await registry.createPending(original);
	await advanceToIndexed(registry, original.versionId, 1);
	await registry.activateReady(original.versionId);

	const privateHash = contentHash("rejected-private-hash");
	const error = await captureRejection(
		registry.createPending({
			...original,
			expectedActiveVersionId: original.versionId,
			displayName: "Uncommitted.md",
			mnemonic: mnemonics.fromContentHash(privateHash),
			contentHash: privateHash,
		}),
	);
	expect(error).toEqual({
		code: "ARCHIVIST_REGISTRY_ERROR",
		message: "The corpus registry operation failed.",
	});
	expect(JSON.stringify(error)).not.toContain(privateHash);
	expect(JSON.stringify(error)).not.toContain(layout.registryPath);
	expect((await registry.listActive())[0]?.displayName).toBe("Original.md");
});

it("discards only a failed never-active version and then its empty inactive document", async () => {
	const layout = await temporaryLayout();
	const registry = await openRegistry(layout.registryPath, layout.fingerprint);
	const failed = versionInput("discarded", layout.fingerprint);
	await registry.createPending(failed);
	await registry.markState(failed.versionId, "failed", {
		stableErrorCode: "ARCHIVIST_IMPORT_FAILED",
	});

	await registry.discardFailedNeverActiveVersion(failed.versionId);

	expect(await registry.getActive(failed.documentId)).toBeUndefined();
	await expect(
		registry.createPending({
			...failed,
			documentId: "doc_discarded_retry",
			versionId: "ver_discarded_retry",
			mnemonic: "mnemonic_ver_discarded_retry",
		}),
	).resolves.toMatchObject({ state: "pending" });
});

it("rejects ready, active, and wrong-state versions without deleting another version or document", async () => {
	const layout = await temporaryLayout();
	const registry = await openRegistry(layout.registryPath, layout.fingerprint);
	const pending = versionInput("pending_keep", layout.fingerprint);
	const ready = versionInput("ready_keep", layout.fingerprint);
	const active = versionInput("active_keep", layout.fingerprint);
	const failed = versionInput("failed_keep", layout.fingerprint);
	await registry.createPending(pending);
	await registry.createPending(failed);
	await registry.markState(failed.versionId, "failed");
	await registry.createPending(ready);
	await registry.createPending(active);
	await advanceToIndexed(registry, active.versionId, 1);
	await registry.activateReady(active.versionId);
	const readyDatabase = new DatabaseSync(layout.registryPath);
	try {
		readyDatabase
			.prepare(
				"UPDATE document_versions SET state = 'ready', actual_chunk_count = 1 WHERE version_id = ?",
			)
			.run(ready.versionId);
	} finally {
		readyDatabase.close();
	}

	for (const versionId of [pending.versionId, ready.versionId, active.versionId]) {
		await expect(
			registry.discardFailedNeverActiveVersion(versionId),
		).rejects.toMatchObject({ code: "ARCHIVIST_INVALID_DOCUMENT_STATE" });
	}
	await registry.discardFailedNeverActiveVersion(failed.versionId);

	const database = new DatabaseSync(layout.registryPath);
	try {
		expect(
			database
				.prepare("SELECT version_id FROM document_versions WHERE version_id = ?")
				.get(pending.versionId),
		).toEqual({ version_id: pending.versionId });
		expect(
			database
				.prepare("SELECT version_id FROM document_versions WHERE version_id = ?")
				.get(ready.versionId),
		).toEqual({ version_id: ready.versionId });
		expect(
			database
				.prepare("SELECT version_id FROM document_versions WHERE version_id = ?")
				.get(active.versionId),
		).toEqual({ version_id: active.versionId });
		expect(
			database
				.prepare("SELECT document_id FROM documents WHERE document_id = ?")
				.get(pending.documentId),
		).toEqual({ document_id: pending.documentId });
	} finally {
		database.close();
	}
	expect((await registry.getActive(active.documentId))?.versionId).toBe(
		active.versionId,
	);
});

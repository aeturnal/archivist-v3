import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import {
	createLayer1Fingerprint,
	createLayer2Fingerprint,
} from "../../src/config/fingerprint.js";
import { SqliteCorpusRegistry } from "../../src/storage/registry.js";
import {
	createSchema1RegistryFixture,
	makeRegistryFixture,
	seedIndexedVersion,
	seedReadyVersion,
	stable,
} from "../helpers.js";
import { temporaryLayout } from "../helpers.js";

const registries = new Set<SqliteCorpusRegistry>();

async function createSchema1IncompleteRegistry(
	path: string,
	documentId: string,
	versionId: string,
	indexFingerprint: string = createLayer1Fingerprint().value,
): Promise<void> {
	await createSchema1RegistryFixture(path, createLayer1Fingerprint());
	const database = new DatabaseSync(path, { enableForeignKeyConstraints: true });
	try {
		database.prepare(`INSERT INTO documents (
			document_id, normalized_name, display_name, active_version_id, created_at, updated_at
		) VALUES (?, ?, ?, NULL, 1, 1)`).run(documentId, `${documentId}.md`, `${documentId}.md`);
		database.prepare(`INSERT INTO document_versions (
			version_id, document_id, content_hash, media_type, state, expected_chunk_count,
			actual_chunk_count, index_fingerprint, stable_error_code, created_at, updated_at
		) VALUES (?, ?, 'hash', 'text/markdown', 'copied', 0, NULL, ?, NULL, 1, 1)`)
			.run(versionId, documentId, indexFingerprint);
	} finally {
		database.close();
	}
}

afterEach(() => {
	for (const registry of registries) registry.close();
	registries.clear();
});

it("migrates a valid schema-1 registry without changing its v1 fingerprint", async () => {
	const layout = await temporaryLayout();
	await createSchema1RegistryFixture(layout.registryPath, createLayer1Fingerprint());
	const registry = await SqliteCorpusRegistry.open(
		layout.registryPath,
		createLayer2Fingerprint(),
	);
	registries.add(registry);

	await expect(registry.readFingerprint()).resolves.toEqual(
		createLayer1Fingerprint(),
	);
	registry.close();
	registries.delete(registry);
	const database = new DatabaseSync(layout.registryPath);
	try {
		expect(
			database.prepare("SELECT version FROM schema_meta WHERE id = 1").get(),
		).toEqual({ version: 2 });
	} finally {
		database.close();
	}
});

it("opens a schema-2 registry containing expected payload digests", async () => {
	const layout = await temporaryLayout();
	const registry = await SqliteCorpusRegistry.open(
		layout.registryPath,
		createLayer2Fingerprint(),
	);
	registry.close();
	const database = new DatabaseSync(layout.registryPath);
	try {
		database.prepare("UPDATE schema_meta SET version = 2 WHERE id = 1").run();
	} finally {
		database.close();
	}

	const reopened = await SqliteCorpusRegistry.open(
		layout.registryPath,
		createLayer2Fingerprint(),
	);
	registries.add(reopened);
	await expect(reopened.readFingerprint()).resolves.toEqual(
		createLayer2Fingerprint(),
	);
});

it("propagates an expected identity query failure instead of treating it as malformed data", async () => {
	const app = await makeRegistryFixture(createLayer2Fingerprint());
	registries.add(app.registry);
	const version = await seedIndexedVersion(app, {
		documentId: "doc_expected_query_failure",
		versionId: "ver_expected_query_failure",
	});
	const database = new DatabaseSync(app.layout.registryPath);
	try {
		database.exec("DROP TABLE expected_chunk_identities;");
	} finally {
		database.close();
	}

	await expect(app.registry.listIncomplete(1)).rejects.toEqual({
		code: "ARCHIVIST_REGISTRY_ERROR",
		message: "The corpus registry operation failed.",
	});
	const inspection = new DatabaseSync(app.layout.registryPath);
	try {
		expect(inspection.prepare("SELECT state FROM document_versions WHERE version_id = ?")
			.get(version.versionId)).toEqual({ state: "indexed" });
	} finally {
		inspection.close();
	}
});

it("consumes never-active v1 incomplete versions into exact cleanup IDs when starting a v2 rebuild", async () => {
	const layout = await temporaryLayout();
	await createSchema1IncompleteRegistry(
		layout.registryPath,
		"doc_legacy_incomplete",
		"ver_legacy_incomplete",
	);
	const registry = await SqliteCorpusRegistry.open(
		layout.registryPath,
		createLayer2Fingerprint(),
	);
	registries.add(registry);

	const started = await registry.beginRebuild(createLayer2Fingerprint());

	expect(started).toMatchObject({
		state: "running",
		targetFingerprint: createLayer2Fingerprint(),
		legacyIncompleteCount: 1,
	});
	expect(started.cleanupIds).toHaveLength(1);
	expect(await registry.getCleanup(started.cleanupIds[0]!)).toEqual({
		cleanupId: started.cleanupIds[0],
		kind: "failed_version",
		documentId: "doc_legacy_incomplete",
		versionId: "ver_legacy_incomplete",
		step: "pending",
	});
	expect(await registry.listIncomplete(1)).toEqual([]);
	expect(await registry.readRebuildOperation()).toMatchObject({
		operationId: started.operationId,
		state: "running",
		targetFingerprint: createLayer2Fingerprint(),
	});
});

it("consumes a never-active v1 replacement while preserving another active version", async () => {
	const layout = await temporaryLayout();
	await createSchema1IncompleteRegistry(
		layout.registryPath,
		"doc_legacy_replacement",
		"ver_legacy_replacement",
	);
	const database = new DatabaseSync(layout.registryPath);
	try {
		database.prepare(`INSERT INTO document_versions (
			version_id, document_id, content_hash, media_type, state, expected_chunk_count,
			actual_chunk_count, index_fingerprint, stable_error_code, created_at, updated_at
		) VALUES ('ver_legacy_active', 'doc_legacy_replacement', 'hash-active', 'text/markdown',
			'ready', 1, 1, ?, NULL, 2, 2)`)
			.run(createLayer1Fingerprint().value);
		database.prepare("UPDATE documents SET active_version_id = 'ver_legacy_active' WHERE document_id = 'doc_legacy_replacement'").run();
	} finally {
		database.close();
	}
	const registry = await SqliteCorpusRegistry.open(
		layout.registryPath,
		createLayer2Fingerprint(),
	);
	registries.add(registry);

	const started = await registry.beginRebuild(createLayer2Fingerprint());

	expect(started.legacyIncompleteCount).toBe(1);
	expect(await registry.getActive("doc_legacy_replacement")).toMatchObject({
		versionId: "ver_legacy_active",
	});
	expect(await registry.getCleanup(started.cleanupIds[0]!)).toMatchObject({
		versionId: "ver_legacy_replacement",
	});
});

it("rejects a v1 incomplete version referenced by an active pointer without mutation", async () => {
	const layout = await temporaryLayout();
	await createSchema1IncompleteRegistry(
		layout.registryPath,
		"doc_legacy_active",
		"ver_legacy_active",
	);
	const database = new DatabaseSync(layout.registryPath);
	try {
		database.prepare("UPDATE documents SET active_version_id = ? WHERE document_id = ?")
			.run("ver_legacy_active", "doc_legacy_active");
	} finally {
		database.close();
	}
	const registry = await SqliteCorpusRegistry.open(
		layout.registryPath,
		createLayer2Fingerprint(),
	);
	registries.add(registry);

	await expect(registry.rebuildPreview()).rejects.toEqual({
		code: "ARCHIVIST_REGISTRY_ERROR",
		message: "The corpus registry operation failed.",
	});
	expect(await registry.listIncomplete(1)).toMatchObject([{
		versionId: "ver_legacy_active",
		state: "copied",
	}]);
	expect(await registry.listPendingCleanup(1)).toEqual([]);
	expect(await registry.readRebuildOperation()).toBeUndefined();

	await expect(registry.beginRebuild(createLayer2Fingerprint())).rejects.toEqual({
		code: "ARCHIVIST_REGISTRY_ERROR",
		message: "The corpus registry operation failed.",
	});
	expect(await registry.listIncomplete(1)).toMatchObject([{
		versionId: "ver_legacy_active",
		state: "copied",
	}]);
	expect(await registry.listPendingCleanup(1)).toEqual([]);
	expect(await registry.readRebuildOperation()).toBeUndefined();
});

it("rejects malformed v1 incomplete version metadata without mutation", async () => {
	const layout = await temporaryLayout();
	await createSchema1IncompleteRegistry(
		layout.registryPath,
		"doc_legacy_malformed",
		"ver_legacy_malformed",
		"not-the-v1-fingerprint",
	);
	const registry = await SqliteCorpusRegistry.open(
		layout.registryPath,
		createLayer2Fingerprint(),
	);
	registries.add(registry);

	await expect(registry.rebuildPreview()).rejects.toEqual({
		code: "ARCHIVIST_REGISTRY_ERROR",
		message: "The corpus registry operation failed.",
	});
	expect(await registry.listIncomplete(1)).toMatchObject([{
		versionId: "ver_legacy_malformed",
		state: "copied",
	}]);
	expect(await registry.listPendingCleanup(1)).toEqual([]);
	expect(await registry.readRebuildOperation()).toBeUndefined();

	await expect(registry.beginRebuild(createLayer2Fingerprint())).rejects.toEqual({
		code: "ARCHIVIST_REGISTRY_ERROR",
		message: "The corpus registry operation failed.",
	});
	expect(await registry.listIncomplete(1)).toMatchObject([{
		versionId: "ver_legacy_malformed",
		state: "copied",
	}]);
	expect(await registry.listPendingCleanup(1)).toEqual([]);
	expect(await registry.readRebuildOperation()).toBeUndefined();
});

it("retains the v2 rejection for every incomplete version without mutation", async () => {
	const app = await makeRegistryFixture(createLayer2Fingerprint());
	registries.add(app.registry);
	await app.registry.createPending({
		documentId: "doc_current_incomplete",
		versionId: "ver_current_incomplete",
		normalizedName: "current-incomplete.md",
		displayName: "current-incomplete.md",
		contentHash: "hash_current_incomplete",
		mediaType: "text/markdown",
		expectedChunkCount: 0,
		indexFingerprint: app.fingerprint.value,
	});

	await expect(app.registry.beginRebuild(createLayer2Fingerprint())).rejects.toEqual({
		code: "ARCHIVIST_REGISTRY_ERROR",
		message: "The corpus registry operation failed.",
	});
	expect(await app.registry.listIncomplete(1)).toMatchObject([{
		versionId: "ver_current_incomplete",
		state: "pending",
	}]);
	expect(await app.registry.listPendingCleanup(1)).toEqual([]);
	expect(await app.registry.readRebuildOperation()).toBeUndefined();
});

it("rejects an existing cleanup before starting a rebuild", async () => {
	const layout = await temporaryLayout();
	await createSchema1IncompleteRegistry(
		layout.registryPath,
		"doc_existing_cleanup",
		"ver_existing_cleanup",
	);
	const registry = await SqliteCorpusRegistry.open(
		layout.registryPath,
		createLayer2Fingerprint(),
	);
	registries.add(registry);
	const cleanupId = await registry.failAndScheduleCleanup(
		"ver_existing_cleanup",
		stable("ARCHIVIST_REBUILD_REQUIRED"),
	);

	await expect(registry.beginRebuild(createLayer2Fingerprint())).rejects.toEqual({
		code: "ARCHIVIST_REGISTRY_ERROR",
		message: "The corpus registry operation failed.",
	});
	expect(await registry.getCleanup(cleanupId)).toMatchObject({
		kind: "failed_version",
		versionId: "ver_existing_cleanup",
		step: "pending",
	});
	expect(await registry.readRebuildOperation()).toBeUndefined();
});

it("rolls legacy consumption back when cleanup insertion fails", async () => {
	const layout = await temporaryLayout();
	await createSchema1IncompleteRegistry(
		layout.registryPath,
		"doc_legacy_rollback",
		"ver_legacy_rollback",
	);
	const registry = await SqliteCorpusRegistry.open(
		layout.registryPath,
		createLayer2Fingerprint(),
	);
	registries.add(registry);
	const database = new DatabaseSync(layout.registryPath);
	try {
		database.exec(`
			CREATE TRIGGER abort_legacy_cleanup
			BEFORE INSERT ON cleanup_records
			BEGIN SELECT RAISE(ABORT, 'forced cleanup failure'); END;
		`);
	} finally {
		database.close();
	}

	await expect(registry.beginRebuild(createLayer2Fingerprint())).rejects.toEqual({
		code: "ARCHIVIST_REGISTRY_ERROR",
		message: "The corpus registry operation failed.",
	});
	expect(await registry.listIncomplete(1)).toMatchObject([{
		versionId: "ver_legacy_rollback",
		state: "copied",
	}]);
	expect(await registry.listPendingCleanup(1)).toEqual([]);
	expect(await registry.readRebuildOperation()).toBeUndefined();
});

it("rejects an eighth lifecycle state in SQLite and through the registry", async () => {
	const app = await makeRegistryFixture(createLayer2Fingerprint());
	registries.add(app.registry);
	const version = await seedIndexedVersion(app, {
		documentId: "doc_states",
		versionId: "ver_states",
	});
	const database = new DatabaseSync(app.layout.registryPath);
	try {
		expect(() =>
			database
				.prepare("UPDATE document_versions SET state = 'eighth' WHERE version_id = ?")
				.run(version.versionId),
		).toThrow();
	} finally {
		database.close();
	}
	await expect(
		app.registry.markState(version.versionId, "eighth" as never),
	).rejects.toMatchObject({ code: "ARCHIVIST_INVALID_DOCUMENT_STATE" });
});

it("records only nonempty unique expected identities before verification", async () => {
	const app = await makeRegistryFixture(createLayer2Fingerprint());
	registries.add(app.registry);
	const version = await app.registry.createPending({
		documentId: "doc_expected",
		versionId: "ver_expected",
		normalizedName: "expected.md",
		displayName: "Expected.md",
		contentHash: "hash_expected",
		mediaType: "text/markdown",
		expectedChunkCount: 0,
		indexFingerprint: app.fingerprint.value,
	});
	await app.registry.markState(version.versionId, "copied");
	await app.registry.markState(version.versionId, "chunking");

	await expect(app.registry.recordExpectedChunks(version.versionId, [])).rejects.toMatchObject({
		code: "ARCHIVIST_INVALID_DOCUMENT_STATE",
	});
	await expect(
		app.registry.recordExpectedChunks(version.versionId, [
			{ chunkId: "chunk_a", rowId: "row_a", payloadDigest: "0".repeat(64) },
			{ chunkId: "chunk_a", rowId: "row_b", payloadDigest: "0".repeat(64) },
		]),
	).rejects.toMatchObject({ code: "ARCHIVIST_INVALID_DOCUMENT_STATE" });
	await expect(app.registry.recordExpectedChunks(version.versionId, [{
		chunkId: "chunk_a",
		rowId: "row_a",
		payloadDigest: "A".repeat(64),
	}])).rejects.toMatchObject({ code: "ARCHIVIST_INVALID_DOCUMENT_STATE" });
	await app.registry.recordExpectedChunks(version.versionId, [
		{ chunkId: "chunk_a", rowId: "row_a", payloadDigest: "0".repeat(64) },
	]);
	await app.registry.markState(version.versionId, "embedding");
	await app.registry.markState(version.versionId, "indexed");
	await expect(app.registry.recordVerification(version.versionId, 2)).rejects.toMatchObject({
		code: "ARCHIVIST_INVALID_DOCUMENT_STATE",
	});
	await app.registry.recordVerification(version.versionId, 1);
	expect(await app.registry.expectedChunks(version.versionId)).toEqual([
		{ chunkId: "chunk_a", rowId: "row_a", payloadDigest: "0".repeat(64) },
	]);
});

it("switches the active pointer and records superseded cleanup in one transaction", async () => {
	const app = await makeRegistryFixture(createLayer2Fingerprint());
	registries.add(app.registry);
	const oldVersion = await seedReadyVersion(app, {
		documentId: "doc_a",
		versionId: "ver_old",
	});
	const next = await seedIndexedVersion(app, {
		documentId: oldVersion.documentId,
		versionId: "ver_new",
		expectedActiveVersionId: oldVersion.versionId,
	});
	await app.registry.recordVerification(next.versionId, 1);

	const activated = await app.registry.activateReady(next.versionId);
	expect((await app.registry.getActive(oldVersion.documentId))?.versionId).toBe(
		next.versionId,
	);
	expect(await app.registry.getCleanup(activated.cleanupId!)).toMatchObject({
		kind: "superseded_version",
		versionId: oldVersion.versionId,
		step: "pending",
	});
});

it("rolls back the pointer when superseded cleanup insertion fails", async () => {
	const app = await makeRegistryFixture(createLayer2Fingerprint());
	registries.add(app.registry);
	const oldVersion = await seedReadyVersion(app, {
		documentId: "doc_activation_rollback",
		versionId: "ver_old_rollback",
	});
	const next = await seedIndexedVersion(app, {
		documentId: oldVersion.documentId,
		versionId: "ver_new_rollback",
		expectedActiveVersionId: oldVersion.versionId,
	});
	await app.registry.recordVerification(next.versionId, 1);
	const database = new DatabaseSync(app.layout.registryPath);
	try {
		database.exec(`
			CREATE TRIGGER abort_superseded_cleanup
			BEFORE INSERT ON cleanup_records
			BEGIN SELECT RAISE(ABORT, 'forced cleanup failure'); END;
		`);
	} finally {
		database.close();
	}

	await expect(app.registry.activateReady(next.versionId)).rejects.toMatchObject({
		code: "ARCHIVIST_REGISTRY_ERROR",
	});
	expect((await app.registry.getActive(oldVersion.documentId))?.versionId).toBe(
		oldVersion.versionId,
	);
});

it("requires an exact ready active version for a replacement and no document for a first import", async () => {
	const app = await makeRegistryFixture(createLayer2Fingerprint());
	registries.add(app.registry);
	const active = await seedReadyVersion(app, {
		documentId: "doc_replacement_precondition",
		versionId: "ver_replacement_precondition_active",
	});

	await expect(app.registry.createPending({
		documentId: active.documentId,
		versionId: "ver_replacement_precondition_wrong",
		normalizedName: "replacement-precondition.md",
		displayName: "replacement-precondition.md",
		contentHash: "hash_replacement_precondition_wrong",
		mediaType: "text/markdown",
		expectedChunkCount: 0,
		indexFingerprint: app.fingerprint.value,
		expectedActiveVersionId: "ver_replacement_precondition_other",
	})).rejects.toMatchObject({ code: "ARCHIVIST_REGISTRY_ERROR" });
	await expect(app.registry.createPending({
		documentId: active.documentId,
		versionId: "ver_replacement_precondition_exact",
		normalizedName: "replacement-precondition.md",
		displayName: "replacement-precondition.md",
		contentHash: "hash_replacement_precondition_exact",
		mediaType: "text/markdown",
		expectedChunkCount: 0,
		indexFingerprint: app.fingerprint.value,
		expectedActiveVersionId: active.versionId,
	})).resolves.toMatchObject({ state: "pending" });
	await expect(app.registry.createPending({
		documentId: "doc_first_import_precondition",
		versionId: "ver_first_import_precondition",
		normalizedName: "first-import-precondition.md",
		displayName: "first-import-precondition.md",
		contentHash: "hash_first_import_precondition",
		mediaType: "text/markdown",
		expectedChunkCount: 0,
		indexFingerprint: app.fingerprint.value,
		expectedActiveVersionId: active.versionId,
	})).rejects.toMatchObject({ code: "ARCHIVIST_REGISTRY_ERROR" });
});

it("inactivates all confirmed removal targets before external cleanup", async () => {
	const app = await makeRegistryFixture(createLayer2Fingerprint());
	registries.add(app.registry);
	const one = await seedReadyVersion(app, {
		documentId: "doc_one",
		versionId: "ver_one",
	});
	const two = await seedReadyVersion(app, {
		documentId: "doc_two",
		versionId: "ver_two",
	});

	const result = await app.registry.deactivateDocuments([
		one.documentId,
		two.documentId,
	]);
	expect(await app.registry.listActive()).toEqual([]);
	expect(result.cleanupIds).toHaveLength(2);
});

it("rejects removal after a pending replacement without deactivating the document", async () => {
	const app = await makeRegistryFixture(createLayer2Fingerprint());
	registries.add(app.registry);
	const active = await seedReadyVersion(app, {
		documentId: "doc_race_pending_first",
		versionId: "ver_race_pending_first_active",
	});
	await app.registry.createPending({
		documentId: active.documentId,
		versionId: "ver_race_pending_first_replacement",
		normalizedName: "race-pending-first.md",
		displayName: "race-pending-first.md",
		contentHash: "hash_race_pending_first_replacement",
		mediaType: "text/markdown",
		expectedChunkCount: 0,
		indexFingerprint: app.fingerprint.value,
		expectedActiveVersionId: active.versionId,
	});

	await expect(app.registry.deactivateDocuments([active.documentId])).rejects.toEqual({
		code: "ARCHIVIST_REGISTRY_ERROR",
		message: "The corpus registry operation failed.",
	});
	expect((await app.registry.getActive(active.documentId))?.versionId).toBe(active.versionId);
});

it("rejects a replacement after removal commits so the document cannot reactivate", async () => {
	const app = await makeRegistryFixture(createLayer2Fingerprint());
	registries.add(app.registry);
	const active = await seedReadyVersion(app, {
		documentId: "doc_race_removal_first",
		versionId: "ver_race_removal_first_active",
	});
	await app.registry.deactivateDocuments([active.documentId]);

	await expect(app.registry.createPending({
		documentId: active.documentId,
		versionId: "ver_race_removal_first_replacement",
		normalizedName: "race-removal-first.md",
		displayName: "race-removal-first.md",
		contentHash: "hash_race_removal_first_replacement",
		mediaType: "text/markdown",
		expectedChunkCount: 0,
		indexFingerprint: app.fingerprint.value,
	})).rejects.toEqual({
		code: "ARCHIVIST_REGISTRY_ERROR",
		message: "The corpus registry operation failed.",
	});
	expect(await app.registry.getActive(active.documentId)).toBeUndefined();
});

it("rejects duplicate and unknown removal targets without mutation", async () => {
	const app = await makeRegistryFixture(createLayer2Fingerprint());
	registries.add(app.registry);
	const ready = await seedReadyVersion(app, {
		documentId: "doc_keep",
		versionId: "ver_keep",
	});

	await expect(
		app.registry.deactivateDocuments([ready.documentId, ready.documentId]),
	).rejects.toMatchObject({ code: "ARCHIVIST_REGISTRY_ERROR" });
	await expect(app.registry.deactivateDocuments(["doc_missing"])).rejects.toMatchObject({
		code: "ARCHIVIST_REGISTRY_ERROR",
	});
	expect((await app.registry.getActive(ready.documentId))?.versionId).toBe(
		ready.versionId,
	);
});

it("rolls all confirmed removals back when one pointer update fails", async () => {
	const app = await makeRegistryFixture(createLayer2Fingerprint());
	registries.add(app.registry);
	const one = await seedReadyVersion(app, {
		documentId: "doc_remove_one",
		versionId: "ver_remove_one",
	});
	const two = await seedReadyVersion(app, {
		documentId: "doc_remove_two",
		versionId: "ver_remove_two",
	});
	const database = new DatabaseSync(app.layout.registryPath);
	try {
		database.exec(`
			CREATE TRIGGER abort_second_removal
			BEFORE UPDATE OF active_version_id ON documents
			WHEN NEW.document_id = 'doc_remove_two'
			BEGIN SELECT RAISE(ABORT, 'forced pointer failure'); END;
		`);
	} finally {
		database.close();
	}

	await expect(
		app.registry.deactivateDocuments([one.documentId, two.documentId]),
	).rejects.toMatchObject({ code: "ARCHIVIST_REGISTRY_ERROR" });
	expect((await app.registry.getActive(one.documentId))?.versionId).toBe(one.versionId);
	expect((await app.registry.getActive(two.documentId))?.versionId).toBe(two.versionId);
});

it("advances cleanup with compare-and-set progress and finishes absent cleanup", async () => {
	const app = await makeRegistryFixture(createLayer2Fingerprint());
	registries.add(app.registry);
	const ready = await seedReadyVersion(app, {
		documentId: "doc_cleanup",
		versionId: "ver_cleanup",
	});
	const removal = await app.registry.deactivateDocuments([ready.documentId]);
	const cleanupId = removal.cleanupIds[0]!;

	await app.registry.advanceCleanup(cleanupId, "pending", "vectors_deleted");
	await expect(
		app.registry.advanceCleanup(cleanupId, "pending", "source_deleted"),
	).rejects.toMatchObject({ code: "ARCHIVIST_REGISTRY_ERROR" });
	await app.registry.advanceCleanup(cleanupId, "vectors_deleted", "source_deleted");
	await app.registry.finishCleanup(cleanupId);
	await expect(app.registry.getCleanup(cleanupId)).resolves.toBeUndefined();
	await expect(app.registry.finishCleanup(cleanupId)).resolves.toBeUndefined();
});

it.each([
	["pending", "pending"],
	["pending", "source_deleted"],
	["vectors_deleted", "pending"],
	["vectors_deleted", "vectors_deleted"],
	["source_deleted", "pending"],
	["source_deleted", "vectors_deleted"],
	["source_deleted", "source_deleted"],
] as const)("rejects cleanup transition %s -> %s without changing progress", async (from, to) => {
	const app = await makeRegistryFixture(createLayer2Fingerprint());
	registries.add(app.registry);
	const ready = await seedReadyVersion(app, {
		documentId: `doc_cleanup_${from}_${to}`,
		versionId: `ver_cleanup_${from}_${to}`,
	});
	const cleanupId = (await app.registry.deactivateDocuments([ready.documentId])).cleanupIds[0]!;

	if (from === "vectors_deleted" || from === "source_deleted") {
		await app.registry.advanceCleanup(cleanupId, "pending", "vectors_deleted");
	}
	if (from === "source_deleted") {
		await app.registry.advanceCleanup(cleanupId, "vectors_deleted", "source_deleted");
	}

	await expect(app.registry.advanceCleanup(cleanupId, from, to)).rejects.toMatchObject({
		code: "ARCHIVIST_REGISTRY_ERROR",
	});
	expect(await app.registry.getCleanup(cleanupId)).toMatchObject({ step: from });
});

it("does not finish cleanup before source deletion", async () => {
	const app = await makeRegistryFixture(createLayer2Fingerprint());
	registries.add(app.registry);
	const ready = await seedReadyVersion(app, {
		documentId: "doc_cleanup_finish",
		versionId: "ver_cleanup_finish",
	});
	const cleanupId = (await app.registry.deactivateDocuments([ready.documentId])).cleanupIds[0]!;

	await expect(app.registry.finishCleanup(cleanupId)).rejects.toMatchObject({
		code: "ARCHIVIST_REGISTRY_ERROR",
	});
	await app.registry.advanceCleanup(cleanupId, "pending", "vectors_deleted");
	await expect(app.registry.finishCleanup(cleanupId)).rejects.toMatchObject({
		code: "ARCHIVIST_REGISTRY_ERROR",
	});
	expect(await app.registry.getCleanup(cleanupId)).toMatchObject({
		step: "vectors_deleted",
	});
});

it("never deletes metadata for an active cleanup target", async () => {
	const app = await makeRegistryFixture(createLayer2Fingerprint());
	registries.add(app.registry);
	const ready = await seedReadyVersion(app, {
		documentId: "doc_active_cleanup",
		versionId: "ver_active_cleanup",
	});
	const database = new DatabaseSync(app.layout.registryPath);
	try {
		database
			.prepare(`
				INSERT INTO cleanup_records (
					cleanup_id, kind, document_id, version_id, step, created_at, updated_at
				) VALUES ('cleanup_active', 'failed_version', ?, ?, 'source_deleted', 1, 1)
			`)
			.run(ready.documentId, ready.versionId);
	} finally {
		database.close();
	}

	await expect(app.registry.finishCleanup("cleanup_active")).rejects.toMatchObject({
		code: "ARCHIVIST_REGISTRY_ERROR",
	});
	expect((await app.registry.getActive(ready.documentId))?.versionId).toBe(
		ready.versionId,
	);
});

it("bounds active-version lookup to twelve IDs", async () => {
	const app = await makeRegistryFixture(createLayer2Fingerprint());
	registries.add(app.registry);
	await expect(
		app.registry.getActiveByVersionIds(Array.from({ length: 13 }, (_, index) => `ver_${index}`)),
	).rejects.toMatchObject({ code: "ARCHIVIST_REGISTRY_ERROR" });
});

it("stores one rebuild operation and requires its ID to complete or fail", async () => {
	const app = await makeRegistryFixture(createLayer1Fingerprint());
	registries.add(app.registry);
	const operation = await app.registry.beginRebuild(createLayer2Fingerprint());
	expect(await app.registry.readRebuildOperation()).toMatchObject({
		operationId: operation.operationId,
		state: operation.state,
		targetFingerprint: operation.targetFingerprint,
	});
	await expect(
		app.registry.failRebuild("wrong_operation", stable("ARCHIVIST_REBUILD_FAILED")),
	).rejects.toMatchObject({ code: "ARCHIVIST_REGISTRY_ERROR" });
	await app.registry.failRebuild(
		operation.operationId,
		stable("ARCHIVIST_REBUILD_FAILED"),
	);
	expect(await app.registry.readRebuildOperation()).toMatchObject({ state: "failed" });
});

it("gates creation and removal while a rebuild is running", async () => {
	const app = await makeRegistryFixture(createLayer2Fingerprint());
	registries.add(app.registry);
	const ready = await seedReadyVersion(app, {
		documentId: "doc_rebuild_gate",
		versionId: "ver_rebuild_gate",
	});
	await app.registry.beginRebuild(createLayer2Fingerprint());

	await expect(
		app.registry.createPending({
			documentId: "doc_blocked",
			versionId: "ver_blocked",
			normalizedName: "blocked.md",
			displayName: "Blocked.md",
			contentHash: "hash_blocked",
			mediaType: "text/markdown",
			expectedChunkCount: 1,
			indexFingerprint: app.fingerprint.value,
		}),
	).rejects.toMatchObject({ code: "ARCHIVIST_REBUILD_IN_PROGRESS" });
	await expect(app.registry.deactivateDocuments([ready.documentId])).rejects.toMatchObject({
		code: "ARCHIVIST_REBUILD_IN_PROGRESS",
	});
});

it("rejects rebuild with incomplete or pending cleanup work and overwrites only a failed singleton", async () => {
	const app = await makeRegistryFixture(createLayer2Fingerprint());
	registries.add(app.registry);
	const cleanupTarget = await seedReadyVersion(app, {
		documentId: "doc_rebuild_cleanup",
		versionId: "ver_rebuild_cleanup",
	});
	await app.registry.deactivateDocuments([cleanupTarget.documentId]);
	await expect(app.registry.beginRebuild(createLayer2Fingerprint())).rejects.toMatchObject({
		code: "ARCHIVIST_REGISTRY_ERROR",
	});
	await app.registry.advanceCleanup(
		(await app.registry.listPendingCleanup(1))[0]!.cleanupId,
		"pending",
		"vectors_deleted",
	);
	await app.registry.advanceCleanup(
		(await app.registry.listPendingCleanup(1))[0]!.cleanupId,
		"vectors_deleted",
		"source_deleted",
	);
	await app.registry.finishCleanup((await app.registry.listPendingCleanup(1))[0]!.cleanupId);
	await app.registry.createPending({
		documentId: "doc_incomplete",
		versionId: "ver_incomplete",
		normalizedName: "incomplete.md",
		displayName: "Incomplete.md",
		contentHash: "hash_incomplete",
		mediaType: "text/markdown",
		expectedChunkCount: 1,
		indexFingerprint: app.fingerprint.value,
	});
	await expect(app.registry.beginRebuild(createLayer2Fingerprint())).rejects.toMatchObject({
		code: "ARCHIVIST_REGISTRY_ERROR",
	});
	await app.registry.markState("ver_incomplete", "failed");
	const first = await app.registry.beginRebuild(createLayer2Fingerprint());
	await app.registry.markInterruptedRebuildFailed();
	const second = await app.registry.beginRebuild(createLayer2Fingerprint());
	expect(second.operationId).not.toBe(first.operationId);
});

const invalidV2Fingerprints: readonly [string, unknown][] = [
	["a malformed value", { ...createLayer2Fingerprint(), chunkingVersion: "not-v2" }],
	["an extra property", { ...createLayer2Fingerprint(), untrusted: true }],
];

it.each(invalidV2Fingerprints)("rejects %s when beginning a rebuild without mutation", async (_name, fingerprint) => {
	const app = await makeRegistryFixture(createLayer2Fingerprint());
	registries.add(app.registry);

	await expect(app.registry.beginRebuild(fingerprint as never)).rejects.toMatchObject({
		code: "ARCHIVIST_REGISTRY_ERROR",
	});
	await expect(app.registry.readRebuildOperation()).resolves.toBeUndefined();
});

it.each(invalidV2Fingerprints)("rejects %s when completing a rebuild without mutation", async (_name, fingerprint) => {
	const app = await makeRegistryFixture(createLayer1Fingerprint());
	registries.add(app.registry);
	const ready = await seedReadyVersion(app, {
		documentId: "doc_rebuild_invalid_fingerprint",
		versionId: "ver_rebuild_invalid_fingerprint",
	});
	const operation = await app.registry.beginRebuild(createLayer2Fingerprint());

	await expect(
		app.registry.completeRebuild(
			operation.operationId,
			[{ versionId: ready.versionId, expected: [{ chunkId: "chunk_invalid", rowId: "row_invalid", payloadDigest: "0".repeat(64) }], actualChunkCount: 1 }],
			fingerprint as never,
		),
	).rejects.toMatchObject({ code: "ARCHIVIST_REGISTRY_ERROR" });
	await expect(app.registry.readRebuildOperation()).resolves.toMatchObject({
		operationId: operation.operationId,
		state: operation.state,
		targetFingerprint: operation.targetFingerprint,
	});
	await expect(app.registry.readFingerprint()).resolves.toEqual(createLayer1Fingerprint());
});

it("keeps the rebuild fence through registry completion and removes it only after final ownership checks", async () => {
	const app = await makeRegistryFixture(createLayer1Fingerprint());
	registries.add(app.registry);
	const ready = await seedReadyVersion(app, {
		documentId: "doc_rebuild_complete",
		versionId: "ver_rebuild_complete",
	});
	const operation = await app.registry.beginRebuild(createLayer2Fingerprint());
	await app.registry.completeRebuild(
		operation.operationId,
		[{ versionId: ready.versionId, expected: [{ chunkId: "chunk_rebuilt", rowId: "row_rebuilt", payloadDigest: "0".repeat(64) }], actualChunkCount: 1 }],
		createLayer2Fingerprint(),
	);

	await expect(app.registry.readFingerprint()).resolves.toEqual(
		createLayer2Fingerprint(),
	);
	await expect(app.registry.readRebuildOperation()).resolves.toMatchObject({
		operationId: operation.operationId,
		state: "running",
	});
	const finalizable = app.registry as unknown as {
		finishRebuild(operationId: string, fingerprint: ReturnType<typeof createLayer2Fingerprint>): Promise<void>;
	};
	await expect(finalizable.finishRebuild("wrong-operation", createLayer2Fingerprint())).rejects.toMatchObject({
		code: "ARCHIVIST_REGISTRY_ERROR",
	});
	await expect(finalizable.finishRebuild(operation.operationId, createLayer1Fingerprint() as never)).rejects.toMatchObject({
		code: "ARCHIVIST_REGISTRY_ERROR",
	});
	await expect(app.registry.readRebuildOperation()).resolves.toMatchObject({
		operationId: operation.operationId,
		state: "running",
	});
	await finalizable.finishRebuild(operation.operationId, createLayer2Fingerprint());
	await expect(app.registry.readRebuildOperation()).resolves.toBeUndefined();
	expect(await app.registry.expectedChunks(ready.versionId)).toEqual([
		{ chunkId: "chunk_rebuilt", rowId: "row_rebuilt", payloadDigest: "0".repeat(64) },
	]);
});

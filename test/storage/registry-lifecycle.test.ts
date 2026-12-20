import { createHash } from "node:crypto";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { afterEach, expect, it, vi } from "vitest";
import {
	createLayer1Fingerprint,
	createLayer2Fingerprint,
} from "../../src/config/fingerprint.js";
import type { ImportBatchLabel, PendingDocumentVersion } from "../../src/domain/contracts.js";
import { SqliteCorpusRegistry } from "../../src/storage/registry.js";
import { loadMnemonicIdentity } from "../../src/identity/mnemonic.js";
import {
	createSchema2RegistryFixture,
	makeRegistryFixture,
	mnemonicIdentity,
	seedIndexedVersion,
	seedReadyVersion,
	stable,
} from "../helpers.js";
import { temporaryLayout } from "../helpers.js";

const registries = new Set<SqliteCorpusRegistry>();

afterEach(() => {
	for (const registry of registries) registry.close();
	registries.clear();
});

it("rejects an existing schema-2 registry without modifying its schema version", async () => {
	const layout = await temporaryLayout();
	await createSchema2RegistryFixture(layout.registryPath, createLayer1Fingerprint());

	await expect(
		SqliteCorpusRegistry.open(layout.registryPath, await mnemonicIdentity, createLayer2Fingerprint()),
	).rejects.toEqual({
		code: "ARCHIVIST_REGISTRY_SCHEMA_INCOMPATIBLE",
		message: "The corpus registry schema is incompatible; create a fresh corpus.",
	});

	const database = new DatabaseSync(layout.registryPath);
	try {
		expect(
			database.prepare("SELECT version FROM schema_meta WHERE id = 1").get(),
		).toEqual({ version: 2 });
	} finally {
		database.close();
	}
});



it("activates distinct documents with the same normalized name", async () => {
	const app = await makeRegistryFixture(createLayer2Fingerprint());
	registries.add(app.registry);
	const first = await seedReadyVersion(app, {
		documentId: "doc_same_name_first", versionId: "ver_same_name_first", normalizedName: "notes.md",
	});
	const second = await seedReadyVersion(app, {
		documentId: "doc_same_name_second", versionId: "ver_same_name_second", normalizedName: "notes.md",
	});

	expect([first, second].map(({ documentId, versionId }) => ({ documentId, versionId }))).toEqual([
		{ documentId: "doc_same_name_first", versionId: "ver_same_name_first" },
		{ documentId: "doc_same_name_second", versionId: "ver_same_name_second" },
	]);
	expect((await app.registry.listActive()).filter((row) => row.normalizedName === "notes.md")).toHaveLength(2);
});

it("cannot rename the active document when creating a replacement", async () => {
	const app = await makeRegistryFixture(createLayer2Fingerprint());
	registries.add(app.registry);
	const original = await seedReadyVersion(app, { documentId: "doc_names", versionId: "ver_names" });
	const before = await app.registry.getActive(original.documentId);
	const pending = await seedIndexedVersion(app, {
		documentId: original.documentId, versionId: "ver_replacement_names", expectedActiveVersionId: original.versionId,
		normalizedName: "renamed.md", displayName: "Renamed.md",
	});
	expect(await app.registry.getActive(original.documentId)).toEqual(before);
	await app.registry.recordVerification(pending.versionId, 1);
	expect((await app.registry.activateReady(pending.versionId)).ready).toMatchObject({
		normalizedName: before?.normalizedName, displayName: before?.displayName,
	});
});

it("rejects a verified indexed replacement after a competing activation and reopen", async () => {
	const app = await makeRegistryFixture(createLayer2Fingerprint());
	registries.add(app.registry);
	const original = await seedReadyVersion(app, { documentId: "doc_race", versionId: "ver_original" });
	const loser = await seedIndexedVersion(app, { documentId: original.documentId, versionId: "ver_loser", expectedActiveVersionId: original.versionId });
	const winner = await seedIndexedVersion(app, { documentId: original.documentId, versionId: "ver_winner", expectedActiveVersionId: original.versionId });
	await app.registry.recordVerification(loser.versionId, 1);
	await app.registry.recordVerification(winner.versionId, 1);
	await app.registry.activateReady(winner.versionId);
	const names = await app.registry.listActive();
	await expect(app.registry.createPending({ ...loser, batch: { kind: "supplied", label: "Fixture" }, versionId: "ver_stale", mnemonic: "other", contentHash: "other", normalizedName: "changed.md", displayName: "Changed.md", expectedActiveVersionId: original.versionId })).rejects.toBeDefined();
	expect(await app.registry.listActive()).toEqual(names);
	app.registry.close();
	registries.delete(app.registry);
	const reopened = await SqliteCorpusRegistry.open(app.layout.registryPath, await mnemonicIdentity, app.fingerprint);
	registries.add(reopened);
	await expect(reopened.activateReady(loser.versionId)).rejects.toEqual({ code: "ARCHIVIST_REPLACEMENT_STALE", message: "The replacement preview is stale; choose the current citation ID and preview again." });
	expect((await reopened.getActive(original.documentId))?.versionId).toBe(winner.versionId);
	expect((await reopened.listPendingCleanup(10)).map((item) => item.versionId)).not.toContain(winner.versionId);
});

it("allocates generated labels transactionally across connections and reopen", async () => {
	const app = await makeRegistryFixture(createLayer2Fingerprint());
	registries.add(app.registry);
	const base = "Import 2026-12-20T12:00:00.000Z";
	const generated = (batchId: string) => ({ kind: "generated" as const, batchId, base });
	const input = (id: string, batch: ImportBatchLabel) => {
		const contentHash = createHash("sha256").update(id).digest("hex");
		return {
			documentId: id, versionId: `ver_${id}`, mnemonic: app.mnemonics.fromContentHash(contentHash),
			normalizedName: `${id}.md`, displayName: `${id}.md`, contentHash,
			mediaType: "text/markdown" as const, expectedChunkCount: 0,
			indexFingerprint: app.fingerprint.value, batch,
		};
	};
	const supplied = (label: string) => ({ kind: "supplied" as const, label });
	expect((await app.registry.createPending(input("explicit", supplied(base)))).batchLabel).toBe(base);
	const spaced = "  Q4 Notes  ";
	const suppliedLabels = [["q4-a", spaced], ["q4-b", spaced], ["nul", "Notes\0 Q4"]] as const;
	for (const [id, label] of suppliedLabels) {
		await seedReadyVersion(app, { documentId: id, versionId: `ver_${id}`, batch: supplied(label) });
	}

	// DatabaseSync calls need separate threads to contend for a SQLite writer lock.
	const worker = new Worker(`
		const { parentPort, workerData } = require('node:worker_threads');
		const { tsImport } = require('tsx/esm/api');
		(async () => {
			const { SqliteCorpusRegistry } = await tsImport(workerData.registryUrl, __filename);
			const { loadMnemonicIdentity } = await tsImport(workerData.mnemonicUrl, __filename);
			const registry = await SqliteCorpusRegistry.open(workerData.path, await loadMnemonicIdentity());
			parentPort.once('message', async () => {
				parentPort.postMessage('writing');
				try {
					const pending = await registry.createPending(workerData.input);
					registry.close();
					parentPort.postMessage(pending);
				} catch (error) {
					registry.close();
					throw new Error(JSON.stringify(error));
				}
			});
			parentPort.postMessage('ready');
		})();
	`, { eval: true, workerData: {
		path: app.layout.registryPath,
		registryUrl: new URL("../../src/storage/registry.ts", import.meta.url).href,
		mnemonicUrl: new URL("../../src/identity/mnemonic.ts", import.meta.url).href,
		input: input("worker", generated("worker")),
	} });
	let concurrent: readonly PendingDocumentVersion[];
	try {
		expect(await once(worker, "message")).toEqual(["ready"]);
		const lock = new DatabaseSync(app.layout.registryPath);
		let result: Promise<unknown[]>;
		try {
			lock.exec("BEGIN IMMEDIATE");
			const writing = once(worker, "message");
			worker.postMessage("start");
			expect(await writing).toEqual(["writing"]);
			result = once(worker, "message");
			// Give the signalled contender time to hit BEGIN IMMEDIATE while the lock is held.
			await Promise.race([delay(100), result]);
			lock.exec("COMMIT");
		} finally {
			lock.close();
		}
		const local = await app.registry.createPending(input("local", generated("local")));
		const [remote] = await result;
		concurrent = [local, remote as PendingDocumentVersion];
	} finally {
		await worker.terminate();
	}
	const lower = `${base} (2)`;
	const upper = `${base} (3)`;
	expect(new Set(concurrent.map((row) => row.batchLabel))).toEqual(new Set([lower, upper]));
	const failed = concurrent.find((row) => row.batchLabel === lower)!;
	const superseded = concurrent.find((row) => row.batchLabel === upper)!;
	await app.registry.markState(failed.versionId, "failed");
	await app.registry.markState(superseded.versionId, "copied");
	await app.registry.markState(superseded.versionId, "chunking");
	await app.registry.recordExpectedChunks(superseded.versionId, [{
		chunkId: "chunk_label", rowId: "row_label", payloadDigest: "0".repeat(64),
	}]);
	await app.registry.markState(superseded.versionId, "embedding");
	await app.registry.markState(superseded.versionId, "indexed");
	await app.registry.recordVerification(superseded.versionId, 1);
	expect((await app.registry.activateReady(superseded.versionId)).ready.batchLabel).toBe(upper);
	const replacement = await seedIndexedVersion(app, {
		documentId: superseded.documentId, versionId: "ver_replacement", expectedActiveVersionId: superseded.versionId,
	});
	await app.registry.recordVerification(replacement.versionId, 1);
	const { cleanupId } = await app.registry.activateReady(replacement.versionId);
	if (cleanupId === undefined) throw new Error("Expected superseded version cleanup");

	app.registry.close();
	registries.delete(app.registry);
	const reopened = await SqliteCorpusRegistry.open(app.layout.registryPath, app.mnemonics);
	registries.add(reopened);
	for (const [id, label] of suppliedLabels) expect((await reopened.getActive(id))?.batchLabel).toBe(label);
	const allocate = (id: string, batch = generated(id)) => reopened.createPending(input(id, batch));
	expect((await allocate("retained")).batchLabel).toBe(`${base} (4)`);
	await reopened.discardFailedNeverActiveVersion(failed.versionId);
	const continuingBatch = generated(superseded.documentId);
	await expect(reopened.createPending(input("wrong-label", { ...continuingBatch, allocatedLabel: lower })))
		.rejects.toMatchObject({ code: "ARCHIVIST_IMPORT_FAILED" });
	const continuing = await allocate("continuing", continuingBatch);
	expect(continuing.batchLabel).toBe(upper);
	await reopened.markState(continuing.versionId, "failed");
	await reopened.discardFailedNeverActiveVersion(continuing.versionId);

	const assigned = { ...generated(failed.documentId), allocatedLabel: lower };
	const reused = await reopened.createPending(input("reused", assigned));
	expect(reused.batchLabel).toBe(lower);
	await reopened.markState(reused.versionId, "failed");
	await reopened.discardFailedNeverActiveVersion(reused.versionId);
	expect((await allocate("claim")).batchLabel).toBe(lower);
	await expect(reopened.createPending(input("conflict", assigned))).rejects.toMatchObject({
		code: "ARCHIVIST_IMPORT_FAILED",
	});
	await reopened.advanceCleanup(cleanupId, "pending", "vectors_deleted");
	await reopened.advanceCleanup(cleanupId, "vectors_deleted", "source_deleted");
	await reopened.finishCleanup(cleanupId);
	expect((await allocate("after-cleanup")).batchLabel).toBe(upper);
}, 15_000);

it("persists a mnemonic through pending, indexed, and ready states", async () => {
	const app = await makeRegistryFixture(createLayer2Fingerprint());
	registries.add(app.registry);
	const input = {
		documentId: "doc_a",
		versionId: "ver_a",
		mnemonic: "senso-udell-coarb-3389",
		normalizedName: "a.md",
		displayName: "a.md",
		batch: { kind: "supplied", label: "Fixture" } as const,
		contentHash: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
		mediaType: "text/markdown" as const,
		expectedChunkCount: 1,
		indexFingerprint: app.fingerprint.value,
	};

	expect((await app.registry.createPending(input)).mnemonic).toBe(input.mnemonic);
	await app.registry.markState(input.versionId, "copied");
	await app.registry.markState(input.versionId, "chunking");
	await app.registry.recordExpectedChunks(input.versionId, [{
		chunkId: "chunk_a",
		rowId: "ver_a_chunk_a",
		payloadDigest: "0".repeat(64),
	}]);
	await app.registry.markState(input.versionId, "embedding");
	await app.registry.markState(input.versionId, "indexed");
	expect((await app.registry.listIncomplete(1))[0]).toMatchObject({
		versionId: input.versionId,
		mnemonic: input.mnemonic,
		mediaType: "text/markdown",
		state: "indexed",
	});
	await app.registry.recordVerification(input.versionId, 1);
	await app.registry.activateReady(input.versionId);
	expect(await app.registry.getActive(input.documentId)).toMatchObject({
		mnemonic: input.mnemonic,
		state: "ready",
	});
});

it("rejects duplicate content and mnemonic collisions, finds active versions, and rejects corrupt active mnemonics", async () => {
	const app = await makeRegistryFixture(createLayer2Fingerprint());
	registries.add(app.registry);
	const mnemonics = await loadMnemonicIdentity();
	const firstHash = createHash("sha256").update("first document").digest("hex");
	const secondHash = createHash("sha256").update("second document").digest("hex");
	const first = {
		documentId: "doc_identity_first",
		versionId: "ver_identity_first",
		mnemonic: mnemonics.fromContentHash(firstHash),
		normalizedName: "identity-first.md",
		displayName: "Identity first.md",
		batch: { kind: "supplied", label: "Fixture" } as const,
		contentHash: firstHash,
		mediaType: "text/markdown" as const,
		expectedChunkCount: 1,
		indexFingerprint: app.fingerprint.value,
	};
	const second = {
		documentId: "doc_identity_second",
		versionId: "ver_identity_second",
		mnemonic: mnemonics.fromContentHash(secondHash),
		normalizedName: "identity-second.md",
		displayName: "Identity second.md",
		batch: { kind: "supplied", label: "Fixture" } as const,
		contentHash: secondHash,
		mediaType: "text/markdown" as const,
		expectedChunkCount: 1,
		indexFingerprint: app.fingerprint.value,
	};

	await app.registry.createPending(first);
	await expect(app.registry.createPending({ ...second, contentHash: first.contentHash }))
		.rejects.toMatchObject({ code: "ARCHIVIST_DOCUMENT_DUPLICATE" });
	await expect(app.registry.createPending({ ...second, mnemonic: first.mnemonic }))
		.rejects.toMatchObject({ code: "ARCHIVIST_MNEMONIC_COLLISION" });
	await app.registry.markState(first.versionId, "copied");
	await app.registry.markState(first.versionId, "chunking");
	await app.registry.recordExpectedChunks(first.versionId, [{
		chunkId: "chunk_identity_first",
		rowId: "ver_identity_first_chunk_identity_first",
		payloadDigest: "0".repeat(64),
	}]);
	await app.registry.markState(first.versionId, "embedding");
	await app.registry.markState(first.versionId, "indexed");
	await app.registry.recordVerification(first.versionId, 1);
	await app.registry.activateReady(first.versionId);

	expect(await app.registry.findActiveByContentHash(first.contentHash))
		.toMatchObject({ mnemonic: first.mnemonic });
	expect(await app.registry.findActiveByMnemonic(first.mnemonic))
		.toMatchObject({ contentHash: first.contentHash });

	const database = new DatabaseSync(app.layout.registryPath);
	try {
		database.prepare("UPDATE document_versions SET mnemonic = ? WHERE version_id = ?")
			.run(second.mnemonic, first.versionId);
	} finally {
		database.close();
	}
	for (const operation of [
		() => app.registry.listActive(),
		() => app.registry.findActiveByMnemonic(second.mnemonic),
		() => app.registry.findActiveByContentHash(first.contentHash),
	]) {
		await expect(operation()).rejects.toMatchObject({
			code: "ARCHIVIST_MNEMONIC_INTEGRITY_ERROR",
		});
	}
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





it("retains the v2 rejection for every incomplete version without mutation", async () => {
	const app = await makeRegistryFixture(createLayer2Fingerprint());
	registries.add(app.registry);
	await app.registry.createPending({
		documentId: "doc_current_incomplete",
		versionId: "ver_current_incomplete",
		mnemonic: "mnemonic_ver_current_incomplete",
		normalizedName: "current-incomplete.md",
		displayName: "current-incomplete.md",
		batch: { kind: "supplied", label: "Fixture" },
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
		mnemonic: "mnemonic_ver_expected",
		normalizedName: "expected.md",
		displayName: "Expected.md",
		batch: { kind: "supplied", label: "Fixture" },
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
		mnemonic: "mnemonic_ver_replacement_precondition_wrong",
		normalizedName: "replacement-precondition.md",
		displayName: "replacement-precondition.md",
		batch: { kind: "supplied", label: "Fixture" },
		contentHash: "hash_replacement_precondition_wrong",
		mediaType: "text/markdown",
		expectedChunkCount: 0,
		indexFingerprint: app.fingerprint.value,
		expectedActiveVersionId: "ver_replacement_precondition_other",
	})).rejects.toMatchObject({ code: "ARCHIVIST_REPLACEMENT_STALE" });
	await expect(app.registry.createPending({
		documentId: active.documentId,
		versionId: "ver_replacement_precondition_exact",
		mnemonic: "mnemonic_ver_replacement_precondition_exact",
		normalizedName: "replacement-precondition.md",
		displayName: "replacement-precondition.md",
		batch: { kind: "supplied", label: "Fixture" },
		contentHash: "hash_replacement_precondition_exact",
		mediaType: "text/markdown",
		expectedChunkCount: 0,
		indexFingerprint: app.fingerprint.value,
		expectedActiveVersionId: active.versionId,
	})).resolves.toMatchObject({ state: "pending" });
	await expect(app.registry.createPending({
		documentId: "doc_first_import_precondition",
		versionId: "ver_first_import_precondition",
		mnemonic: "mnemonic_ver_first_import_precondition",
		normalizedName: "first-import-precondition.md",
		displayName: "first-import-precondition.md",
		batch: { kind: "supplied", label: "Fixture" },
		contentHash: "hash_first_import_precondition",
		mediaType: "text/markdown",
		expectedChunkCount: 0,
		indexFingerprint: app.fingerprint.value,
		expectedActiveVersionId: active.versionId,
	})).rejects.toMatchObject({ code: "ARCHIVIST_REPLACEMENT_STALE" });
});

it.each([
	["pending duplicate", "ARCHIVIST_DOCUMENT_DUPLICATE"],
	["retained inactive duplicate", "ARCHIVIST_DOCUMENT_DUPLICATE"],
	["mnemonic collision", "ARCHIVIST_MNEMONIC_COLLISION"],
])("reports a stale replacement before checking for a %s", async (conflict, uniquenessCode) => {
	const app = await makeRegistryFixture(createLayer2Fingerprint());
	registries.add(app.registry);
	const original = await seedReadyVersion(app, { documentId: "doc_stale", versionId: "ver_stale_original" });
	const winner = await seedIndexedVersion(app, {
		documentId: original.documentId, versionId: "ver_stale_winner", expectedActiveVersionId: original.versionId,
	});
	await app.registry.recordVerification(winner.versionId, 1);
	await app.registry.activateReady(winner.versionId);

	const freshHash = createHash("sha256").update("candidate").digest("hex");
	const candidate = {
		...original,
		versionId: "ver_stale_candidate",
		batch: { kind: "generated", batchId: "stale_batch", base: "Import 2026-12-20T12:00:00.000Z" } as const,
		contentHash: conflict === "retained inactive duplicate" ? original.contentHash : freshHash,
		mnemonic: conflict === "pending duplicate" ? app.mnemonics.fromContentHash(freshHash) : original.mnemonic,
	};
	if (conflict === "pending duplicate") {
		await app.registry.createPending({
			...candidate, documentId: "doc_duplicate", versionId: "ver_duplicate", batch: { kind: "supplied", label: "Fixture" },
		});
	}
	const before = await Promise.all([app.registry.listActive(), app.registry.listIncomplete(25), app.registry.listPendingCleanup(25)]);
	await expect(app.registry.createPending({ ...candidate, expectedActiveVersionId: original.versionId }))
		.rejects.toMatchObject({ code: "ARCHIVIST_REPLACEMENT_STALE" });
	// Adds retain uniqueness errors even when the document ID is already registered.
	await expect(app.registry.createPending(candidate)).rejects.toMatchObject({ code: uniquenessCode });
	expect(await Promise.all([app.registry.listActive(), app.registry.listIncomplete(25), app.registry.listPendingCleanup(25)]))
		.toEqual(before);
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
		mnemonic: "mnemonic_ver_race_pending_first_replacement",
		normalizedName: "race-pending-first.md",
		displayName: "race-pending-first.md",
		batch: { kind: "supplied", label: "Fixture" },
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
		mnemonic: "mnemonic_ver_race_removal_first_replacement",
		normalizedName: "race-removal-first.md",
		displayName: "race-removal-first.md",
		batch: { kind: "supplied", label: "Fixture" },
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

it("refuses to schedule staged-source cleanup for an active version", async () => {
	const app = await makeRegistryFixture(createLayer2Fingerprint());
	registries.add(app.registry);
	const ready = await seedReadyVersion(app, {
		documentId: "doc_active_staged_cleanup",
		versionId: "ver_active_staged_cleanup",
	});

	await expect(app.registry.scheduleStagedSourceCleanup(
		ready.documentId,
		ready.versionId,
	)).rejects.toMatchObject({ code: "ARCHIVIST_REGISTRY_ERROR" });
	expect(await app.registry.listPendingCleanup(1)).toEqual([]);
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
			mnemonic: "mnemonic_ver_blocked",
			normalizedName: "blocked.md",
			displayName: "Blocked.md",
			batch: { kind: "supplied", label: "Fixture" },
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
		mnemonic: "mnemonic_ver_incomplete",
		normalizedName: "incomplete.md",
		displayName: "Incomplete.md",
		batch: { kind: "supplied", label: "Fixture" },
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
		profileFingerprint(): ReturnType<typeof createLayer2Fingerprint>;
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
	const changedProfile = vi.spyOn(finalizable, "profileFingerprint").mockReturnValue({
		...createLayer2Fingerprint(),
		doclingVersion: "2.118.2",
	} as never);
	try {
		await expect(finalizable.finishRebuild(operation.operationId, createLayer2Fingerprint()))
			.rejects.toMatchObject({ code: "ARCHIVIST_REGISTRY_ERROR" });
	} finally {
		changedProfile.mockRestore();
	}
	await finalizable.finishRebuild(operation.operationId, createLayer2Fingerprint());
	await expect(app.registry.readRebuildOperation()).resolves.toBeUndefined();
	expect(await app.registry.expectedChunks(ready.versionId)).toEqual([
		{ chunkId: "chunk_rebuilt", rowId: "row_rebuilt", payloadDigest: "0".repeat(64) },
	]);
});

import { readFile, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { createArchivistContainer } from "../../src/app/container.js";
import { expect, it, vi } from "vitest";
import { createLayer2Fingerprint } from "../../src/config/fingerprint.js";
import { readCorpusProfile } from "../../src/config/profile.js";
import { CorpusHealthService } from "../../src/app/corpus-health.js";
import { CorpusAdminService } from "../../src/documents/corpus-admin-service.js";
import { DeterministicFakeEmbeddingProvider } from "../../src/embeddings/fake.js";
import { LanceChunkIndex } from "../../src/storage/lance-index.js";
import type { CorpusAdminServiceLike, IndexedChunk } from "../../src/domain/contracts.js";
import {
	CountingFakeEmbeddingProvider,
	makeLayer2Container,
	makeLegacyLayer1Container,
	replaceLanceChunk,
	writeFixture,
} from "../helpers.js";

type CorpusContainer = {
	readonly corpus: CorpusAdminServiceLike;
};

async function seedLegacyNeverActive(
	app: Awaited<ReturnType<typeof makeLegacyLayer1Container>>,
): Promise<{ readonly documentId: string; readonly versionId: string }> {
	const original = await writeFixture(app.layout.home, "interrupted.md", "# Interrupted\nsource");
	const copy = await app.sources.stageFromOriginal({
		originalPath: original,
		documentId: "doc_legacy_incomplete",
		versionId: "ver_legacy_incomplete",
		mediaType: "text/markdown",
	});
	await app.registry.createPending({
		documentId: copy.documentId,
		versionId: copy.versionId,
		normalizedName: "interrupted.md",
		displayName: "interrupted.md",
		contentHash: copy.contentHash,
		mediaType: copy.mediaType,
		expectedChunkCount: 0,
		indexFingerprint: (await app.registry.readFingerprint()).value,
	});
	await app.registry.markState(copy.versionId, "copied");
	return copy;
}

it("does nothing before removal confirmation", async () => {
	const app = await makeLayer2Container();
	await app.seedActive("guide.md", "# Guide\ntext");
	const active = (await app.registry.listActive())[0];
	if (active === undefined) throw new Error("Expected an active document.");
	const beforeRows = await app.index.verify(
		active.activeVersionId,
		await app.registry.expectedChunks(active.activeVersionId),
		app.layout.fingerprint,
	);

	const report = await (app as unknown as CorpusContainer).corpus.remove({
		documentIds: [active.documentId],
		confirmed: false,
	});

	expect(report).toMatchObject({ outcome: "confirmation_required", documentCount: 1 });
	expect((await app.registry.getActive(active.documentId))?.versionId).toBe(active.activeVersionId);
	expect(await app.index.verify(
		active.activeVersionId,
		await app.registry.expectedChunks(active.activeVersionId),
		app.layout.fingerprint,
	)).toEqual(beforeRows);
});

it("does not spend on an unconfirmed rebuild", async () => {
	const embeddings = new CountingFakeEmbeddingProvider();
	const app = await makeLegacyLayer1Container({ embeddings });
	const beforeFingerprint = await app.registry.readFingerprint();

	const report = await (app as unknown as CorpusContainer).corpus.rebuild({ confirmed: false });

	expect(report).toMatchObject({ outcome: "confirmation_required", documentCount: 0 });
	expect(embeddings.calls).toBe(0);
	expect(await app.registry.readFingerprint()).toEqual(beforeFingerprint);
});

it("uses only the safe rebuild preview for an unconfirmed rebuild", async () => {
	const app = await makeLegacyLayer1Container();
	const corpus = new CorpusAdminService({
		layout: app.layout,
		registry: new Proxy(app.registry, {
			get(target, property, receiver) {
				if (property === "listActive") {
					return async () => { throw new Error("preview must not read document details"); };
				}
				return Reflect.get(target, property, receiver);
			},
		}),
		index: (app as unknown as { readonly index: LanceChunkIndex }).index,
		sources: app.sources,
		embeddings: new DeterministicFakeEmbeddingProvider(),
		health: app.health,
		cleanup: app.cleanup,
	});

	expect(await corpus.rebuild({ confirmed: false })).toEqual({
		outcome: "confirmation_required",
		documentCount: 0,
		errors: [],
		legacyIncompleteCount: 0,
	});
});

it("discloses and consumes a never-active legacy attempt before resetting the index", async () => {
	const app = await makeLegacyLayer1Container();
	const legacy = await seedLegacyNeverActive(app);
	const resetForConfirmedRebuild = app.index.resetForConfirmedRebuild.bind(app.index);
	const reset = vi.spyOn(app.index, "resetForConfirmedRebuild").mockImplementation(async (fingerprint) => {
		expect(await app.sources.exists(legacy.documentId, legacy.versionId)).toBe(false);
		return resetForConfirmedRebuild(fingerprint);
	});

	const preview = await app.corpus.rebuild({ confirmed: false });
	expect(preview).toEqual({
		outcome: "confirmation_required",
		documentCount: 0,
		errors: [],
		legacyIncompleteCount: 1,
		legacyIncompleteWarning: true,
	});
	expect(JSON.stringify(preview)).not.toMatch(new RegExp(`${legacy.documentId}|${legacy.versionId}|interrupted\\.md`));

	expect(await app.corpus.rebuild({ confirmed: true })).toEqual({
		outcome: "rebuilt",
		documentCount: 0,
		errors: [],
		legacyIncompleteCount: 1,
	});
	expect(reset).toHaveBeenCalledTimes(1);
	expect(await app.sources.exists(legacy.documentId, legacy.versionId)).toBe(false);
	expect(await app.registry.counts()).toEqual({
		incompleteVersionCount: 0,
		pendingCleanupCount: 0,
	});
	reset.mockRestore();
});

it("fails before index reset, retains legacy cleanup, and retries it at restart", async () => {
	const app = await makeLegacyLayer1Container();
	await seedLegacyNeverActive(app);
	const reset = vi.spyOn(app.index, "resetForConfirmedRebuild");
	const corpus = new CorpusAdminService({
		layout: app.layout,
		registry: app.registry,
		index: app.index,
		sources: app.sources,
		embeddings: new DeterministicFakeEmbeddingProvider(),
		health: app.health,
		cleanup: {
			async run() { throw new Error("injected cleanup failure"); },
			async runPending(limit) { return app.cleanup.runPending(limit); },
		},
	});

	expect(await corpus.rebuild({ confirmed: true })).toEqual({
		outcome: "failed",
		documentCount: 0,
		errors: [{
			code: "ARCHIVIST_REBUILD_FAILED",
			message: "The corpus rebuild failed.",
		}],
		legacyIncompleteCount: 1,
	});
	expect(reset).not.toHaveBeenCalled();
	expect(await app.registry.readRebuildOperation()).toMatchObject({
		state: "failed",
		stableErrorCode: "ARCHIVIST_REBUILD_FAILED",
	});
	expect((await app.registry.counts()).pendingCleanupCount).toBe(1);
	reset.mockRestore();
	const home = app.layout.home;
	await app.dispose();
	const restarted = await createArchivistContainer({
		home,
		embeddingProvider: new DeterministicFakeEmbeddingProvider(),
	});
	try {
		expect(await restarted.registry.readRebuildOperation()).toMatchObject({
			state: "failed",
			stableErrorCode: "ARCHIVIST_REBUILD_FAILED",
		});
		expect(await restarted.registry.counts()).toEqual({
			incompleteVersionCount: 0,
			pendingCleanupCount: 0,
		});
	} finally {
		await restarted.dispose();
	}
});

it("inactivates removal before idempotent source and vector cleanup", async () => {
	const app = await makeLayer2Container();
	await app.seedActive("guide.md", "# Guide\ntext");
	const active = (await app.registry.listActive())[0];
	if (active === undefined) throw new Error("Expected an active document.");

	const report = await app.corpus.remove({
		documentIds: [active.documentId],
		confirmed: true,
	});

	expect(report).toMatchObject({ outcome: "removed", documentCount: 1 });
	expect(await app.registry.getActive(active.documentId)).toBeUndefined();
	expect((await app.registry.counts()).pendingCleanupCount).toBe(0);
	expect(await app.sources.exists(active.documentId, active.activeVersionId)).toBe(false);
});

it("returns a redacted failure when a pending replacement races confirmed removal", async () => {
	const app = await makeLayer2Container();
	await app.seedActive("guide.md", "# Guide\nactive");
	const [active] = await app.registry.listActive();
	if (active === undefined) throw new Error("Expected an active document.");
	await app.registry.createPending({
		documentId: active.documentId,
		versionId: "ver_admin_race_pending",
		normalizedName: active.normalizedName,
		displayName: active.displayName,
		contentHash: "hash_admin_race_pending",
		mediaType: "text/markdown",
		expectedChunkCount: 0,
		indexFingerprint: app.layout.fingerprint.value,
		expectedActiveVersionId: active.activeVersionId,
	});

	expect(await app.corpus.remove({ documentIds: [active.documentId], confirmed: true })).toEqual({
		outcome: "failed",
		documentCount: 0,
		displayNames: [],
		errors: [{
			code: "ARCHIVIST_CORPUS_ADMIN_REQUEST_INVALID",
			message: "The corpus administration request is invalid.",
		}],
	});
	expect((await app.registry.getActive(active.documentId))?.versionId).toBe(active.activeVersionId);
});

it("reports committed removal truthfully when external cleanup fails", async () => {
	const app = await makeLayer2Container();
	await app.seedActive("guide.md", "# Guide\ntext");
	const [active] = await app.registry.listActive();
	if (active === undefined) throw new Error("Expected an active document.");
	const corpus = new CorpusAdminService({
		layout: app.layout,
		registry: app.registry,
		index: app.index,
		sources: app.sources,
		embeddings: app.embeddings,
		health: app.health,
		cleanup: new Proxy(app.cleanup, {
			get(target, property, receiver) {
				if (property === "run") return async () => { throw new Error("private cleanup failure"); };
				return Reflect.get(target, property, receiver);
			},
		}),
	});

	expect(await corpus.remove({ documentIds: [active.documentId], confirmed: true })).toEqual({
		outcome: "removed",
		documentCount: 1,
		displayNames: ["guide.md"],
		errors: [{
			code: "ARCHIVIST_CLEANUP_PENDING",
			message: "Corpus cleanup must finish before importing documents.",
		}],
	});
	expect(await app.registry.getActive(active.documentId)).toBeUndefined();
	expect((await app.registry.counts()).pendingCleanupCount).toBe(1);
	expect(await app.sources.exists(active.documentId, active.activeVersionId)).toBe(true);
});

it.each([
	["content hash metadata", { contentHash: "corrupted-content-hash" }],
	["character coordinate", { characterStart: 1 }],
] as const)("fails rebuild verification when raw Lance %s differs from the persisted payload digest", async (_field, corruption) => {
	const app = await makeLegacyLayer1Container();
	await app.seedLegacyActive("guide.md", "# Guide\nrebuild source");
	const sourceIndex = (app as unknown as { readonly index: LanceChunkIndex }).index;
	let corrupted = false;
	const index = new Proxy(sourceIndex, {
		get(target, property, receiver) {
			const value = Reflect.get(target, property, receiver);
			if (property === "index" && typeof value === "function") {
				return async (chunks: readonly IndexedChunk[]) => {
					await Reflect.apply(value, target, [chunks]);
					if (!corrupted && chunks[0] !== undefined) {
						corrupted = true;
						await replaceLanceChunk(app.layout.lanceDbDir, chunks[0], corruption);
					}
				};
			}
			if (property === "verify") {
				return async (...argumentsList: Parameters<typeof target.verify>) => {
					const reopened = await LanceChunkIndex.open(app.layout.lanceDbDir);
					try {
						return await reopened.verify(...argumentsList);
					} finally {
						reopened.close();
					}
				};
			}
			return value;
		},
	});
	const corpus = new CorpusAdminService({
		layout: app.layout,
		registry: app.registry,
		index,
		sources: app.sources,
		embeddings: app.embeddings,
		health: app.health,
		cleanup: app.cleanup,
	});

	expect(await corpus.rebuild({ confirmed: true })).toEqual({
		outcome: "failed",
		documentCount: 1,
		errors: [{
			code: "ARCHIVIST_REBUILD_FAILED",
			message: "The corpus rebuild failed.",
		}],
		legacyIncompleteCount: 0,
	});
	expect(await app.registry.readRebuildOperation()).toMatchObject({
		state: "failed",
		stableErrorCode: "ARCHIVIST_REBUILD_FAILED",
	});
});

it("rebuilds an empty legacy corpus in place", async () => {
	const app = await makeLegacyLayer1Container();

	const report = await app.corpus.rebuild({ confirmed: true });

	expect(report).toMatchObject({ outcome: "rebuilt", documentCount: 0 });
	expect(await app.registry.readFingerprint()).toEqual(createLayer2Fingerprint());
	expect(await app.health.status()).toMatchObject({ health: "ready" });
});

it("reports the rebuild fence while target metadata differs", async () => {
	const app = await makeLegacyLayer1Container();
	await app.registry.beginRebuild(createLayer2Fingerprint());
	await (app as unknown as { readonly index: { resetForConfirmedRebuild: (fingerprint: ReturnType<typeof createLayer2Fingerprint>) => Promise<void> } }).index
		.resetForConfirmedRebuild(createLayer2Fingerprint());

	expect(await app.health.status()).toEqual({
		health: "blocked",
		incompleteVersionCount: 0,
		pendingCleanupCount: 0,
		codes: ["ARCHIVIST_REBUILD_IN_PROGRESS"],
	});
});

it("rebuilds the one target from managed sources and becomes exact v2", async () => {
	const app = await makeLegacyLayer1Container();
	const active = await app.seedLegacyActive(
		"guide.md",
		"# Guide\n| A | B |\n| --- | --- |\n| one | two |",
	);

	const report = await app.corpus.rebuild({ confirmed: true });

	expect(report).toMatchObject({ outcome: "rebuilt", documentCount: 1 });
	expect((await app.registry.getActive(active.documentId))?.versionId).toBe(active.versionId);
	expect(await app.registry.readFingerprint()).toEqual(createLayer2Fingerprint());
	expect(await app.health.status()).toEqual({
		health: "ready",
		incompleteVersionCount: 0,
		pendingCleanupCount: 0,
		codes: [],
	});
});

it("repairs a missing profile only after a confirmed rebuild verifies the target", async () => {
	const app = await makeLegacyLayer1Container();
	await app.seedLegacyActive("guide.md", "# Guide\nrepairable evidence");
	await unlink(app.layout.profilePath);

	expect(await app.corpus.rebuild({ confirmed: false })).toMatchObject({
		outcome: "confirmation_required",
	});
	expect(await app.corpus.rebuild({ confirmed: true })).toEqual({
		outcome: "rebuilt",
		documentCount: 1,
		errors: [],
		legacyIncompleteCount: 0,
	});
	expect(await readCorpusProfile(app.layout)).toEqual(createLayer2Fingerprint());
});

it("fails closed on malformed profile bytes without temporary or backup artifacts", async () => {
	const app = await makeLegacyLayer1Container();
	await app.seedLegacyActive("guide.md", "# Guide\nprotected evidence");
	const malformed = Buffer.from("{private malformed profile");
	await writeFile(app.layout.profilePath, malformed, { mode: 0o600 });

	const report = await app.corpus.rebuild({ confirmed: true });

	expect(report).toEqual({
		outcome: "failed",
		documentCount: 1,
		errors: [{
			code: "ARCHIVIST_REBUILD_FAILED",
			message: "The corpus rebuild failed.",
		}],
		legacyIncompleteCount: 0,
	});
	expect(JSON.stringify(report)).not.toContain("private malformed profile");
	expect(await readFile(app.layout.profilePath)).toEqual(malformed);
	expect(
		(await readdir(dirname(app.layout.profilePath))).filter((name) =>
			name.startsWith(".profile."),
		),
	).toEqual([]);
});

it("repairs a missing profile on fresh confirmation after manual malformed-profile removal", async () => {
	const app = await makeLegacyLayer1Container();
	await app.seedLegacyActive("guide.md", "# Guide\nrepairable evidence");
	await writeFile(app.layout.profilePath, "{private malformed profile", { mode: 0o600 });

	expect(await app.corpus.rebuild({ confirmed: true })).toMatchObject({ outcome: "failed" });
	await unlink(app.layout.profilePath);

	expect(await app.corpus.rebuild({ confirmed: true })).toEqual({
		outcome: "rebuilt",
		documentCount: 1,
		errors: [],
		legacyIncompleteCount: 0,
	});
	expect(await readCorpusProfile(app.layout)).toEqual(createLayer2Fingerprint());
});

it("does not start rebuild target work or replace an oversized malformed profile", async () => {
	const embeddings = new CountingFakeEmbeddingProvider();
	const app = await makeLegacyLayer1Container({ embeddings });
	await app.seedLegacyActive("guide.md", "# Guide\nprotected evidence");
	embeddings.calls = 0;
	const oversizedProfile = Buffer.from(`{private-oversized-profile${" ".repeat(16 * 1024 + 1)}`);
	await writeFile(app.layout.profilePath, oversizedProfile, { mode: 0o600 });
	const reset = vi.spyOn(app.index, "resetForConfirmedRebuild");
	const readFinal = vi.spyOn(app.sources, "readFinal");
	const replaceProfile = vi.fn();
	const corpus = new CorpusAdminService({
		layout: app.layout,
		registry: app.registry,
		index: app.index,
		sources: app.sources,
		embeddings,
		health: app.health,
		cleanup: app.cleanup,
		replaceProfile,
	});

	expect(await corpus.rebuild({ confirmed: true })).toEqual({
		outcome: "failed",
		documentCount: 1,
		errors: [{
			code: "ARCHIVIST_REBUILD_FAILED",
			message: "The corpus rebuild failed.",
		}],
		legacyIncompleteCount: 0,
	});
	expect(readFinal).not.toHaveBeenCalled();
	expect(reset).not.toHaveBeenCalled();
	expect(embeddings.calls).toBe(0);
	expect(replaceProfile).not.toHaveBeenCalled();
	expect(await readFile(app.layout.profilePath)).toEqual(oversizedProfile);
});

it("preserves a missing profile when target verification fails before replacement", async () => {
	const app = await makeLegacyLayer1Container();
	await app.seedLegacyActive("guide.md", "# Guide\nrepairable evidence");
	await unlink(app.layout.profilePath);
	const index = new Proxy(app.index, {
		get(target, property, receiver) {
			if (property === "verify") {
				return async () => { throw new Error("private target verification failure"); };
			}
			return Reflect.get(target, property, receiver);
		},
	});
	const corpus = new CorpusAdminService({
		layout: app.layout,
		registry: app.registry,
		index,
		sources: app.sources,
		embeddings: app.embeddings,
		health: app.health,
		cleanup: app.cleanup,
	});

	const report = await corpus.rebuild({ confirmed: true });

	expect(report).toEqual({
		outcome: "failed",
		documentCount: 1,
		errors: [{
			code: "ARCHIVIST_REBUILD_FAILED",
			message: "The corpus rebuild failed.",
		}],
		legacyIncompleteCount: 0,
	});
	expect(JSON.stringify(report)).not.toContain("private target verification failure");
	await expect(stat(app.layout.profilePath)).rejects.toMatchObject({ code: "ENOENT" });
	expect(await app.registry.readRebuildOperation()).toMatchObject({
		state: "failed",
		stableErrorCode: "ARCHIVIST_REBUILD_FAILED",
	});
	expect(await app.health.status()).toMatchObject({ health: "blocked" });
});

it("embeds confirmed rebuild chunks in batches of at most 32", async () => {
	class BatchingEmbeddings extends DeterministicFakeEmbeddingProvider {
		readonly batchSizes: number[] = [];

		override async embed(texts: readonly string[]): Promise<Float32Array[]> {
			this.batchSizes.push(texts.length);
			return super.embed(texts);
		}
	}

	const embeddings = new BatchingEmbeddings();
	const app = await makeLegacyLayer1Container({ embeddings });
	await app.seedLegacyActive(
		"guide.md",
		Array.from({ length: 33 }, (_, index) => `\`\`\`\n${`code ${index} `.repeat(225)}\n\`\`\``).join("\n\n"),
	);
	embeddings.batchSizes.length = 0;

	expect(await app.corpus.rebuild({ confirmed: true })).toMatchObject({ outcome: "rebuilt" });
	expect(embeddings.batchSizes).toEqual([32, 23]);
});

it("keeps a failed rebuild blocked until a fresh confirmation restarts from managed sources", async () => {
	const app = await makeLegacyLayer1Container();
	const active = await app.seedLegacyActive("guide.md", "# Guide\ntext");
	let fail = true;
	const corpus = new CorpusAdminService({
		layout: app.layout,
		registry: app.registry,
		index: (app as unknown as { readonly index: LanceChunkIndex }).index,
		sources: {
			async readFinal(documentId, versionId) {
				if (fail) {
					fail = false;
					throw new Error("injected managed-source read failure");
				}
				return app.sources.readFinal(documentId, versionId);
			},
		},
		embeddings: new DeterministicFakeEmbeddingProvider(),
		health: app.health,
		cleanup: app.cleanup,
	});

	expect(await corpus.rebuild({ confirmed: true })).toMatchObject({ outcome: "failed" });
	const failedOperation = await app.registry.readRebuildOperation();
	expect(failedOperation).toMatchObject({
		state: "failed",
		stableErrorCode: "ARCHIVIST_REBUILD_FAILED",
	});
	expect(await app.sources.exists(active.documentId, active.versionId)).toBe(true);
	expect(await app.health.status()).toMatchObject({ health: "blocked" });
	const operations: string[] = [];
	const restarted = new CorpusAdminService({
		layout: app.layout,
		registry: new Proxy(app.registry, {
			get(target, property, receiver) {
				const value = Reflect.get(target, property, receiver);
				if (property !== "beginRebuild" || typeof value !== "function") return value;
				return async (...args: never[]) => {
					const operation = await value.apply(target, args);
					operations.push(operation.operationId);
					return operation;
				};
			},
		}),
		index: (app as unknown as { readonly index: LanceChunkIndex }).index,
		sources: app.sources,
		embeddings: app.embeddings,
		health: app.health,
		cleanup: app.cleanup,
	});
	expect(await restarted.rebuild({ confirmed: true })).toMatchObject({
		outcome: "rebuilt",
		documentCount: 1,
	});
	expect(operations).toHaveLength(1);
	expect(operations[0]).not.toBe(failedOperation?.operationId);
});

it("leaves legacy stores unchanged when rebuild operation creation fails", async () => {
	const app = await makeLegacyLayer1Container();
	const active = await app.seedLegacyActive("guide.md", "# Guide\ntext");
	const legacy = await app.registry.readFingerprint();
	const corpus = new CorpusAdminService({
		layout: app.layout,
		registry: new Proxy(app.registry, {
			get(target, property, receiver) {
				if (property === "beginRebuild") return async () => { throw new Error("private begin failure"); };
				return Reflect.get(target, property, receiver);
			},
		}),
		index: (app as unknown as { readonly index: LanceChunkIndex }).index,
		sources: app.sources,
		embeddings: app.embeddings,
		health: app.health,
		cleanup: app.cleanup,
	});

	expect(await corpus.rebuild({ confirmed: true })).toMatchObject({ outcome: "failed" });
	expect(await app.registry.readRebuildOperation()).toBeUndefined();
	expect(await readCorpusProfile(app.layout)).toEqual(legacy);
	expect(await app.registry.readFingerprint()).toEqual(legacy);
	expect(await (app as unknown as { readonly index: LanceChunkIndex }).index.readFingerprint()).toEqual(legacy);
	expect((await app.registry.getActive(active.documentId))?.versionId).toBe(active.versionId);
});

it.each([
	"reset",
	"hash",
	"chunk",
	"embed",
	"index",
	"verify",
	"profile",
	"registry completion",
] as const)("retains sources and blocks the corpus when rebuild %s fails", async (stage) => {
	const app = await makeLegacyLayer1Container();
	const active = await app.seedLegacyActive("guide.md", "# Guide\ntext");
	const registry = new Proxy(app.registry, {
		get(target, property, receiver) {
			if (stage === "registry completion" && property === "completeRebuild") {
				return async () => { throw new Error("private completion failure"); };
			}
			return Reflect.get(target, property, receiver);
		},
	});
	const index = new Proxy((app as unknown as { readonly index: LanceChunkIndex }).index, {
		get(target, property, receiver) {
			if (stage === "reset" && property === "resetForConfirmedRebuild") {
				return async () => { throw new Error("private reset failure"); };
			}
			if (stage === "index" && property === "index") {
				return async () => { throw new Error("private index failure"); };
			}
			if (stage === "verify" && property === "verify") {
				return async () => { throw new Error("private verification failure"); };
			}
			return Reflect.get(target, property, receiver);
		},
	});
	const sources = new Proxy(app.sources, {
		get(target, property, receiver) {
			if (stage === "hash" && property === "readFinal") {
				return async () => new TextEncoder().encode("wrong bytes");
			}
			return Reflect.get(target, property, receiver);
		},
	});
	const embeddings = new Proxy(app.embeddings, {
		get(target, property, receiver) {
			if (stage === "embed" && property === "embed") {
				return async () => { throw new Error("private embedding failure"); };
			}
			return Reflect.get(target, property, receiver);
		},
	});
	const corpus = new CorpusAdminService({
		layout: app.layout,
		registry,
		index,
		sources,
		embeddings,
		health: app.health,
		cleanup: app.cleanup,
		...(stage === "chunk" ? { chunk: () => [] } : {}),
		...(stage === "profile" ? {
			replaceProfile: async () => { throw new Error("private profile failure"); },
		} : {}),
	} as never);

	expect(await corpus.rebuild({ confirmed: true })).toMatchObject({ outcome: "failed" });
	expect(await app.registry.readRebuildOperation()).toMatchObject({
		state: "failed",
		stableErrorCode: "ARCHIVIST_REBUILD_FAILED",
	});
	expect(await app.sources.exists(active.documentId, active.versionId)).toBe(true);
	expect(await app.health.status()).toMatchObject({ health: "blocked" });
});

it("keeps import and removal behind a running confirmed rebuild", async () => {
	const app = await makeLegacyLayer1Container();
	const active = await app.seedLegacyActive("guide.md", "# Guide\ntext");
	let enteredResolve: (() => void) | undefined;
	let releaseResolve: (() => void) | undefined;
	let paused = false;
	const entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
	const corpus = new CorpusAdminService({
		layout: app.layout,
		registry: app.registry,
		index: (app as unknown as { readonly index: LanceChunkIndex }).index,
		sources: {
			async readFinal(documentId, versionId) {
				if (!paused) {
					paused = true;
					enteredResolve?.();
					await new Promise<void>((resolve) => { releaseResolve = resolve; });
				}
				return app.sources.readFinal(documentId, versionId);
			},
		},
		embeddings: app.embeddings,
		health: app.health,
		cleanup: app.cleanup,
	});
	const rebuilding = corpus.rebuild({ confirmed: true });
	await entered;
	const importPath = await writeFixture(app.layout.home, "other.md", "# Other\ntext");

	expect(await app.imports.import({ paths: [importPath], confirmReplacement: false })).toEqual({
		items: [{
			normalizedName: "other.md",
			outcome: "failed",
			error: {
				code: "ARCHIVIST_REBUILD_IN_PROGRESS",
				message: "A corpus rebuild is in progress.",
			},
		}],
	});
	expect(await app.corpus.remove({ documentIds: [active.documentId], confirmed: true })).toMatchObject({
		outcome: "failed",
	});
	if (releaseResolve === undefined) throw new Error("Expected the source read to pause.");
	releaseResolve();
	expect(await rebuilding).toMatchObject({ outcome: "rebuilt" });
});

it("returns a redacted failure when a removal preview cannot read active documents", async () => {
	const app = await makeLayer2Container();
	const corpus = new CorpusAdminService({
		layout: app.layout,
		registry: new Proxy(app.registry, {
			get(target, property, receiver) {
				if (property === "listActive") return async () => { throw new Error("private preview failure"); };
				return Reflect.get(target, property, receiver);
			},
		}),
		index: app.index,
		sources: app.sources,
		embeddings: app.embeddings,
		health: app.health,
		cleanup: app.cleanup,
	});

	expect(await corpus.remove({ documentIds: ["doc_missing"], confirmed: false })).toEqual({
		outcome: "failed",
		documentCount: 0,
		displayNames: [],
		errors: [{
			code: "ARCHIVIST_CORPUS_ADMIN_REQUEST_INVALID",
			message: "The corpus administration request is invalid.",
		}],
	});
});

it("returns a redacted failure when a rebuild preview cannot count documents", async () => {
	const app = await makeLegacyLayer1Container();
	const corpus = new CorpusAdminService({
		layout: app.layout,
		registry: new Proxy(app.registry, {
			get(target, property, receiver) {
				if (property === "rebuildPreview") return async () => { throw new Error("private preview failure"); };
				return Reflect.get(target, property, receiver);
			},
		}),
		index: (app as unknown as { readonly index: LanceChunkIndex }).index,
		sources: app.sources,
		embeddings: app.embeddings,
		health: app.health,
		cleanup: app.cleanup,
	});

	expect(await corpus.rebuild({ confirmed: false })).toEqual({
		outcome: "failed",
		documentCount: 0,
		errors: [{
			code: "ARCHIVIST_CORPUS_ADMIN_REQUEST_INVALID",
			message: "The corpus administration request is invalid.",
		}],
		legacyIncompleteCount: 0,
	});
});

it("begins a confirmed rebuild before any preview count", async () => {
	const app = await makeLegacyLayer1Container();
	const corpus = new CorpusAdminService({
		layout: app.layout,
		registry: new Proxy(app.registry, {
			get(target, property, receiver) {
				if (property === "rebuildPreview") return async () => { throw new Error("confirmed rebuild must not preview"); };
				return Reflect.get(target, property, receiver);
			},
		}),
		index: (app as unknown as { readonly index: LanceChunkIndex }).index,
		sources: app.sources,
		embeddings: app.embeddings,
		health: app.health,
		cleanup: app.cleanup,
	});

	expect(await corpus.rebuild({ confirmed: true })).toMatchObject({ outcome: "rebuilt", documentCount: 0 });
});

it("keeps the failed rebuild fence when the final fingerprint agreement check fails", async () => {
	const app = await makeLegacyLayer1Container();
	const active = await app.seedLegacyActive("guide.md", "# Guide\ntext");
	const corpus = new CorpusAdminService({
		layout: app.layout,
		registry: new Proxy(app.registry, {
			get(target, property, receiver) {
				if (property === "readFingerprint") return async () => { throw new Error("private agreement failure"); };
				return Reflect.get(target, property, receiver);
			},
		}),
		index: (app as unknown as { readonly index: LanceChunkIndex }).index,
		sources: app.sources,
		embeddings: app.embeddings,
		health: app.health,
		cleanup: app.cleanup,
	});

	expect(await corpus.rebuild({ confirmed: true })).toMatchObject({ outcome: "failed" });
	expect(await app.registry.readRebuildOperation()).toMatchObject({
		state: "failed",
		stableErrorCode: "ARCHIVIST_REBUILD_FAILED",
	});
	expect(await app.sources.exists(active.documentId, active.versionId)).toBe(true);
});

it("keeps the rebuild fence when a post-completion fingerprint differs despite sharing its value", async () => {
	const app = await makeLegacyLayer1Container();
	const target = createLayer2Fingerprint();
	const corpus = new CorpusAdminService({
		layout: app.layout,
		registry: app.registry,
		index: new Proxy((app as unknown as { readonly index: LanceChunkIndex }).index, {
			get(source, property, receiver) {
				if (property === "readFingerprint") {
					return async () => ({ ...target, model: "different-model" }) as never;
				}
				return Reflect.get(source, property, receiver);
			},
		}),
		sources: app.sources,
		embeddings: app.embeddings,
		health: app.health,
		cleanup: app.cleanup,
	});

	expect(await corpus.rebuild({ confirmed: true })).toMatchObject({ outcome: "failed" });
	expect(await app.registry.readRebuildOperation()).toMatchObject({
		state: "failed",
		stableErrorCode: "ARCHIVIST_REBUILD_FAILED",
	});
});

it("keeps the durable fence when another health integrity blocker remains after fingerprints agree", async () => {
	const app = await makeLegacyLayer1Container();
	const health = new CorpusHealthService({
		layout: app.layout,
		registry: new Proxy(app.registry, {
			get(target, property, receiver) {
				if (property === "counts") {
					return async () => { throw new Error("unreadable health counts"); };
				}
				return Reflect.get(target, property, receiver);
			},
		}),
		index: app.index,
	});
	const corpus = new CorpusAdminService({
		layout: app.layout,
		registry: app.registry,
		index: app.index,
		sources: app.sources,
		embeddings: app.embeddings,
		health,
		cleanup: app.cleanup,
	});

	expect(await corpus.rebuild({ confirmed: true })).toMatchObject({ outcome: "failed" });
	const target = createLayer2Fingerprint();
	expect(await readCorpusProfile(app.layout)).toEqual(target);
	expect(await app.registry.readFingerprint()).toEqual(target);
	expect(await app.index.readFingerprint()).toEqual(target);
	expect(await app.registry.readRebuildOperation()).toMatchObject({
		state: "failed",
		stableErrorCode: "ARCHIVIST_REBUILD_FAILED",
	});
});

it("does not reset the index while a paused search holds the shared read permission", async () => {
	class PausingEmbeddings extends DeterministicFakeEmbeddingProvider {
		private enteredResolve: (() => void) | undefined;
		private releaseResolve: (() => void) | undefined;
		private pause = false;

		pauseNext(): { readonly entered: Promise<void>; release(): void } {
			this.pause = true;
			return {
				entered: new Promise<void>((resolve) => { this.enteredResolve = resolve; }),
				release: () => this.releaseResolve?.(),
			};
		}

		override async embed(texts: readonly string[]): Promise<Float32Array[]> {
			if (this.pause) {
				this.pause = false;
				this.enteredResolve?.();
				await new Promise<void>((resolve) => { this.releaseResolve = resolve; });
			}
			return super.embed(texts);
		}
	}

	const embeddings = new PausingEmbeddings();
	const app = await makeLayer2Container({ embeddings });
	await app.seedActive("guide.md", "# Guide\npaused search text");
	const pause = embeddings.pauseNext();
	const reset = vi.spyOn(app.index, "resetForConfirmedRebuild");
	const searching = app.search.search("paused search text");
	await pause.entered;
	const rebuilding = app.corpus.rebuild({ confirmed: true });
	await new Promise<void>((resolve) => setImmediate(resolve));

	expect(reset).not.toHaveBeenCalled();
	pause.release();
	await expect(searching).resolves.toMatchObject({ kind: "success" });
	await expect(rebuilding).resolves.toMatchObject({ outcome: "rebuilt" });
	reset.mockRestore();
});

it.each([
	{ documentIds: [], confirmed: true },
	{ documentIds: ["doc_duplicate", "doc_duplicate"], confirmed: true },
	{ documentIds: ["doc_unknown"], confirmed: true },
	{ documentIds: Array.from({ length: 51 }, (_, index) => `doc_${index}`), confirmed: true },
])("rejects invalid removal input before mutation", async (request) => {
	const app = await makeLayer2Container();
	await app.seedActive("guide.md", "# Guide\ntext");
	const active = (await app.registry.listActive())[0];
	if (active === undefined) throw new Error("Expected an active document.");

	const report = await app.corpus.remove(request as never);

	expect(report).toMatchObject({ outcome: "failed", documentCount: 0 });
	expect((await app.registry.getActive(active.documentId))?.versionId).toBe(active.activeVersionId);
});

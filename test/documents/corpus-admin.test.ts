import { createHash } from "node:crypto";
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
import type {
	ChunkId,
	CorpusAdminServiceLike,
	EmbeddingProvider,
	IndexedChunk,
} from "../../src/domain/contracts.js";
import type {
	ChunkingInput,
	DocumentChunker,
} from "../../src/documents/docling-worker-client.js";
import type { DoclingChunkDraft } from "../../src/documents/docling-chunks.js";
import {
	CountingFakeEmbeddingProvider,
	makeLayer2Container,
	makeLegacyLayer1Container,
	replaceLanceChunk,
	seedIndexedNeverActive,
	writeFixture,
} from "../helpers.js";

import { FixedDocumentChunker } from "../fixtures/fixed-document-chunker.js";

const windows = process.platform === "win32";

async function seedCurrent(app: Awaited<ReturnType<typeof makeLayer2Container>>, name: string, text: string) {
	const work = await seedIndexedNeverActive({ ...app, chunker: new FixedDocumentChunker() }, name, text, true);
	await app.registry.recordVerification(work.versionId, 1);
	return (await app.registry.activateReady(work.versionId)).ready;
}

type CorpusContainer = {
	readonly corpus: CorpusAdminServiceLike;
};

class RecordingRebuildChunker implements DocumentChunker {
	readonly inputs: ChunkingInput[] = [];
	openCalls = 0;
	closeCalls = 0;

	public constructor(
		private readonly chunk: (input: ChunkingInput) => Promise<readonly DoclingChunkDraft[]> =
			async (input) => [{
				chunkId: "docling-rebuild-chunk" as ChunkId,
				versionId: input.versionId,
				text: "Canonical Docling body.",
				embeddingText: "Document heading\nCanonical Docling body.",
				tokenCount: 7,
				headingPath: ["Document heading"],
				characterStart: 0,
				characterEnd: 23,
				lineStart: 1,
				lineEnd: 1,
			}],
	) {}

	openSession() {
		this.openCalls += 1;
		return {
			chunk: async (input: ChunkingInput): Promise<readonly DoclingChunkDraft[]> => {
				this.inputs.push(input);
				return this.chunk(input);
			},
			close: async (): Promise<void> => {
				this.closeCalls += 1;
			},
		};
	}
}

class RecordingEmbeddingProvider implements EmbeddingProvider {
	readonly provider = "fake" as const;
	readonly model = "recording-fake";
	readonly dimensions: 1536 = 1536;
	readonly inputs: string[][] = [];
	private readonly fake = new DeterministicFakeEmbeddingProvider();

	async embed(texts: readonly string[]): Promise<Float32Array[]> {
		this.inputs.push([...texts]);
		return this.fake.embed(texts);
	}
}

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
		batch: { kind: "supplied", label: "Fixture" },
		documentId: copy.documentId,
		versionId: copy.versionId,
		mnemonic: `mnemonic_${copy.versionId}`,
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
		mnemonics: [`  ${active.mnemonic}\n`],
		confirmed: false,
	});

	expect(report).toMatchObject({
		outcome: "confirmation_required",
		documentCount: 1,
		mnemonics: [active.mnemonic],
	});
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

it("uses one Docling session only for a confirmed rebuild and indexes canonical Docling text", async () => {
	const chunker = new RecordingRebuildChunker();
	const embeddings = new RecordingEmbeddingProvider();
	const app = await makeLayer2Container({ documentChunker: chunker, embeddings });
	const guide = await seedCurrent(app, "guide.md", "# Guide\r\nSource.");
	await seedCurrent(app, "notes.md", "# Notes\nMore source.");
	embeddings.inputs.length = 0;

	expect(await app.corpus.rebuild({ confirmed: false })).toMatchObject({
		outcome: "confirmation_required",
		documentCount: 2,
	});
	expect(chunker.openCalls).toBe(0);

	expect(await app.corpus.rebuild({ confirmed: true })).toMatchObject({
		outcome: "rebuilt",
		documentCount: 2,
	});
	expect(chunker.openCalls).toBe(1);
	expect(chunker.closeCalls).toBe(1);
	expect(chunker.inputs).toEqual([
		{
			text: "# Guide\nSource.",
			mediaType: "text/markdown",
			versionId: guide.versionId,
			maxTokens: 1024,
		},
		{
			text: "# Notes\nMore source.",
			mediaType: "text/markdown",
			versionId: expect.any(String),
			maxTokens: 1024,
		},
	]);
	expect(embeddings.inputs).toEqual([
		["Document heading\nCanonical Docling body."],
		["Document heading\nCanonical Docling body."],
	]);
	const [vector] = await new DeterministicFakeEmbeddingProvider().embed([
		"Document heading\nCanonical Docling body.",
	]);
	if (vector === undefined) throw new Error("Expected a deterministic vector.");
	const [hit] = await app.index.search(vector, 1);
	expect(hit).toMatchObject({
		text: "Canonical Docling body.",
		chunkingVersion: createLayer2Fingerprint().chunkingVersion,
	});

	expect(await app.corpus.remove({ mnemonics: [guide.mnemonic], confirmed: true })).toMatchObject({
		outcome: "removed",
	});
	expect(chunker.openCalls).toBe(1);
});

it("closes the Docling session and preserves the rebuild failure fence on chunking failure", async () => {
	const chunker = new RecordingRebuildChunker(async () => {
		throw new Error("private Docling worker failure");
	});
	const app = await makeLayer2Container({ documentChunker: chunker });
	const active = await seedCurrent(app, "guide.md", "# Guide\nSource.");

	expect(await app.corpus.rebuild({ confirmed: true })).toEqual({
		outcome: "failed",
		documentCount: 1,
		errors: [{
			code: "ARCHIVIST_REBUILD_FAILED",
			message: "The corpus rebuild failed.",
		}],
		legacyIncompleteCount: 0,
	});
	expect(chunker.openCalls).toBe(1);
	expect(chunker.closeCalls).toBe(1);
	expect(await app.registry.readRebuildOperation()).toMatchObject({
		state: "failed",
		stableErrorCode: "ARCHIVIST_REBUILD_FAILED",
	});
	expect(await app.sources.exists(active.documentId, active.versionId)).toBe(true);
	expect(await app.health.status()).toMatchObject({ health: "blocked" });
});

it("uses only the safe rebuild preview for an unconfirmed rebuild", async () => {
	const app = await makeLegacyLayer1Container();
	const corpus = new CorpusAdminService({
		layout: app.layout,
		mnemonics: app.mnemonics,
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
		chunker: app.chunker,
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



it("inactivates removal before idempotent source and vector cleanup", async () => {
	const app = await makeLayer2Container();
	await app.seedActive("guide.md", "# Guide\ntext");
	const active = (await app.registry.listActive())[0];
	if (active === undefined) throw new Error("Expected an active document.");

	const report = await app.corpus.remove({
		mnemonics: [active.mnemonic],
		confirmed: true,
	});

	expect(report).toMatchObject({
		outcome: "removed",
		documentCount: 1,
		mnemonics: [active.mnemonic],
	});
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
		batch: { kind: "supplied", label: "Fixture" },
		documentId: active.documentId,
		versionId: "ver_admin_race_pending",
		mnemonic: "mnemonic_ver_admin_race_pending",
		normalizedName: active.normalizedName,
		displayName: active.displayName,
		contentHash: "hash_admin_race_pending",
		mediaType: "text/markdown",
		expectedChunkCount: 0,
		indexFingerprint: app.layout.fingerprint.value,
		expectedActiveVersionId: active.activeVersionId,
	});

	expect(await app.corpus.remove({ mnemonics: [active.mnemonic], confirmed: true })).toEqual({
		outcome: "failed",
		documentCount: 0,
		mnemonics: [],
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
		mnemonics: app.mnemonics,
		registry: app.registry,
		index: app.index,
		sources: app.sources,
		embeddings: app.embeddings,
		chunker: app.chunker,
		health: app.health,
		cleanup: new Proxy(app.cleanup, {
			get(target, property, receiver) {
				if (property === "run") return async () => { throw new Error("private cleanup failure"); };
				return Reflect.get(target, property, receiver);
			},
		}),
	});

	expect(await corpus.remove({ mnemonics: [active.mnemonic], confirmed: true })).toEqual({
		outcome: "removed",
		documentCount: 1,
		mnemonics: [active.mnemonic],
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
	const app = await makeLayer2Container();
	await seedCurrent(app, "guide.md", "# Guide\nrebuild source");
	const sourceIndex = app.index;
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
		mnemonics: app.mnemonics,
		registry: app.registry,
		index,
		sources: app.sources,
		embeddings: app.embeddings,
		chunker: app.chunker,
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

it("fails rebuild before replacing index rows when service mnemonic verification fails", async () => {
	const app = await makeLayer2Container();
	await app.seedActive("guide.md", "# Guide\nsource");
	const [active] = await app.registry.listManagedActiveVersions();
	if (active === undefined) throw new Error("Expected an active document version.");
	const expected = await app.registry.expectedChunks(active.versionId);
	const originalChunkCount = active.actualChunkCount;
	const administration = new CorpusAdminService({
		layout: app.layout,
		mnemonics: app.mnemonics,
		registry: new Proxy(app.registry, {
			get(target, property, receiver) {
				if (property === "listManagedActiveVersions") {
					return async () => [{
						...active,
						mnemonic: app.mnemonics.fromContentHash(
							createHash("sha256").update("different content").digest("hex"),
						),
					}];
				}
				return Reflect.get(target, property, receiver);
			},
		}),
		index: app.index,
		sources: app.sources,
		embeddings: app.embeddings,
		chunker: app.chunker,
		health: app.health,
		cleanup: app.cleanup,
	});

	const report = await administration.rebuild({ confirmed: true });

	expect(report).toMatchObject({
		outcome: "failed",
		errors: [{ code: "ARCHIVIST_REBUILD_FAILED" }],
	});
	expect((await app.index.verify(active.versionId, expected, app.layout.fingerprint)).actualChunkCount)
		.toBe(originalChunkCount);
});

it.skipIf(windows)("rebuilds an empty legacy corpus in place", async () => {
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

it.skipIf(windows)("rebuilds the one target from managed sources and becomes exact v2", async () => {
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

it.runIf(windows).each(["legacy", "missing"])("rejects a %s Windows profile before resetting the index", async (state) => {
	const app = await makeLegacyLayer1Container();
	const active = await app.seedLegacyActive("guide.md", "# Guide\nprotected evidence");
	const originalProfile = await readFile(app.layout.profilePath);
	const fingerprint = await app.index.readFingerprint();
	if (state === "missing") await unlink(app.layout.profilePath);
	const reset = vi.spyOn(app.index, "resetForConfirmedRebuild");

	expect(await app.corpus.rebuild({ confirmed: true })).toMatchObject({ outcome: "failed" });
	expect(reset).not.toHaveBeenCalled();
	expect(await app.registry.readRebuildOperation()).toBeUndefined();
	expect(await app.index.readFingerprint()).toEqual(fingerprint);
	expect(await app.registry.readFingerprint()).toEqual(fingerprint);
	expect((await app.registry.getActive(active.documentId))?.versionId).toBe(active.versionId);
	if (state === "missing") {
		await expect(stat(app.layout.profilePath)).rejects.toMatchObject({ code: "ENOENT" });
	} else {
		expect(await readFile(app.layout.profilePath)).toEqual(originalProfile);
	}
});

it.skipIf(windows)("repairs a missing profile only after a confirmed rebuild verifies the target", async () => {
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
	const reset = vi.spyOn(app.index, "resetForConfirmedRebuild");

	const report = await app.corpus.rebuild({ confirmed: true });

	expect(report).toEqual({
		outcome: "failed",
		documentCount: windows ? 0 : 1,
		errors: [{
			code: "ARCHIVIST_REBUILD_FAILED",
			message: "The corpus rebuild failed.",
		}],
		legacyIncompleteCount: 0,
	});
	expect(reset).not.toHaveBeenCalled();
	expect(JSON.stringify(report)).not.toContain("private malformed profile");
	expect(await readFile(app.layout.profilePath)).toEqual(malformed);
	expect(
		(await readdir(dirname(app.layout.profilePath))).filter((name) =>
			name.startsWith(".profile."),
		),
	).toEqual([]);
});

it.skipIf(windows)("repairs a missing profile on fresh confirmation after manual malformed-profile removal", async () => {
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
		mnemonics: app.mnemonics,
		registry: app.registry,
		index: app.index,
		sources: app.sources,
		embeddings,
		chunker: app.chunker,
		health: app.health,
		cleanup: app.cleanup,
		replaceProfile,
	});

	expect(await corpus.rebuild({ confirmed: true })).toEqual({
		outcome: "failed",
		documentCount: windows ? 0 : 1,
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

it.skipIf(windows)("preserves a missing profile when target verification fails before replacement", async () => {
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
		mnemonics: app.mnemonics,
		registry: app.registry,
		index,
		sources: app.sources,
		embeddings: app.embeddings,
		chunker: app.chunker,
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
	const chunker = new RecordingRebuildChunker(async (input) =>
		Array.from({ length: 33 }, (_, index) => {
			const text = `Rebuild chunk ${index}.`;
			return {
				chunkId: `rebuild-batch-chunk-${index}` as ChunkId,
				versionId: input.versionId,
				text,
				embeddingText: `Rebuild heading\n${text}`,
				tokenCount: 4,
				headingPath: ["Rebuild heading"],
				characterStart: index * 20,
				characterEnd: index * 20 + text.length,
				lineStart: index + 1,
				lineEnd: index + 1,
			};
		}));
	const app = await makeLayer2Container({ embeddings, documentChunker: chunker });
	await seedCurrent(app, "guide.md", "# Guide\nFixed rebuild batching source.");
	embeddings.batchSizes.length = 0;

	expect(await app.corpus.rebuild({ confirmed: true })).toMatchObject({ outcome: "rebuilt" });
	expect(embeddings.batchSizes).toEqual([32, 1]);
});

it("keeps a failed rebuild blocked until a fresh confirmation restarts from managed sources", async () => {
	const app = await makeLayer2Container();
	const active = await seedCurrent(app, "guide.md", "# Guide\ntext");
	let fail = true;
	const corpus = new CorpusAdminService({
		layout: app.layout,
		mnemonics: app.mnemonics,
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
		chunker: app.chunker,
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
		mnemonics: app.mnemonics,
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
		chunker: app.chunker,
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

it("leaves stores unchanged when rebuild operation creation fails", async () => {
	const app = await makeLayer2Container();
	const active = await seedCurrent(app, "guide.md", "# Guide\ntext");
	const fingerprint = await app.registry.readFingerprint();
	const beginRebuild = vi.fn(async () => { throw new Error("private begin failure"); });
	const corpus = new CorpusAdminService({
		layout: app.layout,
		mnemonics: app.mnemonics,
		registry: new Proxy(app.registry, {
			get(target, property, receiver) {
				if (property === "beginRebuild") return beginRebuild;
				return Reflect.get(target, property, receiver);
			},
		}),
		index: (app as unknown as { readonly index: LanceChunkIndex }).index,
		sources: app.sources,
		embeddings: app.embeddings,
		chunker: app.chunker,
		health: app.health,
		cleanup: app.cleanup,
	});

	expect(await corpus.rebuild({ confirmed: true })).toMatchObject({ outcome: "failed" });
	expect(beginRebuild).toHaveBeenCalledOnce();
	expect(await app.registry.readRebuildOperation()).toBeUndefined();
	expect(await readCorpusProfile(app.layout)).toEqual(fingerprint);
	expect(await app.registry.readFingerprint()).toEqual(fingerprint);
	expect(await app.index.readFingerprint()).toEqual(fingerprint);
	expect((await app.registry.getActive(active.documentId))?.versionId).toBe(active.versionId);
});

it.each([
	"reset",
	"hash",
	"chunk",
	"embed",
	"index",
	"verify",
	...(windows ? [] : ["profile"] as const),
	"registry completion",
] as const)("retains sources and blocks the corpus when rebuild %s fails", async (stage) => {
	const app = await makeLayer2Container();
	const active = await seedCurrent(app, "guide.md", "# Guide\ntext");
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
		mnemonics: app.mnemonics,
		registry,
		index,
		sources,
		embeddings,
		chunker: stage === "chunk"
			? new RecordingRebuildChunker(async () => [])
			: app.chunker,
		health: app.health,
		cleanup: app.cleanup,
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
	const app = await makeLayer2Container();
	const active = await seedCurrent(app, "guide.md", "# Guide\ntext");
	let enteredResolve: (() => void) | undefined;
	let releaseResolve: (() => void) | undefined;
	let paused = false;
	const entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
	const corpus = new CorpusAdminService({
		layout: app.layout,
		mnemonics: app.mnemonics,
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
		chunker: app.chunker,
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
	expect(await app.corpus.remove({ mnemonics: [active.mnemonic], confirmed: true })).toMatchObject({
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
		mnemonics: app.mnemonics,
		registry: new Proxy(app.registry, {
			get(target, property, receiver) {
				if (property === "findActiveByMnemonic") return async () => { throw new Error("private preview failure"); };
				return Reflect.get(target, property, receiver);
			},
		}),
		index: app.index,
		sources: app.sources,
		embeddings: app.embeddings,
		chunker: app.chunker,
		health: app.health,
		cleanup: app.cleanup,
	});

	expect(await corpus.remove({ mnemonics: ["senso-udell-coarb-3389"], confirmed: false })).toEqual({
		outcome: "failed",
		documentCount: 0,
		mnemonics: [],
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
		mnemonics: app.mnemonics,
		registry: new Proxy(app.registry, {
			get(target, property, receiver) {
				if (property === "rebuildPreview") return async () => { throw new Error("private preview failure"); };
				return Reflect.get(target, property, receiver);
			},
		}),
		index: (app as unknown as { readonly index: LanceChunkIndex }).index,
		sources: app.sources,
		embeddings: app.embeddings,
		chunker: app.chunker,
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
	const app = await makeLayer2Container();
	const corpus = new CorpusAdminService({
		layout: app.layout,
		mnemonics: app.mnemonics,
		registry: new Proxy(app.registry, {
			get(target, property, receiver) {
				if (property === "rebuildPreview") return async () => { throw new Error("confirmed rebuild must not preview"); };
				return Reflect.get(target, property, receiver);
			},
		}),
		index: (app as unknown as { readonly index: LanceChunkIndex }).index,
		sources: app.sources,
		embeddings: app.embeddings,
		chunker: app.chunker,
		health: app.health,
		cleanup: app.cleanup,
	});

	expect(await corpus.rebuild({ confirmed: true })).toMatchObject({ outcome: "rebuilt", documentCount: 0 });
});

it("keeps the failed rebuild fence when the final fingerprint agreement check fails", async () => {
	const app = await makeLayer2Container();
	const active = await seedCurrent(app, "guide.md", "# Guide\ntext");
	const corpus = new CorpusAdminService({
		layout: app.layout,
		mnemonics: app.mnemonics,
		registry: new Proxy(app.registry, {
			get(target, property, receiver) {
				if (property === "readFingerprint") return async () => { throw new Error("private agreement failure"); };
				return Reflect.get(target, property, receiver);
			},
		}),
		index: (app as unknown as { readonly index: LanceChunkIndex }).index,
		sources: app.sources,
		embeddings: app.embeddings,
		chunker: app.chunker,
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
	const app = await makeLayer2Container();
	const target = createLayer2Fingerprint();
	const corpus = new CorpusAdminService({
		layout: app.layout,
		mnemonics: app.mnemonics,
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
		chunker: app.chunker,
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
	const app = await makeLayer2Container();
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
		mnemonics: app.mnemonics,
		registry: app.registry,
		index: app.index,
		sources: app.sources,
		embeddings: app.embeddings,
		chunker: app.chunker,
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
	{ mnemonics: [], confirmed: true },
	{ mnemonics: ["senso-udell-coarb-3389", "senso-udell-coarb-3389"], confirmed: true },
	{ mnemonics: ["senso-udell-coarb-0000"], confirmed: true },
	{ mnemonics: ["senso-udell-coarb-3389", " senso-udell-coarb-3389\n"], confirmed: true },
	{ mnemonics: Array.from({ length: 51 }, () => "senso-udell-coarb-3389"), confirmed: true },
])("rejects invalid removal input before mutation", async (request) => {
	const app = await makeLayer2Container();
	await app.seedActive("guide.md", "# Guide\ntext");
	const active = (await app.registry.listActive())[0];
	if (active === undefined) throw new Error("Expected an active document.");

	const report = await app.corpus.remove(request as never);

	expect(report).toMatchObject({ outcome: "failed", documentCount: 0 });
	expect((await app.registry.getActive(active.documentId))?.versionId).toBe(active.activeVersionId);
});

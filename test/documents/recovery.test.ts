import { createHash } from "node:crypto";
import { link, readFile, symlink, unlink, writeFile } from "node:fs/promises";
import { createArchivistContainer } from "../../src/app/container.js";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { CleanupService } from "../../src/documents/cleanup-service.js";
import {
	RECOVERY_ITEM_LIMIT,
	RecoveryService,
} from "../../src/documents/recovery-service.js";
import type { ChunkId, DocumentId, IndexFingerprint, VersionId } from "../../src/domain/contracts.js";
import type { DoclingChunkDraft } from "../../src/documents/docling-chunks.js";
import type {
	ChunkingInput,
	DocumentChunker,
} from "../../src/documents/docling-worker-client.js";
import { DeterministicFakeEmbeddingProvider } from "../../src/embeddings/fake.js";
import {
	createSchema1InterruptedCorpusFixture,
	fixedDoclingDraft,
	expectedIdentity,
	indexedChunk,
	makeLayer2Container,
	mnemonicIdentity,
	seedIndexedNeverActive,
	replaceLanceChunk,
	temporaryLayout,
	writeFixture,
} from "../helpers.js";
import { ensureCorpusProfile } from "../../src/config/profile.js";
import { createLayer1Fingerprint, createLayer2Fingerprint } from "../../src/config/fingerprint.js";
import { DatabaseSync } from "node:sqlite";
import { ManagedSourceStore } from "../../src/documents/managed-source.js";
import { LanceChunkIndex } from "../../src/storage/lance-index.js";
import { nonVectorChunkPayloadDigest } from "../../src/storage/chunk-payload.js";
import { SqliteCorpusRegistry } from "../../src/storage/registry.js";

class CountingFakeEmbeddingProvider extends DeterministicFakeEmbeddingProvider {
	public calls = 0;

	override async embed(texts: readonly string[]): Promise<Float32Array[]> {
		this.calls += 1;
		return super.embed(texts);
	}
}

function canonicalRecoveryChunks(input: ChunkingInput): readonly DoclingChunkDraft[] {
	return [{
		chunkId: `docling_${input.versionId}` as ChunkId,
		versionId: input.versionId,
		text: input.text,
		embeddingText: `Context: ${input.text}`,
		tokenCount: 3,
		headingPath: [`Docling ${input.mediaType}`],
		characterStart: 0,
		characterEnd: input.text.length,
		lineStart: 1,
		lineEnd: input.text.split("\n").length,
	}];
}

class RecordingRecoveryChunker implements DocumentChunker {
	public openCalls = 0;
	public closeCalls = 0;
	public readonly inputs: ChunkingInput[] = [];

	public constructor(
		private readonly produce: (
			input: ChunkingInput,
		) => Promise<readonly DoclingChunkDraft[]> | readonly DoclingChunkDraft[] =
			canonicalRecoveryChunks,
	) {}

	public openSession() {
		this.openCalls += 1;
		return {
			chunk: async (input: ChunkingInput) => {
				this.inputs.push(input);
				return this.produce(input);
			},
			close: async () => {
				this.closeCalls += 1;
			},
		};
	}

	public reset(): void {
		this.openCalls = 0;
		this.closeCalls = 0;
		this.inputs.length = 0;
	}
}

function recoveryFor(app: Awaited<ReturnType<typeof makeLayer2Container>>): RecoveryService {
	return app.recovery;
}

function expectedIdentitiesFromChunks(
	contents: string,
	documentId: DocumentId,
	versionId: VersionId,
	fingerprint: IndexFingerprint,
	chunks: readonly DoclingChunkDraft[],
): readonly { chunkId: string; rowId: string; payloadDigest: string }[] {
	const contentHash = createHash("sha256").update(contents).digest("hex");
	return chunks.map((chunk) => ({
		chunkId: chunk.chunkId,
		rowId: `${versionId}_${chunk.chunkId}`,
		payloadDigest: nonVectorChunkPayloadDigest({
			rowId: `${versionId}_${chunk.chunkId}`,
			documentId,
			versionId,
			chunkId: chunk.chunkId,
			text: chunk.text,
			headingPath: chunk.headingPath,
			characterStart: chunk.characterStart,
			characterEnd: chunk.characterEnd,
			lineStart: chunk.lineStart,
			lineEnd: chunk.lineEnd,
			contentHash,
			chunkingVersion: fingerprint.chunkingVersion,
			indexFingerprint: fingerprint.value,
		}),
	}));
}

it("cleans a stale indexed replacement after reopen without retiring the winner", async () => {
	const embeddings = new CountingFakeEmbeddingProvider();
	const app = await makeLayer2Container({ embeddings });
	const original = await seedIndexedNeverActive(app, "race.md", "original");
	await app.recovery.recover();
	const replacement = { documentId: original.documentId, expectedActiveVersionId: original.versionId, documentName: "race.md" };
	const loser = await seedIndexedNeverActive(app, "loser.md", "loser", false, "text/markdown", replacement);
	const winner = await seedIndexedNeverActive(app, "winner.md", "winner", false, "text/markdown", replacement);
	await app.sources.finalize(winner.documentId, winner.versionId);
	await app.registry.recordVerification(winner.versionId, 1);
	await app.registry.activateReady(winner.versionId);
	app.registry.close();
	const registry = await SqliteCorpusRegistry.open(app.layout.registryPath, app.mnemonics, app.layout.fingerprint);
	try {
		const cleanup = new CleanupService({ registry, index: app.index, sources: app.sources });
		const recovery = new RecoveryService({ layout: app.layout, mnemonics: app.mnemonics, registry, index: app.index, sources: app.sources, chunker: app.chunker, cleanup });
		const report = await recovery.recover();
		expect(report).toMatchObject({ activatedVersions: 0, failedVersions: 1 });
		expect(await registry.listActiveVersionIds()).toEqual([winner.versionId]);
		expect(await registry.counts()).toEqual({ incompleteVersionCount: 0, pendingCleanupCount: 0 });
		expect(embeddings.calls).toBe(0);
		expect(await registry.getActive(loser.documentId)).toMatchObject({ versionId: winner.versionId });
		const hits = await app.index.search(new Float32Array([1, ...Array(1535).fill(0)]), 10);
		expect(hits.map((hit) => hit.versionId)).toEqual([winner.versionId]);
	} finally {
		registry.close();
	}
});

it("processes at most 25 incomplete versions and makes no embedding call", async () => {
	const embeddings = new CountingFakeEmbeddingProvider();
	const app = await makeLayer2Container({ embeddings });
	for (let index = 0; index < RECOVERY_ITEM_LIMIT + 1; index += 1) {
		const versionId = `ver_incomplete_${index}` as VersionId;
		await app.registry.createPending({
			batch: { kind: "supplied", label: "Fixture" },
			documentId: `doc_incomplete_${index}`,
			versionId,
			mnemonic: `mnemonic_${versionId}`,
			normalizedName: `incomplete-${index}.md`,
			displayName: `incomplete-${index}.md`,
			contentHash: `hash_${versionId}`,
			mediaType: "text/markdown",
			expectedChunkCount: 0,
			indexFingerprint: app.layout.fingerprint.value,
		});
		await app.registry.markState(versionId, "copied");
	}

	const report = await recoveryFor(app).recover();

	expect(report.inspectedVersions).toBe(RECOVERY_ITEM_LIMIT);
	expect(report.failedVersions).toBe(RECOVERY_ITEM_LIMIT);
	expect(report.workRemaining).toBe(true);
	expect(embeddings.calls).toBe(0);
});

it("does not open a chunking session for indexed work that is not resumable", async () => {
	const embeddings = new CountingFakeEmbeddingProvider();
	const chunker = new RecordingRecoveryChunker();
	const app = await makeLayer2Container({ embeddings, documentChunker: chunker });
	const work = await seedIndexedNeverActive(
		app,
		"not-resumable.md",
		"# Not resumable\nsource",
	);
	const database = new DatabaseSync(app.layout.registryPath);
	try {
		database.prepare("UPDATE document_versions SET actual_chunk_count = 2 WHERE version_id = ?")
			.run(work.versionId);
	} finally {
		database.close();
	}
	chunker.reset();

	const report = await recoveryFor(app).recover();

	expect(report).toMatchObject({
		inspectedVersions: 1,
		activatedVersions: 0,
		failedVersions: 1,
	});
	expect(chunker.openCalls).toBe(0);
	expect(chunker.closeCalls).toBe(0);
	expect(embeddings.calls).toBe(0);
});

it("reuses one lazy session to reproduce canonical Markdown and text payloads without embedding", async () => {
	const embeddings = new CountingFakeEmbeddingProvider();
	const chunker = new RecordingRecoveryChunker();
	const app = await makeLayer2Container({ embeddings, documentChunker: chunker });
	const markdown = await seedIndexedNeverActive(
		app,
		"a-recovery.md",
		"# Markdown\r\ncanonical source",
	);
	const plain = await seedIndexedNeverActive(
		app,
		"b-recovery.txt",
		"Plain canonical source",
		false,
		"text/plain",
	);
	chunker.reset();

	const report = await recoveryFor(app).recover();

	expect(report).toMatchObject({
		inspectedVersions: 2,
		activatedVersions: 2,
		failedVersions: 0,
	});
	expect(chunker.openCalls).toBe(1);
	expect(chunker.closeCalls).toBe(1);
	expect(chunker.inputs).toEqual([
		{
			text: "# Markdown\ncanonical source",
			mediaType: "text/markdown",
			versionId: markdown.versionId,
			maxTokens: 1024,
		},
		{
			text: "Plain canonical source",
			mediaType: "text/plain",
			versionId: plain.versionId,
			maxTokens: 1024,
		},
	]);
	expect(embeddings.calls).toBe(0);
	expect((await app.registry.getActive(markdown.documentId))?.versionId)
		.toBe(markdown.versionId);
	expect((await app.registry.getActive(plain.documentId))?.versionId)
		.toBe(plain.versionId);
	await expect(app.index.verify(
		plain.versionId,
		await app.registry.expectedChunks(plain.versionId),
		app.layout.fingerprint,
	)).resolves.toMatchObject({ actualChunkCount: 1 });
});

it("closes the shared session and keeps failure cleanup when Docling reconstruction fails", async () => {
	const embeddings = new CountingFakeEmbeddingProvider();
	const app = await makeLayer2Container({ embeddings });
	const work = await seedIndexedNeverActive(
		app,
		"worker-failure.md",
		"# Worker failure\nsource",
	);
	const expected = await app.registry.expectedChunks(work.versionId);
	const chunker = new RecordingRecoveryChunker(async () => {
		throw new Error("injected Docling failure");
	});
	const recovery = new RecoveryService({
		layout: app.layout,
		mnemonics: app.mnemonics,
		registry: app.registry,
		index: app.index,
		sources: app.sources,
		chunker,
		cleanup: app.cleanup,
	});

	const report = await recovery.recover();

	expect(report).toMatchObject({
		inspectedVersions: 1,
		activatedVersions: 0,
		failedVersions: 1,
	});
	expect(chunker.openCalls).toBe(1);
	expect(chunker.closeCalls).toBe(1);
	expect(embeddings.calls).toBe(0);
	expect(await app.registry.getActive(work.documentId)).toBeUndefined();
	expect(await app.sources.exists(work.documentId, work.versionId)).toBe(false);
	await expect(app.index.verify(work.versionId, expected, app.layout.fingerprint))
		.rejects.toMatchObject({ code: "ARCHIVIST_INDEX_VERIFY_MISMATCH" });
});

it("fails a malformed incomplete fingerprint and continues later records", async () => {
	const app = await makeLayer2Container();
	for (const versionId of ["ver_a_malformed", "ver_z_valid"] as const) {
		await app.registry.createPending({
			batch: { kind: "supplied", label: "Fixture" },
			documentId: `doc_${versionId}`,
			versionId,
			mnemonic: `mnemonic_${versionId}`,
			normalizedName: `${versionId}.md`,
			displayName: `${versionId}.md`,
			contentHash: `hash_${versionId}`,
			mediaType: "text/markdown",
			expectedChunkCount: 0,
			indexFingerprint: app.layout.fingerprint.value,
		});
		await app.registry.markState(versionId, "copied");
	}
	const database = new DatabaseSync(app.layout.registryPath);
	try {
		database.prepare("UPDATE document_versions SET index_fingerprint = ? WHERE version_id = ?")
			.run("malformed", "ver_a_malformed");
	} finally {
		database.close();
	}
	const recovery = new RecoveryService({
		layout: app.layout,
		mnemonics: app.mnemonics,
		registry: app.registry,
		index: app.index,
		sources: app.sources,
		chunker: app.chunker,
		cleanup: {
			async run() {},
			async runPending() {
				throw new Error("Keep cleanup records for inspection.");
			},
		},
	});

	const report = await recovery.recover();

	expect(report).toMatchObject({ inspectedVersions: 2, failedVersions: 2 });
	expect(await app.registry.listIncomplete(RECOVERY_ITEM_LIMIT)).toEqual([]);
	expect((await app.registry.listPendingCleanup(RECOVERY_ITEM_LIMIT))
		.map((record) => record.versionId)
		.sort()).toEqual(["ver_a_malformed", "ver_z_valid"]);
});

it("fails a checksum-valid mnemonic mismatch and cleans staged source and index rows", async () => {
	const app = await makeLayer2Container();
	const work = await seedIndexedNeverActive(app, "mnemonic-mismatch.md", "# Mismatch\nsource");
	const expected = await app.registry.expectedChunks(work.versionId);
	const mismatchedMnemonic = app.mnemonics.fromContentHash(
		createHash("sha256").update("different content").digest("hex"),
	);
	const database = new DatabaseSync(app.layout.registryPath);
	try {
		database.prepare("UPDATE document_versions SET mnemonic = ? WHERE version_id = ?")
			.run(mismatchedMnemonic, work.versionId);
	} finally {
		database.close();
	}

	vi.spyOn(app.registry, "activateReady").mockResolvedValue({ ready: undefined as never });
	const report = await recoveryFor(app).recover();

	expect(report).toMatchObject({
		inspectedVersions: 1,
		activatedVersions: 0,
		failedVersions: 1,
	});
	expect(await app.registry.listIncomplete(RECOVERY_ITEM_LIMIT)).toEqual([]);
	expect((await app.registry.counts()).pendingCleanupCount).toBe(0);
	expect(await app.sources.exists(work.documentId, work.versionId)).toBe(false);
	await expect(app.sources.readStaged(work.documentId, work.versionId)).rejects.toThrow(
		"Managed source does not exist.",
	);
	await expect(app.index.verify(work.versionId, expected, app.layout.fingerprint))
		.rejects.toMatchObject({ code: "ARCHIVIST_INDEX_VERIFY_MISMATCH" });
});

it("isolates a SQL-corrupted uppercase expected digest, schedules cleanup, and activates a later indexed version without embedding", async () => {
	const embeddings = new CountingFakeEmbeddingProvider();
	const app = await makeLayer2Container({ embeddings });
	const malformed = await seedIndexedNeverActive(
		app,
		"a-malformed-digest.md",
		"# Malformed\nsource",
	);
	const valid = await seedIndexedNeverActive(
		app,
		"z-valid-indexed.md",
		"# Valid\nsource",
	);
	const malformedDigest = "A".repeat(64);
	const database = new DatabaseSync(app.layout.registryPath);
	try {
		database.prepare("UPDATE expected_chunk_identities SET payload_digest = ? WHERE version_id = ?")
			.run(malformedDigest, malformed.versionId);
	} finally {
		database.close();
	}
	const recovery = new RecoveryService({
		layout: app.layout,
		mnemonics: app.mnemonics,
		registry: app.registry,
		index: app.index,
		sources: app.sources,
		chunker: app.chunker,
		cleanup: {
			async run() {},
			async runPending() {
				throw new Error("Keep cleanup records for inspection.");
			},
		},
	});

	const report = await recovery.recover();

	expect(report).toMatchObject({
		inspectedVersions: 2,
		activatedVersions: 1,
		failedVersions: 1,
	});
	expect(JSON.stringify(report)).not.toContain(malformedDigest);
	expect(embeddings.calls).toBe(0);
	expect(await app.registry.getActive(malformed.documentId)).toBeUndefined();
	expect((await app.registry.getActive(valid.documentId))?.versionId).toBe(valid.versionId);
	expect(await app.registry.listIncomplete(RECOVERY_ITEM_LIMIT)).toEqual([]);
	expect(await app.registry.listPendingCleanup(RECOVERY_ITEM_LIMIT)).toMatchObject([{
		kind: "failed_version",
		documentId: malformed.documentId,
		versionId: malformed.versionId,
		step: "pending",
	}]);
	const inspection = new DatabaseSync(app.layout.registryPath);
	try {
		expect(inspection.prepare("SELECT stable_error_code FROM document_versions WHERE version_id = ?")
			.get(malformed.versionId)).toEqual({ stable_error_code: "ARCHIVIST_RECOVERY_FAILED" });
	} finally {
		inspection.close();
	}
});

it("leaves queued versions blocked when expected identity reads fail", async () => {
	const app = await makeLayer2Container();
	const version = await seedIndexedNeverActive(
		app,
		"expected-query-failure.md",
		"# Query failure\nsource",
	);
	const database = new DatabaseSync(app.layout.registryPath);
	try {
		database.exec("DROP TABLE expected_chunk_identities;");
	} finally {
		database.close();
	}
	const recovery = new RecoveryService({
		layout: app.layout,
		mnemonics: app.mnemonics,
		registry: app.registry,
		index: app.index,
		sources: app.sources,
		chunker: app.chunker,
		cleanup: {
			async run() {},
			async runPending() {
				throw new Error("Keep cleanup records for inspection.");
			},
		},
	});

	const report = await recovery.recover();

	expect(report).toMatchObject({
		inspectedVersions: 0,
		failedVersions: 0,
		workRemaining: true,
	});
	const inspection = new DatabaseSync(app.layout.registryPath);
	try {
		expect(inspection.prepare("SELECT state, stable_error_code FROM document_versions WHERE version_id = ?")
			.get(version.versionId)).toEqual({ state: "indexed", stable_error_code: null });
		expect(inspection.prepare("SELECT COUNT(*) AS count FROM cleanup_records").get())
			.toEqual({ count: 0 });
	} finally {
		inspection.close();
	}
});

it("locally verifies and activates staged and finalized indexed versions", async () => {
	const app = await makeLayer2Container();
	const staged = await seedIndexedNeverActive(app, "staged.md", "# Staged\ncomplete");
	const finalized = await seedIndexedNeverActive(app, "final.md", "# Final\ncomplete", true);

	const report = await recoveryFor(app).recover();

	expect(report.activatedVersions).toBe(2);
	expect((await app.registry.getActive(staged.documentId))?.versionId).toBe(staged.versionId);
	expect((await app.registry.getActive(finalized.documentId))?.versionId).toBe(finalized.versionId);
	expect(Buffer.from(await app.sources.readFinal(staged.documentId, staged.versionId)).toString()).toBe("# Staged\ncomplete");
});

it("fails recovery verification when raw Lance heading metadata differs from the persisted payload digest", async () => {
	const app = await makeLayer2Container();
	const contents = "# Heading\nsource";
	const work = await seedIndexedNeverActive(app, "heading-corruption.md", contents);
	const draft = fixedDoclingDraft({
		text: contents,
		mediaType: "text/markdown",
		versionId: work.versionId,
		maxTokens: 1024,
	});
	const bytes = await app.sources.readStaged(work.documentId, work.versionId);
	const original = {
		rowId: `${work.versionId}_${draft.chunkId}`,
		documentId: work.documentId,
		versionId: work.versionId,
		chunkId: draft.chunkId,
		text: draft.text,
		vector: new Float32Array([1, ...Array(1535).fill(0)]),
		headingPath: draft.headingPath,
		characterStart: draft.characterStart,
		characterEnd: draft.characterEnd,
		lineStart: draft.lineStart,
		lineEnd: draft.lineEnd,
		contentHash: createHash("sha256").update(bytes).digest("hex"),
		chunkingVersion: app.layout.fingerprint.chunkingVersion,
		indexFingerprint: app.layout.fingerprint.value,
	};
	app.index.close();
	await replaceLanceChunk(app.layout.lanceDbDir, original, {
		headingPath: ["Corrupted heading"],
	});
	const index = await LanceChunkIndex.open(app.layout.lanceDbDir);
	try {
		const cleanup = new CleanupService({ registry: app.registry, index, sources: app.sources });
		const report = await new RecoveryService({
			layout: app.layout,
			mnemonics: app.mnemonics,
			registry: app.registry,
			index,
			sources: app.sources,
			chunker: app.chunker,
			cleanup,
		}).recover();
		expect(report).toMatchObject({ activatedVersions: 0, failedVersions: 1 });
		expect(await app.registry.getActive(work.documentId)).toBeUndefined();
	} finally {
		index.close();
	}
});

it("preserves a destination found occupied by recovery after the staged name disappears", async () => {
	const app = await makeLayer2Container();
	const work = await seedIndexedNeverActive(app, "blocked.md", "# Pending\nnew evidence");
	const final = join(app.layout.sourcesDir, work.documentId, `${work.versionId}.md`);
	await writeFile(final, "existing destination", { flag: "wx", mode: 0o600 });
	vi.spyOn(app.cleanup, "runPending").mockResolvedValueOnce({ completed: 0, remaining: 1 });

	expect(await app.recovery.recover()).toMatchObject({ activatedVersions: 0, failedVersions: 1 });
	expect(await readFile(final, "utf8")).toBe("existing destination");
	await unlink(`${final}.staged`);
	expect(await app.recovery.recover()).toMatchObject({ completedCleanupRecords: 1, workRemaining: false });
	expect(await readFile(final, "utf8")).toBe("existing destination");
	expect(await app.registry.getActive(work.documentId)).toBeUndefined();
});

it.each(["missing", "present"])("preserves an occupied final across reopen with a %s staged name", async (stage) => {
	const app = await makeLayer2Container();
	const documentId = "doc_staged_only";
	const versionId = "ver_staged_only";
	const originalPath = await writeFixture(app.layout.home, "candidate.md", "staged candidate");
	await app.sources.stageFromOriginal({ originalPath, documentId, versionId, mediaType: "text/markdown" });
	const final = join(app.layout.sourcesDir, documentId, `${versionId}.md`);
	await writeFile(final, "existing destination", { flag: "wx", mode: 0o600 });
	const cleanupId = await app.registry.scheduleStagedSourceCleanup(documentId, versionId);
	if (stage === "missing") await unlink(`${final}.staged`);
	app.registry.close();

	const registry = await SqliteCorpusRegistry.open(app.layout.registryPath, app.mnemonics, app.layout.fingerprint);
	try {
		const cleanup = new CleanupService({ registry, index: app.index, sources: app.sources });
		const report = await cleanup.runPending(RECOVERY_ITEM_LIMIT);
		await expect(readFile(final, "utf8")).resolves.toBe("existing destination");
		await expect(app.sources.readStaged(documentId, versionId)).rejects.toThrow("Managed source does not exist.");
		expect(report).toEqual({ completed: 1, remaining: 0 });
		expect(await registry.getCleanup(cleanupId)).toBeUndefined();
	} finally {
		registry.close();
	}
});

it("recovers a crash after the final hard link but before the staged unlink", async () => {
	const app = await makeLayer2Container();
	const work = await seedIndexedNeverActive(app, "dual-name.md", "# Dual\nsource");
	const documentDir = join(app.layout.sourcesDir, work.documentId);
	await link(
		join(documentDir, `${work.versionId}.md.staged`),
		join(documentDir, `${work.versionId}.md`),
	);

	const report = await recoveryFor(app).recover();

	expect(report).toMatchObject({ activatedVersions: 1, failedVersions: 0 });
	expect((await app.registry.getActive(work.documentId))?.versionId).toBe(work.versionId);
	expect(Buffer.from(await app.sources.readFinal(work.documentId, work.versionId)).toString()).toBe("# Dual\nsource");
});

it.skipIf(process.platform === "win32")(
	"fails closed when an unsafe staged symlink coexists with a valid final during recovery",
	async () => {
		const app = await makeLayer2Container();
		const work = await seedIndexedNeverActive(app, "unsafe-dual.md", "# Unsafe\nsource");
		const documentDir = join(app.layout.sourcesDir, work.documentId);
		const staged = join(documentDir, `${work.versionId}.md.staged`);
		const final = join(documentDir, `${work.versionId}.md`);
		const outside = await writeFixture(app.layout.home, "outside.txt", "outside");
		await link(staged, final);
		await unlink(staged);
		await symlink(outside, staged);

		const report = await recoveryFor(app).recover();

		expect(report).toMatchObject({ activatedVersions: 0, failedVersions: 1 });
		expect(await app.registry.getActive(work.documentId)).toBeUndefined();
		expect(Buffer.from(await app.sources.readFinal(work.documentId, work.versionId)).toString()).toBe("# Unsafe\nsource");
		expect(await app.registry.listPendingCleanup(25)).toMatchObject([{ versionId: work.versionId }]);
	},
);

it("falls back to final recovery only for a typed staged-absent result", async () => {
	const app = await makeLayer2Container();
	const work = await seedIndexedNeverActive(app, "typed-absence.md", "# Typed\nsource");
	const bytes = await app.sources.readStaged(work.documentId, work.versionId);
	const recovery = new RecoveryService({
		layout: app.layout,
		mnemonics: app.mnemonics,
		registry: app.registry,
		index: app.index,
		sources: {
			async readStaged() { throw new Error("injected staged read error"); },
			async readFinal() { return bytes; },
			finalize: app.sources.finalize.bind(app.sources),
		},
		chunker: app.chunker,
		cleanup: app.cleanup,
	});

	expect(await recovery.recover()).toMatchObject({
		activatedVersions: 0,
		failedVersions: 1,
	});
	expect(await app.registry.getActive(work.documentId)).toBeUndefined();
});

it("fails unsafe indexed work and retains idempotent cleanup", async () => {
	const app = await makeLayer2Container();
	const unsafe = await seedIndexedNeverActive(app, "missing.md", "# Missing\nsource");
	await app.sources.discard(unsafe.documentId, unsafe.versionId);

	const report = await recoveryFor(app).recover();

	expect(report.failedVersions).toBe(1);
	expect(await app.registry.getActive(unsafe.documentId)).toBeUndefined();
	expect((await app.registry.counts()).pendingCleanupCount).toBe(0);
	await expect(recoveryFor(app).recover()).resolves.toMatchObject({ failedVersions: 0 });
});

it("processes no more than 25 cleanup records independently", async () => {
	const app = await makeLayer2Container();
	await expect(app.cleanup.runPending(0)).rejects.toThrow(RangeError);
	await expect(app.cleanup.runPending(RECOVERY_ITEM_LIMIT + 1)).rejects.toThrow(RangeError);
	for (let index = 0; index < RECOVERY_ITEM_LIMIT + 1; index += 1) {
		const versionId = `ver_cleanup_${index}` as VersionId;
		await app.registry.createPending({
			batch: { kind: "supplied", label: "Fixture" },
			documentId: `doc_cleanup_${index}`,
			versionId,
			mnemonic: `mnemonic_${versionId}`,
			normalizedName: `cleanup-${index}.md`,
			displayName: `cleanup-${index}.md`,
			contentHash: `hash_${versionId}`,
			mediaType: "text/markdown",
			expectedChunkCount: 0,
			indexFingerprint: app.layout.fingerprint.value,
		});
		await app.registry.failAndScheduleCleanup(versionId, {
			code: "ARCHIVIST_RECOVERY_FAILED",
			message: "Recovery could not complete this document version.",
		});
	}

	const report = await recoveryFor(app).recover();

	expect(report.completedCleanupRecords).toBe(RECOVERY_ITEM_LIMIT);
	expect((await app.registry.counts()).pendingCleanupCount).toBe(1);
	expect(report.workRemaining).toBe(true);
});

it("does not delete source or vectors for an active cleanup target", async () => {
	const chunker = new RecordingRecoveryChunker();
	const app = await makeLayer2Container({ documentChunker: chunker });
	const contents = "# Active\nevidence";
	await app.seedActive("active.md", contents);
	const active = (await app.registry.listActive())[0];
	if (active === undefined) throw new Error("Expected an active document.");
	const cleanupId = "cleanup_active_target";
	const database = new DatabaseSync(app.layout.registryPath);
	try {
		database.prepare(`INSERT INTO cleanup_records (
			cleanup_id, kind, document_id, version_id, step, created_at, updated_at
		) VALUES (?, 'failed_version', ?, ?, 'pending', 1, 1)`).run(
			cleanupId,
			active.documentId,
			active.activeVersionId,
		);
	} finally {
		database.close();
	}

	await expect(app.cleanup.run(cleanupId)).rejects.toThrow("active document version");
	expect(Buffer.from(await app.sources.readFinal(active.documentId, active.activeVersionId)).toString()).toBe(contents);
	await expect(app.index.verify(active.activeVersionId, expectedIdentitiesFromChunks(
		contents,
		active.documentId,
		active.activeVersionId,
		app.layout.fingerprint,
		canonicalRecoveryChunks({
			text: contents,
			mediaType: "text/markdown",
			versionId: active.activeVersionId,
			maxTokens: 1024,
		}),
	), app.layout.fingerprint)).resolves.toBeDefined();
	expect(await app.registry.getCleanup(cleanupId)).toMatchObject({ step: "pending" });
});

it("persists each cleanup boundary and resumes after a source failure", async () => {
	const app = await makeLayer2Container();
	const versionId = "ver_cleanup_resume" as VersionId;
	await app.registry.createPending({
		batch: { kind: "supplied", label: "Fixture" },
		documentId: "doc_cleanup_resume",
		versionId,
		mnemonic: `mnemonic_${versionId}`,
		normalizedName: "cleanup-resume.md",
		displayName: "cleanup-resume.md",
		contentHash: `hash_${versionId}`,
		mediaType: "text/markdown",
		expectedChunkCount: 0,
		indexFingerprint: app.layout.fingerprint.value,
	});
	const cleanupId = await app.registry.failAndScheduleCleanup(versionId, {
		code: "ARCHIVIST_RECOVERY_FAILED",
		message: "Recovery could not complete this document version.",
	});
	let fail = true;
	const cleanup = new CleanupService({
		registry: app.registry,
		index: app.index,
		sources: new Proxy(app.sources, {
			get(source, property, receiver) {
				const value = Reflect.get(source, property, receiver);
				if (property !== "discard" || typeof value !== "function") return value;
				return (...args: unknown[]) => {
					if (fail) {
						fail = false;
						return Promise.reject(new Error("injected source failure"));
					}
					return Reflect.apply(value, source, args);
				};
			},
		}),
	});

	await expect(cleanup.run(cleanupId)).rejects.toThrow("injected source failure");
	expect(await app.registry.getCleanup(cleanupId)).toMatchObject({ step: "vectors_deleted" });
	await new RecoveryService({
		layout: app.layout,
		mnemonics: app.mnemonics,
		registry: app.registry,
		index: app.index,
		sources: app.sources,
		chunker: app.chunker,
		cleanup,
	}).recover();
	expect(await app.registry.getCleanup(cleanupId)).toBeUndefined();
});



it("fails an interrupted rebuild without touching index data or calling embeddings", async () => {
	const layout = await temporaryLayout();
	const fingerprint = createLayer1Fingerprint();
	await ensureCorpusProfile(layout, fingerprint);
	const registry = await SqliteCorpusRegistry.open(layout.registryPath, await mnemonicIdentity, fingerprint);
	const index = await LanceChunkIndex.open(layout.lanceDbDir, fingerprint);
	const target = indexedChunk(fingerprint, "ver_target", "target", {
		documentId: "doc_target",
	});
	await index.index([target]);
	const sources = new ManagedSourceStore(layout.sourcesDir);
	const cleanup = new CleanupService({ registry, index, sources });
	await registry.beginRebuild(createLayer2Fingerprint());

	const report = await new RecoveryService({
		layout,
		mnemonics: await mnemonicIdentity,
		registry,
		index,
		sources,
		chunker: new RecordingRecoveryChunker(),
		cleanup,
	}).recover();

	expect((await registry.readRebuildOperation())?.state).toBe("failed");
	expect(report.inspectedVersions).toBe(0);
	await expect(index.verify("ver_target", [expectedIdentity(target)], fingerprint)).resolves.toMatchObject({
		actualChunkCount: 1,
	});
	index.close();
	registry.close();
});

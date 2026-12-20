import {
	chmod,
	lstat,
	mkdir,
	readFile,
	readdir,
	symlink,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";

import { createArchivistContainer } from "../../src/app/container.js";
import {
	createLayer1Fingerprint,
	createLayer2Fingerprint,
} from "../../src/config/fingerprint.js";
import { ensureCorpusProfile } from "../../src/config/profile.js";
import type { ChunkId, EmbeddingProvider } from "../../src/domain/contracts.js";
import type {
	ChunkingInput,
	DocumentChunker,
} from "../../src/documents/docling-worker-client.js";
import { DoclingWorkerChunker } from "../../src/documents/docling-worker-client.js";
import type { DoclingChunkDraft } from "../../src/documents/docling-chunks.js";
import { DeterministicFakeEmbeddingProvider } from "../../src/embeddings/fake.js";
import { RECOVERY_ITEM_LIMIT } from "../../src/documents/recovery-service.js";
import { LanceChunkIndex } from "../../src/storage/lance-index.js";
import { SqliteCorpusRegistry } from "../../src/storage/registry.js";
import {
	makeLayer2Container,
	mnemonicIdentity,
	seedIndexedNeverActive,
	makeLegacyLayer1Container,
	makeOfflineContainer,
	temporaryDirectory,
	temporaryLayout,
	writeFixture,
} from "../helpers.js";

afterEach(() => {
	vi.unstubAllEnvs();
	vi.resetAllMocks();
});

const INTEGRITY_UNCERTAIN = {
	code: "ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN",
	message: "The corpus profile could not be verified.",
} as const;

const PROFILE_SECURITY_ERROR = {
	code: "ARCHIVIST_PROFILE_SECURITY_ERROR",
	message: "The corpus profile could not be securely accessed.",
} as const;

const REGISTRY_ERROR = {
	code: "ARCHIVIST_REGISTRY_ERROR",
	message: "The corpus registry operation failed.",
} as const;

const EXPECTED_PROFILE = `{
  "value": "606340c860d9b2f73a274d06eeeb911506bd2f60c448ff0eddaadfd9aed1c935",
  "provider": "openai",
  "model": "text-embedding-3-small",
  "dimensions": 1536,
  "normalization": "l2-v1",
  "metric": "cosine",
  "embeddingImplementation": "openai-v1",
  "chunkingVersion": "docling-hybrid-v1",
  "workerProtocolVersion": "archivist-docling-v1",
  "conversionVersion": "docling-markdown-v1",
  "doclingVersion": "2.118.1",
  "doclingCoreVersion": "2.91.0",
  "tiktokenVersion": "0.12.0",
  "semchunkVersion": "3.2.5",
  "tokenizerEncoding": "cl100k_base",
  "maxChunkTokens": 1024,
  "mergePeers": true,
  "repeatTableHeader": true,
  "omitHeaderOnOverflow": false,
  "alwaysEmitHeadings": false,
  "overlapTokens": 0,
  "contextualizationVersion": "docling-stock-contextualize-v1",
  "canonicalStreamSeparator": "\\n\\n",
  "schemaVersion": 2
}\n`;

async function startupFailure(home: string): Promise<unknown> {
	let app;
	try {
		app = await createArchivistContainer({
			home,
			embeddingProvider: new DeterministicFakeEmbeddingProvider(),
		});
		return undefined;
	} catch (error) {
		return error;
	} finally {
		await app?.dispose();
	}
}

function isFulfilled<T>(
	result: PromiseSettledResult<T>,
): result is PromiseFulfilledResult<T> {
	return result.status === "fulfilled";
}

class CountingFakeEmbeddingProvider extends DeterministicFakeEmbeddingProvider {
	calls = 0;

	override async embed(texts: readonly string[]): Promise<Float32Array[]> {
		this.calls += 1;
		return super.embed(texts);
	}
}

function containerChunk(input: ChunkingInput): DoclingChunkDraft {
	return {
		chunkId: "container-docling-chunk" as ChunkId,
		versionId: input.versionId,
		text: input.text,
		embeddingText: input.text,
		tokenCount: 3,
		headingPath: [],
		characterStart: 0,
		characterEnd: input.text.length,
		lineStart: 1,
		lineEnd: input.text.split("\n").length,
	};
}

it("passes the shared mnemonic identity and injected chunker to startup recovery", async () => {
	const inputs: ChunkingInput[] = [];
	let openCalls = 0;
	let closeCalls = 0;
	const documentChunker: DocumentChunker = {
		openSession: () => {
			openCalls += 1;
			return {
				chunk: async (input) => {
					inputs.push(input);
					return [containerChunk(input)];
				},
				close: async () => {
					closeCalls += 1;
				},
			};
		},
	};
	const app = await makeLayer2Container({ documentChunker });
	const work = await seedIndexedNeverActive(
		app,
		"startup-recovery.md",
		"# Startup\nrecovery",
	);
	inputs.length = 0;
	openCalls = 0;
	closeCalls = 0;
	app.index.close();
	app.registry.close();

	const restarted = await createArchivistContainer({
		home: app.layout.home,
		embeddingProvider: new DeterministicFakeEmbeddingProvider(),
		documentChunker,
	});

	expect((await restarted.registry.getActive(work.documentId))?.versionId).toBe(work.versionId);
	expect(inputs).toMatchObject([{
		text: "# Startup\nrecovery",
		mediaType: "text/markdown",
		maxTokens: 1024,
	}]);
	expect(openCalls).toBe(1);
	expect(closeCalls).toBe(1);
	await restarted.dispose();
});

it("creates and revalidates the complete canonical corpus profile", async () => {
	const layout = await temporaryLayout();
	const first = await createArchivistContainer({
		home: layout.home,
		embeddingProvider: new DeterministicFakeEmbeddingProvider(),
	});
	await first.dispose();

	expect(await readFile(layout.profilePath, "utf8")).toBe(EXPECTED_PROFILE);
	if (process.platform !== "win32") {
		expect((await lstat(layout.profilePath)).mode & 0o777).toBe(0o600);
	}

	const restarted = await createArchivistContainer({
		home: layout.home,
		embeddingProvider: new DeterministicFakeEmbeddingProvider(),
	});
	await restarted.dispose();
});

it("opens a valid v1 corpus but blocks imports pending a rebuild", async () => {
	const layout = await temporaryLayout();
	const legacy = createLayer1Fingerprint();
	await writeFile(layout.profilePath, `${JSON.stringify(legacy, null, 2)}\n`, {
		mode: 0o600,
	});
	const registry = await SqliteCorpusRegistry.open(layout.registryPath, await mnemonicIdentity, legacy);
	const index = await LanceChunkIndex.open(layout.lanceDbDir, legacy);
	registry.close();
	index.close();
	const app = await createArchivistContainer({
		home: layout.home,
		embeddingProvider: new DeterministicFakeEmbeddingProvider(),
	});
	const source = await writeFixture(layout.home, "guide.md", "# Guide\nlegacy");

	const status = await app.health.status();
	expect(status).toEqual({
		health: "blocked",
		incompleteVersionCount: 0,
		pendingCleanupCount: 0,
		codes: ["ARCHIVIST_REBUILD_REQUIRED"],
	});
	expect(Object.keys(status).sort()).toEqual([
		"codes",
		"health",
		"incompleteVersionCount",
		"pendingCleanupCount",
	]);
	expect(await app.imports.import({ paths: [source], confirmReplacement: false }))
		.toEqual({
			items: [{
				normalizedName: "guide.md",
				outcome: "failed",
				error: {
					code: "ARCHIVIST_REBUILD_REQUIRED",
					message: "The corpus must be rebuilt before importing documents.",
				},
			}],
		});
	await app.dispose();
});

const rebuildProfiles = process.platform === "win32" ? ["current"] : ["current", "legacy"];
it.each(rebuildProfiles)("uses the rebuilt Layer 2 state without restarting a %s container", async (profile) => {
	const legacy = profile === "legacy" ? await makeLegacyLayer1Container() : undefined;
	const app = legacy ?? await makeOfflineContainer();
	const source = "# Guide\nRebuilt evidence remains searchable.";
	if (legacy) {
		await legacy.seedLegacyActive("guide.md", source);
	} else {
		expect((await app.imports.import({
			paths: [await writeFixture(app.layout.home, "guide.md", source)],
			confirmReplacement: false,
		})).items[0]?.outcome).toBe("imported");
	}

	expect(await app.corpus.rebuild({ confirmed: true })).toMatchObject({
		outcome: "rebuilt",
		documentCount: 1,
	});
	const search = await app.search.search("What evidence remains searchable?");
	const imported = await app.imports.import({
		paths: [await writeFixture(app.layout.home, "new.md", "# New\nNew evidence imports.")],
		confirmReplacement: false,
	});
	const health = await app.check();

	expect(search).toMatchObject({
		kind: "success",
		results: [expect.objectContaining({ text: source })],
	});
	expect(imported).toMatchObject({
		items: [{
			normalizedName: "new.md",
			mnemonic: expect.any(String),
			outcome: "imported",
		}],
	});
	expect(health).toMatchObject({
		index: "ready",
		fingerprint: createLayer2Fingerprint().value,
	});
});

it("reports only lean ready health fields", async () => {
	const app = await makeOfflineContainer();
	const status = await app.health.status();

	expect(status).toEqual({
		health: "ready",
		incompleteVersionCount: 0,
		pendingCleanupCount: 0,
		codes: [],
	});
	expect(JSON.stringify(status)).not.toMatch(
		/home|path|hash|fingerprint|match|mismatch|vector|id|exception/i,
	);
});

it("adds interrupted rebuild status to legacy rebuild-required health", async () => {
	const layout = await temporaryLayout();
	const legacy = createLayer1Fingerprint();
	await ensureCorpusProfile(layout, legacy);
	const registry = await SqliteCorpusRegistry.open(layout.registryPath, await mnemonicIdentity, legacy);
	const index = await LanceChunkIndex.open(layout.lanceDbDir, legacy);
	const operation = await registry.beginRebuild(createLayer2Fingerprint());
	await registry.failRebuild(operation.operationId, {
		code: "ARCHIVIST_REBUILD_INTERRUPTED",
		message: "interrupted",
	});
	registry.close();
	index.close();
	const app = await createArchivistContainer({
		home: layout.home,
		embeddingProvider: new DeterministicFakeEmbeddingProvider(),
	});

	expect(await app.health.status()).toEqual({
		health: "blocked",
		incompleteVersionCount: 0,
		pendingCleanupCount: 0,
		codes: ["ARCHIVIST_REBUILD_REQUIRED", "ARCHIVIST_REBUILD_INTERRUPTED"],
	});
	await app.dispose();
});

it("reports running and failed rebuild health states without internal details", async () => {
	const running = await makeLayer2Container();
	await running.registry.beginRebuild(createLayer2Fingerprint());
	expect(await running.health.status()).toEqual({
		health: "blocked",
		incompleteVersionCount: 0,
		pendingCleanupCount: 0,
		codes: ["ARCHIVIST_REBUILD_IN_PROGRESS"],
	});

	const failed = await makeLayer2Container();
	const operation = await failed.registry.beginRebuild(createLayer2Fingerprint());
	await failed.registry.failRebuild(operation.operationId, {
		code: "ARCHIVIST_REBUILD_FAILED",
		message: "private rebuild failure",
	});
	const status = await failed.health.status();
	expect(status).toEqual({
		health: "blocked",
		incompleteVersionCount: 0,
		pendingCleanupCount: 0,
		codes: ["ARCHIVIST_REBUILD_FAILED"],
	});
	expect(JSON.stringify(status)).not.toContain("private rebuild failure");
});

it("combines recovery and cleanup counts into lean recovering health", async () => {
	const app = await makeLayer2Container();
	await app.registry.createPending({
		batch: { kind: "supplied", label: "Fixture" },
		documentId: "doc_incomplete_health",
		versionId: "ver_incomplete_health",
		mnemonic: "mnemonic_ver_incomplete_health",
		normalizedName: "incomplete-health.md",
		displayName: "incomplete-health.md",
		contentHash: "private-incomplete-hash",
		mediaType: "text/markdown",
		expectedChunkCount: 1,
		indexFingerprint: app.layout.fingerprint.value,
	});
	const cleanup = await app.registry.createPending({
		batch: { kind: "supplied", label: "Fixture" },
		documentId: "doc_cleanup_health",
		versionId: "ver_cleanup_health",
		mnemonic: "mnemonic_ver_cleanup_health",
		normalizedName: "cleanup-health.md",
		displayName: "cleanup-health.md",
		contentHash: "private-cleanup-hash",
		mediaType: "text/markdown",
		expectedChunkCount: 1,
		indexFingerprint: app.layout.fingerprint.value,
	});
	await app.registry.failAndScheduleCleanup(cleanup.versionId, {
		code: "ARCHIVIST_RECOVERY_FAILED",
		message: "private cleanup failure",
	});

	const status = await app.health.status();
	expect(status).toEqual({
		health: "recovering",
		incompleteVersionCount: 1,
		pendingCleanupCount: 1,
		codes: ["ARCHIVIST_RECOVERY_PENDING", "ARCHIVIST_CLEANUP_PENDING"],
	});
	expect(JSON.stringify(status)).not.toMatch(/private|hash|id|exception/i);
});

it.each([
	["malformed JSON", "{"],
	["invalid UTF-8", Uint8Array.from([0xc3, 0x28])],
	["oversized JSON", " ".repeat(16 * 1024 + 1)],
	["missing fields", '{"value":"different"}\n'],
	[
		"unknown fields",
		EXPECTED_PROFILE.replace("\n}", ',\n  "unknown": true\n}'),
	],
	["changed value", EXPECTED_PROFILE.replace("606340c8", "different")],
	[
		"changed structure",
		EXPECTED_PROFILE.replace('"dimensions": 1536', '"dimensions": 3072'),
	],
] as const)(
	"opens existing stores in blocked mode after a %s corpus profile",
	async (_name, profile) => {
		const layout = await temporaryLayout();
		const fingerprint = createLayer2Fingerprint();
		await ensureCorpusProfile(layout, fingerprint);
		const registry = await SqliteCorpusRegistry.open(layout.registryPath, await mnemonicIdentity, fingerprint);
		const index = await LanceChunkIndex.open(layout.lanceDbDir, fingerprint);
		registry.close();
		index.close();
		await writeFile(layout.profilePath, profile, { mode: 0o600 });

		const app = await createArchivistContainer({
			home: layout.home,
			embeddingProvider: new DeterministicFakeEmbeddingProvider(),
		});

		expect(await app.health.status()).toEqual({
			health: "blocked",
			incompleteVersionCount: 0,
			pendingCleanupCount: 0,
			codes: ["ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN"],
		});
		expect(await readFile(layout.profilePath)).toEqual(Buffer.from(profile));
		await app.dispose();
	},
);

it("does not initialize registry metadata when an existing corpus has no profile", async () => {
	const layout = await temporaryLayout();
	await writeFile(layout.registryPath, "existing corpus", { mode: 0o600 });
	const registryOpen = vi.spyOn(SqliteCorpusRegistry, "open");

	expect(await startupFailure(layout.home)).toStrictEqual(REGISTRY_ERROR);
	expect(registryOpen).toHaveBeenCalledWith(
		layout.registryPath,
		expect.anything(),
		undefined,
	);
	registryOpen.mockRestore();
});

it("fails closed when a Lance artifact exists without a profile", async () => {
	const layout = await temporaryLayout();
	await writeFile(join(layout.lanceDbDir, "existing-index"), "artifact", {
		mode: 0o600,
	});

	expect(await startupFailure(layout.home)).toStrictEqual(REGISTRY_ERROR);
});

it("fails closed when any managed source entry exists without a profile", async () => {
	const layout = await temporaryLayout();
	await writeFile(join(layout.sourcesDir, "existing-source"), "artifact", {
		mode: 0o600,
	});

	expect(await startupFailure(layout.home)).toStrictEqual(REGISTRY_ERROR);
});

it.each(["-wal", "-shm", "-journal"])(
	"fails closed when the registry%s SQLite artifact exists without a profile",
	async (suffix) => {
		const layout = await temporaryLayout();
		await writeFile(`${layout.registryPath}${suffix}`, "artifact", { mode: 0o600 });

		expect(await startupFailure(layout.home)).toStrictEqual(REGISTRY_ERROR);
	},
);

it("atomically converges concurrent fresh container starts on one verified profile", async () => {
	const layout = await temporaryLayout();
	const starts = await Promise.allSettled([
		createArchivistContainer({
			home: layout.home,
			embeddingProvider: new DeterministicFakeEmbeddingProvider(),
		}),
		createArchivistContainer({
			home: layout.home,
			embeddingProvider: new DeterministicFakeEmbeddingProvider(),
		}),
	]);
	const fulfilled = starts.filter(isFulfilled);
	try {
		expect(fulfilled).toHaveLength(2);
		expect(await readFile(layout.profilePath, "utf8")).toBe(EXPECTED_PROFILE);
	} finally {
		await Promise.all(fulfilled.map(({ value }) => value.dispose()));
	}
});

it("keeps one Layer 2 profile and redacts the losing concurrent fingerprint", async () => {
	const layout = await temporaryLayout();
	const fingerprint = createLayer2Fingerprint();
	const conflictingFingerprint = {
		...fingerprint,
		value: `0${fingerprint.value.slice(1)}`,
	} as unknown as ReturnType<typeof createLayer2Fingerprint>;
	const starts = await Promise.allSettled([
		ensureCorpusProfile(layout, fingerprint),
		ensureCorpusProfile(layout, conflictingFingerprint),
	]);
	const fulfilled = starts.filter(isFulfilled);
	const rejected = starts.filter(
		(result): result is PromiseRejectedResult => result.status === "rejected",
	);

	expect(fulfilled).toHaveLength(1);
	expect(rejected).toHaveLength(1);
	expect(rejected[0]?.reason).toStrictEqual(INTEGRITY_UNCERTAIN);
	expect(await readFile(layout.profilePath, "utf8")).toBeOneOf([
		EXPECTED_PROFILE,
		EXPECTED_PROFILE.replace(
			"eb6de14a4cf1d3f515624edfff69a49fff4574b2737b3a091d8670c11972397f",
			conflictingFingerprint.value,
		),
	]);
});

it.skipIf(process.platform === "win32")(
	"rejects a profile symlink without exposing either path",
	async () => {
		const layout = await temporaryLayout();
		const outside = join(
			await temporaryDirectory("archivist-profile-"),
			"outside.json",
		);
		await writeFile(outside, EXPECTED_PROFILE, { mode: 0o600 });
		await symlink(outside, layout.profilePath, "file");

		expect(await startupFailure(layout.home)).toStrictEqual(PROFILE_SECURITY_ERROR);
	},
);

it("rejects a nonregular profile entry", async () => {
	const layout = await temporaryLayout();
	await mkdir(layout.profilePath);

	expect(await startupFailure(layout.home)).toStrictEqual(PROFILE_SECURITY_ERROR);
});

it.skipIf(process.platform === "win32")(
	"rejects a nonprivate profile file",
	async () => {
		const layout = await temporaryLayout();
		await writeFile(layout.profilePath, EXPECTED_PROFILE, { mode: 0o600 });
		await chmod(layout.profilePath, 0o644);

		expect(await startupFailure(layout.home)).toStrictEqual(
			PROFILE_SECURITY_ERROR,
		);
	},
);

it("marks an interrupted rebuild before classifying a target-index disagreement on restart", async () => {
	const layout = await temporaryLayout();
	const legacy = createLayer1Fingerprint();
	const target = createLayer2Fingerprint();
	await ensureCorpusProfile(layout, legacy);
	const registry = await SqliteCorpusRegistry.open(layout.registryPath, await mnemonicIdentity, legacy);
	const index = await LanceChunkIndex.open(layout.lanceDbDir, legacy);
	await registry.beginRebuild(target);
	await index.resetForConfirmedRebuild(target);
	registry.close();
	index.close();

	const app = await createArchivistContainer({
		home: layout.home,
		embeddingProvider: new DeterministicFakeEmbeddingProvider(),
	});

	expect(await app.registry.readRebuildOperation()).toMatchObject({
		state: "failed",
		stableErrorCode: "ARCHIVIST_REBUILD_INTERRUPTED",
	});
	expect(await app.health.status()).toEqual({
		health: "blocked",
		incompleteVersionCount: 0,
		pendingCleanupCount: 0,
		codes: ["ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN"],
	});
	await app.dispose();
});

it("runs pending cleanup when the corpus profile is malformed", async () => {
	const layout = await temporaryLayout();
	const fingerprint = createLayer2Fingerprint();
	await ensureCorpusProfile(layout, fingerprint);
	const registry = await SqliteCorpusRegistry.open(layout.registryPath, await mnemonicIdentity, fingerprint);
	const index = await LanceChunkIndex.open(layout.lanceDbDir, fingerprint);
	await registry.createPending({
		batch: { kind: "supplied", label: "Fixture" },
		documentId: "doc_malformed_cleanup",
		versionId: "ver_malformed_cleanup",
		mnemonic: "mnemonic_ver_malformed_cleanup",
		normalizedName: "malformed-cleanup.md",
		displayName: "malformed-cleanup.md",
		contentHash: "hash",
		mediaType: "text/markdown",
		expectedChunkCount: 0,
		indexFingerprint: fingerprint.value,
	});
	const cleanupId = await registry.failAndScheduleCleanup("ver_malformed_cleanup", {
		code: "ARCHIVIST_RECOVERY_FAILED",
		message: "Recovery could not complete this document version.",
	});
	registry.close();
	index.close();
	await writeFile(layout.profilePath, "{", { mode: 0o600 });

	const app = await createArchivistContainer({
		home: layout.home,
		embeddingProvider: new DeterministicFakeEmbeddingProvider(),
	});

	expect(await app.registry.getCleanup(cleanupId)).toBeUndefined();
	await app.dispose();
});

it("runs pending cleanup when profile and Lance fingerprints disagree", async () => {
	const layout = await temporaryLayout();
	const legacy = createLayer1Fingerprint();
	const target = createLayer2Fingerprint();
	await ensureCorpusProfile(layout, legacy);
	const registry = await SqliteCorpusRegistry.open(layout.registryPath, await mnemonicIdentity, legacy);
	const index = await LanceChunkIndex.open(layout.lanceDbDir, legacy);
	await registry.createPending({
		batch: { kind: "supplied", label: "Fixture" },
		documentId: "doc_disagreement_cleanup",
		versionId: "ver_disagreement_cleanup",
		mnemonic: "mnemonic_ver_disagreement_cleanup",
		normalizedName: "disagreement-cleanup.md",
		displayName: "disagreement-cleanup.md",
		contentHash: "hash",
		mediaType: "text/markdown",
		expectedChunkCount: 0,
		indexFingerprint: legacy.value,
	});
	const cleanupId = await registry.failAndScheduleCleanup("ver_disagreement_cleanup", {
		code: "ARCHIVIST_RECOVERY_FAILED",
		message: "Recovery could not complete this document version.",
	});
	await index.resetForConfirmedRebuild(target);
	registry.close();
	index.close();

	const app = await createArchivistContainer({
		home: layout.home,
		embeddingProvider: new DeterministicFakeEmbeddingProvider(),
	});

	expect(await app.registry.getCleanup(cleanupId)).toBeUndefined();
	expect(await app.health.status()).toMatchObject({
		health: "blocked",
		codes: ["ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN"],
	});
	await app.dispose();
});

it("reports readable counts when malformed profile integrity blocks startup", async () => {
	const layout = await temporaryLayout();
	const fingerprint = createLayer2Fingerprint();
	await ensureCorpusProfile(layout, fingerprint);
	const mnemonics = await mnemonicIdentity;
	const registry = await SqliteCorpusRegistry.open(layout.registryPath, mnemonics, fingerprint);
	const index = await LanceChunkIndex.open(layout.lanceDbDir, fingerprint);
	await registry.createPending({
		batch: { kind: "supplied", label: "Fixture" },
		documentId: "doc_incomplete_count",
		versionId: "ver_incomplete_count",
		mnemonic: "mnemonic_ver_incomplete_count",
		normalizedName: "incomplete-count.md",
		displayName: "incomplete-count.md",
		contentHash: "hash",
		mediaType: "text/markdown",
		expectedChunkCount: 0,
		indexFingerprint: fingerprint.value,
	});
	await registry.markState("ver_incomplete_count", "copied");
	const activeContentHash = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
	await registry.createPending({
		batch: { kind: "supplied", label: "Fixture" },
		documentId: "doc_active_cleanup_count",
		versionId: "ver_active_cleanup_count",
		mnemonic: mnemonics.fromContentHash(activeContentHash),
		normalizedName: "active-cleanup-count.md",
		displayName: "active-cleanup-count.md",
		contentHash: activeContentHash,
		mediaType: "text/markdown",
		expectedChunkCount: 1,
		indexFingerprint: fingerprint.value,
	});
	await registry.markState("ver_active_cleanup_count", "copied");
	await registry.markState("ver_active_cleanup_count", "chunking");
	await registry.recordExpectedChunks("ver_active_cleanup_count", [{
		chunkId: "chunk_active_cleanup_count",
		rowId: "ver_active_cleanup_count_chunk_active_cleanup_count",
		payloadDigest: "0".repeat(64),
	}]);
	await registry.markState("ver_active_cleanup_count", "embedding");
	await registry.markState("ver_active_cleanup_count", "indexed", { actualChunkCount: 1 });
	await registry.recordVerification("ver_active_cleanup_count", 1);
	await registry.activateReady("ver_active_cleanup_count");
	const database = new DatabaseSync(layout.registryPath);
	try {
		database.prepare(`INSERT INTO cleanup_records (
			cleanup_id, kind, document_id, version_id, step, created_at, updated_at
		) VALUES (?, 'failed_version', ?, ?, 'pending', 1, 1)`).run(
			"cleanup_active_count",
			"doc_active_cleanup_count",
			"ver_active_cleanup_count",
		);
	} finally {
		database.close();
	}
	registry.close();
	index.close();
	await writeFile(layout.profilePath, "{", { mode: 0o600 });

	const app = await createArchivistContainer({
		home: layout.home,
		embeddingProvider: new DeterministicFakeEmbeddingProvider(),
	});

	expect(await app.health.status()).toEqual({
		health: "blocked",
		incompleteVersionCount: 1,
		pendingCleanupCount: 1,
		codes: ["ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN"],
	});
	await app.dispose();
});

it("runs one bounded local recovery pass on startup without embedding", async () => {
	const layout = await temporaryLayout();
	const fingerprint = createLayer2Fingerprint();
	await ensureCorpusProfile(layout, fingerprint);
	const registry = await SqliteCorpusRegistry.open(layout.registryPath, await mnemonicIdentity, fingerprint);
	const index = await LanceChunkIndex.open(layout.lanceDbDir, fingerprint);
	await registry.createPending({
		batch: { kind: "supplied", label: "Fixture" },
		documentId: "doc_startup_recovery",
		versionId: "ver_startup_recovery",
		mnemonic: "mnemonic_ver_startup_recovery",
		normalizedName: "startup-recovery.md",
		displayName: "startup-recovery.md",
		contentHash: "hash",
		mediaType: "text/markdown",
		expectedChunkCount: 0,
		indexFingerprint: fingerprint.value,
	});
	await registry.markState("ver_startup_recovery", "copied");
	registry.close();
	index.close();
	const embeddings = new CountingFakeEmbeddingProvider();

	const app = await createArchivistContainer({ home: layout.home, embeddingProvider: embeddings });

	expect(embeddings.calls).toBe(0);
	expect(await app.registry.listIncomplete(RECOVERY_ITEM_LIMIT)).toEqual([]);
	expect(await app.health.status()).toMatchObject({ health: "ready" });
	await app.dispose();
});

it("uses injected fake embeddings and reports redacted isolated health", async () => {
	const layout = await temporaryLayout();
	const embeddings = new CountingFakeEmbeddingProvider();
	const app = await createArchivistContainer({
		home: layout.home,
		embeddingProvider: embeddings,
	});
	const registryQuery = vi.spyOn(SqliteCorpusRegistry.prototype, "listActive");
	const fingerprintCheck = vi.spyOn(
		LanceChunkIndex.prototype,
		"assertFingerprint",
	);
	const health = await app.check();

	expect(health).toMatchObject({
		home: "archivist-home",
		embeddingProvider: "fake",
		embeddingModel: "archivist-fake-v1",
		registry: "ready",
		index: "ready",
		fingerprint: createLayer2Fingerprint().value,
		credential: "not_required",
	});
	expect(embeddings.calls).toBe(0);
	expect(registryQuery).toHaveBeenCalledTimes(1);
	expect(fingerprintCheck).toHaveBeenCalledTimes(1);
	expect(JSON.stringify(health)).not.toContain(layout.home);
	expect(JSON.stringify(health)).not.toContain("OPENAI_API_KEY");
	fingerprintCheck.mockRestore();
	registryQuery.mockRestore();
	await app.dispose();
});

it("wires dense retrieval to the injected fake provider", async () => {
	const layout = await temporaryLayout();
	const embeddings: EmbeddingProvider = {
		provider: "fake",
		model: "dense-retrieval-injected-fake",
		dimensions: 1536,
		async embed() {
			return [Float32Array.from({ length: 1_536 }, () => 1)];
		},
	};
	const app = await createArchivistContainer({
		home: layout.home,
		embeddingProvider: embeddings,
	});

	expect(app.denseRetrieval.model).toBe(embeddings.model);
	await app.dispose();
});

it("redacts injected embedding model identifiers", async () => {
	const layout = await temporaryLayout();
	const embeddings: EmbeddingProvider = {
		provider: "fake",
		model: "private-model-name",
		dimensions: 1536,
		async embed() {
			return [];
		},
	};
	const app = await createArchivistContainer({
		home: layout.home,
		embeddingProvider: embeddings,
	});
	const health = await app.check();

	expect(health.embeddingModel).toBe("archivist-fake-v1");
	expect(JSON.stringify(health)).not.toContain("private-model-name");
	await app.dispose();
});

it("uses ARCHIVIST_HOME when home is omitted and gives explicit home precedence", async () => {
	const configuredHome = await temporaryDirectory("archivist-configured-home-");
	const explicitHome = await temporaryDirectory("archivist-explicit-home-");
	vi.stubEnv("ARCHIVIST_HOME", configuredHome);

	const fromEnvironment = await createArchivistContainer({
		embeddingProvider: new DeterministicFakeEmbeddingProvider(),
	});
	const explicit = await createArchivistContainer({
		home: explicitHome,
		embeddingProvider: new DeterministicFakeEmbeddingProvider(),
	});

	expect(fromEnvironment.layout.home).toBe(configuredHome);
	expect(explicit.layout.home).toBe(explicitHome);
	await fromEnvironment.dispose();
	await explicit.dispose();
});

it("reports a valid isolated API key as ready without probing the provider", async () => {
	const layout = await temporaryLayout();
	await writeFile(
		layout.piAuth,
		JSON.stringify({ openai: { type: "api_key", key: "isolated-secret" } }),
		{ mode: 0o600 },
	);
	vi.stubEnv("OPENAI_API_KEY", "ambient-secret");
	const app = await createArchivistContainer({ home: layout.home });

	const health = await app.check();

	expect(health.credential).toBe("ready");
	expect(JSON.stringify(health)).not.toContain("isolated-secret");
	expect(JSON.stringify(health)).not.toContain(layout.piAuth);
	expect(JSON.stringify(health)).not.toContain("ambient-secret");
	await app.dispose();
});

it.skipIf(process.platform === "win32")(
	"reports an externally substituted auth symlink as missing and leaves the external file untouched",
	async () => {
		const layout = await temporaryLayout();
		const externalPath = join(await temporaryDirectory("archivist-external-auth-"), "auth.json");
		const externalContents = JSON.stringify({
			openai: { type: "api_key", key: "external-secret" },
		});
		await writeFile(externalPath, externalContents, { mode: 0o600 });
		vi.stubEnv("OPENAI_API_KEY", "ambient-secret");
		const app = await createArchivistContainer({ home: layout.home });
		await symlink(externalPath, layout.piAuth);

		const health = await app.check();

		expect(health.credential).toBe("missing");
		expect(await readFile(externalPath, "utf8")).toBe(externalContents);
		expect(JSON.stringify(health)).not.toContain(externalPath);
		expect(JSON.stringify(health)).not.toContain("external-secret");
		expect(JSON.stringify(health)).not.toContain("ambient-secret");
		await app.dispose();
	},
);

it("reports OAuth and ambient environment credentials as missing", async () => {
	const layout = await temporaryLayout();
	await writeFile(
		layout.piAuth,
		JSON.stringify({ openai: { type: "oauth", access: "private-oauth-value" } }),
		{ mode: 0o600 },
	);
	vi.stubEnv("OPENAI_API_KEY", "ambient-secret");
	const app = await createArchivistContainer({ home: layout.home });

	const health = await app.check();

	expect(health.credential).toBe("missing");
	expect(JSON.stringify(health)).not.toContain("private-oauth-value");
	expect(JSON.stringify(health)).not.toContain("ambient-secret");
	await app.dispose();
});

it("reports missing redacted configuration health without reading ambient credentials", async () => {
	const layout = await temporaryLayout();
	vi.stubEnv("OPENAI_API_KEY", "ambient-secret");
	const app = await createArchivistContainer({ home: layout.home });

	const health = await app.check();

	expect(health).toMatchObject({
		embeddingCredential: "missing",
		conversationalSelection: "missing",
		conversationalCredential: "missing",
	});
	expect(JSON.stringify(health)).not.toContain("ambient-secret");
	await app.dispose();
});

it("probes ready configuration without creating a settings lock or other files", async () => {
	const layout = await temporaryLayout();
	await writeFile(
		layout.piAuth,
		JSON.stringify({
			openai: { type: "api_key", key: "isolated-secret" },
			"private-provider": { type: "api_key", key: "conversational-secret" },
		}),
		{ mode: 0o600 },
	);
	await writeFile(
		layout.piSettings,
		JSON.stringify({ defaultProvider: "private-provider", defaultModel: "private-model-id" }),
		{ mode: 0o600 },
	);
	const app = await createArchivistContainer({ home: layout.home });
	const before = await readdir(`${layout.home}/pi`);
	const health = await app.check();

	expect(health).toMatchObject({
		embeddingCredential: "ready",
		conversationalSelection: "ready",
		conversationalCredential: "ready",
	});
	expect(await readdir(`${layout.home}/pi`)).toEqual(before);
	await app.dispose();
});

it("reports ready redacted configuration health for matching isolated credentials", async () => {
	const layout = await temporaryLayout();
	await writeFile(
		layout.piAuth,
		JSON.stringify({
			openai: { type: "api_key", key: "isolated-secret" },
			"private-provider": { type: "api_key", key: "conversational-secret" },
		}),
		{ mode: 0o600 },
	);
	await writeFile(
		layout.piSettings,
		JSON.stringify({ defaultProvider: "private-provider", defaultModel: "private-model-id" }),
		{ mode: 0o600 },
	);
	const app = await createArchivistContainer({ home: layout.home });

	const health = await app.check();

	expect(health).toMatchObject({
		embeddingCredential: "ready",
		conversationalSelection: "ready",
		conversationalCredential: "ready",
	});
	const serialized = JSON.stringify(health);
	expect(serialized).not.toContain("isolated-secret");
	expect(serialized).not.toContain("conversational-secret");
	expect(serialized).not.toContain("private-provider");
	expect(serialized).not.toContain("private-model-id");
	expect(serialized).not.toContain(layout.piAuth);
	expect(serialized).not.toContain(layout.piSettings);
	await app.dispose();
});

it.each([
	["malformed auth", async (layout: Awaited<ReturnType<typeof temporaryLayout>>) => {
		await writeFile(layout.piAuth, "{", { mode: 0o600 });
	}, { embeddingCredential: "invalid", conversationalSelection: "missing", conversationalCredential: "invalid" }],
	["wrong-mode auth", async (layout: Awaited<ReturnType<typeof temporaryLayout>>) => {
		await writeFile(
			layout.piAuth,
			JSON.stringify({ openai: { type: "api_key", key: "isolated-secret" } }),
			{ mode: 0o600 },
		);
		await chmod(layout.piAuth, 0o644);
	}, { embeddingCredential: "invalid", conversationalSelection: "missing", conversationalCredential: "invalid" }],
	["malformed settings", async (layout: Awaited<ReturnType<typeof temporaryLayout>>) => {
		await writeFile(layout.piSettings, "{", { mode: 0o600 });
	}, { embeddingCredential: "missing", conversationalSelection: "invalid", conversationalCredential: "missing" }],
	["wrong-mode settings", async (layout: Awaited<ReturnType<typeof temporaryLayout>>) => {
		await writeFile(layout.piSettings, "{}", { mode: 0o600 });
		await chmod(layout.piSettings, 0o644);
	}, { embeddingCredential: "missing", conversationalSelection: "invalid", conversationalCredential: "missing" }],
] as const)("reports %s as invalid redacted configuration health", async (_label, prepare, expected) => {
	const layout = await temporaryLayout();
	await prepare(layout);
	const app = await createArchivistContainer({ home: layout.home });

	const health = await app.check();

	expect(health).toMatchObject(expected);
	const serialized = JSON.stringify(health);
	expect(serialized).not.toContain(layout.home);
	expect(serialized).not.toContain("isolated-secret");
	expect(serialized).not.toContain("private-model-id");
	expect(serialized).not.toContain("ARCHIVIST_PI_");
	await app.dispose();
});

it.skipIf(process.platform === "win32")(
	"reports auth and settings symlinks as invalid configuration without touching targets",
	async () => {
		const layout = await temporaryLayout();
		const external = await temporaryDirectory("archivist-external-configuration-");
		const authTarget = join(external, "auth.json");
		const settingsTarget = join(external, "settings.json");
		const authContents = JSON.stringify({ openai: { type: "api_key", key: "external-secret" } });
		const settingsContents = JSON.stringify({
			defaultProvider: "external-provider",
			defaultModel: "external-model",
		});
		await writeFile(authTarget, authContents, { mode: 0o600 });
		await writeFile(settingsTarget, settingsContents, { mode: 0o600 });
		const app = await createArchivistContainer({ home: layout.home });
		await symlink(authTarget, layout.piAuth);
		await symlink(settingsTarget, layout.piSettings);

		const health = await app.check();

		expect(health).toMatchObject({
			embeddingCredential: "invalid",
			conversationalSelection: "invalid",
			conversationalCredential: "invalid",
		});
		expect(await readFile(authTarget, "utf8")).toBe(authContents);
		expect(await readFile(settingsTarget, "utf8")).toBe(settingsContents);
		const serialized = JSON.stringify(health);
		expect(serialized).not.toContain(external);
		expect(serialized).not.toContain("external-secret");
		expect(serialized).not.toContain("external-provider");
		expect(serialized).not.toContain("external-model");
		await app.dispose();
	},
);

it("redacts health dependency failures", async () => {
	const app = await makeOfflineContainer();
	const failure = new Error("private index failure");
	const assertFingerprint = vi
		.spyOn(LanceChunkIndex.prototype, "assertFingerprint")
		.mockRejectedValueOnce(failure);
	const health = await app.check();

	expect(health.index).toBe("unavailable");
	expect(JSON.stringify(health)).not.toContain("private index failure");
	assertFingerprint.mockRestore();
});

it("closes both handles once and preserves the first close failure", async () => {
	const app = await makeOfflineContainer();
	const indexClose = vi
		.spyOn(LanceChunkIndex.prototype, "close")
		.mockImplementation(() => {
			throw new Error("first close failure");
		});
	const registryClose = vi.spyOn(SqliteCorpusRegistry.prototype, "close");

	await expect(app.dispose()).rejects.toThrow("first close failure");
	await expect(app.dispose()).resolves.toBeUndefined();
	expect(indexClose).toHaveBeenCalledTimes(1);
	expect(registryClose).toHaveBeenCalledTimes(1);
	indexClose.mockRestore();
	registryClose.mockRestore();
});

it("closes the registry when a later index startup step fails", async () => {
	const layout = await temporaryLayout();
	const close = vi.spyOn(SqliteCorpusRegistry.prototype, "close");
	const open = vi
		.spyOn(LanceChunkIndex, "open")
		.mockRejectedValueOnce(new Error("private index startup failure"));

	await expect(createArchivistContainer({ home: layout.home })).rejects.toThrow(
		"private index startup failure",
	);
	expect(close).toHaveBeenCalledTimes(1);
	open.mockRestore();
	close.mockRestore();
});

it("exposes the mnemonic identity shared by imports and rebuilds", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const source = await writeFixture(app.layout.home, "rebuild.md", "# Rebuild\nshared identity");
	await app.imports.import({ paths: [source], confirmReplacement: false });

	expect(app.mnemonics.fromContentHash(
		"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
	)).toBe("senso-udell-coarb-3389");
	expect(await app.corpus.rebuild({ confirmed: true })).toMatchObject({
		outcome: "rebuilt",
		documentCount: 1,
	});
	await app.dispose();
});

it("passes an injected document chunker to imports", async () => {
	const layout = await temporaryLayout();
	const inputs: ChunkingInput[] = [];
	let closeCalls = 0;
	const documentChunker: DocumentChunker = {
		openSession: () => ({
			chunk: async (input) => {
				inputs.push(input);
				return [containerChunk(input)];
			},
			close: async () => {
				closeCalls += 1;
			},
		}),
	};
	const app = await createArchivistContainer({
		home: layout.home,
		embeddingProvider: new DeterministicFakeEmbeddingProvider(),
		documentChunker,
	});
	const source = await writeFixture(layout.home, "injected.md", "Injected chunker.");

	const report = await app.imports.import({
		paths: [source],
		confirmReplacement: false,
	});

	expect(report.items[0]?.outcome).toBe("imported");
	expect(inputs).toMatchObject([{
		text: "Injected chunker.",
		mediaType: "text/markdown",
		maxTokens: 1024,
	}]);
	expect(closeCalls).toBe(1);
	await app.dispose();
});

it("constructs the production Docling chunker for imports when none is injected", async () => {
	const layout = await temporaryLayout();
	const openSession = vi
		.spyOn(DoclingWorkerChunker.prototype, "openSession")
		.mockImplementation(() => ({
			chunk: async (input) => [containerChunk(input)],
			close: async () => undefined,
		}));
	const app = await createArchivistContainer({
		home: layout.home,
		embeddingProvider: new DeterministicFakeEmbeddingProvider(),
	});
	const source = await writeFixture(layout.home, "production.md", "Production chunker.");

	const report = await app.imports.import({
		paths: [source],
		confirmReplacement: false,
	});

	expect(report.items[0]?.outcome).toBe("imported");
	expect(openSession).toHaveBeenCalledTimes(1);
	openSession.mockRestore();
	await app.dispose();
});

it("wires offline import, search, and publication services", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const source = await writeFixture(
		app.layout.home,
		"guide.md",
		"# Guide\n\nArchivist keeps evidence tied to imported documents.",
	);
	const imported = await app.imports.import({
		paths: [source],
		confirmReplacement: false,
	});
	const search = await app.search.search("Where is evidence kept?");

	expect(imported.items).toEqual([
		expect.objectContaining({ outcome: "imported", normalizedName: "guide.md" }),
	]);
	expect(search.kind).toBe("success");
	if (search.kind !== "success") throw new Error("Expected search success.");
	const result = search.results[0];
	if (result === undefined) throw new Error("Expected imported evidence.");
	const answer = await app.answers.submit({
		searches: [search],
		answer: {
			status: "grounded",
			sections: [
				{
					heading: "Answer",
					claims: [
						{
							text: "Evidence is tied to imported documents.",
							citations: [{ evidenceId: result.evidenceId, quote: result.text }],
						},
					],
				},
			],
			limitations: [],
		},
	});

	expect(answer.status).toBe("grounded");
});

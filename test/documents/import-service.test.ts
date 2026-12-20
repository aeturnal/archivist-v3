import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { expect, it } from "vitest";
import { CleanupService } from "../../src/documents/cleanup-service.js";
import { ImportService } from "../../src/documents/import-service.js";
import type {
	ChunkId,
	EmbeddingProvider,
	IndexedChunk,
	IndexFingerprint,
	VersionId,
	DocumentId,
} from "../../src/domain/contracts.js";
import type {
	ChunkingInput,
	DocumentChunker,
} from "../../src/documents/docling-worker-client.js";
import type { DoclingChunkDraft } from "../../src/documents/docling-chunks.js";
import { DeterministicFakeEmbeddingProvider } from "../../src/embeddings/fake.js";
import { makeOfflineImportService, replaceLanceChunk, writeFixture } from "../helpers.js";
import { LanceChunkIndex } from "../../src/storage/lance-index.js";
import { nonVectorChunkPayloadDigest } from "../../src/storage/chunk-payload.js";

class RecordingEmbeddingProvider implements EmbeddingProvider {
	readonly provider = "fake" as const;
	readonly model = "recording-fake";
	readonly dimensions: 1536 = 1536;
	readonly batches: number[] = [];
	readonly inputs: string[][] = [];
	private readonly fake = new DeterministicFakeEmbeddingProvider();

	async embed(texts: readonly string[]): Promise<Float32Array[]> {
		this.batches.push(texts.length);
		this.inputs.push([...texts]);
		return this.fake.embed(texts);
	}
}

function doclingDraft(
	input: ChunkingInput,
	ordinal: number,
	overrides: Partial<DoclingChunkDraft> = {},
): DoclingChunkDraft {
	const text = overrides.text ?? input.text;
	return {
		chunkId: `docling-chunk-${ordinal}` as ChunkId,
		versionId: input.versionId,
		text,
		embeddingText: `Context ${ordinal}\n${text}`,
		tokenCount: 4,
		headingPath: [`Heading ${ordinal}`],
		characterStart: 0,
		characterEnd: text.length,
		lineStart: 1,
		lineEnd: text.split("\n").length,
		...overrides,
	};
}

class RecordingDocumentChunker implements DocumentChunker {
	readonly inputs: ChunkingInput[] = [];
	readonly events: string[] = [];
	openCalls = 0;
	closeCalls = 0;

	constructor(
		private readonly handle: (
			input: ChunkingInput,
			ordinal: number,
		) => Promise<readonly DoclingChunkDraft[]> = async (input, ordinal) => [
			doclingDraft(input, ordinal),
		],
	) {}

	openSession() {
		this.openCalls += 1;
		this.events.push("open");
		return {
			chunk: async (input: ChunkingInput): Promise<readonly DoclingChunkDraft[]> => {
				const ordinal = this.inputs.length;
				this.inputs.push(input);
				this.events.push(`chunk:${input.mediaType}`);
				return this.handle(input, ordinal);
			},
			close: async (): Promise<void> => {
				this.closeCalls += 1;
				this.events.push("close");
			},
		};
	}
}

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
	let resolve: (() => void) | undefined;
	const promise = new Promise<void>((done) => { resolve = done; });
	return {
		promise,
		resolve: () => {
			if (resolve === undefined) throw new Error("Expected a deferred resolver.");
			resolve();
		},
	};
}

class ControlledEmbeddingProvider implements EmbeddingProvider {
	readonly provider = "fake" as const;
	readonly model = "controlled-fake";
	readonly dimensions: 1536 = 1536;
	private readonly fake = new DeterministicFakeEmbeddingProvider();
	private readonly gates: readonly {
		readonly entered: ReturnType<typeof deferred>;
		readonly release: ReturnType<typeof deferred>;
	}[];
	private callCount = 0;

	constructor(callCount: number) {
		this.gates = Array.from({ length: callCount }, () => ({
			entered: deferred(),
			release: deferred(),
		}));
	}

	async embed(texts: readonly string[]): Promise<Float32Array[]> {
		const gate = this.gates[this.callCount];
		this.callCount += 1;
		if (gate === undefined) throw new Error("Unexpected controlled embedding call.");
		gate.entered.resolve();
		await gate.release.promise;
		return this.fake.embed(texts);
	}

	async waitUntilEntered(callIndex: number): Promise<void> {
		const gate = this.gates[callIndex];
		if (gate === undefined) throw new Error("Expected a controlled embedding gate.");
		await gate.entered.promise;
	}

	release(callIndex: number): void {
		const gate = this.gates[callIndex];
		if (gate === undefined) throw new Error("Expected a controlled embedding gate.");
		gate.release.resolve();
	}
}

function reportText(value: unknown): string {
	return JSON.stringify(value);
}

async function managedFileNames(sourcesDir: string): Promise<readonly string[]> {
	const entries = await readdir(sourcesDir, { recursive: true, withFileTypes: true });
	return entries.filter((entry) => entry.isFile()).map((entry) => entry.name);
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

function corruptAfterIndex(
	app: Awaited<ReturnType<typeof makeOfflineImportService>>,
	corruption: Partial<IndexedChunk>,
): typeof app.index {
	let corrupted = false;
	return new Proxy(app.index, {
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
}

function failOnceAt<Target extends object>(
	target: Target,
	shouldFail: (operation: PropertyKey, argumentsList: readonly unknown[]) => boolean,
): Target {
	let failed = false;
	return new Proxy(target, {
		get(source, operation, receiver) {
			const value = Reflect.get(source, operation, receiver);
			if (typeof value !== "function") return value;
			return (...argumentsList: unknown[]) => {
				if (!failed && shouldFail(operation, argumentsList)) {
					failed = true;
					return Promise.reject(new Error("injected boundary failure"));
				}
				return Reflect.apply(value, source, argumentsList);
			};
		},
	});
}

function failAt<Target extends object>(
	target: Target,
	shouldFail: (operation: PropertyKey, argumentsList: readonly unknown[]) => boolean,
): Target {
	return new Proxy(target, {
		get(source, operation, receiver) {
			const value = Reflect.get(source, operation, receiver);
			if (typeof value !== "function") return value;
			return (...argumentsList: unknown[]) => {
				if (shouldFail(operation, argumentsList)) {
					return Promise.reject(new Error("injected cleanup failure"));
				}
				return Reflect.apply(value, source, argumentsList);
			};
		},
	});
}

class FirstEmbeddingResultHasWrongCardinality implements EmbeddingProvider {
	readonly provider = "fake" as const;
	readonly model = "wrong-cardinality-fake";
	readonly dimensions: 1536 = 1536;
	private first = true;

	constructor(private readonly delegate: EmbeddingProvider) {}

	async embed(texts: readonly string[]): Promise<Float32Array[]> {
		if (this.first) {
			this.first = false;
			return [];
		}
		return this.delegate.embed(texts);
	}
}

type FailureBoundary =
	| "createPending"
	| "copied"
	| "chunking"
	| "recordExpectedChunks"
	| "embedding"
	| "indexed"
	| "embedding-provider"
	| "embedding-cardinality"
	| "index"
	| "verify"
	| "finalize"
	| "readFinal"
	| "recordVerification"
	| "activateReady";

function importsWithFailure(
	app: Awaited<ReturnType<typeof makeOfflineImportService>>,
	boundary: FailureBoundary,
): ImportService {
	let registry = app.registry;
	let sources = app.sources;
	let embeddings = app.embeddings;
	let index = app.index;
	let health = app.health;
	let cleanup = app.cleanup;

	switch (boundary) {
		case "createPending":
			registry = failOnceAt(
				app.registry,
				(operation) => operation === "createPending",
			);
			break;
		case "copied":
		case "chunking":
		case "embedding":
		case "indexed":
			registry = failOnceAt(
				app.registry,
				(operation, argumentsList) =>
					operation === "markState" && argumentsList[1] === boundary,
			);
			break;
		case "recordExpectedChunks":
		case "recordVerification":
			registry = failOnceAt(
				app.registry,
				(operation) => operation === boundary,
			);
			break;
		case "embedding-provider":
			embeddings = failOnceAt(
				app.embeddings,
				(operation) => operation === "embed",
			);
			break;
		case "embedding-cardinality":
			embeddings = new FirstEmbeddingResultHasWrongCardinality(app.embeddings);
			break;
		case "index":
			index = failOnceAt(
				app.index,
				(operation) => operation === "index",
			);
			break;
		case "verify":
			index = failOnceAt(
				app.index,
				(operation) => operation === "verify",
			);
			break;
		case "finalize":
		case "readFinal":
			sources = failOnceAt(
				app.sources,
				(operation) => operation === boundary,
			);
			break;
		case "activateReady":
			registry = failOnceAt(
				app.registry,
				(operation) => operation === "activateReady",
			);
			break;
	}
	cleanup = new CleanupService({ registry, index, sources });
	return new ImportService({
		mnemonics: app.mnemonics,
		registry,
		sources,
		embeddings,
		chunker: app.chunker,
		index,
		fingerprint: app.layout.fingerprint,
		health,
		cleanup,
	});
}

type CleanupBoundary =
	| "schedule-cleanup"
	| "delete-version"
	| "discard-source"
	| "complete-cleanup";

function importsWithCleanupFailure(
	app: Awaited<ReturnType<typeof makeOfflineImportService>>,
	boundary: CleanupBoundary,
): ImportService {
	let registry = app.registry;
	let sources = failAt(app.sources, (operation) => operation === "finalize");
	let index = app.index;

	switch (boundary) {
		case "schedule-cleanup":
			registry = failAt(
				app.registry,
				(operation) => operation === "failAndScheduleCleanup",
			);
			break;
		case "delete-version":
			index = failAt(app.index, (operation) => operation === "deleteVersion");
			break;
		case "discard-source":
			sources = failAt(
				app.sources,
				(operation) => operation === "finalize" || operation === "discard",
			);
			break;
		case "complete-cleanup":
			registry = failAt(
				app.registry,
				(operation) => operation === "finishCleanup",
			);
			break;
	}
	return new ImportService({
		mnemonics: app.mnemonics,
		registry,
		sources,
		embeddings: app.embeddings,
		chunker: app.chunker,
		index,
		fingerprint: app.layout.fingerprint,
		health: app.health,
		cleanup: new CleanupService({ registry, index, sources }),
	});
}

it("shares one session across selected Markdown and text files and closes it after success", async () => {
	const chunker = new RecordingDocumentChunker();
	const app = await makeOfflineImportService({ documentChunker: chunker });
	const markdown = await writeFixture(
		app.layout.home,
		"guide.md",
		"# Guide\r\nMarkdown body.",
	);
	const text = await writeFixture(
		app.layout.home,
		"notes.txt",
		"Plain\rtext.",
	);

	const report = await app.imports.import({
		paths: [text, markdown],
		confirmReplacement: false,
	});

	expect(report.items.map((item) => item.outcome)).toEqual(["imported", "imported"]);
	expect(chunker.openCalls).toBe(1);
	expect(chunker.inputs).toEqual([
		{
			text: "# Guide\nMarkdown body.",
			mediaType: "text/markdown",
			versionId: expect.any(String),
			maxTokens: 1024,
		},
		{
			text: "Plain\ntext.",
			mediaType: "text/plain",
			versionId: expect.any(String),
			maxTokens: 1024,
		},
	]);
	expect(chunker.events).toEqual([
		"open",
		"chunk:text/markdown",
		"chunk:text/plain",
		"close",
	]);
	expect(chunker.closeCalls).toBe(1);
});

it("closes after a worker failure, cleans that item, and continues the selected batch", async () => {
	const chunker = new RecordingDocumentChunker(async (input, ordinal) => {
		if (ordinal === 0) throw new Error("private worker failure");
		return [doclingDraft(input, ordinal)];
	});
	const app = await makeOfflineImportService({ documentChunker: chunker });
	const failed = await writeFixture(app.layout.home, "alpha.md", "# Alpha\nFail.");
	const continued = await writeFixture(app.layout.home, "beta.txt", "Continue.");

	const report = await app.imports.import({
		paths: [continued, failed],
		confirmReplacement: false,
	});

	expect(report).toEqual({
		items: [
			{
				normalizedName: "alpha.md",
				outcome: "failed",
				error: {
					code: "ARCHIVIST_IMPORT_FAILED",
					message: "The document import could not be completed.",
				},
			},
			{
				normalizedName: "beta.txt",
				mnemonic: expect.any(String),
				outcome: "imported",
			},
		],
	});
	expect(chunker.events).toEqual([
		"open",
		"chunk:text/markdown",
		"chunk:text/plain",
		"close",
	]);
	expect(await app.registry.findByNormalizedName("alpha.md")).toBeUndefined();
	expect(await app.registry.listIncomplete(10)).toEqual([]);
	expect(await app.registry.listPendingCleanup(10)).toEqual([]);
	expect(await managedFileNames(app.layout.sourcesDir)).toHaveLength(1);
});

it("fails zero worker candidates before requesting embeddings", async () => {
	const chunker = new RecordingDocumentChunker(async () => []);
	const embeddings = new RecordingEmbeddingProvider();
	const app = await makeOfflineImportService({
		documentChunker: chunker,
		embeddings,
	});
	const original = await writeFixture(app.layout.home, "empty.md", "Not empty.");

	const report = await app.imports.import({
		paths: [original],
		confirmReplacement: false,
	});

	expect(report).toEqual({
		items: [{
			normalizedName: "empty.md",
			outcome: "failed",
			error: {
				code: "ARCHIVIST_ZERO_CHUNKS",
				message: "The document did not produce any indexable chunks.",
			},
		}],
	});
	expect(embeddings.inputs).toEqual([]);
	expect(chunker.closeCalls).toBe(1);
	expect(await app.registry.findByNormalizedName("empty.md")).toBeUndefined();
});

it("embeds contextual text while Lance stores canonical text with the injected chunking version", async () => {
	const canonicalText = "Canonical Docling body.";
	const embeddingText = "Document heading\nCanonical Docling body.";
	const chunker = new RecordingDocumentChunker(async (input, ordinal) => [
		doclingDraft(input, ordinal, {
			text: canonicalText,
			embeddingText,
			tokenCount: 7,
		}),
	]);
	const embeddings = new RecordingEmbeddingProvider();
	const app = await makeOfflineImportService({
		documentChunker: chunker,
		embeddings,
	});
	const original = await writeFixture(app.layout.home, "canonical.md", "Original input.");

	await app.imports.import({ paths: [original], confirmReplacement: false });
	const [queryVector] = await new DeterministicFakeEmbeddingProvider().embed([
		embeddingText,
	]);
	if (queryVector === undefined) throw new Error("Expected a deterministic query vector.");
	const [hit] = await app.index.search(queryVector, 1);

	expect(embeddings.inputs).toEqual([[embeddingText]]);
	expect(hit).toMatchObject({
		text: canonicalText,
		chunkingVersion: app.layout.fingerprint.chunkingVersion,
	});
	expect(hit).not.toHaveProperty("embeddingText");
	expect(hit).not.toHaveProperty("tokenCount");
});

it("imports a new version, skips identical content, and preserves changed active content", async () => {
	const app = await makeOfflineImportService();
	const first = await writeFixture(
		app.layout.home,
		"one/guide.md",
		"# Guide\nArchivist stores evidence.",
	);
	const same = await writeFixture(
		app.layout.home,
		"two/guide.md",
		"# Guide\nArchivist stores evidence.",
	);
	const changed = await writeFixture(
		app.layout.home,
		"three/guide.md",
		"# Guide\nChanged.",
	);

	expect(
		(await app.imports.import({ paths: [first], confirmReplacement: false }))
			.items[0]?.outcome,
	).toBe("imported");
	expect(
		(await app.imports.import({ paths: [same], confirmReplacement: false }))
			.items[0]?.outcome,
	).toBe("skipped");
	expect(
		(await app.imports.import({ paths: [changed], confirmReplacement: false }))
			.items[0]?.outcome,
	).toBe("replacement_confirmation_required");
});

it("returns the registered mnemonic when different names contain identical content", async () => {
	const app = await makeOfflineImportService();
	const firstPath = await writeFixture(app.layout.home, "one/first.md", "abc");
	const secondPath = await writeFixture(app.layout.home, "two/second.md", "abc");

	expect(
		await app.imports.import({ paths: [firstPath], confirmReplacement: false }),
	).toMatchObject({
		items: [{ outcome: "imported", mnemonic: "senso-udell-coarb-3389" }],
	});
	expect(
		await app.imports.import({ paths: [secondPath], confirmReplacement: false }),
	).toMatchObject({
		items: [{ outcome: "skipped", mnemonic: "senso-udell-coarb-3389" }],
	});
	expect(await app.registry.listActive()).toHaveLength(1);
	expect((await app.registry.counts()).pendingCleanupCount).toBe(0);
	expect(await managedFileNames(app.layout.sourcesDir)).toHaveLength(1);
});

it("skips a known different-name duplicate without staging or changing metadata", async () => {
	const app = await makeOfflineImportService();
	const first = await writeFixture(app.layout.home, "one/first.md", "shared bytes");
	const alias = await writeFixture(app.layout.home, "two/alias.md", "shared bytes");
	await app.imports.import({ paths: [first], confirmReplacement: false, batchLabel: "original" });
	const before = await app.registry.listManagedActiveVersions();
	let stages = 0;
	const sources = new Proxy(app.sources, {
		get(target, property, receiver) {
			const value = Reflect.get(target, property, receiver);
			if (property !== "stageFromOriginal") return value;
			return (...args: Parameters<typeof target.stageFromOriginal>) => { stages++; return target.stageFromOriginal(...args); };
		},
	});
	const imports = new ImportService({ ...app, sources, fingerprint: app.layout.fingerprint });
	const report = await imports.import({ paths: [alias], confirmReplacement: false, batchLabel: "other" });
	expect(report.items[0]).toMatchObject({ outcome: "skipped", mnemonic: before[0]?.mnemonic });
	expect(stages).toBe(0);
	expect(await app.registry.listManagedActiveVersions()).toEqual(before);
	expect(await app.registry.listPendingCleanup(10)).toEqual([]);
});

it.each(["first.md", "alias.md"])("fails instead of skipping %s when the active pointer changes during verification", async (name) => {
	const app = await makeOfflineImportService();
	const first = await writeFixture(app.layout.home, "one/first.md", "shared bytes");
	const alias = await writeFixture(app.layout.home, `two/${name}`, "shared bytes");
	await app.imports.import({ paths: [first], confirmReplacement: false });
	let verified = false;
	const index = new Proxy(app.index, {
		get(target, property, receiver) {
			const value = Reflect.get(target, property, receiver);
			if (property !== "verify") return value;
			return async (...args: Parameters<typeof target.verify>) => {
				const result = await target.verify(...args);
				verified = true;
				return result;
			};
		},
	});
	const registry = new Proxy(app.registry, {
		get(target, property, receiver) {
			if (property === "getActive") return async (id: DocumentId) => verified ? undefined : target.getActive(id);
			return Reflect.get(target, property, receiver);
		},
	});
	const imports = new ImportService({ ...app, registry, index, fingerprint: app.layout.fingerprint });
	expect((await imports.import({ paths: [alias], confirmReplacement: false })).items[0]).toMatchObject({ outcome: "failed" });
});

it("cleans the staged loser and skips a verified winner of a pending insertion race", async () => {
	const app = await makeOfflineImportService();
	const winner = await writeFixture(app.layout.home, "winner.md", "race evidence");
	const loser = await writeFixture(app.layout.home, "loser.md", "race evidence");
	const registry = new Proxy(app.registry, {
		get(target, property, receiver) {
			if (property === "createPending") return async (input: Parameters<typeof target.createPending>[0]) => {
				expect((await app.imports.import({ paths: [winner], confirmReplacement: false })).items[0]?.outcome).toBe("imported");
				return target.createPending(input);
			};
			return Reflect.get(target, property, receiver);
		},
	});
	const imports = new ImportService({ ...app, registry, fingerprint: app.layout.fingerprint });
	expect((await imports.import({ paths: [loser], confirmReplacement: false })).items[0]).toMatchObject({ outcome: "skipped" });
	expect(await app.registry.listActive()).toHaveLength(1);
	expect(await app.registry.listPendingCleanup(10)).toEqual([]);
	expect(await managedFileNames(app.layout.sourcesDir)).toHaveLength(1);
});

it("fails a pending duplicate race if the winner's index is damaged", async () => {
	const app = await makeOfflineImportService();
	const winner = await writeFixture(app.layout.home, "winner.md", "race evidence");
	const loser = await writeFixture(app.layout.home, "loser.md", "race evidence");
	const registry = new Proxy(app.registry, {
		get(target, property, receiver) {
			if (property === "createPending") return async (input: Parameters<typeof target.createPending>[0]) => {
				await app.imports.import({ paths: [winner], confirmReplacement: false });
				const [active] = await app.registry.listActive();
				if (active === undefined) throw new Error("Expected winner.");
				await app.index.deleteVersion(active.activeVersionId);
				return target.createPending(input);
			};
			return Reflect.get(target, property, receiver);
		},
	});
	const imports = new ImportService({ ...app, registry, fingerprint: app.layout.fingerprint });
	expect((await imports.import({ paths: [loser], confirmReplacement: false })).items[0]).toMatchObject({ outcome: "failed", error: { code: "ARCHIVIST_INDEX_VERIFY_MISMATCH" } });
	const [cleanup] = await app.registry.listPendingCleanup(10);
	expect(cleanup).toMatchObject({ kind: "staged_source" });
	if (cleanup === undefined) throw new Error("Expected staged cleanup.");
	await app.cleanup.run(cleanup.cleanupId);
	expect(await managedFileNames(app.layout.sourcesDir)).toHaveLength(1);
});

it("does not turn an unrelated pending-insert error into a skip even if a winner appears", async () => {
	const app = await makeOfflineImportService();
	const winner = await writeFixture(app.layout.home, "winner.md", "race evidence");
	const loser = await writeFixture(app.layout.home, "loser.md", "race evidence");
	const registry = new Proxy(app.registry, {
		get(target, property, receiver) {
			if (property === "createPending") return async () => {
				await app.imports.import({ paths: [winner], confirmReplacement: false });
				throw new Error("private failure");
			};
			return Reflect.get(target, property, receiver);
		},
	});
	const imports = new ImportService({ ...app, registry, fingerprint: app.layout.fingerprint });
	const report = await imports.import({ paths: [loser], confirmReplacement: false });
	expect(report.items[0]).toEqual({ normalizedName: "loser.md", outcome: "failed", error: { code: "ARCHIVIST_IMPORT_FAILED", message: "The document import could not be completed." } });
	expect(await managedFileNames(app.layout.sourcesDir)).toHaveLength(1);
	expect(await app.registry.listPendingCleanup(10)).toEqual([]);
});

it("imports and skips concurrent identical content without duplicate artifacts", async () => {
	const iterations = 5;
	const embeddings = new ControlledEmbeddingProvider(iterations);
	const app = await makeOfflineImportService({ embeddings });
	const staged = Array.from({ length: iterations * 2 }, () => deferred());
	let stagedCount = 0;
	const sources = new Proxy(app.sources, {
		get(source, property, receiver) {
			const value = Reflect.get(source, property, receiver);
			if (property !== "stageFromOriginal" || typeof value !== "function") return value;
			return async (...arguments_: unknown[]): Promise<Awaited<ReturnType<typeof source.stageFromOriginal>>> => {
				const copy = await Reflect.apply(
					value,
					source,
					arguments_,
				) as Awaited<ReturnType<typeof source.stageFromOriginal>>;
				const gate = staged[stagedCount];
				stagedCount += 1;
				if (gate === undefined) throw new Error("Unexpected staged source.");
				gate.resolve();
				return copy;
			};
		},
	});
	const cleanup = new CleanupService({ registry: app.registry, index: app.index, sources });
	const imports = new ImportService({
		mnemonics: app.mnemonics,
		registry: app.registry,
		sources,
		embeddings,
		chunker: app.chunker,
		index: app.index,
		fingerprint: app.layout.fingerprint,
		health: app.health,
		cleanup,
	});

	for (let iteration = 0; iteration < iterations; iteration += 1) {
		const contents = `# Concurrent ${iteration}\ntrusted evidence ${iteration}`;
		const firstPath = await writeFixture(
			app.layout.home,
			`concurrent-${iteration}/first-${iteration}.md`,
			contents,
		);
		const secondPath = await writeFixture(
			app.layout.home,
			`concurrent-${iteration}/second-${iteration}.md`,
			contents,
		);
		const first = imports.import({ paths: [firstPath], confirmReplacement: false });
		const second = imports.import({ paths: [secondPath], confirmReplacement: false });

		await embeddings.waitUntilEntered(iteration);
		await Promise.race([
			staged[(iteration * 2) + 1]!.promise,
			new Promise<void>((resolve) => { setTimeout(resolve, 50); }),
		]);
		embeddings.release(iteration);
		const reports = await Promise.all([first, second]);
		const items = reports.map((report) => report.items[0]);
		const contentHash = createHash("sha256").update(contents).digest("hex");
		const active = await app.registry.findActiveByContentHash(contentHash);
		if (active === undefined) throw new Error("Expected one trusted active version.");

		expect(items.map((item) => item?.outcome).sort()).toEqual(["imported", "skipped"]);
		expect(items).not.toContainEqual(expect.objectContaining({ outcome: "failed" }));
		for (const item of items) expect(item).toMatchObject({ mnemonic: active.mnemonic });
	}

	const active = await app.registry.listActive();
	expect(active).toHaveLength(iterations);
	expect(active.every((summary) => summary.chunkCount === 1)).toBe(true);
	expect(await app.registry.listIncomplete(100)).toEqual([]);
	expect(await app.registry.listPendingCleanup(100)).toEqual([]);
	expect(await app.registry.counts()).toEqual({
		incompleteVersionCount: 0,
		pendingCleanupCount: 0,
	});
	expect(await managedFileNames(app.layout.sourcesDir)).toHaveLength(iterations);
	const [queryVector] = await new DeterministicFakeEmbeddingProvider().embed([
		"# Concurrent 0\ntrusted evidence 0",
	]);
	if (queryVector === undefined) throw new Error("Expected a deterministic query vector.");
	const hits = await app.index.search(queryVector, 100);
	expect(hits).toHaveLength(iterations);
	expect(new Set(hits.map((hit) => hit.versionId)).size).toBe(iterations);
});

it("does not retain a rejected or failed import gate before a later retry", async () => {
	const embeddings = new FirstEmbeddingResultHasWrongCardinality(
		new DeterministicFakeEmbeddingProvider(),
	);
	const app = await makeOfflineImportService({ embeddings });
	const firstPath = await writeFixture(app.layout.home, "failed/first.md", "# Retry\nsame bytes");
	const retryPath = await writeFixture(app.layout.home, "retry/second.md", "# Retry\nsame bytes");

	await expect(app.imports.import({
		paths: [`${app.layout.home}/missing.md`],
		confirmReplacement: false,
	})).rejects.toMatchObject({ code: "ARCHIVIST_IMPORT_SOURCE_INVALID" });
	expect(await app.imports.import({ paths: [firstPath], confirmReplacement: false }))
		.toMatchObject({ items: [{ outcome: "failed" }] });
	expect(await app.imports.import({ paths: [retryPath], confirmReplacement: false }))
		.toMatchObject({ items: [{ outcome: "imported", mnemonic: expect.any(String) }] });
	expect(await app.registry.listActive()).toHaveLength(1);
	expect(await app.registry.listIncomplete(10)).toEqual([]);
	expect(await app.registry.listPendingCleanup(10)).toEqual([]);
	expect(await managedFileNames(app.layout.sourcesDir)).toHaveLength(1);
});

it("imports a selected uppercase extension through managed staging", async () => {
	const app = await makeOfflineImportService();
	const original = await writeFixture(
		app.layout.home,
		"Guide.MD",
		"# Guide\nUppercase extensions are supported.",
	);

	expect(
		await app.imports.import({ paths: [original], confirmReplacement: false }),
	).toMatchObject({
		items: [{
			normalizedName: "guide.md",
			mnemonic: expect.any(String),
			outcome: "imported",
		}],
	});
});

it("activates the staged managed copy with exact chunk IDs, count, and fingerprint", async () => {
	const chunker = new RecordingDocumentChunker();
	const app = await makeOfflineImportService({ documentChunker: chunker });
	const contents = "# Guide\nArchivist stores evidence.\n";
	const original = await writeFixture(app.layout.home, "guide.md", contents);

	const report = await app.imports.import({
		paths: [original],
		confirmReplacement: false,
	});
	const summary = await app.registry.findByNormalizedName("guide.md");
	expect(report.items).toMatchObject([{
		normalizedName: "guide.md",
		mnemonic: expect.any(String),
		outcome: "imported",
	}]);
	expect(summary).toBeDefined();
	const active = await app.registry.getActive(summary?.documentId ?? "");
	expect(active).toMatchObject({
		state: "ready",
		expectedChunkCount: 1,
		actualChunkCount: 1,
		indexFingerprint: app.layout.fingerprint.value,
		contentHash: createHash("sha256").update(contents).digest("hex"),
	});
	expect(
		Array.from(
			await app.sources.read(
				active?.documentId ?? "",
				active?.versionId ?? "",
			),
		),
	).toEqual(Array.from(Buffer.from(contents)));
	const activeVersionId = active?.versionId;
	const documentId = active?.documentId;
	if (activeVersionId === undefined || documentId === undefined) {
		throw new Error("Expected an active version.");
	}
	const input = chunker.inputs[0];
	if (input === undefined) throw new Error("Expected the fixed Docling input.");
	const expected = expectedIdentitiesFromChunks(
		contents,
		documentId,
		activeVersionId,
		app.layout.fingerprint,
		[doclingDraft(input, 0)],
	);
	expect(expected.map((chunk) => chunk.chunkId)).toEqual(["docling-chunk-0"]);
	await expect(
		app.index.verify(
			activeVersionId,
			expected,
			app.layout.fingerprint,
		),
	).resolves.toMatchObject({ expectedChunkCount: expected.length });
});

it("skips identical content only after verifying the exact active vector version", async () => {
	const app = await makeOfflineImportService();
	const first = await writeFixture(app.layout.home, "one/guide.md", "# Guide\nText");
	const same = await writeFixture(app.layout.home, "two/guide.md", "# Guide\nText");
	await app.imports.import({ paths: [first], confirmReplacement: false });
	const active = await app.registry.findByNormalizedName("guide.md");
	await app.index.deleteVersion(active?.activeVersionId ?? "");

	const report = await app.imports.import({
		paths: [same],
		confirmReplacement: false,
	});

	expect(report.items[0]).toEqual({
		normalizedName: "guide.md",
		outcome: "failed",
		error: {
			code: "ARCHIVIST_INDEX_VERIFY_MISMATCH",
			message: "The stored chunk IDs do not match the expected version.",
		},
	});
	expect((await app.registry.findByNormalizedName("guide.md"))?.activeVersionId).toBe(
		active?.activeVersionId,
	);
});

it("does not stage a pending replacement without confirmation and preserves the active version", async () => {
	const app = await makeOfflineImportService();
	const first = await writeFixture(app.layout.home, "one/guide.md", "# Guide\nOld");
	const changed = await writeFixture(app.layout.home, "two/guide.md", "# Guide\nNew");
	await app.imports.import({ paths: [first], confirmReplacement: false });
	const active = await app.registry.findByNormalizedName("guide.md");
	const sourceFilesBefore = await managedFileNames(app.layout.sourcesDir);

	const report = await app.imports.import({
		paths: [changed],
		confirmReplacement: false,
	});

	expect(report.items).toEqual([
		{
			normalizedName: "guide.md",
			mnemonic: active?.mnemonic,
			outcome: "replacement_confirmation_required",
		},
	]);
	expect((await app.registry.findByNormalizedName("guide.md"))?.activeVersionId).toBe(
		active?.activeVersionId,
	);
	expect(await app.registry.listActiveVersionIds()).toEqual([
		active?.activeVersionId,
	]);
	expect(await managedFileNames(app.layout.sourcesDir)).toEqual(sourceFilesBefore);
});

it("fails closed instead of exposing a replacement confirmation for an unverifiable active version", async () => {
	const app = await makeOfflineImportService();
	const first = await writeFixture(app.layout.home, "one/guide.md", "# Guide\nOld");
	const changed = await writeFixture(app.layout.home, "two/guide.md", "# Guide\nNew");
	await app.imports.import({ paths: [first], confirmReplacement: false });
	const active = await app.registry.findByNormalizedName("guide.md");
	await app.index.deleteVersion(active?.activeVersionId ?? "");

	expect(
		await app.imports.import({ paths: [changed], confirmReplacement: false }),
	).toEqual({
		items: [{
			normalizedName: "guide.md",
			outcome: "failed",
			error: {
				code: "ARCHIVIST_INDEX_VERIFY_MISMATCH",
				message: "The stored chunk IDs do not match the expected version.",
			},
		}],
	});
});

it("replaces confirmed changed content under the existing document identity", async () => {
	const app = await makeOfflineImportService();
	const first = await writeFixture(app.layout.home, "one/guide.md", "# Guide\nOld");
	const changed = await writeFixture(app.layout.home, "two/guide.md", "# Guide\nNew");
	await app.imports.import({ paths: [first], confirmReplacement: false });
	const active = await app.registry.findByNormalizedName("guide.md");

	const report = await app.imports.import({
		paths: [changed],
		confirmReplacement: true,
	});

	expect(report.items).toMatchObject([{
		normalizedName: "guide.md",
		mnemonic: expect.any(String),
		outcome: "imported",
	}]);
	const replaced = await app.registry.findByNormalizedName("guide.md");
	expect(replaced).toMatchObject({ documentId: active?.documentId });
	expect(replaced?.activeVersionId).not.toBe(active?.activeVersionId);
});

it("compensates a zero-chunk first import so a same-name retry succeeds", async () => {
	const chunker = new RecordingDocumentChunker(async (input, ordinal) =>
		ordinal === 0 ? [] : [doclingDraft(input, ordinal)]);
	const app = await makeOfflineImportService({ documentChunker: chunker });
	const empty = await writeFixture(app.layout.home, "one/guide.md", "");
	const retry = await writeFixture(app.layout.home, "two/guide.md", "# Guide\nRetry");

	expect(
		await app.imports.import({ paths: [empty], confirmReplacement: false }),
	).toEqual({
		items: [
			{
				normalizedName: "guide.md",
				outcome: "failed",
				error: {
					code: "ARCHIVIST_ZERO_CHUNKS",
					message: "The document did not produce any indexable chunks.",
				},
			},
		],
	});
	expect(await app.registry.findByNormalizedName("guide.md")).toBeUndefined();
	expect(await managedFileNames(app.layout.sourcesDir)).toEqual([]);
	expect(
		(await app.imports.import({ paths: [retry], confirmReplacement: false }))
			.items[0]?.outcome,
	).toBe("imported");
});

it("fails activation with a redacted result when raw Lance text differs from the persisted payload digest", async () => {
	const app = await makeOfflineImportService();
	const original = await writeFixture(app.layout.home, "corrupt.md", "# Corrupt\noriginal text");
	const imports = new ImportService({
		mnemonics: app.mnemonics,
		registry: app.registry,
		sources: app.sources,
		embeddings: app.embeddings,
		chunker: app.chunker,
		index: corruptAfterIndex(app, { text: "corrupted text" }),
		fingerprint: app.layout.fingerprint,
		health: app.health,
		cleanup: app.cleanup,
	});

	expect(await imports.import({ paths: [original], confirmReplacement: false })).toEqual({
		items: [{
			normalizedName: "corrupt.md",
			outcome: "failed",
			error: {
				code: "ARCHIVIST_INDEX_VERIFY_MISMATCH",
				message: "The stored chunk IDs do not match the expected version.",
			},
		}],
	});
	expect(await app.registry.listActive()).toEqual([]);
});

it("embeds no more than 32 chunks per provider call", async () => {
	const embeddings = new RecordingEmbeddingProvider();
	const chunker = new RecordingDocumentChunker(async (input) =>
		Array.from({ length: 33 }, (_, index) => {
			const text = `Batch chunk ${index}.`;
			return doclingDraft(input, index, {
				text,
				embeddingText: `Batch heading\n${text}`,
				headingPath: ["Batch heading"],
				characterStart: index * 20,
				characterEnd: index * 20 + text.length,
				lineStart: index + 1,
				lineEnd: index + 1,
			});
		}));
	const app = await makeOfflineImportService({ embeddings, documentChunker: chunker });
	const original = await writeFixture(
		app.layout.home,
		"many.md",
		"# Many\nFixed batching source.",
	);

	await app.imports.import({ paths: [original], confirmReplacement: false });

	expect(embeddings.batches).toEqual([32, 1]);
});

it.each([
	"createPending",
	"copied",
	"chunking",
	"embedding",
	"indexed",
	"recordExpectedChunks",
	"recordVerification",
	"embedding-provider",
	"embedding-cardinality",
	"index",
	"verify",
	"finalize",
	"activateReady",
] as const)(
	"compensates only the new data and continues after a %s failure",
	async (boundary) => {
		const siblingContents = "# Sibling\nKeep this active.";
		const fixtureChunk = (input: ChunkingInput): DoclingChunkDraft => {
			switch (input.text) {
				case siblingContents:
					return doclingDraft(input, 0, {
						chunkId: "sibling-docling-chunk" as ChunkId,
						headingPath: ["Sibling"],
					});
				case "# Alpha\nThis boundary fails.":
					return doclingDraft(input, 0, {
						chunkId: "alpha-docling-chunk" as ChunkId,
						headingPath: ["Alpha"],
					});
				case "# Beta\nThis must still import.":
					return doclingDraft(input, 0, {
						chunkId: "beta-docling-chunk" as ChunkId,
						headingPath: ["Beta"],
					});
				default:
					throw new Error("Unexpected compensation fixture input.");
			}
		};
		const chunker = new RecordingDocumentChunker(async (input) => [fixtureChunk(input)]);
		const app = await makeOfflineImportService({ documentChunker: chunker });
		const sibling = await writeFixture(
			app.layout.home,
			"sibling.md",
			siblingContents,
		);
		await app.imports.import({ paths: [sibling], confirmReplacement: false });
		const siblingSummary = await app.registry.findByNormalizedName("sibling.md");
		const failed = await writeFixture(
			app.layout.home,
			"z/alpha.md",
			"# Alpha\nThis boundary fails.",
		);
		const continued = await writeFixture(
			app.layout.home,
			"a/beta.md",
			"# Beta\nThis must still import.",
		);

		const report = await importsWithFailure(app, boundary).import({
			paths: [failed, continued],
			confirmReplacement: true,
		});

		expect(report.items).toEqual([
			{
				normalizedName: "alpha.md",
				outcome: "failed",
				error: {
					code: "ARCHIVIST_IMPORT_FAILED",
					message: "The document import could not be completed.",
				},
			},
			{
				normalizedName: "beta.md",
				mnemonic: expect.any(String),
				outcome: "imported",
			},
		]);
		expect(await app.registry.findByNormalizedName("alpha.md")).toBeUndefined();
		expect((await app.registry.findByNormalizedName("sibling.md"))?.activeVersionId).toBe(
			siblingSummary?.activeVersionId,
		);
		const activeSibling = await app.registry.getActive(
			siblingSummary?.documentId ?? "",
		);
		const activeSiblingVersionId = activeSibling?.versionId;
		if (activeSiblingVersionId === undefined || activeSibling === undefined) {
			throw new Error("Expected an active sibling version.");
		}
		const expected = expectedIdentitiesFromChunks(
			siblingContents,
			activeSibling.documentId,
			activeSiblingVersionId,
			app.layout.fingerprint,
			[fixtureChunk({
				text: siblingContents,
				mediaType: "text/markdown",
				versionId: activeSiblingVersionId,
				maxTokens: 1024,
			})],
		);
		await expect(
			app.index.verify(
				activeSiblingVersionId,
				expected,
				app.layout.fingerprint,
			),
		).resolves.toMatchObject({ expectedChunkCount: 1 });
		const [failedVector] = await app.embeddings.embed([
			"# Alpha\nThis boundary fails.",
		]);
		if (failedVector === undefined) {
			throw new Error("The deterministic provider returned no query vector.");
		}
		expect(
			(await app.index.search(failedVector, 12)).some(
				(hit) => hit.text === "# Alpha\nThis boundary fails.",
			),
		).toBe(false);
		expect(await managedFileNames(app.layout.sourcesDir)).toHaveLength(2);
	},
);

it.each([
	"schedule-cleanup",
	"delete-version",
	"discard-source",
	"complete-cleanup",
] as const)(
	"preserves the original failure and active sibling when %s cleanup fails",
	async (boundary) => {
		const app = await makeOfflineImportService();
		const sibling = await writeFixture(
			app.layout.home,
			"sibling.md",
			"# Sibling\nNever remove this.",
		);
		await app.imports.import({ paths: [sibling], confirmReplacement: false });
		const siblingSummary = await app.registry.findByNormalizedName("sibling.md");
		const failed = await writeFixture(
			app.layout.home,
			"failed.md",
			"# Failed\nCleanup will also fail.",
		);

		const report = await importsWithCleanupFailure(app, boundary).import({
			paths: [failed],
			confirmReplacement: false,
		});

		expect(report.items).toEqual([
			{
				normalizedName: "failed.md",
				outcome: "failed",
				error: {
					code: "ARCHIVIST_IMPORT_FAILED",
					message: "The document import could not be completed.",
				},
			},
		]);
		const activeSibling = await app.registry.getActive(
			siblingSummary?.documentId ?? "",
		);
		expect(activeSibling?.versionId).toBe(siblingSummary?.activeVersionId);
		expect(
			Array.from(
				await app.sources.read(
					activeSibling?.documentId ?? "",
					activeSibling?.versionId ?? "",
				),
			),
		).toEqual(Array.from(Buffer.from("# Sibling\nNever remove this.")));
		expect(await app.registry.listActiveVersionIds()).toEqual([
			siblingSummary?.activeVersionId,
		]);
	},
);

it("continues a sorted confirmed batch after one item fails", async () => {
	const chunker = new RecordingDocumentChunker(async (input, ordinal) =>
		ordinal === 0 ? [] : [doclingDraft(input, ordinal)]);
	const app = await makeOfflineImportService({ documentChunker: chunker });
	const empty = await writeFixture(app.layout.home, "z/alpha.md", "");
	const valid = await writeFixture(app.layout.home, "a/beta.md", "# Beta\nReady");

	const report = await app.imports.import({
		paths: [empty, valid],
		confirmReplacement: true,
	});

	expect(report.items.map((item) => [item.normalizedName, item.outcome])).toEqual(
		[
			["alpha.md", "failed"],
			["beta.md", "imported"],
		],
	);
	expect(await app.registry.findByNormalizedName("alpha.md")).toBeUndefined();
	expect((await app.registry.findByNormalizedName("beta.md"))?.chunkCount).toBe(1);
});

it("returns reports and errors without source paths or content hashes", async () => {
	const chunker = new RecordingDocumentChunker(async () => []);
	const app = await makeOfflineImportService({ documentChunker: chunker });
	const empty = await writeFixture(app.layout.home, "private/guide.md", "");
	const hash = createHash("sha256").update("").digest("hex");

	const report = await app.imports.import({
		paths: [empty],
		confirmReplacement: false,
	});
	const exposed = reportText(report);

	expect(exposed).not.toContain(empty);
	expect(exposed).not.toContain(app.layout.home);
	expect(exposed).not.toContain(app.layout.sourcesDir);
	expect(exposed).not.toContain(hash);
});

it.each([
	{
		failure: { code: "ARCHIVIST_EMBEDDING_AUTH_REQUIRED", message: "private provider message" },
		expected: {
			code: "ARCHIVIST_EMBEDDING_AUTH_REQUIRED",
			message: "Set an OpenAI API key in Archivist's isolated login before indexing or searching.",
		},
	},
	{
		failure: { code: "ARCHIVIST_PROVIDER_PRIVATE", message: "private provider message" },
		expected: {
			code: "ARCHIVIST_IMPORT_FAILED",
			message: "The document import could not be completed.",
		},
	},
])("converts $failure.code import errors to canonical public failures", async ({ failure, expected }) => {
	const app = await makeOfflineImportService();
	const original = await writeFixture(app.layout.home, "guide.md", "# Guide\nText");
	const imports = new ImportService({
		mnemonics: app.mnemonics,
		registry: app.registry,
		sources: app.sources,
		embeddings: {
			provider: "fake",
			model: "failing-fake",
			dimensions: 1536,
			embed: async () => { throw failure; },
		},
		chunker: app.chunker,
		index: app.index,
		fingerprint: app.layout.fingerprint,
		health: app.health,
		cleanup: app.cleanup,
	});

	const report = await imports.import({ paths: [original], confirmReplacement: false });

	expect(report.items[0]).toEqual({
		normalizedName: "guide.md",
		outcome: "failed",
		error: expected,
	});
	expect(JSON.stringify(report)).not.toContain("private provider message");
});

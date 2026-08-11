import { expect, it } from "vitest";

import { createLayer2Fingerprint } from "../../src/config/fingerprint.js";
import type {
	CorpusHealthServiceLike,
	EmbeddingProvider,
	VectorHit,
	VectorIndex,
} from "../../src/domain/contracts.js";
import { DenseRetrievalService } from "../../src/retrieval/dense-retrieval-service.js";

const fingerprint = createLayer2Fingerprint();
const MAX_INDEX_SEARCH_LIMIT = 2_147_483_647;

function queryVector(): Float32Array {
	return Float32Array.from({ length: 1_536 }, () => 1);
}

function rawHit(): VectorHit {
	return {
		rowId: "row_dense",
		documentId: "doc_dense",
		versionId: "ver_dense",
		chunkId: "chunk_dense",
		text: "Exact source chunk.",
		headingPath: ["Dense"],
		characterStart: 0,
		characterEnd: 19,
		lineStart: 1,
		lineEnd: 1,
		contentHash: "dense-hash",
		chunkingVersion: "docling-hybrid-v1",
		indexFingerprint: fingerprint.value,
		score: 0.9,
	};
}

function fakeEmbeddings(
	embed: EmbeddingProvider["embed"] = async () => [queryVector()],
): EmbeddingProvider {
	return {
		provider: "fake",
		model: "dense-test-model",
		dimensions: 1536,
		embed,
	};
}

function fakeHealth(calls: { count: number }): Pick<
	CorpusHealthServiceLike,
	"preflightSearch"
> {
	return {
		async preflightSearch() {
			calls.count += 1;
			return {
				health: "ready",
				incompleteVersionCount: 0,
				pendingCleanupCount: 0,
				codes: [],
			};
		},
	};
}

function serviceWith({
	embeddings = fakeEmbeddings(),
	index,
	healthCalls = { count: 0 },
}: {
	readonly embeddings?: EmbeddingProvider;
	readonly index: Pick<VectorIndex, "search">;
	readonly healthCalls?: { count: number };
}): {
	readonly service: DenseRetrievalService;
	readonly healthCalls: { count: number };
} {
	return {
		service: new DenseRetrievalService({
			embeddings,
			index,
			health: fakeHealth(healthCalls),
			fingerprint,
		}),
		healthCalls,
	};
}

it("preflights one validated query vector and returns raw index hits unchanged", async () => {
	const healthCalls = { count: 0 };
	const embeddedTexts: string[][] = [];
	const searchLimits: number[] = [];
	const indexHits = [rawHit()];
	const embeddings = fakeEmbeddings(async (texts) => {
		embeddedTexts.push([...texts]);
		return [queryVector()];
	});
	const { service } = serviceWith({
		embeddings,
		healthCalls,
		index: {
			async search(_vector, limit) {
				searchLimits.push(limit);
				return indexHits;
			},
		},
	});

	const hits = await service.search("exact claim text", 100);

	expect(healthCalls.count).toBe(1);
	expect(embeddedTexts).toEqual([["exact claim text"]]);
	expect(searchLimits).toEqual([100]);
	expect(hits).toBe(indexHits);
	expect(service.provider).toBe(embeddings.provider);
	expect(service.model).toBe(embeddings.model);
	expect(service.fingerprint).toBe(fingerprint);
});

it("passes the exact index search limit downstream", async () => {
	const searchLimits: number[] = [];
	const { service } = serviceWith({
		index: {
			async search(_vector, limit) {
				searchLimits.push(limit);
				return [];
			},
		},
	});

	await expect(service.search("exact claim text", MAX_INDEX_SEARCH_LIMIT)).resolves.toEqual([]);

	expect(searchLimits).toEqual([MAX_INDEX_SEARCH_LIMIT]);
});

it.each([
	["empty text", "", 100],
	["a non-safe limit", "exact claim text", 1.5],
	["a limit above the index maximum", "exact claim text", MAX_INDEX_SEARCH_LIMIT + 1],
] as const)("rejects %s before index search", async (_name, text, limit) => {
	let embeddingsCalled = false;
	let indexSearches = 0;
	const { service, healthCalls } = serviceWith({
		embeddings: fakeEmbeddings(async () => {
			embeddingsCalled = true;
			return [queryVector()];
		}),
		index: {
			async search() {
				indexSearches += 1;
				return [];
			},
		},
	});

	await expect(service.search(text, limit)).rejects.toBeInstanceOf(Error);

	expect(healthCalls.count).toBe(0);
	expect(embeddingsCalled).toBe(false);
	expect(indexSearches).toBe(0);
});

it.each([
	["no vectors", []],
	["multiple vectors", [queryVector(), queryVector()]],
	["a wrong-dimensional vector", [new Float32Array(1)]],
	["a zero vector", [new Float32Array(1_536)]],
] as const)("rejects %s before index search", async (_name, vectors) => {
	let indexSearches = 0;
	const { service, healthCalls } = serviceWith({
		embeddings: fakeEmbeddings(async () => [...vectors]),
		index: {
			async search() {
				indexSearches += 1;
				return [];
			},
		},
	});

	await expect(service.search("exact claim text", 100)).rejects.toBeInstanceOf(Error);

	expect(healthCalls.count).toBe(1);
	expect(indexSearches).toBe(0);
});

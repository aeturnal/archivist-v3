import type {
	CorpusHealthServiceLike,
	EmbeddingProvider,
	IndexFingerprint,
	VectorHit,
	VectorIndex,
} from "../domain/contracts.js";

const MAX_SEARCH_LIMIT = 0x7fff_ffff;

function assertSearchInput(text: unknown, limit: unknown): asserts text is string {
	if (
		typeof text !== "string" ||
		text.length === 0 ||
		typeof limit !== "number" ||
		!Number.isSafeInteger(limit) ||
		limit < 1 ||
		limit > MAX_SEARCH_LIMIT
	) {
		throw new Error("Dense retrieval requires non-empty text and a safe search limit.");
	}
}

function assertQueryVector(value: unknown, dimensions: number): Float32Array {
	const vector = Array.isArray(value) && value.length === 1 ? value[0] : undefined;
	if (
		!(vector instanceof Float32Array) ||
		vector.length !== dimensions ||
		!vector.every(Number.isFinite) ||
		!vector.some((component) => component !== 0)
	) {
		throw new Error("Dense retrieval requires exactly one valid query vector.");
	}
	return vector;
}

export class DenseRetrievalService {
	readonly provider: EmbeddingProvider["provider"];
	readonly model: string;
	readonly fingerprint: IndexFingerprint;

	constructor(private readonly dependencies: {
		readonly embeddings: EmbeddingProvider;
		readonly index: Pick<VectorIndex, "search">;
		readonly health: Pick<CorpusHealthServiceLike, "preflightSearch">;
		readonly fingerprint: IndexFingerprint;
	}) {
		this.provider = dependencies.embeddings.provider;
		this.model = dependencies.embeddings.model;
		this.fingerprint = dependencies.fingerprint;
	}

	async search(text: string, limit: number): Promise<readonly VectorHit[]> {
		assertSearchInput(text, limit);
		await this.dependencies.health.preflightSearch();
		const vector = assertQueryVector(
			await this.dependencies.embeddings.embed([text]),
			this.dependencies.embeddings.dimensions,
		);
		return this.dependencies.index.search(vector, limit);
	}
}

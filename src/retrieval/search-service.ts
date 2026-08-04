import {
	QUERY_LIMITS,
	type CorpusRegistry,
	type EmbeddingProvider,
	type EvidenceId,
	type IndexFingerprint,
	type QueryRunBudget,
	type QueryRunId,
	type StableError,
	type VectorHit,
	type VectorIndex,
	type VersionId,
} from "../domain/contracts.js";
import {
	Layer1QueryQualityPolicy,
	type RunEvidenceStore,
} from "../evidence/run-store.js";
import type { ProcessTraceStore } from "../trace/trace.js";

export interface SearchServiceDependencies {
	readonly registry: Pick<CorpusRegistry, "listActiveVersionIds">;
	readonly embeddings: EmbeddingProvider;
	readonly index: Pick<VectorIndex, "assertFingerprint" | "search">;
	readonly evidence: Pick<RunEvidenceStore, "begin" | "issue">;
	readonly traces: Pick<ProcessTraceStore, "start" | "append">;
	readonly fingerprint: IndexFingerprint;
}

export interface SearchResult {
	readonly evidenceId: EvidenceId;
	readonly text: string;
	readonly displayName: string;
	readonly heading: string;
}

export interface SearchSuccess {
	readonly kind: "success";
	readonly queryRunId: QueryRunId;
	readonly results: readonly SearchResult[];
}

export interface SearchFailure {
	readonly kind: "retrieval_error";
	readonly queryRunId: QueryRunId;
	readonly results: readonly [];
	readonly error: StableError;
}

export type SearchResponse = SearchSuccess | SearchFailure;

interface PreparedEvidence {
	readonly hit: VectorHit;
	readonly displayName: string;
}

const retrievalFailure: StableError = {
	code: "ARCHIVIST_RETRIEVAL_FAILED",
	message: "The corpus retrieval could not be completed.",
};

const deadlineFailure: StableError = {
	code: "ARCHIVIST_QUERY_DEADLINE_EXCEEDED",
	message: "The query deadline has been exceeded.",
};

function assertDeadline(budget: QueryRunBudget, nowMs: number): void {
	if (nowMs > budget.deadlineMs) throw deadlineFailure;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

function isSafeIntegerAtLeast(value: unknown, minimum: number): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
}

function assertQueryVector(value: unknown, dimensions: number): Float32Array {
	if (!Number.isSafeInteger(dimensions) || dimensions < 1 || !Array.isArray(value)) {
		throw retrievalFailure;
	}
	const vector = value.length === 1 ? value[0] : undefined;
	if (
		!(vector instanceof Float32Array) ||
		vector.length !== dimensions ||
		!vector.every(Number.isFinite) ||
		!vector.some((component) => component !== 0)
	) {
		throw retrievalFailure;
	}
	return vector;
}

function isVectorHit(value: unknown): value is VectorHit {
	if (!isRecord(value)) return false;
	const characterStart = value.characterStart;
	const characterEnd = value.characterEnd;
	const lineStart = value.lineStart;
	const lineEnd = value.lineEnd;
	return (
		isNonEmptyString(value.rowId) &&
		isNonEmptyString(value.documentId) &&
		isNonEmptyString(value.versionId) &&
		isNonEmptyString(value.chunkId) &&
		isNonEmptyString(value.text) &&
		Array.isArray(value.headingPath) &&
		value.headingPath.every((part) => typeof part === "string") &&
		isSafeIntegerAtLeast(characterStart, 0) &&
		isSafeIntegerAtLeast(characterEnd, characterStart) &&
		isSafeIntegerAtLeast(lineStart, 1) &&
		isSafeIntegerAtLeast(lineEnd, lineStart) &&
		isNonEmptyString(value.contentHash) &&
		value.chunkingVersion === "heading-v1" &&
		isNonEmptyString(value.indexFingerprint) &&
		typeof value.score === "number" &&
		Number.isFinite(value.score)
	);
}

function assertVectorHits(value: unknown): readonly VectorHit[] {
	if (!Array.isArray(value) || !value.every(isVectorHit)) {
		throw retrievalFailure;
	}
	return value;
}

function assertActiveVersionIds(value: unknown): readonly VersionId[] {
	if (!Array.isArray(value) || !value.every(isNonEmptyString)) {
		throw retrievalFailure;
	}
	return value;
}

function publicFailure(error: unknown): StableError {
	if (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		error.code === deadlineFailure.code
	) {
		return deadlineFailure;
	}
	return retrievalFailure;
}

function elapsedSince(startedAt: number): number {
	return Math.max(0, Date.now() - startedAt);
}

export class SearchService {
	readonly #policy = new Layer1QueryQualityPolicy();

	constructor(private readonly dependencies: SearchServiceDependencies) {}

	async search(question: string): Promise<SearchResponse> {
		const run = this.dependencies.evidence.begin(question, Date.now());
		const traceStartedAt = Date.now();
		this.dependencies.traces.start(run.queryRunId, question);
		let selected: readonly PreparedEvidence[] = [];

		try {
			const budget = this.#policy.permitSearch(run.budget, Date.now());
			const vectors: unknown = await this.dependencies.embeddings.embed([question]);
			const vector = assertQueryVector(
				vectors,
				this.dependencies.embeddings.dimensions,
			);
			assertDeadline(budget, Date.now());

			await this.dependencies.index.assertFingerprint(this.dependencies.fingerprint);
			assertDeadline(budget, Date.now());

			const searchResult: unknown = await this.dependencies.index.search(
				vector,
				QUERY_LIMITS.candidates,
			);
			const hits = assertVectorHits(searchResult);
			assertDeadline(budget, Date.now());

			const activeResult: unknown =
				await this.dependencies.registry.listActiveVersionIds();
			const activeVersionIds = assertActiveVersionIds(activeResult);
			assertDeadline(budget, Date.now());

			const active = new Set(activeVersionIds);
			selected = hits
				.slice(0, QUERY_LIMITS.candidates)
				.filter((hit) => active.has(hit.versionId))
				.slice(0, QUERY_LIMITS.evidenceReads)
				.map((hit) => ({
					hit,
					displayName: hit.headingPath[0] || "Corpus document",
				}));

			assertDeadline(budget, Date.now());
			this.dependencies.traces.append(run.queryRunId, {
				type: "search_completed",
				elapsedMs: elapsedSince(traceStartedAt),
				details: { evidenceCount: selected.length },
			});
		} catch (error) {
			const publicError = publicFailure(error);
			this.dependencies.traces.append(run.queryRunId, {
				type: "search_failed",
				elapsedMs: elapsedSince(traceStartedAt),
				code: publicError.code,
				details: {},
			});
			return {
				kind: "retrieval_error",
				queryRunId: run.queryRunId,
				results: [],
				error: publicError,
			};
		}

		const results = selected.map(({ hit, displayName }): SearchResult => {
			const issued = this.dependencies.evidence.issue(
				run.queryRunId,
				hit,
				displayName,
			);
			return {
				evidenceId: issued.evidenceId,
				text: issued.text,
				displayName: issued.displayName,
				heading: issued.headingPath.join(" > "),
			};
		});
		return { kind: "success", queryRunId: run.queryRunId, results };
	}
}

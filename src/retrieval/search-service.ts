import {
	QUERY_LIMITS,
	type CorpusRegistry,
	type DocumentSummary,
	type EmbeddingProvider,
	type EvidenceId,
	type IndexFingerprint,
	type QueryRunBudget,
	type QueryRunId,
	type StableError,
	type VectorHit,
	type VectorIndex,
} from "../domain/contracts.js";
import {
	Layer1QueryQualityPolicy,
	type RunEvidenceStore,
} from "../evidence/run-store.js";
import type { ProcessTraceStore } from "../trace/trace.js";

export interface SearchServiceDependencies {
	readonly registry: Pick<CorpusRegistry, "listActive">;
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
		(value.chunkingVersion === "heading-v1" ||
			value.chunkingVersion === "markdown-atomic-v2") &&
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

function isDocumentSummary(value: unknown): value is DocumentSummary {
	if (!isRecord(value)) return false;
	return (
		isNonEmptyString(value.documentId) &&
		isNonEmptyString(value.displayName) &&
		isNonEmptyString(value.normalizedName) &&
		isNonEmptyString(value.activeVersionId) &&
		(value.mediaType === "text/markdown" || value.mediaType === "text/plain") &&
		isSafeIntegerAtLeast(value.chunkCount, 0)
	);
}

function activeDisplayNames(value: unknown): ReadonlyMap<string, string> {
	if (!Array.isArray(value) || !value.every(isDocumentSummary)) {
		throw retrievalFailure;
	}
	const names = new Map<string, string>();
	for (const summary of value) {
		if (names.has(summary.activeVersionId)) throw retrievalFailure;
		names.set(summary.activeVersionId, summary.displayName);
	}
	return names;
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

			const activeResult: unknown = await this.dependencies.registry.listActive();
			const active = activeDisplayNames(activeResult);
			assertDeadline(budget, Date.now());

			selected = hits
				.slice(0, QUERY_LIMITS.candidates)
				.flatMap((hit) => {
					const displayName = active.get(hit.versionId);
					return displayName === undefined ? [] : [{ hit, displayName }];
				})
				.slice(0, QUERY_LIMITS.evidenceReads);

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

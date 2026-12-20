import { SearchRebuildGate } from "../app/search-rebuild-gate.js";
import {
	QUERY_LIMITS,
	DocumentSummarySchema,
	type CorpusHealthServiceLike,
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
import { Value } from "typebox/value";
import {
	Layer1QueryQualityPolicy,
	type RunEvidenceStore,
} from "../evidence/run-store.js";
import type { ProcessTraceStore } from "../trace/trace.js";

export interface SearchServiceDependencies {
	readonly registry: Pick<CorpusRegistry, "getActiveByVersionIds" | "expectedChunks">;
	readonly embeddings: EmbeddingProvider;
	readonly index: Pick<VectorIndex, "verify" | "search">;
	readonly health: Pick<CorpusHealthServiceLike, "preflightSearch">;
	readonly evidence: Pick<RunEvidenceStore, "begin" | "issue">;
	readonly traces: Pick<ProcessTraceStore, "start" | "append">;
	readonly fingerprint: IndexFingerprint;
	readonly rebuildGate?: SearchRebuildGate;
	readonly verifySource?: (documentId: string, versionId: string) => Promise<void>;
}

export interface SearchResult {
	readonly chunkId: string;
	readonly evidenceId: EvidenceId;
	readonly mnemonic: DocumentSummary["mnemonic"];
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
	readonly mnemonic: DocumentSummary["mnemonic"];
}

const retrievalFailure: StableError = {
	code: "ARCHIVIST_RETRIEVAL_FAILED",
	message: "The corpus retrieval could not be completed.",
};

const deadlineFailure: StableError = {
	code: "ARCHIVIST_QUERY_DEADLINE_EXCEEDED",
	message: "The query deadline has been exceeded.",
};

const publicHealthFailures: ReadonlyMap<string, StableError> = new Map([
	[
		"ARCHIVIST_REBUILD_REQUIRED",
		{
			code: "ARCHIVIST_REBUILD_REQUIRED",
			message: "The corpus must be rebuilt before importing documents.",
		},
	],
	[
		"ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN",
		{
			code: "ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN",
			message: "The corpus integrity could not be verified.",
		},
	],
	[
		"ARCHIVIST_REBUILD_IN_PROGRESS",
		{
			code: "ARCHIVIST_REBUILD_IN_PROGRESS",
			message: "A corpus rebuild is in progress.",
		},
	],
	[
		"ARCHIVIST_REBUILD_INTERRUPTED",
		{
			code: "ARCHIVIST_REBUILD_INTERRUPTED",
			message: "The corpus rebuild was interrupted.",
		},
	],
	[
		"ARCHIVIST_REBUILD_FAILED",
		{
			code: "ARCHIVIST_REBUILD_FAILED",
			message: "The corpus rebuild failed.",
		},
	],
]);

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
			value.chunkingVersion === "docling-hybrid-v1") &&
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
	return Value.Check(DocumentSummarySchema, value);
}

function activeDisplayNames(
	value: unknown,
	candidateIds: ReadonlySet<string>,
): ReadonlyMap<
	string,
	{ readonly documentId: string; readonly displayName: string; readonly mnemonic: DocumentSummary["mnemonic"] }
> {
	if (!Array.isArray(value) || !value.every(isDocumentSummary)) {
		throw retrievalFailure;
	}
	const names = new Map<
		string,
		{ readonly documentId: string; readonly displayName: string; readonly mnemonic: DocumentSummary["mnemonic"] }
	>();
	for (const summary of value) {
		if (!candidateIds.has(summary.activeVersionId) || names.has(summary.activeVersionId)) {
			throw retrievalFailure;
		}
		names.set(summary.activeVersionId, {
			documentId: summary.documentId,
			displayName: summary.displayName,
			mnemonic: summary.mnemonic,
		});
	}
	return names;
}

function isStableError(value: unknown): value is StableError {
	return (
		typeof value === "object" &&
		value !== null &&
		"code" in value &&
		typeof value.code === "string" &&
		"message" in value &&
		typeof value.message === "string"
	);
}

function publicFailure(error: unknown): StableError {
	if (isStableError(error) && error.code === deadlineFailure.code) return deadlineFailure;
	return isStableError(error)
		? publicHealthFailures.get(error.code) ?? retrievalFailure
		: retrievalFailure;
}

function elapsedSince(startedAt: number): number {
	return Math.max(0, Date.now() - startedAt);
}

export class SearchService {
	readonly #policy = new Layer1QueryQualityPolicy();
	private readonly rebuildGate: SearchRebuildGate;

	constructor(private readonly dependencies: SearchServiceDependencies) {
		this.rebuildGate = dependencies.rebuildGate ?? new SearchRebuildGate();
	}

	async search(question: string): Promise<SearchResponse> {
		const run = this.dependencies.evidence.begin(question, Date.now());
		const traceStartedAt = Date.now();
		this.dependencies.traces.start(run.queryRunId, question);
		const releaseSearch = await this.rebuildGate.enterSearch();
		try {
			const budget = this.#policy.permitSearch(run.budget, Date.now());
			await this.dependencies.health.preflightSearch();
			assertDeadline(budget, Date.now());
			const vector = assertQueryVector(
				await this.dependencies.embeddings.embed([question]),
				this.dependencies.embeddings.dimensions,
			);
			const hits = assertVectorHits(
				await this.dependencies.index.search(vector, QUERY_LIMITS.candidates),
			);
			const candidateIds = [
				...new Set(
					hits.slice(0, QUERY_LIMITS.candidates).map((hit) => hit.versionId),
				),
			];
			const active = activeDisplayNames(
				await this.dependencies.registry.getActiveByVersionIds(candidateIds),
				new Set(candidateIds),
			);
			for (const [versionId, document] of active) {
				await this.dependencies.verifySource?.(document.documentId, versionId);
				await this.dependencies.index.verify(
					versionId,
					await this.dependencies.registry.expectedChunks(versionId),
					this.dependencies.fingerprint,
				);
			}
			const selected: readonly PreparedEvidence[] = hits
				.slice(0, QUERY_LIMITS.candidates)
				.flatMap((hit) => {
					const activeDocument = active.get(hit.versionId);
					return activeDocument === undefined
						? []
						: [{ hit, ...activeDocument }];
				})
				.slice(0, QUERY_LIMITS.evidenceReads);
			assertDeadline(budget, Date.now());
			this.dependencies.traces.append(run.queryRunId, {
				type: "search_completed",
				elapsedMs: elapsedSince(traceStartedAt),
				details: { evidenceCount: selected.length },
			});
			const results = selected.map(({ hit, displayName, mnemonic }): SearchResult => {
				const issued = this.dependencies.evidence.issue(
					run.queryRunId,
					hit,
					displayName,
					mnemonic,
				);
				return {
					chunkId: hit.chunkId,
					evidenceId: issued.evidenceId,
					mnemonic: issued.mnemonic,
					text: issued.text,
					displayName: issued.displayName,
					heading: issued.headingPath.join(" > "),
				};
			});
			return { kind: "success", queryRunId: run.queryRunId, results };
		} catch (error) {
			const failure = publicFailure(error);
			this.dependencies.traces.append(run.queryRunId, {
				type: "search_failed",
				elapsedMs: elapsedSince(traceStartedAt),
				code: failure.code,
				details: {},
			});
			return {
				kind: "retrieval_error",
				queryRunId: run.queryRunId,
				results: [],
				error: failure,
			};
		} finally {
			releaseSearch();
		}
	}
}

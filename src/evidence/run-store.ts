import { randomUUID } from "node:crypto";
import {
	QUERY_LIMITS,
	type ChunkId,
	type DocumentId,
	type DocumentMnemonic,
	type EvidenceId,
	type EvidenceStrength,
	type QueryQualityPolicy,
	type QueryRunBudget,
	type QueryRunId,
	type RetrievalCandidate,
	type StableError,
	type VectorHit,
	type VersionId,
} from "../domain/contracts.js";

export interface StartedQueryRun {
	readonly queryRunId: QueryRunId;
	readonly budget: QueryRunBudget;
}

export interface IssuedEvidence {
	readonly evidenceId: EvidenceId;
	readonly mnemonic: DocumentMnemonic;
	readonly text: string;
	readonly displayName: string;
	readonly headingPath: readonly string[];
}

export interface TrustedIssuedEvidence {
	readonly evidenceId: EvidenceId;
	readonly mnemonic: DocumentMnemonic;
	readonly documentId: DocumentId;
	readonly versionId: VersionId;
	readonly chunkId: ChunkId;
	readonly text: string;
	readonly displayName: string;
	readonly headingPath: readonly string[];
	readonly characterStart: number;
	readonly characterEnd: number;
	readonly lineStart: number;
	readonly lineEnd: number;
}

interface RunState {
	budget: QueryRunBudget;
	readonly startedAtMs: number;
	readonly issued: Map<EvidenceId, TrustedIssuedEvidence>;
}

function stableError(code: string, message: string): StableError {
	return { code, message };
}

function invalidBudget(): StableError {
	return stableError(
		"ARCHIVIST_QUERY_BUDGET_INVALID",
		"Query budget inputs must be finite non-negative numbers.",
	);
}

function assertAmount(value: number): void {
	if (!Number.isFinite(value) || value < 0) throw invalidBudget();
}

function assertBudget(budget: QueryRunBudget): void {
	assertAmount(budget.searchCount);
	assertAmount(budget.evidenceReadCount);
	assertAmount(budget.exposedCharacters);
	assertAmount(budget.deadlineMs);
}

function copyBudget(budget: QueryRunBudget): QueryRunBudget {
	return { ...budget };
}

function copyIssued(issued: TrustedIssuedEvidence): TrustedIssuedEvidence {
	return { ...issued, headingPath: [...issued.headingPath] };
}

function candidateIdentity({ hit }: RetrievalCandidate): string {
	return JSON.stringify([
		hit.documentId,
		hit.versionId,
		hit.chunkId,
		hit.characterStart,
		hit.characterEnd,
		hit.lineStart,
		hit.lineEnd,
	]);
}

export class Layer1QueryQualityPolicy implements QueryQualityPolicy {
	begin(_question: string, nowMs: number): QueryRunBudget {
		assertAmount(nowMs);
		const budget = {
			searchCount: 0,
			evidenceReadCount: 0,
			exposedCharacters: 0,
			deadlineMs: nowMs + QUERY_LIMITS.deadlineMs,
		};
		assertBudget(budget);
		return budget;
	}

	permitSearch(budget: QueryRunBudget, nowMs: number): QueryRunBudget {
		assertBudget(budget);
		assertAmount(nowMs);
		if (nowMs > budget.deadlineMs) {
			throw stableError(
				"ARCHIVIST_QUERY_DEADLINE_EXCEEDED",
				"The query deadline has been exceeded.",
			);
		}
		if (budget.searchCount >= QUERY_LIMITS.searchCount) {
			throw stableError(
				"ARCHIVIST_SEARCH_LIMIT",
				"A query run permits only one search.",
			);
		}
		return { ...copyBudget(budget), searchCount: budget.searchCount + 1 };
	}

	permitEvidenceRead(
		budget: QueryRunBudget,
		characterCount: number,
		nowMs: number,
	): QueryRunBudget {
		assertBudget(budget);
		assertAmount(characterCount);
		assertAmount(nowMs);
		if (nowMs > budget.deadlineMs) {
			throw stableError(
				"ARCHIVIST_QUERY_DEADLINE_EXCEEDED",
				"The query deadline has been exceeded.",
			);
		}
		if (budget.evidenceReadCount >= QUERY_LIMITS.evidenceReads) {
			throw stableError(
				"ARCHIVIST_EVIDENCE_READ_LIMIT",
				`A query run permits at most ${QUERY_LIMITS.evidenceReads} evidence reads.`,
			);
		}
		const exposedCharacters = budget.exposedCharacters + characterCount;
		return {
			...copyBudget(budget),
			evidenceReadCount: budget.evidenceReadCount + 1,
			exposedCharacters: Number.isFinite(exposedCharacters)
				? exposedCharacters
				: Number.MAX_VALUE,
		};
	}

	classify(hits: readonly VectorHit[]): EvidenceStrength {
		return hits.length === 0 ? "absent" : "weak";
	}

	mergeCandidates(
		candidates: readonly RetrievalCandidate[],
	): readonly RetrievalCandidate[] {
		const seen = new Set<string>();
		const merged: RetrievalCandidate[] = [];
		for (const candidate of candidates) {
			const identity = candidateIdentity(candidate);
			if (seen.has(identity)) continue;
			seen.add(identity);
			merged.push(candidate);
			if (merged.length === QUERY_LIMITS.candidates) break;
		}
		return merged;
	}

	selectEvidence(
		candidates: readonly RetrievalCandidate[],
	): readonly RetrievalCandidate[] {
		return candidates.slice(0, QUERY_LIMITS.candidates);
	}
}

export class RunEvidenceStore {
	readonly #policy = new Layer1QueryQualityPolicy();
	readonly #runs = new Map<QueryRunId, RunState>();
	readonly #owners = new Map<EvidenceId, QueryRunId>();

	begin(question: string, nowMs: number): StartedQueryRun {
		const queryRunId = `run_${randomUUID()}` as QueryRunId;
		const budget = this.#policy.begin(question, nowMs);
		this.#runs.set(queryRunId, { budget, startedAtMs: nowMs, issued: new Map() });
		return { queryRunId, budget: copyBudget(budget) };
	}

	elapsedMs(queryRunId: QueryRunId, nowMs = Date.now()): number {
		const run = this.#runs.get(queryRunId);
		if (!run) {
			throw stableError("ARCHIVIST_QUERY_RUN_UNKNOWN", "The query run is not active.");
		}
		assertAmount(nowMs);
		return Math.max(0, nowMs - run.startedAtMs);
	}

	assertDeadline(queryRunId: QueryRunId, nowMs = Date.now()): void {
		const run = this.#runs.get(queryRunId);
		if (!run) {
			throw stableError("ARCHIVIST_QUERY_RUN_UNKNOWN", "The query run is not active.");
		}
		assertAmount(nowMs);
		if (nowMs > run.budget.deadlineMs) {
			throw stableError(
				"ARCHIVIST_QUERY_DEADLINE_EXCEEDED",
				"The query deadline has been exceeded.",
			);
		}
	}

	issue(
		queryRunId: QueryRunId,
		hit: VectorHit,
		displayName: string,
		mnemonic: DocumentMnemonic,
	): IssuedEvidence {
		const run = this.#runs.get(queryRunId);
		if (!run) {
			throw stableError("ARCHIVIST_QUERY_RUN_UNKNOWN", "The query run is not active.");
		}
		const evidenceId = `ev_${randomUUID()}` as EvidenceId;
		const issued: TrustedIssuedEvidence = {
			evidenceId,
			mnemonic,
			documentId: hit.documentId,
			versionId: hit.versionId,
			chunkId: hit.chunkId,
			text: hit.text,
			displayName,
			headingPath: [...hit.headingPath],
			characterStart: hit.characterStart,
			characterEnd: hit.characterEnd,
			lineStart: hit.lineStart,
			lineEnd: hit.lineEnd,
		};
		run.issued.set(evidenceId, issued);
		this.#owners.set(evidenceId, queryRunId);
		return {
			evidenceId,
			mnemonic,
			text: hit.text,
			displayName,
			headingPath: [...hit.headingPath],
		};
	}

	async read(
		queryRunId: QueryRunId,
		evidenceId: EvidenceId,
		nowMs = Date.now(),
	): Promise<TrustedIssuedEvidence> {
		const run = this.#runs.get(queryRunId);
		if (!run) {
			throw stableError("ARCHIVIST_QUERY_RUN_UNKNOWN", "The query run is not active.");
		}
		const owner = this.#owners.get(evidenceId);
		if (!owner) {
			throw stableError(
				"ARCHIVIST_EVIDENCE_UNKNOWN",
				"The evidence ID was not issued for this process.",
			);
		}
		if (owner !== queryRunId) {
			throw stableError(
				"ARCHIVIST_EVIDENCE_RUN_MISMATCH",
				"The evidence ID belongs to a different query run.",
			);
		}
		const issued = run.issued.get(evidenceId);
		if (!issued) {
			throw stableError(
				"ARCHIVIST_EVIDENCE_UNKNOWN",
				"The evidence ID was not issued for this process.",
			);
		}
		run.budget = this.#policy.permitEvidenceRead(
			run.budget,
			issued.text.length,
			nowMs,
		);
		return copyIssued(issued);
	}

	getIssued(
		queryRunId: QueryRunId,
		evidenceId: EvidenceId,
	): TrustedIssuedEvidence | undefined {
		if (this.#owners.get(evidenceId) !== queryRunId) return undefined;
		const issued = this.#runs.get(queryRunId)?.issued.get(evidenceId);
		return issued ? copyIssued(issued) : undefined;
	}

	getIssuedFromRuns(
		queryRunIds: ReadonlySet<QueryRunId>,
		evidenceId: EvidenceId,
	): { readonly queryRunId: QueryRunId; readonly evidence: TrustedIssuedEvidence } | undefined {
		const queryRunId = this.#owners.get(evidenceId);
		if (queryRunId === undefined || !queryRunIds.has(queryRunId)) return undefined;
		const evidence = this.#runs.get(queryRunId)?.issued.get(evidenceId);
		return evidence === undefined
			? undefined
			: { queryRunId, evidence: copyIssued(evidence) };
	}
}

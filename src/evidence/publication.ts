import {
	type AnswerStatus,
	type EvidenceId,
	type GroundedAnswer,
	type QueryRunId,
	type StableError,
	validateGroundedAnswer,
} from "../domain/contracts.js";
import type { SearchResponse } from "../retrieval/search-service.js";
import {
	validateCitations,
	type CitationEvidence,
	type ValidatedAnswer,
} from "./citations.js";
import type { RunEvidenceStore } from "./run-store.js";
import { renderAnswer } from "./render.js";

export interface AnswerPublicationServiceDependencies {
	readonly evidence: Pick<RunEvidenceStore, "assertDeadline" | "getIssuedFromRuns">;
	readonly now?: () => number;
}

export interface AnswerSubmission {
	readonly searches: readonly SearchResponse[];
	readonly answer: unknown;
}

export interface PublishedAnswer {
	readonly status: AnswerStatus;
	readonly rendered: string;
}

interface IssuedCitationEvidence {
	readonly evidence: ReadonlyMap<EvidenceId, CitationEvidence>;
	readonly owners: ReadonlySet<QueryRunId>;
}

function stableError(code: string, message: string): StableError {
	return { code, message };
}

const invalidEvidence = stableError(
	"ARCHIVIST_CITATION_EVIDENCE_INVALID",
	"The citation evidence was not issued by this successful search.",
);

function issuedEvidence(
	queryRunIds: ReadonlySet<QueryRunId>,
	answer: GroundedAnswer,
	evidenceStore: Pick<RunEvidenceStore, "getIssuedFromRuns">,
): IssuedCitationEvidence | undefined {
	const evidence = new Map<EvidenceId, CitationEvidence>();
	const owners = new Set<QueryRunId>();
	for (const citation of answer.sections.flatMap((section) =>
		section.claims.flatMap((claim) => claim.citations),
	)) {
		if (evidence.has(citation.evidenceId)) continue;
		const issued = evidenceStore.getIssuedFromRuns(queryRunIds, citation.evidenceId);
		if (issued === undefined) return undefined;
		owners.add(issued.queryRunId);
		evidence.set(citation.evidenceId, {
			mnemonic: issued.evidence.mnemonic,
			text: issued.evidence.text,
			displayName: issued.evidence.displayName,
			lineStart: issued.evidence.lineStart,
		});
	}
	return { evidence, owners };
}

function assertOwnerDeadlines(
	evidenceStore: Pick<RunEvidenceStore, "assertDeadline">,
	owners: ReadonlySet<QueryRunId>,
	nowMs: number,
): void {
	for (const queryRunId of owners) evidenceStore.assertDeadline(queryRunId, nowMs);
}

export class AnswerPublicationService {
	constructor(private readonly dependencies: AnswerPublicationServiceDependencies) {}

	private now(): number {
		return this.dependencies.now?.() ?? Date.now();
	}

	async submit(input: AnswerSubmission): Promise<PublishedAnswer> {
		const answer = validateGroundedAnswer(input.answer);
		if (!answer.ok) throw answer.error;

		const queryRunIds = new Set(
			input.searches.map((search) => search.queryRunId),
		);
		const issued = issuedEvidence(queryRunIds, answer.value, this.dependencies.evidence);
		if (issued === undefined) throw invalidEvidence;

		if (issued.owners.size > 0) {
			assertOwnerDeadlines(this.dependencies.evidence, issued.owners, this.now());
		}
		const validated = validateCitations(answer.value, {
			searches: input.searches,
			evidence: issued.evidence,
		});
		if (!validated.ok) throw validated.error;

		if (issued.owners.size > 0) {
			assertOwnerDeadlines(this.dependencies.evidence, issued.owners, this.now());
		}
		return published(validated.value);
	}
}

function published(validated: ValidatedAnswer): PublishedAnswer {
	return { status: validated.status, rendered: renderAnswer(validated) };
}

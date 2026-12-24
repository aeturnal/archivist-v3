import {
	type AnswerClaim,
	type AnswerSection,
	type Citation,
	type EvidenceId,
	type GroundedAnswer,
	type Result,
	type StableError,
	validateGroundedAnswer,
} from "../domain/contracts.js";
import type { SearchResponse } from "../retrieval/search-service.js";
import {
	resolveCitation,
	selectedQuoteMatch,
	type CitationEvidence,
	type ResolvedCitation,
} from "./render.js";

export type { CitationEvidence, ResolvedCitation } from "./render.js";

export interface CitationValidationRun {
	readonly searches: readonly SearchResponse[];
	readonly evidence: ReadonlyMap<EvidenceId, CitationEvidence>;
}

export interface ValidatedCitation extends Citation {
	readonly resolved: ResolvedCitation;
}

export interface ValidatedClaim extends Omit<AnswerClaim, "citations"> {
	readonly citations: readonly ValidatedCitation[];
}

export interface ValidatedSection extends Omit<AnswerSection, "claims"> {
	readonly claims: readonly ValidatedClaim[];
}

export interface ValidatedAnswer extends Omit<GroundedAnswer, "sections"> {
	readonly sections: readonly ValidatedSection[];
}

export class CitationProblems extends Error {
	constructor(readonly code: string, problems: readonly StableError[]) {
		super(["Fix all of these citation problems before resubmitting:", ...problems.map((problem) => problem.message)].join("\n"));
	}
}

function invalid(code: string, message: string): Result<never, StableError> {
	return { ok: false, error: { code, message } };
}

function hasEvidenceFromSuccessfulSearch(
	citation: Citation,
	run: CitationValidationRun,
): CitationEvidence | undefined {
	const evidence = run.evidence.get(citation.evidenceId);
	if (evidence === undefined) return undefined;
	const searched = run.searches
		.filter((search) => search.kind === "success")
		.flatMap((search) => search.results)
		.find((result) =>
			result.evidenceId === citation.evidenceId &&
			result.text === evidence.text &&
			result.displayName === evidence.displayName &&
			result.mnemonic === evidence.mnemonic
		);
	return searched === undefined ? undefined : evidence;
}

function validateSearchState(
	answer: GroundedAnswer,
	run: CitationValidationRun,
): Result<undefined, StableError> {
	const successes = run.searches.filter((search) => search.kind === "success");
	if (successes.length === 0) {
		if (answer.status === "retrieval_error") return { ok: true, value: undefined };
		return invalid(
			answer.status === "no_evidence"
				? "ARCHIVIST_CITATION_NO_EVIDENCE_SEARCH_REQUIRED"
				: "ARCHIVIST_CITATION_SEARCH_REQUIRED",
			"The answer status requires a successful search.",
		);
	}

	if (answer.status === "retrieval_error") {
		return invalid(
			"ARCHIVIST_CITATION_RETRIEVAL_ERROR_REQUIRED",
			"A retrieval-error answer requires a failed search.",
		);
	}
	if (
		answer.status === "no_evidence" &&
		successes.some((search) => search.results.length > 0)
	) {
		return invalid(
			"ARCHIVIST_CITATION_NO_EVIDENCE_EMPTY_REQUIRED",
			"A no-evidence answer requires an empty successful search.",
		);
	}
	return { ok: true, value: undefined };
}

export function validateCitations(
	input: unknown,
	run: CitationValidationRun,
): Result<ValidatedAnswer, StableError> {
	const answer = validateGroundedAnswer(input);
	if (!answer.ok) return answer;

	const searchState = validateSearchState(answer.value, run);
	if (!searchState.ok) return searchState;

	const problems: StableError[] = [];
	const sections: ValidatedSection[] = [];
	for (const [sectionIndex, section] of answer.value.sections.entries()) {
		const claims: ValidatedClaim[] = [];
		for (const [claimIndex, claim] of section.claims.entries()) {
			const citations: ValidatedCitation[] = [];
			for (const [citationIndex, citation] of claim.citations.entries()) {
				const location = `Section ${sectionIndex + 1}, claim ${claimIndex + 1}, citation ${citationIndex + 1}`;
				const evidence = hasEvidenceFromSuccessfulSearch(citation, run);
				if (evidence === undefined) {
					problems.push({
						code: "ARCHIVIST_CITATION_EVIDENCE_INVALID",
						message: `${location}: Use an evidence ID issued for the current request.`,
					});
					continue;
				}
				if (selectedQuoteMatch(citation, evidence) === undefined) {
					problems.push({
						code: "ARCHIVIST_CITATION_QUOTE_INVALID",
						message: `${location}: Use a quote that selects one exact occurrence in the cited evidence.`,
					});
					continue;
				}
				citations.push({
					evidenceId: citation.evidenceId,
					quote: citation.quote,
					...(citation.occurrence === undefined
						? {}
						: { occurrence: citation.occurrence }),
					resolved: resolveCitation(citation, evidence),
				});
			}
			claims.push({ text: claim.text, citations });
		}
		sections.push({ heading: section.heading, claims });
	}

	const firstProblem = problems[0];
	if (firstProblem !== undefined) return { ok: false, error: new CitationProblems(firstProblem.code, problems) };

	return {
		ok: true,
		value: {
			status: answer.value.status,
			limitations: [...answer.value.limitations],
			sections,
		},
	};
}

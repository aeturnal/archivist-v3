import type { SciFactReasoningPassage } from "./scifact-reasoning-evidence.js";
import type { SciFactJudgment, SciFactReasoningClaim } from "./scifact-reasoning-source.js";

export interface SciFactJudgmentCitation {
	readonly documentId: string;
	readonly chunkId: string;
	readonly quote: string;
}

export interface SciFactJudgmentSubmission {
	readonly judgment: SciFactJudgment;
	readonly citations: readonly SciFactJudgmentCitation[];
	readonly explanation: string;
}

export interface SciFactJudgmentScore {
	readonly decisionCorrect: boolean;
	readonly citationShapeValid: boolean;
	readonly citationsValid: boolean;
	readonly citesOfficialEvidence: boolean;
	readonly citesCompleteRationale: boolean;
	readonly jointCorrect: boolean;
}

function key(documentId: string, chunkId: string): string {
	return `${documentId}\0${chunkId}`;
}

function normalized(text: string): string {
	return text.normalize("NFKC").replace(/\s+/gu, " ").trim();
}

export function scoreSciFactJudgment(input: {
	readonly claim: SciFactReasoningClaim;
	readonly passages: readonly SciFactReasoningPassage[];
	readonly submission: SciFactJudgmentSubmission;
}): SciFactJudgmentScore {
	const { claim, passages, submission } = input;
	const passagesByCitation = new Map(passages.map((passage) => [
		key(passage.documentId, passage.bestChunkId), passage,
	]));
	const hasBoundedExplanation = submission.explanation.length >= 1 && submission.explanation.length <= 2_000;
	const hasBoundedCitations = submission.judgment === "NOT_ENOUGH_EVIDENCE"
		? submission.citations.length === 0
		: (submission.judgment === "SUPPORT" || submission.judgment === "CONTRADICT")
			&& submission.citations.length >= 1 && submission.citations.length <= 10;
	const citationShapeValid = hasBoundedExplanation && hasBoundedCitations && submission.citations.every((citation) =>
		citation.documentId.length > 0 && citation.chunkId.length > 0 && citation.quote.length > 0,
	);
	const validCitations = citationShapeValid ? submission.citations.filter((citation) => {
		const passage = passagesByCitation.get(key(citation.documentId, citation.chunkId));
		return passage !== undefined && passage.text.includes(citation.quote);
	}) : [];
	const citationsValid = citationShapeValid && validCitations.length === submission.citations.length;
	const officialEvidence = claim.evidence.filter((evidence) => evidence.label === submission.judgment);
	const citesOfficialEvidence = validCitations.some((citation) =>
		officialEvidence.some((evidence) => evidence.documentId === citation.documentId),
	);
	const citesCompleteRationale = officialEvidence.some((evidence) => {
		const quotes = validCitations
			.filter((citation) => citation.documentId === evidence.documentId)
			.map((citation) => normalized(citation.quote));
		return evidence.rationaleSets.some((rationaleSet) => rationaleSet.every((sentence) =>
			quotes.some((quote) => quote.includes(normalized(sentence))),
		));
	});
	const decisionCorrect = submission.judgment === claim.expectedJudgment;
	const jointCorrect = decisionCorrect && citationsValid && (
		submission.judgment === "NOT_ENOUGH_EVIDENCE" || citesCompleteRationale
	);

	return {
		decisionCorrect,
		citationShapeValid,
		citationsValid,
		citesOfficialEvidence,
		citesCompleteRationale,
		jointCorrect,
	};
}

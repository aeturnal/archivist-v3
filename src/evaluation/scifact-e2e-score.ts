import type { GroundedAnswer } from "../domain/contracts.js";
import { selectedQuoteMatch } from "../evidence/render.js";
import type { SciFactE2ESelectionGroup } from "./scifact-e2e-manifest.js";
import { scoreSearchDiagnostics, type SciFactE2ETrace } from "./scifact-e2e-trace.js";
import type { SciFactJudgment } from "./scifact-reasoning-source.js";

export type SciFactE2EStance = SciFactJudgment | "UNSCORABLE";

type VerificationQuestion = {
	readonly id: string;
	readonly kind: "verification";
	readonly selectionGroup: Extract<SciFactE2ESelectionGroup, "random" | "difficult">;
	readonly expectedJudgment: SciFactJudgment;
	readonly expectedDocumentIds: readonly string[];
	readonly expectedRationales?: readonly {
		readonly documentId: string;
		readonly rationaleSets: readonly (readonly string[])[];
	}[];
};

export interface SciFactE2EIssuedEvidence {
	readonly evidenceId: string;
	readonly documentId: string;
	readonly text: string;
}

export interface SciFactE2EScoreInput {
	readonly question: VerificationQuestion;
	readonly trace: SciFactE2ETrace;
	readonly answer?: GroundedAnswer;
	readonly issuedEvidence: readonly SciFactE2EIssuedEvidence[];
	readonly latencyMs: number;
	readonly usage?: { readonly inputTokens: number; readonly outputTokens: number };
	readonly cost?: number;
}

export interface SciFactE2EScore {
	readonly questionId: string;
	readonly selectionGroup: VerificationQuestion["selectionGroup"];
	readonly expectedJudgment: SciFactJudgment;
	readonly automaticStance: SciFactE2EStance;
	readonly stanceCorrect: boolean;
	readonly citationValid: boolean | null;
	readonly expectedDocumentRetrieved: boolean;
	readonly expectedRationaleAvailable: boolean;
	readonly correctStanceWithValidCitation: boolean | null;
	readonly searchCount: number;
	readonly documentOverlapBySearch: readonly number[];
	readonly chunkOverlapBySearch: readonly number[];
	readonly expectedDocumentRetrievedBySearch: readonly boolean[];
	readonly firstExpectedDocumentSearchIndex?: number;
	readonly evidenceReadAttempted: boolean;
	readonly evidenceReadSucceeded: boolean;
	readonly publicationSucceeded: boolean;
	readonly latencyMs: number;
	readonly usage: { readonly inputTokens: number; readonly outputTokens: number };
	readonly cost: number;
	readonly manualReview?: "";
}

export interface SciFactE2EMetricsSummary {
	readonly count: number;
	readonly scorableCount: number;
	readonly unscorableCount: number;
	readonly agreementRate: number | null;
	readonly confusionMatrix: Record<SciFactJudgment, Record<SciFactJudgment, number>>;
	readonly citationValidityRate: number | null;
	readonly expectedDocumentRetrievalRate: number | null;
	readonly rationaleAvailabilityRate: number | null;
	readonly correctStanceWithValidCitationRate: number | null;
	readonly searchCountDistribution: Record<number, number>;
	readonly meanDocumentOverlap: number | null;
	readonly meanChunkOverlap: number | null;
	readonly expectedDocumentRetrievalBySearchNumber: Record<1 | 2 | 3, number | null>;
	readonly laterSearchLiftRate: number | null;
	readonly evidenceReadAttemptRate: number | null;
	readonly evidenceReadSuccessRate: number | null;
	readonly publicationSuccessRate: number | null;
	readonly totalLatencyMs: number;
	readonly totalUsage: { readonly inputTokens: number; readonly outputTokens: number };
	readonly totalCost: number;
}

export interface SciFactE2EMetrics extends SciFactE2EMetricsSummary {
	readonly bySelectionGroup: Record<VerificationQuestion["selectionGroup"], SciFactE2EMetricsSummary>;
	readonly byExpectedJudgment: Record<SciFactJudgment, SciFactE2EMetricsSummary>;
}

const supportCues = [
	"yes, the evidence supports the quoted statement.",
	"the evidence supports the quoted statement.",
	"the evidence does not contradict the quoted statement.",
];
const contradictCues = [
	"no, the evidence contradicts the quoted statement.",
	"the evidence contradicts the quoted statement.",
	"the evidence does not support the quoted statement.",
	"the opposite is true.",
];
const judgments: readonly SciFactJudgment[] = ["SUPPORT", "CONTRADICT", "NOT_ENOUGH_EVIDENCE"];

function normalized(text: string): string {
	return text.normalize("NFKC").replace(/\s+/gu, " ").trim().toLocaleLowerCase("en-US");
}

function beginsWithCue(text: string, cues: readonly string[]): boolean {
	return cues.some((cue) => text.startsWith(cue));
}

function hasCue(text: string, cues: readonly string[]): boolean {
	return cues.some((cue) => text.includes(cue));
}

export function deriveSciFactE2EStance(answer: GroundedAnswer): SciFactE2EStance {
	if (answer.status === "no_evidence" || answer.status === "retrieval_error") return "NOT_ENOUGH_EVIDENCE";
	if (answer.status === "partial" || answer.status === "weak_evidence") return "UNSCORABLE";
	const claims = answer.sections.flatMap((section) => section.claims);
	if (claims.length !== 1 || answer.limitations.length > 0) return "UNSCORABLE";
	const claim = normalized(claims[0]!.text);
	const supports = beginsWithCue(claim, supportCues);
	const contradicts = beginsWithCue(claim, contradictCues);
	if ((supports && hasCue(claim, contradictCues)) || (contradicts && hasCue(claim, supportCues))) return "UNSCORABLE";
	if (supports) return "SUPPORT";
	if (contradicts) return "CONTRADICT";
	return "UNSCORABLE";
}

function rate(numerator: number, denominator: number): number | null {
	return denominator === 0 ? null : numerator / denominator;
}

function emptyConfusionMatrix(): Record<SciFactJudgment, Record<SciFactJudgment, number>> {
	return Object.fromEntries(judgments.map((expected) => [
		expected,
		Object.fromEntries(judgments.map((actual) => [actual, 0])),
	])) as Record<SciFactJudgment, Record<SciFactJudgment, number>>;
}

export function citationValid(answer: GroundedAnswer | undefined, issued: readonly SciFactE2EIssuedEvidence[]): boolean | null {
	if (answer === undefined) return false;
	if (answer.status === "no_evidence" || answer.status === "retrieval_error") return null;
	return answer.sections.flatMap((section) => section.claims.flatMap((claim) => claim.citations)).every((citation) => {
		const evidence = issued.find((item) => item.evidenceId === citation.evidenceId);
		return evidence !== undefined && selectedQuoteMatch(citation, { mnemonic: "issued", text: evidence.text, displayName: evidence.documentId, lineStart: 1 }) !== undefined;
	});
}

function rationaleAvailable(
	rationales: VerificationQuestion["expectedRationales"],
	issued: readonly SciFactE2EIssuedEvidence[],
): boolean {
	if (rationales === undefined || rationales.length === 0) return false;
	return rationales.some((evidence) => evidence.rationaleSets.some((set) => set.every((sentence) =>
		issued.some((citation) => citation.documentId === evidence.documentId && normalized(citation.text).includes(normalized(sentence))),
	)));
}

export function scoreSciFactE2EQuestion(input: SciFactE2EScoreInput): SciFactE2EScore {
	const { question, trace } = input;
	const diagnostics = scoreSearchDiagnostics(trace, question.expectedDocumentIds);
	const answer = input.answer;
	const automaticStance = answer === undefined ? "UNSCORABLE" : deriveSciFactE2EStance(answer);
	const stanceCorrect = automaticStance === question.expectedJudgment;
	const validCitation = citationValid(answer, input.issuedEvidence);
	const expectedDocumentRetrieved = diagnostics.firstExpectedDocument !== undefined;
	return {
		questionId: question.id,
		selectionGroup: question.selectionGroup,
		expectedJudgment: question.expectedJudgment,
		automaticStance,
		stanceCorrect,
		citationValid: validCitation,
		expectedDocumentRetrieved,
		expectedRationaleAvailable: rationaleAvailable(question.expectedRationales, input.issuedEvidence),
		correctStanceWithValidCitation: validCitation === null ? null : stanceCorrect && validCitation,
		searchCount: trace.searches.length,
		documentOverlapBySearch: diagnostics.documentOverlapBySearch,
		chunkOverlapBySearch: diagnostics.chunkOverlapBySearch,
		expectedDocumentRetrievedBySearch: trace.searches.map((search) => search.resultIds.some((result) => question.expectedDocumentIds.includes(result.documentId))),
		...(diagnostics.firstExpectedDocument === undefined ? {} : { firstExpectedDocumentSearchIndex: diagnostics.firstExpectedDocument.searchIndex }),
		evidenceReadAttempted: trace.evidenceReads.attempts.length > 0,
		evidenceReadSucceeded: trace.evidenceReads.successes.length > 0,
		publicationSucceeded: answer !== undefined,
		latencyMs: input.latencyMs,
		usage: input.usage ?? { inputTokens: 0, outputTokens: 0 },
		cost: input.cost ?? 0,
	};
}

function summarize(rows: readonly SciFactE2EScore[]): SciFactE2EMetricsSummary {
	const confusionMatrix = emptyConfusionMatrix();
	let scorableCount = 0;
	let correctCount = 0;
	let citationApplicable = 0;
	let citationsValid = 0;
	let correctWithCitationApplicable = 0;
	let documentsRetrieved = 0;
	let rationalesAvailable = 0;
	let correctWithCitation = 0;
	let laterSearchLift = 0;
	let evidenceReadAttempted = 0;
	let evidenceReadSucceeded = 0;
	let publicationSucceeded = 0;
	let totalLatencyMs = 0;
	let inputTokens = 0;
	let outputTokens = 0;
	let totalCost = 0;
	const searchCountDistribution: Record<number, number> = {};
	const documentOverlap: number[] = [];
	const chunkOverlap: number[] = [];

	for (const row of rows) {
		if (row.automaticStance !== "UNSCORABLE") {
			scorableCount++;
			confusionMatrix[row.expectedJudgment][row.automaticStance]++;
			if (row.stanceCorrect) correctCount++;
		}
		if (row.citationValid !== null) {
			citationApplicable++;
			if (row.citationValid) citationsValid++;
		}
		if (row.expectedDocumentRetrieved) documentsRetrieved++;
		if (row.expectedRationaleAvailable) rationalesAvailable++;
		if (row.correctStanceWithValidCitation !== null) {
			correctWithCitationApplicable++;
			if (row.correctStanceWithValidCitation) correctWithCitation++;
		}
		if (row.firstExpectedDocumentSearchIndex !== undefined && row.firstExpectedDocumentSearchIndex > 0) laterSearchLift++;
		if (row.evidenceReadAttempted) evidenceReadAttempted++;
		if (row.evidenceReadSucceeded) evidenceReadSucceeded++;
		if (row.publicationSucceeded) publicationSucceeded++;
		searchCountDistribution[row.searchCount] = (searchCountDistribution[row.searchCount] ?? 0) + 1;
		documentOverlap.push(...row.documentOverlapBySearch);
		chunkOverlap.push(...row.chunkOverlapBySearch);
		totalLatencyMs += row.latencyMs;
		inputTokens += row.usage.inputTokens;
		outputTokens += row.usage.outputTokens;
		totalCost += row.cost;
	}

	return {
		count: rows.length,
		scorableCount,
		unscorableCount: rows.length - scorableCount,
		agreementRate: rate(correctCount, scorableCount),
		confusionMatrix,
		citationValidityRate: rate(citationsValid, citationApplicable),
		expectedDocumentRetrievalRate: rate(documentsRetrieved, rows.length),
		rationaleAvailabilityRate: rate(rationalesAvailable, rows.length),
		correctStanceWithValidCitationRate: rate(correctWithCitation, correctWithCitationApplicable),
		searchCountDistribution,
		meanDocumentOverlap: rate(documentOverlap.reduce((total, value) => total + value, 0), documentOverlap.length),
		meanChunkOverlap: rate(chunkOverlap.reduce((total, value) => total + value, 0), chunkOverlap.length),
		expectedDocumentRetrievalBySearchNumber: Object.fromEntries([0, 1, 2].map((index) => [index + 1, rate(rows.filter((row) => row.expectedDocumentRetrievedBySearch[index] === true).length, rows.length)])) as Record<1 | 2 | 3, number | null>,
		laterSearchLiftRate: rate(laterSearchLift, rows.length),
		evidenceReadAttemptRate: rate(evidenceReadAttempted, rows.length),
		evidenceReadSuccessRate: rate(evidenceReadSucceeded, rows.length),
		publicationSuccessRate: rate(publicationSucceeded, rows.length),
		totalLatencyMs,
		totalUsage: { inputTokens, outputTokens },
		totalCost,
	};
}

export function summarizeSciFactE2E(rows: readonly SciFactE2EScore[]): SciFactE2EMetrics {
	return {
		...summarize(rows),
		bySelectionGroup: {
			random: summarize(rows.filter((row) => row.selectionGroup === "random")),
			difficult: summarize(rows.filter((row) => row.selectionGroup === "difficult")),
		},
		byExpectedJudgment: {
			SUPPORT: summarize(rows.filter((row) => row.expectedJudgment === "SUPPORT")),
			CONTRADICT: summarize(rows.filter((row) => row.expectedJudgment === "CONTRADICT")),
			NOT_ENOUGH_EVIDENCE: summarize(rows.filter((row) => row.expectedJudgment === "NOT_ENOUGH_EVIDENCE")),
		},
	};
}

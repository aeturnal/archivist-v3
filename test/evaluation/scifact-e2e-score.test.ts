import { expect, it } from "vitest";
import type { GroundedAnswer } from "../../src/domain/contracts.js";
import {
	deriveSciFactE2EStance,
	scoreSciFactE2EQuestion,
	summarizeSciFactE2E,
} from "../../src/evaluation/scifact-e2e-score.js";

function answer(
	status: GroundedAnswer["status"],
	claims: readonly string[] = [],
	limitations: readonly string[] = [],
): GroundedAnswer {
	return {
		status,
		sections: claims.length === 0 ? [] : [{
			heading: "Answer",
			claims: claims.map((text, index) => ({
				text,
				citations: [{ evidenceId: `ev-${index}`, quote: `Quote ${index}.` }],
			})),
		}],
		limitations,
	};
}

it.each([
	[answer("no_evidence"), "NOT_ENOUGH_EVIDENCE"],
	[answer("retrieval_error"), "NOT_ENOUGH_EVIDENCE"],
	[answer("grounded", ["Yes, the evidence supports the quoted statement. The result was replicated."]), "SUPPORT"],
	[answer("grounded", ["The evidence does not contradict the quoted statement."]), "SUPPORT"],
	[answer("grounded", ["Yes, the evidence supports the quoted statement. No, the evidence contradicts the quoted statement."]), "UNSCORABLE"],
	[answer("grounded", ["No, the evidence contradicts the quoted statement. Yes, the evidence supports the quoted statement."]), "UNSCORABLE"],
	[answer("grounded", ["No, the evidence contradicts the quoted statement. The effect is absent."]), "CONTRADICT"],
	[answer("grounded", ["The evidence does not support the quoted statement."]), "CONTRADICT"],
	[answer("grounded", ["The opposite is true. The observed result reverses the statement."]), "CONTRADICT"],
	[answer("partial", ["Yes, the evidence supports the quoted statement."]), "UNSCORABLE"],
	[answer("weak_evidence", ["No, the evidence contradicts the quoted statement."]), "UNSCORABLE"],
	[answer("grounded", ["Yes, the evidence supports the quoted statement."], ["However, the evidence is insufficient for causation."]), "UNSCORABLE"],
	[answer("grounded", ["Yes, the evidence supports the quoted statement.", "No, the evidence contradicts the quoted statement."]), "UNSCORABLE"],
	[answer("grounded", ["The evidence finds an association, but cannot establish causation."]), "UNSCORABLE"],
	[answer("grounded", ["The findings are encouraging."]), "UNSCORABLE"],
] as const)("derives %s only from an exact, unambiguous structured cue", (input, want) => {
	expect(deriveSciFactE2EStance(input)).toBe(want);
});

function row(input: {
	readonly id: string;
	readonly group: "random" | "difficult";
	readonly expected: "SUPPORT" | "CONTRADICT" | "NOT_ENOUGH_EVIDENCE";
	readonly actual?: "SUPPORT" | "CONTRADICT" | "NOT_ENOUGH_EVIDENCE" | "UNSCORABLE";
	readonly retrieved?: boolean;
	readonly validCitation?: boolean;
	readonly searches?: number;
	readonly later?: boolean;
	readonly publication?: boolean;
	readonly accepted?: boolean;
	readonly latencyMs?: number;
	readonly inputTokens?: number;
	readonly outputTokens?: number;
	readonly cost?: number;
}) {
	const expectedDocumentIds = ["doc-1"];
	const searches = Array.from({ length: input.searches ?? 1 }, (_, index) => ({
		query: `query-${index}`,
		queryRunId: `run-${index}`,
		resultIds: input.retrieved && (index === (input.later ? 1 : 0))
			? [{ documentId: "doc-1", chunkId: "chunk-0", evidenceId: "ev-0", mnemonic: "blue-sky-arch-0001" }]
			: [{ documentId: "other", chunkId: "other-chunk", evidenceId: "other", mnemonic: "red-river-elm-0002" }],
		latencyMs: 5,
		outcome: "success" as const,
	}));
	const noEvidence = input.actual === "NOT_ENOUGH_EVIDENCE";
	const publication = input.publication === false ? undefined : {
		status: noEvidence ? "no_evidence" as const : "grounded" as const,
		answer: noEvidence
			? answer("no_evidence")
			: answer("grounded", [input.actual === "CONTRADICT"
				? "No, the evidence contradicts the quoted statement."
				: input.actual === "UNSCORABLE"
					? "The findings are encouraging."
					: "Yes, the evidence supports the quoted statement."], []),
	};
	const submission = publication === undefined
		? { started: false, ended: false as const }
		: { started: true, ended: true as const, outcome: "validated_final" as const, status: publication.status, statusMatched: true };
	return scoreSciFactE2EQuestion({
		question: {
			id: input.id,
			kind: "verification",
			selectionGroup: input.group,
			expectedJudgment: input.expected,
			expectedDocumentIds,
			expectedRationales: [{ documentId: "doc-1", rationaleSets: [["Quote 0."]] }],
		},
		trace: { searches, evidenceReads: { attempts: [], successes: [] }, submission, ...(publication === undefined ? {} : { publication }), malformedEvents: [] },
		...(input.accepted === false || publication === undefined ? {} : { answer: publication.answer }),
		issuedEvidence: publication === undefined || noEvidence ? []
			: input.validCitation === false ? [{ evidenceId: "ev-0", documentId: "doc-1", text: "Different quote." }]
				: [{ evidenceId: "ev-0", documentId: "doc-1", text: "Quote 0." }],
		latencyMs: input.latencyMs ?? 10,
		usage: { inputTokens: input.inputTokens ?? 1, outputTokens: input.outputTokens ?? 2 },
		cost: input.cost ?? 0.5,
	});
}

it("scores public citations, retrieval, rationale availability, and automatic stance without changing an unscorable answer", () => {
	const scored = row({ id: "1", group: "random", expected: "SUPPORT", actual: "SUPPORT", retrieved: true });
	expect(scored).toMatchObject({
		automaticStance: "SUPPORT",
		stanceCorrect: true,
		citationValid: true,
		expectedDocumentRetrieved: true,
		expectedRationaleAvailable: true,
		correctStanceWithValidCitation: true,
		searchCount: 1,
	});
	expect(scored.manualReview).toBeUndefined();

	const unscorable = scoreSciFactE2EQuestion({
		question: { id: "2", kind: "verification", selectionGroup: "random", expectedJudgment: "SUPPORT", expectedDocumentIds: [] },
		trace: { searches: [], evidenceReads: { attempts: [], successes: [] }, submission: { started: true, ended: true, outcome: "validated_final", status: "grounded", statusMatched: true }, publication: { status: "grounded", answer: answer("grounded", ["The findings are encouraging."]) }, malformedEvents: [] },
		issuedEvidence: [], latencyMs: 0,
	});
	expect(unscorable).toMatchObject({ automaticStance: "UNSCORABLE", stanceCorrect: false, citationValid: false, correctStanceWithValidCitation: false });

	const unpublished = row({ id: "3", group: "random", expected: "SUPPORT", actual: "SUPPORT", retrieved: true, accepted: false });
	expect(unpublished).toMatchObject({ automaticStance: "UNSCORABLE", stanceCorrect: false, citationValid: false, correctStanceWithValidCitation: false, publicationSucceeded: false });
	const noEvidence = row({ id: "4", group: "random", expected: "NOT_ENOUGH_EVIDENCE", actual: "NOT_ENOUGH_EVIDENCE" });
	expect(noEvidence).toMatchObject({ automaticStance: "NOT_ENOUGH_EVIDENCE", citationValid: null, correctStanceWithValidCitation: null });
	expect(summarizeSciFactE2E([noEvidence])).toMatchObject({ citationValidityRate: null, correctStanceWithValidCitationRate: null });
});

it("uses issued evidence rather than answer citations for rationale availability and quote validation", () => {
	const question = { id: "1", kind: "verification" as const, selectionGroup: "random" as const, expectedJudgment: "SUPPORT" as const, expectedDocumentIds: ["1"], expectedRationales: [{ documentId: "1", rationaleSets: [["Official rationale."]] }] };
	const published = answer("grounded", ["Yes, the evidence supports the quoted statement."]);
	const trace = { searches: [], evidenceReads: { attempts: [], successes: [] }, submission: { started: true, ended: true, outcome: "validated_final" as const, status: "grounded" as const, statusMatched: true } as const, publication: { status: "grounded" as const, answer: published }, malformedEvents: [] };
	expect(scoreSciFactE2EQuestion({ question, trace, answer: published, issuedEvidence: [{ evidenceId: "ev-0", documentId: "1", text: "Official rationale." }], latencyMs: 0 })).toMatchObject({ expectedRationaleAvailable: true, citationValid: false });
	expect(scoreSciFactE2EQuestion({ question, trace, answer: published, issuedEvidence: [{ evidenceId: "ev-0", documentId: "1", text: "Quote 0." }], latencyMs: 0 })).toMatchObject({ expectedRationaleAvailable: false, citationValid: true });
});

it("summarizes exact denominators, breakdowns, confusion, diagnostics, and null empty rates", () => {
	const rows = [
		...Array.from({ length: 7 }, (_, index) => row({ id: `s${index}`, group: index < 4 ? "random" : "difficult", expected: "SUPPORT", actual: index === 0 ? "CONTRADICT" : "SUPPORT", retrieved: true, validCitation: index !== 2, searches: index === 3 ? 2 : 1, later: index === 3, latencyMs: 10, inputTokens: 2, outputTokens: 3, cost: 1 })),
		...Array.from({ length: 7 }, (_, index) => row({ id: `c${index}`, group: index < 3 ? "random" : "difficult", expected: "CONTRADICT", actual: "CONTRADICT", retrieved: index !== 1, searches: 0, publication: index !== 2, latencyMs: 20, inputTokens: 4, outputTokens: 5, cost: 2 })),
		...Array.from({ length: 6 }, (_, index) => row({ id: `n${index}`, group: index < 3 ? "random" : "difficult", expected: "NOT_ENOUGH_EVIDENCE", actual: "NOT_ENOUGH_EVIDENCE", retrieved: false, searches: 3, latencyMs: 30, inputTokens: 6, outputTokens: 7, cost: 3 })),
	];
	const metrics = summarizeSciFactE2E(rows);

	expect(metrics).toMatchObject({
		count: 20, scorableCount: 19, unscorableCount: 1, agreementRate: 18 / 19,
		byExpectedJudgment: { SUPPORT: { count: 7 }, CONTRADICT: { count: 7 }, NOT_ENOUGH_EVIDENCE: { count: 6 } },
		bySelectionGroup: { random: { count: 10 }, difficult: { count: 10 } },
		confusionMatrix: { SUPPORT: { SUPPORT: 6, CONTRADICT: 1, NOT_ENOUGH_EVIDENCE: 0 }, CONTRADICT: { SUPPORT: 0, CONTRADICT: 6, NOT_ENOUGH_EVIDENCE: 0 }, NOT_ENOUGH_EVIDENCE: { SUPPORT: 0, CONTRADICT: 0, NOT_ENOUGH_EVIDENCE: 6 } },
		citationValidityRate: 12 / 14, expectedDocumentRetrievalRate: 7 / 20, rationaleAvailabilityRate: 12 / 20,
		correctStanceWithValidCitationRate: 11 / 14, searchCountDistribution: { 0: 7, 1: 6, 2: 1, 3: 6 },
		meanDocumentOverlap: 6 / 13, meanChunkOverlap: 6 / 13, expectedDocumentRetrievalBySearchNumber: { 1: 6 / 20, 2: 1 / 20, 3: 0 },
		laterSearchLiftRate: 1 / 20, publicationSuccessRate: 19 / 20,
		totalLatencyMs: 390, totalUsage: { inputTokens: 78, outputTokens: 98 }, totalCost: 39,
	});

	expect(summarizeSciFactE2E([])).toMatchObject({
		count: 0, scorableCount: 0, unscorableCount: 0, agreementRate: null,
		citationValidityRate: null, expectedDocumentRetrievalRate: null, rationaleAvailabilityRate: null,
		correctStanceWithValidCitationRate: null, laterSearchLiftRate: null, publicationSuccessRate: null,
		meanDocumentOverlap: null, meanChunkOverlap: null, expectedDocumentRetrievalBySearchNumber: { 1: null, 2: null, 3: null }, totalLatencyMs: 0, totalUsage: { inputTokens: 0, outputTokens: 0 }, totalCost: 0,
	});
});

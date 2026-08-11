import { expect, it } from "vitest";
import { scoreSciFactJudgment } from "../../src/evaluation/scifact-reasoning-score.js";
import type { SciFactReasoningPassage } from "../../src/evaluation/scifact-reasoning-evidence.js";
import type { SciFactReasoningClaim, SciFactJudgment } from "../../src/evaluation/scifact-reasoning-source.js";

function claim(
	expectedJudgment: SciFactJudgment,
	evidence: SciFactReasoningClaim["evidence"] = [],
): SciFactReasoningClaim {
	return { claimId: "1", text: "A claim.", expectedJudgment, evidence };
}

function passage(documentId: string, chunkId: string, text: string): SciFactReasoningPassage {
	return { documentId, bestChunkId: chunkId, text, headingPath: [], rank: 1, score: 1 };
}

const supportClaim = claim("SUPPORT", [{
	documentId: "10",
	label: "SUPPORT",
	rationaleSets: [["First supporting sentence."]],
}]);

const supportPassages = [
	passage("10", "official", "First supporting sentence. Extra context."),
	passage("20", "distractor", "Distracting text."),
];

it.each([
	{
		name: "scores an exact SUPPORT quote covering a complete rationale",
		claim: supportClaim,
		passages: supportPassages,
		submission: {
			judgment: "SUPPORT",
			citations: [{ documentId: "10", chunkId: "official", quote: "First supporting sentence." }],
			explanation: "The passage supports it.",
		},
		want: {
			decisionCorrect: true, citationShapeValid: true, citationsValid: true,
			citesOfficialEvidence: true, citesCompleteRationale: true, jointCorrect: true,
		},
	},
	{
		name: "scores CONTRADICT quotes that collectively cover one two-sentence rationale",
		claim: claim("CONTRADICT", [{
			documentId: "11", label: "CONTRADICT",
			rationaleSets: [["First contradicting sentence.", "Second contradicting sentence."]],
		}]),
		passages: [passage("11", "official", "First contradicting sentence. Second contradicting sentence.")],
		submission: {
			judgment: "CONTRADICT",
			citations: [
				{ documentId: "11", chunkId: "official", quote: "First contradicting sentence." },
				{ documentId: "11", chunkId: "official", quote: "Second contradicting sentence." },
			],
			explanation: "The evidence contradicts it.",
		},
		want: {
			decisionCorrect: true, citationShapeValid: true, citationsValid: true,
			citesOfficialEvidence: true, citesCompleteRationale: true, jointCorrect: true,
		},
	},
	{
		name: "credits official evidence and rationale despite an incorrect judgment",
		claim: supportClaim,
		passages: supportPassages,
		submission: {
			judgment: "CONTRADICT",
			citations: [{ documentId: "10", chunkId: "official", quote: "First supporting sentence." }],
			explanation: "The cited evidence is misclassified.",
		},
		want: {
			decisionCorrect: false, citationShapeValid: true, citationsValid: true,
			citesOfficialEvidence: true, citesCompleteRationale: true, jointCorrect: false,
		},
	},
	{
		name: "does not count a distractor as official evidence",
		claim: supportClaim,
		passages: supportPassages,
		submission: {
			judgment: "SUPPORT",
			citations: [{ documentId: "20", chunkId: "distractor", quote: "Distracting text." }],
			explanation: "A distractor was cited.",
		},
		want: {
			decisionCorrect: true, citationShapeValid: true, citationsValid: true,
			citesOfficialEvidence: false, citesCompleteRationale: false, jointCorrect: false,
		},
	},
	{
		name: "rejects a wrong chunk ID or a non-literal quote",
		claim: supportClaim,
		passages: supportPassages,
		submission: {
			judgment: "SUPPORT",
			citations: [{ documentId: "10", chunkId: "wrong", quote: "First supporting sentence" }],
			explanation: "The citation is invalid.",
		},
		want: {
			decisionCorrect: true, citationShapeValid: true, citationsValid: false,
			citesOfficialEvidence: false, citesCompleteRationale: false, jointCorrect: false,
		},
	},
	{
		name: "accepts NOT_ENOUGH_EVIDENCE with no citations",
		claim: claim("NOT_ENOUGH_EVIDENCE"),
		passages: supportPassages,
		submission: { judgment: "NOT_ENOUGH_EVIDENCE", citations: [], explanation: "The passages do not decide this." },
		want: {
			decisionCorrect: true, citationShapeValid: true, citationsValid: true,
			citesOfficialEvidence: false, citesCompleteRationale: false, jointCorrect: true,
		},
	},
	{
		name: "rejects NOT_ENOUGH_EVIDENCE citations",
		claim: claim("NOT_ENOUGH_EVIDENCE"),
		passages: supportPassages,
		submission: {
			judgment: "NOT_ENOUGH_EVIDENCE",
			citations: [{ documentId: "10", chunkId: "official", quote: "First supporting sentence." }],
			explanation: "This should not cite evidence.",
		},
		want: {
			decisionCorrect: true, citationShapeValid: false, citationsValid: false,
			citesOfficialEvidence: false, citesCompleteRationale: false, jointCorrect: false,
		},
	},
	{
		name: "rejects a false assertion on a no-evidence claim",
		claim: claim("NOT_ENOUGH_EVIDENCE"),
		passages: supportPassages,
		submission: {
			judgment: "SUPPORT",
			citations: [{ documentId: "10", chunkId: "official", quote: "First supporting sentence." }],
			explanation: "This falsely asserts support.",
		},
		want: {
			decisionCorrect: false, citationShapeValid: true, citationsValid: true,
			citesOfficialEvidence: false, citesCompleteRationale: false, jointCorrect: false,
		},
	},
	{
		name: "does not combine rationale sentences across official documents or sets",
		claim: claim("SUPPORT", [
			{ documentId: "13", label: "SUPPORT", rationaleSets: [["Document thirteen first.", "Document thirteen second."], ["Alternative first.", "Alternative second."]] },
			{ documentId: "14", label: "SUPPORT", rationaleSets: [["Document fourteen first.", "Document fourteen second."]] },
		]),
		passages: [
			passage("13", "first", "Document thirteen first. Alternative first."),
			passage("14", "second", "Document fourteen second."),
		],
		submission: {
			judgment: "SUPPORT",
			citations: [
				{ documentId: "13", chunkId: "first", quote: "Document thirteen first." },
				{ documentId: "14", chunkId: "second", quote: "Document fourteen second." },
			],
			explanation: "The rationale cannot be assembled across documents.",
		},
		want: {
			decisionCorrect: true, citationShapeValid: true, citationsValid: true,
			citesOfficialEvidence: true, citesCompleteRationale: false, jointCorrect: false,
		},
	},
	{
		name: "normalizes rationale text but not quotes",
		claim: claim("SUPPORT", [{
			documentId: "12", label: "SUPPORT", rationaleSets: [["Full-width  ABC   sentence."]],
		}]),
		passages: [passage("12", "official", "Full-width ＡＢＣ sentence.")],
		submission: {
			judgment: "SUPPORT",
			citations: [{ documentId: "12", chunkId: "official", quote: "Full-width ＡＢＣ sentence." }],
			explanation: "Unicode is normalized for rationale coverage.",
		},
		want: {
			decisionCorrect: true, citationShapeValid: true, citationsValid: true,
			citesOfficialEvidence: true, citesCompleteRationale: true, jointCorrect: true,
		},
	},
] as const)("$name", ({ name: _name, claim: inputClaim, passages, submission, want }) => {
	expect(scoreSciFactJudgment({ claim: inputClaim, passages, submission })).toEqual(want);
});

it.each([
	{ citations: [], explanation: "Explanation.", label: "zero citations" },
	{ citations: Array.from({ length: 11 }, () => ({ documentId: "10", chunkId: "official", quote: "First supporting sentence." })), explanation: "Explanation.", label: "more than ten citations" },
	{ citations: [{ documentId: "", chunkId: "official", quote: "First supporting sentence." }], explanation: "Explanation.", label: "empty document ID" },
	{ citations: [{ documentId: "10", chunkId: "", quote: "First supporting sentence." }], explanation: "Explanation.", label: "empty chunk ID" },
	{ citations: [{ documentId: "10", chunkId: "official", quote: "" }], explanation: "Explanation.", label: "empty quote" },
	{ citations: [{ documentId: "10", chunkId: "official", quote: "First supporting sentence." }], explanation: "x".repeat(2_001), label: "overlong explanation" },
])("rejects invalid SUPPORT shape: $label", ({ citations, explanation }) => {
	const score = scoreSciFactJudgment({
		claim: supportClaim,
		passages: supportPassages,
		submission: { judgment: "SUPPORT", citations, explanation },
	});

	expect(score.citationShapeValid).toBe(false);
	expect(score.jointCorrect).toBe(false);
});

it("keeps quote validation literal despite rationale normalization", () => {
	const score = scoreSciFactJudgment({
		claim: claim("SUPPORT", [{ documentId: "12", label: "SUPPORT", rationaleSets: [["Full-width ABC sentence."]] }]),
		passages: [passage("12", "official", "Full-width ＡＢＣ sentence.")],
		submission: {
			judgment: "SUPPORT",
			citations: [{ documentId: "12", chunkId: "official", quote: "Full-width ABC sentence." }],
			explanation: "The normalized quote is not literal.",
		},
	});

	expect(score.citationsValid).toBe(false);
	expect(score.citesCompleteRationale).toBe(false);
});

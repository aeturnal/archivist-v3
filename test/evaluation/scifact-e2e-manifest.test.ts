import { readFile, writeFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { temporaryDirectory } from "../helpers.js";
import { loadSciFactE2EManifest } from "../../src/evaluation/scifact-e2e-manifest.js";
import type { SciFactReasoningSource } from "../../src/evaluation/scifact-reasoning-source.js";
import type { SciFactSplitSource } from "../../src/evaluation/scifact-source.js";

const verification = [
	["120", "Antidepressants reduce the severity of migraines.", "SUPPORT", ["14606752"]],
	["822", "N348I mutations cause resistance to nevirapine.", "SUPPORT", ["15319019"]],
	["197", "CCL19 is a ligand for CCR7.", "SUPPORT", ["2177022"]],
	["417", "Female carriers of the Apolipoprotein E4 (APOE4) allele have shorter lifetime exposure to estrogen due to a decreased reproductive period.", "CONTRADICT", ["6309659"]],
	["592", "Incidence of 10/66 dementia is lower than the incidence of DSM-IV dementia.", "CONTRADICT", ["14682243"]],
	["263", "Citrullinated proteins externalized in neutrophil extracellular traps act indirectly to disrupt the inflammatory cycle.", "CONTRADICT", ["11328820", "30041340"]],
	["946", "Physical activity level is associated with the difference in maximal oxygen consumption between black and white youth.", "NOT_ENOUGH_EVIDENCE", []],
	["1394", "miRNAs regulate a unique suite of mRNAs to maintain homeostasis in cells.", "NOT_ENOUGH_EVIDENCE", []],
	["1253", "The predominant localization of Linc00173 is in mononuclear macrophage nuclei.", "NOT_ENOUGH_EVIDENCE", []],
	["403", "Expression of oncolytic virus antigens as peptides makes relapse more likely.", "NOT_ENOUGH_EVIDENCE", []],
	["366", "ERAP1 SNPs are epistatic to HLA alleles for ankylosing spondylitis.", "SUPPORT", ["13956305"]],
	["973", "Primary cervical cytology screening with HPV detection has higher longitudinal sensitivity to detect severe cervical intraepithelial neoplasia than conventional cytology.", "SUPPORT", ["9764256", "27446873", "27873158", "28617573"]],
	["9", "32% of liver transplantation programs required patients to discontinue methadone treatment in 2001.", "SUPPORT", ["44265107"]],
	["972", "Primary cervical cancer screening with HPV detection has lower longitudinal sensitivity than conventional cytology to detect cervical intraepithelial neoplasia grade 2.", "CONTRADICT", ["9764256", "27873158", "28617573", "46695481"]],
	["105", "Alteration of origin firing causes changes in termination zones of Okazaki fragments.", "CONTRADICT", ["36606083"]],
	["861", "Normal granulomas form in the presence of TNF in Zebrafish.", "CONTRADICT", ["16066726"]],
	["1386", "cSMAC formation represses weak ligand signalling.", "CONTRADICT", ["306006"]],
	["4", "1-1% of colorectal cancer patients are diagnosed with regional or distant metastases.", "NOT_ENOUGH_EVIDENCE", []],
	["14", "5'-nucleotidase metabolizes 6MP.", "NOT_ENOUGH_EVIDENCE", []],
	["12", "40mg/day dosage of folic acid and 2mg/day dosage of vitamin B12 does not affect chronic kidney disease (CKD) progression.", "SUPPORT", ["33409100"]],
	["22", "76-85% of people with severe mental disorder receive no treatment in low and middle income countries.", "SUPPORT", ["6490571"]],
] as const;

function sources(): { split: SciFactSplitSource; reasoning: SciFactReasoningSource } {
	const claims = verification.map(([claimId, text, expectedJudgment, documentIds]) => ({
		claimId,
		text,
		expectedJudgment,
		evidence: documentIds.map((documentId) => ({ documentId, label: expectedJudgment, rationaleSets: [["Training rationale."]] })),
	}));
	return {
		split: {
			split: "train",
			queries: claims.map(({ claimId, text, evidence }) => ({
				queryId: claimId,
				text,
				relevantDocumentIds: evidence.map(({ documentId }) => documentId),
			})),
			queriesSha256: "a".repeat(64),
			qrelsSha256: "b".repeat(64),
		},
		reasoning: { split: "train", claims, verificationSha256: "c".repeat(64) },
	};
}

const manifestPath = new URL("../../evaluation/scifact-e2e-train.json", import.meta.url).pathname;

it("loads the deterministic 25-question training manifest against official training sources", async () => {
	const { split, reasoning } = sources();

	const manifest = await loadSciFactE2EManifest(manifestPath, split, reasoning);
	const questions = manifest.questions;
	const verificationQuestions = questions.filter((question) => question.kind === "verification");
	const naturalQuestions = questions.filter((question) => question.kind === "natural");

	expect(manifest.sha256).toMatch(/^[0-9a-f]{64}$/u);
	expect(new Set(questions.map((question) => question.id)).size).toBe(25);
	expect(verificationQuestions).toHaveLength(20);
	expect(naturalQuestions).toHaveLength(5);
	expect(verificationQuestions.filter(({ selectionGroup }) => selectionGroup === "random")).toHaveLength(10);
	expect(verificationQuestions.filter(({ selectionGroup }) => selectionGroup === "difficult")).toHaveLength(10);
	expect(verificationQuestions.filter(({ expectedJudgment }) => expectedJudgment === "SUPPORT")).toHaveLength(7);
	expect(verificationQuestions.filter(({ expectedJudgment }) => expectedJudgment === "CONTRADICT")).toHaveLength(7);
	expect(verificationQuestions.filter(({ expectedJudgment }) => expectedJudgment === "NOT_ENOUGH_EVIDENCE")).toHaveLength(6);
	for (const question of verificationQuestions) {
		const source = reasoning.claims.find(({ claimId }) => claimId === question.claimId);
		expect(source).toBeDefined();
		expect(question.expectedJudgment).toBe(source!.expectedJudgment);
		expect(question.expectedDocumentIds).toEqual(source!.evidence.map(({ documentId }) => documentId));
	}
	for (const question of naturalQuestions) {
		expect(question.expectedDocumentIds.length).toBeGreaterThan(0);
		expect(question.checklist.length).toBeGreaterThanOrEqual(1);
		expect(question.checklist.length).toBeLessThanOrEqual(5);
		expect(question.checklist.every((item) => item.length > 0 && item.length <= 240)).toBe(true);
	}
});

it("rejects unsupported keys, duplicate IDs, and source mismatches", async () => {
	const { split, reasoning } = sources();
	const text = await readFile(manifestPath, "utf8");
	const directory = await temporaryDirectory();
	const path = `${directory}/manifest.json`;

	await writeFile(path, text.replace('"version": "scifact-e2e-train-v1"', '"version": "scifact-e2e-train-v1", "extra": true'));
	await expect(loadSciFactE2EManifest(path, split, reasoning)).rejects.toThrow();
	await writeFile(path, text.replace('"natural-5"', '"verification-random-1"'));
	await expect(loadSciFactE2EManifest(path, split, reasoning)).rejects.toThrow();
	await expect(loadSciFactE2EManifest(manifestPath, split, {
		...reasoning,
		claims: [{ ...reasoning.claims[0]!, expectedJudgment: "CONTRADICT" }, ...reasoning.claims.slice(1)],
	})).rejects.toThrow();
});

it("rejects every non-training source, including a development object", async () => {
	const { split, reasoning } = sources();

	await expect(loadSciFactE2EManifest(manifestPath, { ...split, split: "dev" }, reasoning)).rejects.toThrow();
	await expect(loadSciFactE2EManifest(manifestPath, split, { ...reasoning, split: "dev" })).rejects.toThrow();
});

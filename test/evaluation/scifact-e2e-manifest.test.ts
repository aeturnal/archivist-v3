import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { temporaryDirectory } from "../helpers.js";
import { loadSciFactE2EManifest } from "../../src/evaluation/scifact-e2e-manifest.js";
import { loadSciFactReasoningSource } from "../../src/evaluation/scifact-reasoning-source.js";
import { loadSciFactCorpus, loadSciFactSplit } from "../../src/evaluation/scifact-source.js";

const home = process.env.HOME;
if (home === undefined) throw new Error("HOME is required for the local SciFact train source.");
const sourceRoot = join(home, "Documents", "Archivist", "scifact");
const trainReasoningRun = join(home, "Documents", "Archivist", "scifact-train-reasoning-run", "run.jsonl");
const manifestPath = resolve("evaluation/scifact-e2e-train.json");

const sources = (async () => {
	const corpus = await loadSciFactCorpus(sourceRoot);
	const split = await loadSciFactSplit(corpus, "train");
	return { split, reasoning: await loadSciFactReasoningSource(corpus, split) };
})();

async function manifestFile(): Promise<{ readonly randomSeed: string }> {
	return JSON.parse(await readFile(manifestPath, "utf8")) as { readonly randomSeed: string };
}

it("loads the deterministic 25-question manifest against the approved local SciFact train sources", async () => {
	const [{ split, reasoning }, manifest] = await Promise.all([sources, loadSciFactE2EManifest(manifestPath, (await sources).split, (await sources).reasoning)]);
	const verification = manifest.questions.filter((question) => question.kind === "verification");
	const natural = manifest.questions.filter((question) => question.kind === "natural");

	expect(split.split).toBe("train");
	expect(reasoning.split).toBe("train");
	expect(manifest.sha256).toMatch(/^[0-9a-f]{64}$/u);
	expect(new Set(manifest.questions.map((question) => question.id)).size).toBe(25);
	expect(verification).toHaveLength(20);
	expect(natural).toHaveLength(5);
	expect(verification.filter(({ selectionGroup }) => selectionGroup === "random")).toHaveLength(10);
	expect(verification.filter(({ selectionGroup }) => selectionGroup === "difficult")).toHaveLength(10);
	expect(verification.filter(({ expectedJudgment }) => expectedJudgment === "SUPPORT")).toHaveLength(7);
	expect(verification.filter(({ expectedJudgment }) => expectedJudgment === "CONTRADICT")).toHaveLength(7);
	expect(verification.filter(({ expectedJudgment }) => expectedJudgment === "NOT_ENOUGH_EVIDENCE")).toHaveLength(6);
	for (const question of verification) {
		const claim = reasoning.claims.find(({ claimId }) => claimId === question.claimId);
		expect(claim).toBeDefined();
		expect(question.expectedJudgment).toBe(claim!.expectedJudgment);
		expect(question.expectedDocumentIds).toEqual(claim!.evidence.map(({ documentId }) => documentId));
	}
	for (const question of natural) {
		expect(question.expectedDocumentIds.length).toBeGreaterThan(0);
		expect(question.checklist.length).toBeGreaterThanOrEqual(1);
		expect(question.checklist.length).toBeLessThanOrEqual(5);
		expect(question.checklist.every((item) => item.length > 0 && item.length <= 240)).toBe(true);
	}
});

it("reproduces the ten random rows from the recorded seed and training claims", async () => {
	const [{ reasoning }, manifest, { randomSeed }] = await Promise.all([
		sources,
		loadSciFactE2EManifest(manifestPath, (await sources).split, (await sources).reasoning),
		manifestFile(),
	]);
	const verification = manifest.questions.filter((question) => question.kind === "verification");
	const difficultClaimIds = new Set(verification
		.filter(({ selectionGroup }) => selectionGroup === "difficult")
		.map(({ claimId }) => claimId));
	const randomClaimIds = verification
		.filter(({ selectionGroup }) => selectionGroup === "random")
		.map(({ claimId }) => claimId);
	const expected = (["SUPPORT", "CONTRADICT", "NOT_ENOUGH_EVIDENCE"] as const).flatMap((judgment) => reasoning.claims
		.filter((claim) => claim.expectedJudgment === judgment && !difficultClaimIds.has(claim.claimId))
		.sort((left, right) => createHash("sha256").update(`${randomSeed}:${left.claimId}`).digest("hex")
			.localeCompare(createHash("sha256").update(`${randomSeed}:${right.claimId}`).digest("hex")))
		.slice(0, judgment === "NOT_ENOUGH_EVIDENCE" ? 4 : 3)
		.map(({ claimId }) => claimId));

	expect(randomClaimIds).toEqual(expected);
});

it("selects difficult rows from documented train-only reasoning failures", async () => {
	const [{ split, reasoning }, manifest, runText] = await Promise.all([
		sources,
		loadSciFactE2EManifest(manifestPath, (await sources).split, (await sources).reasoning),
		readFile(trainReasoningRun, "utf8"),
	]);
	const results = new Map(runText.trim().split("\n").map((line) => {
		const row = JSON.parse(line) as {
			readonly claimId: string;
			readonly score: { readonly decisionCorrect: boolean; readonly citesCompleteRationale: boolean };
		};
		return [row.claimId, row] as const;
	}));

	expect(split.split).toBe("train");
	for (const question of manifest.questions.filter((question) => question.kind === "verification" && question.selectionGroup === "difficult")) {
		const result = results.get(question.claimId);
		expect(question.previouslyInspected).toBe(true);
		expect(result).toBeDefined();
		expect(!result!.score.decisionCorrect || !result!.score.citesCompleteRationale).toBe(true);
	}
});

it("rejects unsupported keys, duplicate IDs, and official-source mismatches", async () => {
	const { split, reasoning } = await sources;
	const text = await readFile(manifestPath, "utf8");
	const directory = await temporaryDirectory();
	const path = join(directory, "manifest.json");

	await writeFile(path, text.replace('"version": "scifact-e2e-train-v1"', '"version": "scifact-e2e-train-v1", "extra": true'));
	await expect(loadSciFactE2EManifest(path, split, reasoning)).rejects.toThrow();
	await writeFile(path, text.replace('"natural-5"', '"verification-random-1"'));
	await expect(loadSciFactE2EManifest(path, split, reasoning)).rejects.toThrow();
	await writeFile(path, text.replace('"expectedJudgment":"SUPPORT"', '"expectedJudgment":"CONTRADICT"'));
	await expect(loadSciFactE2EManifest(path, split, reasoning)).rejects.toThrow();
});

it("rejects every non-training source without loading development data", async () => {
	const { split, reasoning } = await sources;

	await expect(loadSciFactE2EManifest(manifestPath, { ...split, split: "dev" }, reasoning)).rejects.toThrow();
	await expect(loadSciFactE2EManifest(manifestPath, split, { ...reasoning, split: "dev" })).rejects.toThrow();
});

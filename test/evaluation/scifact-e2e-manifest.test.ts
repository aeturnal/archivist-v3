import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { temporaryDirectory } from "../helpers.js";
import { loadSciFactE2EManifest } from "../../src/evaluation/scifact-e2e-manifest.js";
import { loadSciFactReasoningSource } from "../../src/evaluation/scifact-reasoning-source.js";
import { loadSciFactCorpus, loadSciFactSplit, type SciFactSplitSource } from "../../src/evaluation/scifact-source.js";
import type { SciFactReasoningSource } from "../../src/evaluation/scifact-reasoning-source.js";

const manifestPath = resolve("evaluation/scifact-e2e-train.json");
const integrationSource = process.env.SCIFACT_TRAIN_SOURCE;
const integrationReasoningRun = process.env.SCIFACT_TRAIN_REASONING_RUN;

type ManifestQuestion = {
	readonly id: string;
	readonly kind: "verification" | "natural";
	readonly selectionGroup: "random" | "difficult" | "natural";
	readonly claimId?: string;
	readonly expectedJudgment?: "SUPPORT" | "CONTRADICT" | "NOT_ENOUGH_EVIDENCE";
	readonly expectedDocumentIds: readonly string[];
	readonly previouslyInspected?: boolean;
	readonly checklist?: readonly string[];
};

async function manifestFile(): Promise<{ readonly randomSeed: string; readonly questions: readonly ManifestQuestion[] }> {
	return JSON.parse(await readFile(manifestPath, "utf8")) as {
		readonly randomSeed: string;
		readonly questions: readonly ManifestQuestion[];
	};
}

async function fixtureSources(): Promise<{ split: SciFactSplitSource; reasoning: SciFactReasoningSource }> {
	const { questions } = await manifestFile();
	const claims = questions.flatMap((question, index) => question.kind === "verification"
		? [{
			claimId: question.claimId!,
			text: `Train claim ${question.claimId!}.`,
			expectedJudgment: question.expectedJudgment!,
			evidence: question.expectedDocumentIds.map((documentId) => ({
				documentId,
				label: question.expectedJudgment! as "SUPPORT" | "CONTRADICT",
				rationaleSets: [["Training rationale."]],
			})),
		}]
		: question.expectedDocumentIds.map((documentId) => ({
			claimId: `natural-${index}-${documentId}`,
			text: `Natural train source ${documentId}.`,
			expectedJudgment: "SUPPORT" as const,
			evidence: [{ documentId, label: "SUPPORT" as const, rationaleSets: [["Training rationale."]] }],
		})));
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

it("loads the deterministic manifest with hermetic train-shaped sources", async () => {
	const { split, reasoning } = await fixtureSources();
	const manifest = await loadSciFactE2EManifest(manifestPath, split, reasoning);
	const verification = manifest.questions.filter((question) => question.kind === "verification");
	const natural = manifest.questions.filter((question) => question.kind === "natural");

	expect(manifest.sha256).toMatch(/^[0-9a-f]{64}$/u);
	expect(new Set(manifest.questions.map((question) => question.id)).size).toBe(25);
	expect(verification).toHaveLength(20);
	expect(natural).toHaveLength(5);
	expect(verification.filter(({ selectionGroup }) => selectionGroup === "random")).toHaveLength(10);
	expect(verification.filter(({ selectionGroup }) => selectionGroup === "difficult")).toHaveLength(10);
	expect(verification.filter(({ expectedJudgment }) => expectedJudgment === "SUPPORT")).toHaveLength(7);
	expect(verification.filter(({ expectedJudgment }) => expectedJudgment === "CONTRADICT")).toHaveLength(7);
	expect(verification.filter(({ expectedJudgment }) => expectedJudgment === "NOT_ENOUGH_EVIDENCE")).toHaveLength(6);
	for (const question of natural) {
		expect(question.expectedDocumentIds.length).toBeGreaterThan(0);
		expect(question.checklist.length).toBeGreaterThanOrEqual(1);
		expect(question.checklist.length).toBeLessThanOrEqual(5);
	}
});

it("rejects unsupported keys, duplicate IDs, source mismatches, and non-train source objects", async () => {
	const { split, reasoning } = await fixtureSources();
	const text = await readFile(manifestPath, "utf8");
	const directory = await temporaryDirectory();
	const path = join(directory, "manifest.json");

	await writeFile(path, text.replace('"version": "scifact-e2e-train-v1"', '"version": "scifact-e2e-train-v1", "extra": true'));
	await expect(loadSciFactE2EManifest(path, split, reasoning)).rejects.toThrow();
	await writeFile(path, text.replace('"natural-5"', '"verification-random-1"'));
	await expect(loadSciFactE2EManifest(path, split, reasoning)).rejects.toThrow();
	await writeFile(path, text.replace('"expectedJudgment":"SUPPORT"', '"expectedJudgment":"CONTRADICT"'));
	await expect(loadSciFactE2EManifest(path, split, reasoning)).rejects.toThrow();
	await expect(loadSciFactE2EManifest(manifestPath, { ...split, split: "dev" }, reasoning)).rejects.toThrow();
	await expect(loadSciFactE2EManifest(manifestPath, split, { ...reasoning, split: "dev" })).rejects.toThrow();
});

it.skipIf(integrationSource === undefined || integrationReasoningRun === undefined)(
	"matches the official train source and reproduces seeded and difficult selections",
	async () => {
		const corpus = await loadSciFactCorpus(integrationSource!);
		const split = await loadSciFactSplit(corpus, "train");
		const reasoning = await loadSciFactReasoningSource(corpus, split);
		const [manifest, { randomSeed }, runText] = await Promise.all([
			loadSciFactE2EManifest(manifestPath, split, reasoning),
			manifestFile(),
			readFile(integrationReasoningRun!, "utf8"),
		]);
		const verification = manifest.questions.filter((question) => question.kind === "verification");
		const difficultClaimIds = new Set(verification
			.filter(({ selectionGroup }) => selectionGroup === "difficult")
			.map(({ claimId }) => claimId));
		const expectedRandom = (["SUPPORT", "CONTRADICT", "NOT_ENOUGH_EVIDENCE"] as const).flatMap((judgment) => reasoning.claims
			.filter((claim) => claim.expectedJudgment === judgment && !difficultClaimIds.has(claim.claimId))
			.sort((left, right) => createHash("sha256").update(`${randomSeed}:${left.claimId}`).digest("hex")
				.localeCompare(createHash("sha256").update(`${randomSeed}:${right.claimId}`).digest("hex")))
			.slice(0, judgment === "NOT_ENOUGH_EVIDENCE" ? 4 : 3)
			.map(({ claimId }) => claimId));
		const results = new Map(runText.trim().split("\n").map((line) => {
			const row = JSON.parse(line) as {
				readonly claimId: string;
				readonly score: { readonly decisionCorrect: boolean; readonly citesCompleteRationale: boolean };
			};
			return [row.claimId, row] as const;
		}));

		expect(split.split).toBe("train");
		expect(verification.filter(({ selectionGroup }) => selectionGroup === "random").map(({ claimId }) => claimId)).toEqual(expectedRandom);
		for (const question of verification.filter(({ selectionGroup }) => selectionGroup === "difficult")) {
			const result = results.get(question.claimId);
			expect(question.previouslyInspected).toBe(true);
			expect(result).toBeDefined();
			expect(!result!.score.decisionCorrect || !result!.score.citesCompleteRationale).toBe(true);
		}
	},
);

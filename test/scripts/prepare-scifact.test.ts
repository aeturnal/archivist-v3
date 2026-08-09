import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { temporaryDirectory } from "../helpers.js";
import { prepareSciFact, selectSmokeClaims } from "../../scripts/prepare-scifact.mjs";

const corpusRows = [
	{
		doc_id: 10,
		title: "Paper title",
		abstract: ["Sentence zero.", "Sentence one."],
		structured: false,
	},
	{
		doc_id: 2,
		title: "Second paper",
		abstract: ["Second abstract."],
		structured: false,
	},
	{
		doc_id: 30,
		title: "Third paper",
		abstract: ["Third abstract."],
		structured: false,
	},
];

const supportClaim = {
	id: 1,
	claim: "A scientific claim.",
	evidence: {
		"10": [{ label: "SUPPORT", sentences: [0, 1] }],
	},
	cited_doc_ids: [10],
};

function smokeClaim(id: number, label: "SUPPORT" | "CONTRADICT" | "NOINFO") {
	return {
		id,
		claim: `Claim ${id}`,
		evidence: label === "NOINFO" ? {} : {
			"10": [{ label, sentences: [0] }],
		},
		cited_doc_ids: label === "NOINFO" ? [] : [10],
	};
}

function completeTrainClaims() {
	return [
		supportClaim,
		...Array.from({ length: 19 }, (_, index) => smokeClaim(index + 2, "SUPPORT")),
		...Array.from({ length: 15 }, (_, index) => smokeClaim(index + 21, "CONTRADICT")),
		...Array.from({ length: 15 }, (_, index) => smokeClaim(index + 36, "NOINFO")),
	];
}

function categoryCounts(claims: ReturnType<typeof smokeClaim>[]) {
	return claims.reduce((counts, claim) => {
		const labels = Object.values(claim.evidence).flat().map((rationale) => rationale.label);
		if (labels.length === 0) counts.NOINFO++;
		else counts[labels[0]]++;
		return counts;
	}, { SUPPORT: 0, CONTRADICT: 0, NOINFO: 0 });
}

it("converts original SciFact rows into sorted corpus and evaluation records", async () => {
	const root = join(await temporaryDirectory(), "scifact");
	await prepareSciFact({
		destination: root,
		corpusRows,
		trainClaims: completeTrainClaims(),
		devClaims: [{ ...supportClaim, id: 51, claim: "A development claim." }],
		expectedCounts: { corpus: 3, train: 50, dev: 1 },
		batchSize: 2,
	});

	expect(await readdir(join(root, "corpus"))).toHaveLength(3);
	expect(await readFile(join(root, "corpus", "10.md"), "utf8")).toBe(
		"# Paper title\n\nSentence zero.\nSentence one.\n",
	);
	const generatedReadme = await readFile(join(root, "README.md"), "utf8");
	expect(generatedReadme).toContain("node scripts/prepare-scifact.mjs");
	expect(generatedReadme).not.toContain(process.cwd());

	const manifest = (await readFile(join(root, "manifest.jsonl"), "utf8"))
		.trim().split("\n").map((line) => JSON.parse(line));
	expect(manifest).toContainEqual({ source_id: "10", path: "corpus/10.md" });

	const queries = (await readFile(join(root, "eval", "train", "queries.jsonl"), "utf8"))
		.trim().split("\n").map((line) => JSON.parse(line));
	expect(queries).toContainEqual({ query_id: "1", text: "A scientific claim." });

	const qrels = (await readFile(join(root, "eval", "train", "qrels.jsonl"), "utf8"))
		.trim().split("\n").map((line) => JSON.parse(line));
	expect(qrels).toContainEqual({ query_id: "1", corpus_id: "10" });

	const verification = (await readFile(join(root, "eval", "train", "verification.jsonl"), "utf8"))
		.trim().split("\n").map((line) => JSON.parse(line));
	expect(verification).toContainEqual({
		claim_id: "1",
		claim: "A scientific claim.",
		cited_document_ids: ["10"],
		evidence: [{
			document_id: "10",
			label: "SUPPORT",
			rationales: [{
				sentence_indices: [0, 1],
				sentences: ["Sentence zero.", "Sentence one."],
			}],
		}],
	});

	const plan = JSON.parse(await readFile(join(root, "import-batches.json"), "utf8"));
	expect(plan.batches.map((batch: { paths: string[] }) => batch.paths.length)).toEqual([2, 1]);
});

it("rejects unknown evidence documents without publishing a destination", async () => {
	const root = join(await temporaryDirectory(), "scifact");
	await expect(prepareSciFact({
		destination: root,
		corpusRows: [corpusRows[0]],
		trainClaims: [{ ...supportClaim, evidence: { "99": [{ label: "SUPPORT", sentences: [0] }] }, cited_doc_ids: [10] }],
		devClaims: [],
		expectedCounts: { corpus: 1, train: 1, dev: 0 },
	})).rejects.toThrow("Unknown evidence document ID: 99");
	await expect(readdir(root)).rejects.toMatchObject({ code: "ENOENT" });
});

it("rejects out-of-range rationale indices without publishing a destination", async () => {
	const root = join(await temporaryDirectory(), "scifact");
	await expect(prepareSciFact({
		destination: root,
		corpusRows: [corpusRows[0]],
		trainClaims: [{ ...supportClaim, evidence: { "10": [{ label: "SUPPORT", sentences: [2] }] } }],
		devClaims: [],
		expectedCounts: { corpus: 1, train: 1, dev: 0 },
	})).rejects.toThrow("Invalid rationale sentence index: 2");
	await expect(readdir(root)).rejects.toMatchObject({ code: "ENOENT" });
});

it("leaves a pre-existing temporary-looking sibling untouched", async () => {
	const root = join(await temporaryDirectory(), "scifact");
	const sibling = `${root}.tmp-${process.pid}`;
	await writeFile(sibling, "pre-existing sibling", "utf8");

	await prepareSciFact({
		destination: root,
		corpusRows: [corpusRows[0]],
		trainClaims: completeTrainClaims(),
		devClaims: [],
		expectedCounts: { corpus: 1, train: 50, dev: 0 },
	});

	expect(await readFile(sibling, "utf8")).toBe("pre-existing sibling");
	expect(await readFile(join(root, "corpus", "10.md"), "utf8")).toBe(
		"# Paper title\n\nSentence zero.\nSentence one.\n",
	);
});

it("leaves an existing completed destination untouched", async () => {
	const root = join(await temporaryDirectory(), "scifact");
	await writeFile(root, "completed destination", "utf8");

	await expect(prepareSciFact({
		destination: root,
		corpusRows: [corpusRows[0]],
		trainClaims: completeTrainClaims(),
		devClaims: [],
		expectedCounts: { corpus: 1, train: 50, dev: 0 },
	})).rejects.toThrow(`Destination already exists: ${root}`);

	expect(await readFile(root, "utf8")).toBe("completed destination");
});

it("selects a deterministic 20/15/15 smoke suite", () => {
	const trainClaims = completeTrainClaims();

	const first = selectSmokeClaims(trainClaims);
	const second = selectSmokeClaims([...trainClaims].reverse());
	expect(first.map((claim) => claim.id)).toEqual(second.map((claim) => claim.id));
	expect(categoryCounts(first)).toEqual({ SUPPORT: 20, CONTRADICT: 15, NOINFO: 15 });
});

it("rejects mixed-label and undersized smoke categories", () => {
	const mixedClaim = {
		...smokeClaim(1, "SUPPORT"),
		evidence: {
			"10": [{ label: "SUPPORT", sentences: [0] }],
			"11": [{ label: "CONTRADICT", sentences: [0] }],
		},
	};
	expect(() => selectSmokeClaims([mixedClaim])).toThrow("mixed evidence labels");
	expect(() => selectSmokeClaims([smokeClaim(1, "SUPPORT")])).toThrow("Insufficient SUPPORT claims");
});

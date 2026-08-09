import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { temporaryDirectory } from "../helpers.js";
import {
	assertSourceDigest,
	normalizeOfficialArchiveClaims,
	parseJsonLines,
	prepareSciFact,
	publishStagedDirectory,
	selectSmokeClaims,
	sha256Hex,
} from "../../scripts/prepare-scifact.mjs";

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

function smokeClaim(id: number, label: "SUPPORT" | "CONTRADICT" | "NOINFO", documentId = 10) {
	return {
		id,
		claim: `Claim ${id}`,
		evidence: label === "NOINFO" ? {} : {
			[String(documentId)]: [{ label, sentences: [0] }],
		},
		cited_doc_ids: label === "NOINFO" ? [] : [documentId],
	};
}

function completeTrainClaims(documentId = 10) {
	return [
		documentId === 10 ? supportClaim : {
			...supportClaim,
			evidence: { [String(documentId)]: [{ label: "SUPPORT", sentences: [0, 1] }] },
			cited_doc_ids: [documentId],
		},
		...Array.from({ length: 19 }, (_, index) => smokeClaim(index + 2, "SUPPORT", documentId)),
		...Array.from({ length: 15 }, (_, index) => smokeClaim(index + 21, "CONTRADICT", documentId)),
		...Array.from({ length: 15 }, (_, index) => smokeClaim(index + 36, "NOINFO", documentId)),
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

it("hashes, verifies, and diagnoses malformed pinned archive input", () => {
	expect(sha256Hex(Buffer.from("test"))).toBe(
		"9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
	);
	expect(() => parseJsonLines("{bad}\n", "claims")).toThrow("Invalid claims JSONL row 1");
	expect(() => assertSourceDigest(Buffer.from("wrong"), "expected")).toThrow(
		"SciFact archive digest mismatch.",
	);
});

it("keeps duplicate training citations invalid while repairing approved development claim 1245", async () => {
	const duplicateCitation = {
		id: 1245,
		claim: "A duplicated citation.",
		evidence: {},
		cited_doc_ids: [7662395, 7662395],
	};
	const root = join(await temporaryDirectory(), "scifact");

	expect(normalizeOfficialArchiveClaims([duplicateCitation], "training")).toEqual([duplicateCitation]);
	expect(normalizeOfficialArchiveClaims([duplicateCitation], "development")).toEqual([
		{ ...duplicateCitation, cited_doc_ids: [7662395] },
	]);

	await expect(prepareSciFact({
		destination: root,
		corpusRows: [{ ...corpusRows[0], doc_id: 7662395 }],
		trainClaims: [duplicateCitation],
		devClaims: [],
		expectedCounts: { corpus: 1, train: 1, dev: 0 },
	})).rejects.toThrow("Duplicate cited document ID: 7662395");

	await prepareSciFact({
		destination: root,
		corpusRows: [{ ...corpusRows[0], doc_id: 7662395 }],
		trainClaims: completeTrainClaims(7662395),
		devClaims: normalizeOfficialArchiveClaims([duplicateCitation], "development"),
		expectedCounts: { corpus: 1, train: 50, dev: 1 },
	});

	const verification = await readFile(join(root, "eval", "dev", "verification.jsonl"), "utf8");
	expect(verification).toContain('"cited_document_ids":["7662395"]');
});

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

it("accepts the maximum safe source ID without changing an evidence key", async () => {
	const root = join(await temporaryDirectory(), "scifact");
	const documentId = Number.MAX_SAFE_INTEGER;
	await prepareSciFact({
		destination: root,
		corpusRows: [{ ...corpusRows[0], doc_id: documentId }],
		trainClaims: completeTrainClaims(documentId),
		devClaims: [],
		expectedCounts: { corpus: 1, train: 50, dev: 0 },
	});

	const manifest = await readFile(join(root, "manifest.jsonl"), "utf8");
	expect(manifest).toBe(`{"source_id":"${documentId}","path":"corpus/${documentId}.md"}\n`);
});

it("rejects source IDs beyond the safe-integer boundary", async () => {
	const root = join(await temporaryDirectory(), "scifact");
	await expect(prepareSciFact({
		destination: root,
		corpusRows: [...corpusRows, { ...corpusRows[0], doc_id: Number.MAX_SAFE_INTEGER + 1 }],
		trainClaims: completeTrainClaims(),
		devClaims: [],
		expectedCounts: { corpus: 4, train: 50, dev: 0 },
	})).rejects.toThrow(`Invalid corpus document ID: ${Number.MAX_SAFE_INTEGER + 1}`);
});

it("rejects unsafe numeric claim IDs", async () => {
	const root = join(await temporaryDirectory(), "scifact");
	const unsafeId = Number.MAX_SAFE_INTEGER + 1;
	const trainClaims = completeTrainClaims();
	trainClaims[0] = { ...trainClaims[0], id: unsafeId };
	await expect(prepareSciFact({
		destination: root,
		corpusRows,
		trainClaims,
		devClaims: [],
		expectedCounts: { corpus: 3, train: 50, dev: 0 },
	})).rejects.toThrow(`Invalid claim ID: ${unsafeId}`);
});

it("rejects unsafe numeric cited document IDs", async () => {
	const root = join(await temporaryDirectory(), "scifact");
	const unsafeId = Number.MAX_SAFE_INTEGER + 1;
	await expect(prepareSciFact({
		destination: root,
		corpusRows: [corpusRows[0]],
		trainClaims: [{ ...supportClaim, cited_doc_ids: [unsafeId] }],
		devClaims: [],
		expectedCounts: { corpus: 1, train: 1, dev: 0 },
	})).rejects.toThrow(`Invalid cited document ID: ${unsafeId}`);
});

it("rejects evidence keys that cannot round trip as exact decimal IDs", async () => {
	const root = join(await temporaryDirectory(), "scifact");
	await expect(prepareSciFact({
		destination: root,
		corpusRows: [corpusRows[0]],
		trainClaims: [{ ...supportClaim, evidence: { "9007199254740993": [{ label: "SUPPORT", sentences: [0] }] } }],
		devClaims: [],
		expectedCounts: { corpus: 1, train: 1, dev: 0 },
	})).rejects.toThrow("Invalid evidence document ID: 9007199254740993");
});

it.each(["01", "1.0", "1e1", "-1"])("rejects malformed evidence key %s", async (evidenceKey) => {
	const root = join(await temporaryDirectory(), "scifact");
	await expect(prepareSciFact({
		destination: root,
		corpusRows: [corpusRows[0]],
		trainClaims: [{ ...supportClaim, evidence: { [evidenceKey]: [{ label: "SUPPORT", sentences: [0] }] } }],
		devClaims: [],
		expectedCounts: { corpus: 1, train: 1, dev: 0 },
	})).rejects.toThrow(`Invalid evidence document ID: ${evidenceKey}`);
});

it("rejects duplicate cited document IDs", async () => {
	const root = join(await temporaryDirectory(), "scifact");
	await expect(prepareSciFact({
		destination: root,
		corpusRows: [corpusRows[0]],
		trainClaims: [{ ...supportClaim, cited_doc_ids: [10, 10] }],
		devClaims: [],
		expectedCounts: { corpus: 1, train: 1, dev: 0 },
	})).rejects.toThrow("Duplicate cited document ID: 10");
});

it("removes a destination it reserved when publication fails and allows retry", async () => {
	const root = await temporaryDirectory();
	const staged = join(root, "staged");
	const destination = join(root, "scifact");
	await mkdir(join(staged, "corpus"), { recursive: true });
	await Promise.all([
		writeFile(join(staged, "README.md"), "staged readme", "utf8"),
		writeFile(join(staged, "corpus", "10.md"), "staged corpus", "utf8"),
	]);

	await expect(publishStagedDirectory(staged, destination, {
		copyEntry: async (_source, target) => {
			await writeFile(target, "partial copy", "utf8");
			throw new Error("injected copy failure");
		},
	})).rejects.toThrow("injected copy failure");
	await expect(readdir(destination)).rejects.toMatchObject({ code: "ENOENT" });

	await publishStagedDirectory(staged, destination);
	expect(await readFile(join(destination, "README.md"), "utf8")).toBe("staged readme");
	expect(await readFile(join(destination, "corpus", "10.md"), "utf8")).toBe("staged corpus");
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

it("leaves an existing empty destination directory untouched", async () => {
	const root = join(await temporaryDirectory(), "scifact");
	await mkdir(root);

	await expect(prepareSciFact({
		destination: root,
		corpusRows: [corpusRows[0]],
		trainClaims: completeTrainClaims(),
		devClaims: [],
		expectedCounts: { corpus: 1, train: 50, dev: 0 },
	})).rejects.toThrow(`Destination already exists: ${root}`);

	expect(await readdir(root)).toEqual([]);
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

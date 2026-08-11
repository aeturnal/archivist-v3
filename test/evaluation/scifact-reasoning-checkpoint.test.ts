import { lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { temporaryDirectory } from "../helpers.js";

const fs = vi.hoisted(() => ({
	writeFile: vi.fn(),
	rename: vi.fn(),
	realWriteFile: undefined as undefined | typeof import("node:fs/promises").writeFile,
	realRename: undefined as undefined | typeof import("node:fs/promises").rename,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	fs.realWriteFile = actual.writeFile;
	fs.realRename = actual.rename;
	fs.writeFile.mockImplementation(actual.writeFile);
	fs.rename.mockImplementation(actual.rename);
	return { ...actual, writeFile: fs.writeFile, rename: fs.rename };
});

import {
	openSciFactReasoningCheckpoint,
	SCIFACT_REASONING_CHECKPOINT_VERSION,
	type SciFactReasoningIdentity,
	type SciFactReasoningRunRow,
} from "../../src/evaluation/scifact-reasoning-checkpoint.js";

const identity: SciFactReasoningIdentity = {
	split: "smoke",
	sourceDigests: { manifestSha256: "manifest", queriesSha256: "queries", qrelsSha256: "qrels", verificationSha256: "verification" },
	retrievalDigests: { runSha256: "run", metricsSha256: "metrics" },
	indexFingerprint: "index",
	embedding: { provider: "embedding-provider", model: "embedding-model" },
	conversationalModel: { provider: "model-provider", model: "model", thinkingLevel: "high" },
	promptVersion: "scifact-reasoning-v1",
};

const documents = Array.from({ length: 10 }, (_, index) => ({
	documentId: String(index + 1), rank: index + 1, score: 10 - index, bestChunkId: `chunk-${index + 1}`,
}));

const submitted: SciFactReasoningRunRow = {
	claimId: "10",
	outcome: "submitted",
	expectedJudgment: "SUPPORT",
	judgment: "SUPPORT",
	explanation: "The passage supports the claim.",
	citations: [{ documentId: "1", chunkId: "chunk-1", quote: "The passage supports the claim." }],
	documents,
	score: {
		decisionCorrect: true, citationShapeValid: true, citationsValid: true,
		citesOfficialEvidence: true, citesCompleteRationale: true, jointCorrect: true,
	},
	latencyMs: 12,
	usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, reasoning: 5, cost: 0.6 },
};

const invalid: SciFactReasoningRunRow = {
	claimId: "2",
	outcome: "invalid_model_output",
	expectedJudgment: "NOT_ENOUGH_EVIDENCE",
	reason: "missing_submission",
	documents,
	latencyMs: 7,
	usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: 0.5 },
};

beforeEach(() => {
	fs.writeFile.mockReset();
	fs.rename.mockReset();
	fs.writeFile.mockImplementation(fs.realWriteFile!);
	fs.rename.mockImplementation(fs.realRename!);
});

async function checkpoint(directory: string): Promise<Record<string, unknown>> {
	return JSON.parse(await readFile(join(directory, "checkpoint.json"), "utf8")) as Record<string, unknown>;
}

it("creates a versioned checkpoint only for a confirmed run and resumes its saved rows", async () => {
	const root = await temporaryDirectory("scifact-checkpoint-");
	const output = join(root, "output");

	await expect(openSciFactReasoningCheckpoint({ outputDirectory: output, identity, create: false })).rejects.toThrow();
	await expect(lstat(output)).rejects.toThrow();

	const store = await openSciFactReasoningCheckpoint({ outputDirectory: output, identity, create: true });
	expect(await checkpoint(output)).toEqual({
		version: SCIFACT_REASONING_CHECKPOINT_VERSION,
		identity,
		noEvidenceRetrievalRows: [],
		resultRows: [],
	});
	await store.saveNoEvidenceDocuments("2", documents);
	await store.saveResult(submitted);

	const resumed = await openSciFactReasoningCheckpoint({ outputDirectory: output, identity, create: false });
	expect(resumed.noEvidenceDocumentsByClaimId).toEqual(new Map([["2", documents]]));
	expect(resumed.resultRowsByClaimId).toEqual(new Map([["10", submitted]]));
});

it("keeps validated score values after callers mutate a saved result", async () => {
	const root = await temporaryDirectory("scifact-checkpoint-");
	const output = join(root, "output");
	const score = { ...submitted.score };
	const store = await openSciFactReasoningCheckpoint({ outputDirectory: output, identity, create: true });
	await store.saveResult({ ...submitted, score });
	Object.keys(score).forEach((key) => { score[key as keyof typeof score] = false; });

	const expectedScore = {
		decisionCorrect: true, citationShapeValid: true, citationsValid: true,
		citesOfficialEvidence: true, citesCompleteRationale: true, jointCorrect: true,
	};
	expect(store.resultRowsByClaimId.get("10")).toMatchObject({ score: expectedScore });
	expect(await checkpoint(output)).toMatchObject({ resultRows: [{ score: expectedScore }] });
	await store.publish({ totals: { claims: 1 } });
	expect(JSON.parse(await readFile(join(output, "run.jsonl"), "utf8"))).toMatchObject({ score: expectedScore });
});

it("recovers owned interrupted checkpoint and publication files without touching them in preview", async () => {
	const root = await temporaryDirectory("scifact-checkpoint-");
	const output = join(root, "output");
	const store = await openSciFactReasoningCheckpoint({ outputDirectory: output, identity, create: true });
	await store.saveResult(invalid);
	const bytes = await readFile(join(output, "checkpoint.json"));
	await Promise.all([
		writeFile(join(output, "checkpoint.json.tmp"), bytes),
		writeFile(join(output, "run.jsonl"), "partial\n"),
		writeFile(join(output, "run.jsonl.tmp"), "partial\n"),
		writeFile(join(output, "metrics.json.tmp"), "partial\n"),
	]);

	expect((await openSciFactReasoningCheckpoint({ outputDirectory: output, identity, create: false })).resultRowsByClaimId).toEqual(new Map([["2", invalid]]));
	expect(await readdir(output)).toEqual(["checkpoint.json", "checkpoint.json.tmp", "metrics.json.tmp", "run.jsonl", "run.jsonl.tmp"]);
	expect((await openSciFactReasoningCheckpoint({ outputDirectory: output, identity, create: true })).resultRowsByClaimId).toEqual(new Map([["2", invalid]]));
	expect(await readdir(output)).toEqual(["checkpoint.json"]);
});

it("recovers a valid initial checkpoint temporary file", async () => {
	const root = await temporaryDirectory("scifact-checkpoint-");
	const source = join(root, "source");
	const output = join(root, "output");
	await openSciFactReasoningCheckpoint({ outputDirectory: source, identity, create: true });
	await mkdir(output);
	await writeFile(join(output, "checkpoint.json.tmp"), await readFile(join(source, "checkpoint.json")));

	await expect(openSciFactReasoningCheckpoint({ outputDirectory: output, identity, create: false })).resolves.toBeDefined();
	expect(await readdir(output)).toEqual(["checkpoint.json.tmp"]);
	await expect(openSciFactReasoningCheckpoint({ outputDirectory: output, identity, create: true })).resolves.toBeDefined();
	expect(await readdir(output)).toEqual(["checkpoint.json"]);
});

it("rejects every identity mismatch without changing checkpoint bytes", async () => {
	const root = await temporaryDirectory("scifact-checkpoint-");
	const output = join(root, "output");
	await openSciFactReasoningCheckpoint({ outputDirectory: output, identity, create: true });
	const bytes = await readFile(join(output, "checkpoint.json"));
	const variants: readonly SciFactReasoningIdentity[] = [
		{ ...identity, split: "dev" },
		{ ...identity, sourceDigests: { ...identity.sourceDigests, manifestSha256: "wrong" } },
		{ ...identity, retrievalDigests: { ...identity.retrievalDigests, runSha256: "wrong" } },
		{ ...identity, indexFingerprint: "wrong" },
		{ ...identity, embedding: { ...identity.embedding, model: "wrong" } },
		{ ...identity, conversationalModel: { ...identity.conversationalModel, provider: "wrong" } },
		{ ...identity, conversationalModel: { ...identity.conversationalModel, thinkingLevel: "low" } },
		{ ...identity, promptVersion: "wrong" as SciFactReasoningIdentity["promptVersion"] },
	];

	for (const mismatch of variants) {
		await expect(openSciFactReasoningCheckpoint({ outputDirectory: output, identity: mismatch, create: false })).rejects.toThrow();
		expect(await readFile(join(output, "checkpoint.json"))).toEqual(bytes);
	}
});

it("rejects malformed, duplicate, unknown, and out-of-order checkpoint rows", async () => {
	const root = await temporaryDirectory("scifact-checkpoint-");
	const output = join(root, "output");
	await mkdir(output);
	const valid = {
		version: SCIFACT_REASONING_CHECKPOINT_VERSION, identity,
		noEvidenceRetrievalRows: [{ claimId: "2", documents }],
		resultRows: [invalid, submitted],
	};
	const cases = [
		{ ...valid, extra: true },
		{ ...valid, noEvidenceRetrievalRows: [{ claimId: "2", documents }, { claimId: "2", documents }] },
		{ ...valid, noEvidenceRetrievalRows: [{ claimId: "10", documents }, { claimId: "2", documents }] },
		{ ...valid, resultRows: [{ ...invalid, outcome: "unknown" }] },
		{ ...valid, resultRows: [{ ...submitted, documents: [{ ...documents[0]!, vector: [1] }] }] },
	];
	for (const value of cases) {
		await writeFile(join(output, "checkpoint.json"), JSON.stringify(value));
		await expect(openSciFactReasoningCheckpoint({ outputDirectory: output, identity, create: false })).rejects.toThrow();
	}
});

it("replaces saves through a same-directory temporary file and preserves the prior checkpoint on write or rename failure", async () => {
	const root = await temporaryDirectory("scifact-checkpoint-");
	const output = join(root, "output");
	const store = await openSciFactReasoningCheckpoint({ outputDirectory: output, identity, create: true });
	const initial = await readFile(join(output, "checkpoint.json"));

	fs.writeFile.mockRejectedValueOnce(new Error("write failed"));
	await expect(store.saveNoEvidenceDocuments("2", documents)).rejects.toThrow("write failed");
	expect(await readFile(join(output, "checkpoint.json"))).toEqual(initial);
	await expect(lstat(join(output, "checkpoint.json.tmp"))).rejects.toThrow();

	fs.rename.mockRejectedValueOnce(new Error("rename failed"));
	await expect(store.saveNoEvidenceDocuments("2", documents)).rejects.toThrow("rename failed");
	expect(await readFile(join(output, "checkpoint.json"))).toEqual(initial);
	await expect(lstat(join(output, "checkpoint.json.tmp"))).rejects.toThrow();

	await store.saveNoEvidenceDocuments("2", documents);
	expect(fs.rename).toHaveBeenCalledWith(join(output, "checkpoint.json.tmp"), join(output, "checkpoint.json"));
});

it("preserves the checkpoint when final publication fails", async () => {
	const root = await temporaryDirectory("scifact-checkpoint-");
	const output = join(root, "output");
	const store = await openSciFactReasoningCheckpoint({ outputDirectory: output, identity, create: true });
	await store.saveResult(invalid);

	fs.writeFile.mockImplementationOnce(fs.realWriteFile!).mockRejectedValueOnce(new Error("metrics write failed"));
	await expect(store.publish({ totals: { claims: 1 } })).rejects.toThrow("metrics write failed");
	expect(await readdir(output)).toEqual(["checkpoint.json"]);
	expect((await openSciFactReasoningCheckpoint({ outputDirectory: output, identity, create: false })).resultRowsByClaimId).toEqual(new Map([["2", invalid]]));
});

it("rejects reentrant and post-publication mutations before disk changes", async () => {
	const root = await temporaryDirectory("scifact-checkpoint-");
	const output = join(root, "output");
	const store = await openSciFactReasoningCheckpoint({ outputDirectory: output, identity, create: true });
	await store.saveResult(invalid);
	let release: (() => void) | undefined;
	const pending = new Promise<void>((resolve) => { release = resolve; });
	fs.writeFile.mockImplementationOnce(async (file, contents) => {
		await fs.realWriteFile!(file, contents);
		await pending;
	});
	const publishing = store.publish({ totals: { claims: 1 } });
	await expect(store.saveResult(submitted)).rejects.toThrow();
	await expect(store.publish({ totals: { claims: 1 } })).rejects.toThrow();
	release!();
	await publishing;
	const files = await readdir(output);
	await expect(store.saveNoEvidenceDocuments("2", documents)).rejects.toThrow();
	await expect(store.saveResult(submitted)).rejects.toThrow();
	await expect(store.publish({ totals: { claims: 1 } })).rejects.toThrow();
	expect(await readdir(output)).toEqual(files);
});

it("does not load the model runtime to validate the prompt version", async () => {
	vi.resetModules();
	vi.doMock("../../src/evaluation/scifact-reasoning-model.js", () => { throw new Error("model runtime loaded"); });
	try {
		await expect(import("../../src/evaluation/scifact-reasoning-checkpoint.js")).resolves.toHaveProperty("openSciFactReasoningCheckpoint");
	} finally {
		vi.doUnmock("../../src/evaluation/scifact-reasoning-model.js");
		vi.resetModules();
	}
});

it("refuses completed or unrelated output directories without clobbering them", async () => {
	for (const names of [["run.jsonl", "metrics.json"], ["keep.txt"]]) {
		const root = await temporaryDirectory("scifact-checkpoint-");
		const output = join(root, "output");
		await mkdir(output);
		for (const name of names) await writeFile(join(output, name), "keep");
		await expect(openSciFactReasoningCheckpoint({ outputDirectory: output, identity, create: true })).rejects.toThrow();
		expect(await readdir(output)).toEqual([...names].sort());
	}
});

it("publishes numeric claim-ID-ordered JSONL and pretty metrics, leaving exactly two files", async () => {
	const root = await temporaryDirectory("scifact-checkpoint-");
	const output = join(root, "output");
	const store = await openSciFactReasoningCheckpoint({ outputDirectory: output, identity, create: true });
	await store.saveResult(submitted);
	await store.saveResult(invalid);
	await store.publish({ identity, totals: { claims: 2 } });

	expect((await readFile(join(output, "run.jsonl"), "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line))).toEqual([
		invalid, submitted,
	]);
	expect(await readFile(join(output, "metrics.json"), "utf8")).toBe(`${JSON.stringify({ identity, totals: { claims: 2 } }, null, 2)}\n`);
	expect(await readdir(output)).toEqual(["metrics.json", "run.jsonl"]);
});

import { lstat, mkdir, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { temporaryDirectory } from "../helpers.js";

const fs = vi.hoisted(() => ({
	writeFile: vi.fn(), rename: vi.fn(),
	realWriteFile: undefined as undefined | typeof import("node:fs/promises").writeFile,
	realRename: undefined as undefined | typeof import("node:fs/promises").rename,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	fs.realWriteFile = actual.writeFile; fs.realRename = actual.rename;
	fs.writeFile.mockImplementation(actual.writeFile); fs.rename.mockImplementation(actual.rename);
	return { ...actual, writeFile: fs.writeFile, rename: fs.rename };
});

import {
	openSciFactE2ECheckpoint, SCIFACT_E2E_CHECKPOINT_VERSION, SCIFACT_E2E_EVALUATOR_VERSION,
	type SciFactE2ECheckpointIdentity, type SciFactE2EResultRow,
} from "../../src/evaluation/scifact-e2e-checkpoint.js";

const identity: SciFactE2ECheckpointIdentity = {
	manifestSha256: "manifest", corpusManifestSha256: "corpus-manifest", queriesSha256: "queries", qrelsSha256: "qrels", verificationSha256: "verification", bundledPolicySha256: "policy", corpusFingerprint: "corpus",
	model: { provider: "provider", model: "model", thinkingLevel: "high" },
	questions: [{ id: "2", question: "Public question 2" }, { id: "10", question: "Public question 10" }], evaluatorVersion: SCIFACT_E2E_EVALUATOR_VERSION,
};
const row = (questionId: "2" | "10"): SciFactE2EResultRow => ({
	questionId, question: `Public question ${questionId}`, kind: "verification", selectionGroup: "random",
	attempt: {
		trace: { searches: [], evidenceReads: { attempts: [], successes: [] }, submissionAttempts: [], submission: { started: false, ended: false }, malformedEvents: [] },
		latencyMs: 12, usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: 0.6 }, failure: "missing_publication",
	},
	score: {
		questionId, selectionGroup: "random", expectedJudgment: "SUPPORT", automaticStance: "UNSCORABLE",
		stanceCorrect: false, citationValid: false, expectedDocumentRetrieved: false, expectedDocumentRetrievedBySearch: [], expectedRationaleAvailable: false,
		correctStanceWithValidCitation: false, searchCount: 0, documentOverlapBySearch: [], chunkOverlapBySearch: [], evidenceReadAttempted: false,
		evidenceReadSucceeded: false, publicationSucceeded: false, latencyMs: 12,
		usage: { inputTokens: 1, outputTokens: 2 }, cost: 0.6,
	},
});

beforeEach(() => {
	fs.writeFile.mockReset(); fs.rename.mockReset();
	fs.writeFile.mockImplementation(fs.realWriteFile!); fs.rename.mockImplementation(fs.realRename!);
});
async function checkpoint(directory: string): Promise<Record<string, unknown>> {
	return JSON.parse(await readFile(join(directory, "checkpoint.json"), "utf8")) as Record<string, unknown>;
}

it("uses the v7 checkpoint and evaluator schema", () => {
	expect(SCIFACT_E2E_CHECKPOINT_VERSION).toBe("scifact-e2e-checkpoint-v7");
	expect(SCIFACT_E2E_EVALUATOR_VERSION).toBe("scifact-e2e-v7");
});

it("round-trips only ended error stages and rejects v6 checkpoints", async () => {
	const root = await temporaryDirectory("scifact-e2e-checkpoint-"); const output = join(root, "output");
	const submission = { started: true, ended: true, outcome: "error" as const, code: "ARCHIVIST_TOOL_FAILED", stage: "citation_reference" as const };
	const result = { ...row("2"), attempt: { ...row("2").attempt, trace: { ...row("2").attempt.trace, submissionAttempts: [submission], submission } } };
	const store = await openSciFactE2ECheckpoint({ outputDirectory: output, identity, create: true });
	await store.saveResult(result);
	expect((await checkpoint(output)).resultRows).toEqual([result]);
	for (const invalidSubmission of [
		{ ...submission, stage: "private provider text" },
		{ ...submission, stage: undefined },
		{ started: true, ended: true, outcome: "validated_final", status: "grounded", stage: "input_validation" },
		{ started: true, ended: true, outcome: "runtime_error", stage: "input_validation" },
	]) {
		const invalid = await checkpoint(output);
		(invalid.resultRows as { attempt: { trace: Record<string, unknown> } }[])[0]!.attempt.trace.submissionAttempts = [invalidSubmission];
		(invalid.resultRows as { attempt: { trace: Record<string, unknown> } }[])[0]!.attempt.trace.submission = invalidSubmission;
		await writeFile(join(output, "checkpoint.json"), JSON.stringify(invalid));
		await expect(openSciFactE2ECheckpoint({ outputDirectory: output, identity, create: false })).rejects.toThrow();
	}
	const v6 = await checkpoint(output); v6.version = "scifact-e2e-checkpoint-v6";
	await writeFile(join(output, "checkpoint.json"), JSON.stringify(v6));
	await expect(openSciFactE2ECheckpoint({ outputDirectory: output, identity, create: false })).rejects.toThrow();
});

it("round-trips bounded submission attempts and rejects unsafe attempt histories", async () => {
	const root = await temporaryDirectory("scifact-e2e-checkpoint-"); const output = join(root, "output");
	const attempts = [
		{ started: true, ended: true, outcome: "error" as const, code: "ARCHIVIST_TOOL_INPUT_INVALID", stage: "input_validation" as const },
		{ started: true, ended: true, outcome: "validated_final" as const, status: "no_evidence" as const, statusMatched: false },
	];
	const result = { ...row("2"), attempt: { ...row("2").attempt, trace: { ...row("2").attempt.trace, submissionAttempts: attempts, submission: attempts[1]! } } };
	const store = await openSciFactE2ECheckpoint({ outputDirectory: output, identity, create: true });
	await store.saveResult(result);
	expect((await checkpoint(output)).resultRows).toEqual([result]);
	for (const mutation of [
		{ submissionAttempts: [...attempts, { started: false, ended: true, outcome: "invalid_result" }], submission: attempts[1] },
		{ submissionAttempts: attempts, submission: attempts[0] },
		{ submissionAttempts: [{ started: false, ended: false }, attempts[1]], submission: attempts[1] },
		{ submissionAttempts: [{ started: true, ended: true, outcome: "error", code: "ARCHIVIST_TOOL_CANCELLED" }], submission: { started: true, ended: true, outcome: "error", code: "ARCHIVIST_TOOL_CANCELLED" } },
		{ submissionAttempts: [{ started: true, ended: true, outcome: "validated_final", status: "grounded", statusMatched: true, code: "ARCHIVIST_TOOL_FAILED" }], submission: { started: true, ended: true, outcome: "validated_final", status: "grounded", statusMatched: true } },
		{ submissionAttempts: [{ started: true, ended: true, outcome: "error", code: "ARCHIVIST_TOOL_FAILED", stage: "unexpected_internal", hidden: "reject" }], submission: { started: true, ended: true, outcome: "error", code: "ARCHIVIST_TOOL_FAILED", stage: "unexpected_internal" } },
	]) {
		const invalid = await checkpoint(output);
		(invalid.resultRows as { attempt: { trace: Record<string, unknown> } }[])[0]!.attempt.trace.submissionAttempts = mutation.submissionAttempts;
		(invalid.resultRows as { attempt: { trace: Record<string, unknown> } }[])[0]!.attempt.trace.submission = mutation.submission;
		await writeFile(join(output, "checkpoint.json"), JSON.stringify(invalid));
		await expect(openSciFactE2ECheckpoint({ outputDirectory: output, identity, create: false })).rejects.toThrow();
	}
});

it("atomically creates before work, orders numeric question IDs, resumes immutable rows", async () => {
	const root = await temporaryDirectory("scifact-e2e-checkpoint-"); const output = join(root, "output");
	await expect(openSciFactE2ECheckpoint({ outputDirectory: output, identity, create: false })).rejects.toThrow();
	await expect(lstat(output)).rejects.toThrow();
	const store = await openSciFactE2ECheckpoint({ outputDirectory: output, identity, create: true });
	expect(await checkpoint(output)).toEqual({ version: SCIFACT_E2E_CHECKPOINT_VERSION, identity, resultRows: [] });
	await store.saveResult(row("10")); await store.saveResult(row("2"));
	expect((await checkpoint(output)).resultRows).toEqual([row("2"), row("10")]);
	const saved = row("2");
	(saved.attempt.trace.malformedEvents as string[]).push("mutated");
	expect(store.resultRowsByQuestionId.get("2")).toEqual(row("2"));
	expect((await openSciFactE2ECheckpoint({ outputDirectory: output, identity, create: false })).resultRowsByQuestionId).toEqual(new Map([["2", row("2")], ["10", row("10")]]));
});

it("persists an evidence-read attempt with its successful read", async () => {
	const root = await temporaryDirectory("scifact-e2e-checkpoint-"); const output = join(root, "output");
	const result = { ...row("2"), attempt: { ...row("2").attempt, trace: { searches: [], evidenceReads: { attempts: [{ queryRunId: "run-1", evidenceId: "evidence-1" }], successes: [{ queryRunId: "run-1", evidenceId: "evidence-1", documentId: "document-1", mnemonic: "blue-sky-arch-0001" }] }, submissionAttempts: [], submission: { started: false, ended: false as const }, malformedEvents: [] } } };
	const store = await openSciFactE2ECheckpoint({ outputDirectory: output, identity, create: true });
	await store.saveResult(result);
	expect((await checkpoint(output)).resultRows).toEqual([result]);
});

it("round-trips every v7-permitted submission state", async () => {
	const states = [
		{ started: false, ended: false }, { started: true, ended: false },
		{ started: false, ended: true, outcome: "validated_final", status: "grounded" },
		{ started: true, ended: true, outcome: "validated_final", status: "grounded" },
		{ started: true, ended: true, outcome: "validated_final", status: "partial", statusMatched: false },
		{ started: true, ended: true, outcome: "error", code: "ARCHIVIST_TOOL_FAILED", stage: "unexpected_internal" }, { started: false, ended: true, outcome: "error", code: "ARCHIVIST_TOOL_INPUT_INVALID", stage: "input_validation" },
		{ started: true, ended: true, outcome: "cancelled", code: "ARCHIVIST_TOOL_CANCELLED" }, { started: false, ended: true, outcome: "cancelled", code: "ARCHIVIST_TOOL_CANCELLED" },
		{ started: true, ended: true, outcome: "runtime_error" }, { started: false, ended: true, outcome: "runtime_error" },
		{ started: false, ended: true, outcome: "invalid_result" }, { started: true, ended: true, outcome: "invalid_result" },
	] as const;
	for (const [index, submission] of states.entries()) {
		const root = await temporaryDirectory(`scifact-e2e-checkpoint-${index}-`); const output = join(root, "output");
		const store = await openSciFactE2ECheckpoint({ outputDirectory: output, identity, create: true });
		const submissionAttempts = submission.started || submission.ended ? [submission] : [];
		const result = { ...row("2"), attempt: { ...row("2").attempt, trace: { ...row("2").attempt.trace, submissionAttempts, submission: submission as SciFactE2EResultRow["attempt"]["trace"]["submission"] } } };
		await store.saveResult(result);
		expect((await checkpoint(output)).resultRows).toEqual([result]);
	}
});

it("rejects an unmatched validated submission without publication", async () => {
	const root = await temporaryDirectory("scifact-e2e-checkpoint-"); const output = join(root, "output");
	const submission = { started: true, ended: true, outcome: "validated_final" as const, status: "no_evidence" as const, statusMatched: true };
	const invalid = { ...row("2"), attempt: { ...row("2").attempt, trace: { ...row("2").attempt.trace, submissionAttempts: [submission], submission } } };
	const store = await openSciFactE2ECheckpoint({ outputDirectory: output, identity, create: true });
	await expect(store.saveResult(invalid)).rejects.toThrow();
});

it("rejects unknown and contradictory submission diagnostics", async () => {
	const root = await temporaryDirectory("scifact-e2e-checkpoint-"); const output = join(root, "output");
	const store = await openSciFactE2ECheckpoint({ outputDirectory: output, identity, create: true });
	await store.saveResult(row("2"));
	for (const submission of [
		{ started: false, ended: false, extra: true },
		{ started: true, ended: true, outcome: "validated_final", status: "grounded", code: "ARCHIVIST_TOOL_FAILED" },
		{ started: true, ended: true, outcome: "error" },
		{ started: true, ended: true, outcome: "error", code: "ARCHIVIST_TOOL_CANCELLED" },
		{ started: true, ended: true, outcome: "error", code: "ARCHIVIST_TOOL_FAILED", status: "grounded" },
		{ started: true, ended: true, outcome: "cancelled", code: "ARCHIVIST_TOOL_FAILED" },
		{ started: true, ended: true, outcome: "cancelled", code: "ARCHIVIST_TOOL_CANCELLED", status: "grounded" },
		{ started: true, ended: true, outcome: "runtime_error", code: "ARCHIVIST_TOOL_FAILED" },
		{ started: true, ended: true, outcome: "runtime_error", status: "grounded" },
		{ started: true, ended: true, outcome: "invalid_result", code: "ARCHIVIST_TOOL_FAILED" },
		{ started: true, ended: true, outcome: "invalid_result", status: "grounded" },
		{ started: false, ended: true, outcome: "validated_final", status: "grounded", statusMatched: true },
		{ started: true, ended: true, outcome: "validated_final" },
	]) {
		const invalid = await checkpoint(output);
		(invalid.resultRows as { attempt: { trace: { submission: Record<string, unknown> } } }[])[0]!.attempt.trace.submission = submission;
		await writeFile(join(output, "checkpoint.json"), JSON.stringify(invalid));
		await expect(openSciFactE2ECheckpoint({ outputDirectory: output, identity, create: false })).rejects.toThrow();
	}
});

it("recovers owned temporary files only on confirmed resume", async () => {
	const root = await temporaryDirectory("scifact-e2e-checkpoint-"); const output = join(root, "output");
	const store = await openSciFactE2ECheckpoint({ outputDirectory: output, identity, create: true }); await store.saveResult(row("2"));
	const bytes = await readFile(join(output, "checkpoint.json"));
	await Promise.all([writeFile(join(output, "checkpoint.json.tmp"), bytes), writeFile(join(output, "run.jsonl"), "partial\n"), writeFile(join(output, "metrics.json.tmp"), "partial\n")]);
	await expect(openSciFactE2ECheckpoint({ outputDirectory: output, identity, create: false })).resolves.toBeDefined();
	expect(await readdir(output)).toEqual(["checkpoint.json", "checkpoint.json.tmp", "metrics.json.tmp", "run.jsonl"]);
	await expect(openSciFactE2ECheckpoint({ outputDirectory: output, identity, create: true })).resolves.toBeDefined();
	expect(await readdir(output)).toEqual(["checkpoint.json"]);
});

it("rejects stale identity, malformed keys, symlinks, and non-files without clobbering", async () => {
	const root = await temporaryDirectory("scifact-e2e-checkpoint-"); const output = join(root, "output");
	await openSciFactE2ECheckpoint({ outputDirectory: output, identity, create: true }); const bytes = await readFile(join(output, "checkpoint.json"));
	for (const mismatch of [
		{ ...identity, manifestSha256: "wrong" }, { ...identity, corpusManifestSha256: "wrong" }, { ...identity, queriesSha256: "wrong" }, { ...identity, qrelsSha256: "wrong" }, { ...identity, verificationSha256: "wrong" }, { ...identity, bundledPolicySha256: "wrong" }, { ...identity, corpusFingerprint: "wrong" },
		{ ...identity, model: { ...identity.model, model: "wrong" } }, { ...identity, model: { ...identity.model, thinkingLevel: "low" } },
		{ ...identity, questions: [...identity.questions].reverse() }, { ...identity, evaluatorVersion: "wrong" as SciFactE2ECheckpointIdentity["evaluatorVersion"] },
	]) await expect(openSciFactE2ECheckpoint({ outputDirectory: output, identity: mismatch, create: false })).rejects.toThrow();
	expect(await readFile(join(output, "checkpoint.json"))).toEqual(bytes);
	await writeFile(join(output, "checkpoint.json"), JSON.stringify({ version: SCIFACT_E2E_CHECKPOINT_VERSION, identity, resultRows: [row("2")], extra: true }));
	await expect(openSciFactE2ECheckpoint({ outputDirectory: output, identity, create: false })).rejects.toThrow();
	await mkdir(join(root, "link-output")); await writeFile(join(root, "target"), "x");
	await symlink(join(root, "target"), join(root, "link-output", "checkpoint.json"));
	await expect(openSciFactE2ECheckpoint({ outputDirectory: join(root, "link-output"), identity, create: false })).rejects.toThrow();
});

it("preserves the checkpoint through atomic save/publication failures and closes only after publication", async () => {
	const root = await temporaryDirectory("scifact-e2e-checkpoint-"); const output = join(root, "output");
	const store = await openSciFactE2ECheckpoint({ outputDirectory: output, identity, create: true }); const initial = await readFile(join(output, "checkpoint.json"));
	fs.rename.mockRejectedValueOnce(new Error("rename failed"));
	await expect(store.saveResult(row("2"))).rejects.toThrow("rename failed"); expect(await readFile(join(output, "checkpoint.json"))).toEqual(initial);
	await store.saveResult(row("2"));
	await expect(store.publish({ totals: { questions: 1 } })).rejects.toThrow("incomplete");
	expect(await readdir(output)).toEqual(["checkpoint.json"]);
	await store.saveResult(row("10"));
	fs.writeFile.mockImplementationOnce(fs.realWriteFile!).mockRejectedValueOnce(new Error("metrics failed"));
	await expect(store.publish({ totals: { questions: 2 } })).rejects.toThrow("metrics failed");
	expect(await readdir(output)).toEqual(["checkpoint.json"]);
	await store.publish({ totals: { questions: 2 } });
	expect(await readdir(output)).toEqual(["metrics.json", "run.jsonl"]);
	await expect(store.saveResult(row("10"))).rejects.toThrow();
	await expect(openSciFactE2ECheckpoint({ outputDirectory: output, identity, create: true })).rejects.toThrow();
});

it("returns defensive result copies and publishes only private rows", async () => {
	const root = await temporaryDirectory("scifact-e2e-checkpoint-"); const output = join(root, "output");
	const store = await openSciFactE2ECheckpoint({ outputDirectory: output, identity, create: true });
	await store.saveResult(row("2")); await store.saveResult(row("10"));
	const exposed = store.resultRowsByQuestionId as Map<string, SciFactE2EResultRow>;
	exposed.delete("10"); (exposed.get("2")!.attempt.trace.malformedEvents as string[]).push("mutated");
	expect(store.resultRowsByQuestionId).toEqual(new Map([["2", row("2")], ["10", row("10")]]));
	expect(await checkpoint(output)).toMatchObject({ resultRows: [row("2"), row("10")] });
	await store.publish({ totals: { questions: 2 } });
	expect((await readFile(join(output, "run.jsonl"), "utf8"))).not.toContain("mutated");
});

it("persists only complete natural scoring flags", async () => {
	const root = await temporaryDirectory("scifact-e2e-checkpoint-"); const output = join(root, "output");
	const naturalIdentity = { ...identity, questions: [{ id: "21", question: "Public natural question" }] };
	const store = await openSciFactE2ECheckpoint({ outputDirectory: output, identity: naturalIdentity, create: true });
	const natural = { questionId: "21", question: "Public natural question", kind: "natural" as const, selectionGroup: "natural" as const, attempt: row("2").attempt, natural: { publicationSucceeded: true, expectedDocumentRetrieved: true, expectedDocumentRetrievedBySearch: [true], citationValid: false, searchCount: 1, evidenceReadAttempted: true, evidenceReadSucceeded: false } };
	await expect(store.saveResult(natural)).resolves.toBeUndefined();
	await expect(store.saveResult({ ...natural, natural: { ...natural.natural, searchCount: -1 } })).rejects.toThrow();
});

it("rejects contradictory accepted-answer and failure checkpoint rows", async () => {
	const root = await temporaryDirectory("scifact-e2e-checkpoint-"); const output = join(root, "output"); await mkdir(output);
	const accepted = { status: "no_evidence", sections: [], limitations: ["No evidence."] };
	const valid = {
		...row("2"), attempt: { trace: { searches: [], evidenceReads: { attempts: [], successes: [] }, submissionAttempts: [{ started: true, ended: true, outcome: "validated_final", status: "no_evidence", statusMatched: true }], submission: { started: true, ended: true, outcome: "validated_final", status: "no_evidence", statusMatched: true }, publication: { answer: accepted, rendered: "No evidence.", status: "no_evidence" }, malformedEvents: [] }, answer: accepted, latencyMs: 12, usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: 0.6 } },
	};
	for (const corrupt of [
		{ ...valid, attempt: { ...valid.attempt, trace: { ...valid.attempt.trace, publication: { ...valid.attempt.trace.publication, status: "grounded" } } } },
		{ ...valid, attempt: { ...valid.attempt, trace: { ...valid.attempt.trace, submissionAttempts: [{ started: true, ended: true, outcome: "error", code: "ARCHIVIST_TOOL_FAILED" }], submission: { started: true, ended: true, outcome: "error", code: "ARCHIVIST_TOOL_FAILED" } } } },
		{ ...valid, attempt: { ...valid.attempt, trace: { ...valid.attempt.trace, submissionAttempts: [{ started: false, ended: true, outcome: "validated_final", status: "no_evidence" }], submission: { started: false, ended: true, outcome: "validated_final", status: "no_evidence" } } } },
		{ ...valid, attempt: { ...valid.attempt, answer: { ...accepted, status: "grounded" } } },
		{ ...valid, attempt: { ...valid.attempt, trace: { ...valid.attempt.trace, publication: { ...valid.attempt.trace.publication, rendered: "" } } } },
		{ ...valid, attempt: { ...valid.attempt, answer: undefined, failure: undefined } },
		{ ...valid, attempt: { ...valid.attempt, failure: "missing_publication" } },
	]) {
		await writeFile(join(output, "checkpoint.json"), JSON.stringify({ version: SCIFACT_E2E_CHECKPOINT_VERSION, identity, resultRows: [corrupt] }));
		await expect(openSciFactE2ECheckpoint({ outputDirectory: output, identity, create: false })).rejects.toThrow();
	}
});

it("rejects a result row whose public question differs from checkpoint identity", async () => {
	const root = await temporaryDirectory("scifact-e2e-checkpoint-"); const output = join(root, "output");
	const store = await openSciFactE2ECheckpoint({ outputDirectory: output, identity, create: true });
	await expect(store.saveResult({ ...row("2"), question: "Different public question" })).rejects.toThrow();
});

it("rejects duplicate, invalid, and busy writes before disk changes", async () => {
	const root = await temporaryDirectory("scifact-e2e-checkpoint-"); const output = join(root, "output");
	const store = await openSciFactE2ECheckpoint({ outputDirectory: output, identity, create: true });
	await expect(store.saveResult({ ...row("2"), questionId: "3" } as SciFactE2EResultRow)).rejects.toThrow();
	await store.saveResult(row("2")); await expect(store.saveResult(row("2"))).rejects.toThrow();
	let release: (() => void) | undefined; const pending = new Promise<void>((resolve) => { release = resolve; });
	fs.writeFile.mockImplementationOnce(async (file, contents) => { await fs.realWriteFile!(file, contents); await pending; });
	const saving = store.saveResult(row("10")); await expect(store.publish({})).rejects.toThrow(); release!(); await saving;
});

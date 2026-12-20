import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

const filesystem = vi.hoisted(() => ({
	writeFile: vi.fn(),
	realWriteFile: undefined as undefined | typeof import("node:fs/promises").writeFile,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	filesystem.realWriteFile = actual.writeFile;
	filesystem.writeFile.mockImplementation(actual.writeFile);
	return { ...actual, writeFile: filesystem.writeFile };
});
import type { ArchivistContainer } from "../../src/app/container.js";
import { createLayer2Fingerprint } from "../../src/config/fingerprint.js";
import type { ChunkId, DocumentId, ReadyDocumentVersion, VectorHit, VersionId } from "../../src/domain/contracts.js";
import type { SciFactReasoningPassage } from "../../src/evaluation/scifact-reasoning-evidence.js";
import type { SciFactJudge, SciFactModelAttempt } from "../../src/evaluation/scifact-reasoning-model.js";
import type { SciFactReasoningSource } from "../../src/evaluation/scifact-reasoning-source.js";
import { runSciFactReasoning } from "../../src/evaluation/scifact-reasoning.js";
import type { LoadedSciFactRetrievalRun } from "../../src/evaluation/scifact-retrieval-run.js";
import type { SciFactCorpusSource, SciFactSplitSource } from "../../src/evaluation/scifact-source.js";
import { temporaryDirectory } from "../helpers.js";

const fingerprint = createLayer2Fingerprint();
const model = { provider: "fake-model", model: "fixture-model", thinkingLevel: "high" };

function version(sourceId: string): ReadyDocumentVersion {
	return {
		batchLabel: "Fixture",
		documentId: `document-${sourceId}` as DocumentId, versionId: `version-${sourceId}` as VersionId,
		mnemonic: `mnemonic-${sourceId}`, normalizedName: `${sourceId}.md`, displayName: `${sourceId}.md`,
		contentHash: `hash-${sourceId}`, mediaType: "text/markdown", expectedChunkCount: 1,
		indexFingerprint: fingerprint.value, state: "ready", actualChunkCount: 1,
	};
}

function hit(sourceId: string, score: number): VectorHit {
	return {
		rowId: `row-${sourceId}`, documentId: `ignored-${sourceId}` as DocumentId, versionId: `version-${sourceId}` as VersionId,
		chunkId: `chunk-${sourceId}` as ChunkId, text: `private passage ${sourceId}`, headingPath: [], characterStart: 0,
		characterEnd: 1, lineStart: 1, lineEnd: 1, contentHash: `private-${sourceId}`, chunkingVersion: fingerprint.chunkingVersion,
		indexFingerprint: fingerprint.value, score,
	};
}

async function fixture(documentCount = 10): Promise<{
	readonly corpus: SciFactCorpusSource;
	readonly split: SciFactSplitSource;
	readonly reasoning: SciFactReasoningSource;
	readonly retrieval: LoadedSciFactRetrievalRun;
	readonly active: readonly ReadyDocumentVersion[];
	readonly outputDirectory: string;
}> {
	const root = await temporaryDirectory("scifact-reasoning-");
	const documents = Array.from({ length: documentCount }, (_, index) => ({
		sourceId: String(index + 1), normalizedName: `${index + 1}.md`, absolutePath: join(root, `${index + 1}.md`), contentHash: `hash-${index + 1}`,
	}));
	const ranked = documents.slice(0, 10).map((document, index) => ({ documentId: document.sourceId, rank: index + 1, score: 10 - index, bestChunkId: `chunk-${document.sourceId}` }));
	const queries = ["20", "3", "1"].map((queryId) => ({ queryId, text: `private claim ${queryId}`, relevantDocumentIds: queryId === "3" ? ["1"] : [] }));
	return {
		corpus: { root, documents, batches: [documents.map((document) => document.absolutePath)], manifestSha256: "manifest" },
		split: { split: "smoke", queries, queriesSha256: "queries", qrelsSha256: "qrels" },
		reasoning: {
			split: "smoke", verificationSha256: "verification", claims: [
				{ claimId: "20", text: "private claim 20", expectedJudgment: "NOT_ENOUGH_EVIDENCE", evidence: [] },
				{ claimId: "3", text: "private claim 3", expectedJudgment: "SUPPORT", evidence: [{ documentId: "1", label: "SUPPORT", rationaleSets: [["public rationale"]] }] },
				{ claimId: "1", text: "private claim 1", expectedJudgment: "NOT_ENOUGH_EVIDENCE", evidence: [] },
			],
		},
		retrieval: {
			directory: join(root, "retrieval"), runSha256: "run", metricsSha256: "metrics", embedding: { provider: "fake", model: "dense" },
			rowsByClaimId: new Map([
				["3", { claimId: "3", status: "success", latencyMs: 1, documents: ranked }],
				["1", { claimId: "1", status: "excluded_no_evidence", documents: [] }],
				["20", { claimId: "20", status: "excluded_no_evidence", documents: [] }],
			]),
		},
		active: documents.map((document) => version(document.sourceId)), outputDirectory: join(root, "output"),
	};
}

function fakeApp(active: readonly ReadyDocumentVersion[], hits = Array.from({ length: 10 }, (_, index) => hit(String(index + 1), 10 - index))) {
	const searchCalls: { text: string; limit: number }[] = [];
	const app = {
		layout: { lanceDbDir: "private-lance-directory" },
		registry: { async readFingerprint() { return fingerprint; }, async listManagedActiveVersions() { return active; } },
		denseRetrieval: { provider: "fake", model: "dense", fingerprint, credential: "private-credential", async search(text: string, limit: number) { searchCalls.push({ text, limit }); return hits; } },
		check: vi.fn(async () => ({ embeddingCredential: "ready", conversationalCredential: "ready" })),
	} as unknown as Pick<ArchivistContainer, "layout" | "registry" | "denseRetrieval" | "check">;
	return { app, searchCalls };
}

function passageLoader(calls: string[], failOn?: string) {
	return async (input: { readonly documents: readonly { readonly documentId: string; readonly rank: number; readonly score: number; readonly bestChunkId: string }[] }): Promise<readonly SciFactReasoningPassage[]> => {
		const claimId = input.documents[0]!.documentId;
		calls.push(claimId);
		if (failOn === claimId) throw new Error("passages failed");
		return input.documents.map((document) => ({ ...document, headingPath: ["public"], text: "public rationale" }));
	};
}

function judge(attempts: readonly SciFactModelAttempt[], calls: string[]): SciFactJudge {
	let index = 0;
	return { identity: model, async judge(claim) { calls.push(claim.claimId); return attempts[index++]!; } };
}

const support: SciFactModelAttempt = { outcome: "submitted", submission: { judgment: "SUPPORT", explanation: "public explanation", citations: [{ documentId: "1", chunkId: "chunk-1", quote: "public rationale" }] }, latencyMs: 4, usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, cost: 0.5 } };
const abstain: SciFactModelAttempt = { outcome: "submitted", submission: { judgment: "NOT_ENOUGH_EVIDENCE", explanation: "public explanation", citations: [] }, latencyMs: 2, usage: { input: 2, output: 3, cacheRead: 4, cacheWrite: 5, reasoning: 6, cost: 1 } };

function input(data: Awaited<ReturnType<typeof fixture>>, app: Pick<ArchivistContainer, "layout" | "registry" | "denseRetrieval" | "check">, judge_: SciFactJudge, loadPassages: ReturnType<typeof passageLoader>) {
	return { corpus: data.corpus, split: data.split, reasoning: data.reasoning, retrieval: data.retrieval, app, judge: judge_, outputDirectory: data.outputDirectory, confirmProviderCost: true, archivistVersion: "9.8.7", loadPassages };
}

it("previews validated checkpoint work without provider calls or output", async () => {
	const data = await fixture();
	const { app, searchCalls } = fakeApp(data.active);
	const judgeCalls: string[] = [];
	const passageCalls: string[] = [];
	await expect(runSciFactReasoning({ ...input(data, app, judge([abstain, support, abstain], judgeCalls), passageLoader(passageCalls)), confirmProviderCost: false })).resolves.toEqual({
		kind: "confirmation_required", total: 3, evidence: 1, noEvidence: 2, completed: 0, remaining: 3, noEvidenceEmbeddingsRequired: 2, model,
	});
	expect(searchCalls).toEqual([]);
	expect(judgeCalls).toEqual([]);
	expect(passageCalls).toEqual([]);
});

it("gates provider work on both ready credentials", async () => {
	for (const health of [{ embeddingCredential: "missing", conversationalCredential: "ready" }, { embeddingCredential: "ready", conversationalCredential: "invalid" }]) {
		const data = await fixture();
		const { app, searchCalls } = fakeApp(data.active);
		(app.check as ReturnType<typeof vi.fn>).mockResolvedValue(health);
		const calls: string[] = [];
		await expect(runSciFactReasoning(input(data, app, judge([abstain], calls), passageLoader([])))).rejects.toThrow("credentials are not ready");
		expect(searchCalls).toEqual([]);
		expect(calls).toEqual([]);
	}
});

it("runs numeric claims sequentially, checkpoints no-evidence retrieval, and publishes redacted metrics", async () => {
	const data = await fixture();
	const { app, searchCalls } = fakeApp(data.active);
	const judgeCalls: string[] = [];
	const passageCalls: string[] = [];
	await expect(runSciFactReasoning(input(data, app, judge([abstain, support, abstain], judgeCalls), passageLoader(passageCalls)))).resolves.toEqual({ kind: "completed", total: 3, evidence: 1, noEvidence: 2 });
	expect(judgeCalls).toEqual(["1", "3", "20"]);
	expect(searchCalls).toEqual([{ text: "private claim 1", limit: 100 }, { text: "private claim 20", limit: 100 }]);
	const rows = (await readFile(join(data.outputDirectory, "run.jsonl"), "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line));
	expect(rows.map((row) => row.claimId)).toEqual(["1", "3", "20"]);
	expect(rows[1].score).toMatchObject({ decisionCorrect: true, jointCorrect: true });
	const metrics = JSON.parse(await readFile(join(data.outputDirectory, "metrics.json"), "utf8"));
	expect(metrics).toMatchObject({ split: "smoke", sourceDigests: { manifestSha256: "manifest", queriesSha256: "queries", qrelsSha256: "qrels", verificationSha256: "verification" }, retrievalDigests: { runSha256: "run", metricsSha256: "metrics" }, indexFingerprint: fingerprint.value, embedding: { provider: "fake", model: "dense" }, conversationalModel: model, promptVersion: "scifact-reasoning-v1", versions: { archivist: "9.8.7" }, counts: { total: 3, evidence: 1, noEvidence: 2, submitted: 3, invalidModelOutput: 0, falseAssertions: 0 }, labels: { expected: { SUPPORT: 1, CONTRADICT: 0, NOT_ENOUGH_EVIDENCE: 2 }, submitted: { SUPPORT: 1, CONTRADICT: 0, NOT_ENOUGH_EVIDENCE: 2 } }, rates: { threeWayAccuracy: 1, evidenceAccuracy: 1, correctAbstention: 1, falseAssertion: 0, validCitations: 1, evidencePaperCitations: 1, completeRationaleCitations: 1, jointAccuracy: 1 }, latencyMs: { p50: 2, p95: 4, max: 4 }, usage: { input: 5, output: 8, cacheRead: 11, cacheWrite: 14, reasoning: 12, cost: 2.5 } });
	expect(await readdir(data.outputDirectory)).toEqual(["metrics.json", "run.jsonl"]);
	for (const privateValue of ["private claim", "private passage", "private-lance-directory", "private-credential"]) {
		expect(JSON.stringify(rows)).not.toContain(privateValue);
		expect(JSON.stringify(metrics)).not.toContain(privateValue);
	}
});

it("counts false SUPPORT and CONTRADICT assertions on no-evidence claims and nulls zero-denominator rates", async () => {
	const data = await fixture();
	const reasoning = { ...data.reasoning, claims: data.reasoning.claims.filter((claim) => claim.claimId !== "3") };
	const split = { ...data.split, queries: data.split.queries.filter((query) => query.queryId !== "3") };
	const retrieval = { ...data.retrieval, rowsByClaimId: new Map(data.retrieval.rowsByClaimId) };
	retrieval.rowsByClaimId.delete("3");
	const { app } = fakeApp(data.active);
	const falseSupport = { ...support, submission: { ...support.submission, judgment: "SUPPORT" as const } };
	const falseContradict = { ...support, submission: { ...support.submission, judgment: "CONTRADICT" as const } };
	await runSciFactReasoning({ ...input(data, app, judge([falseSupport, falseContradict], []), passageLoader([])), reasoning, split, retrieval });
	const metrics = JSON.parse(await readFile(join(data.outputDirectory, "metrics.json"), "utf8"));
	expect(metrics.counts.falseAssertions).toBe(2);
	expect(metrics.rates).toMatchObject({ threeWayAccuracy: 0, evidenceAccuracy: null, correctAbstention: 0, falseAssertion: 1, validCitations: null, evidencePaperCitations: null, completeRationaleCitations: null, jointAccuracy: null });
});

it("rejects stale checkpoint provenance before provider work in preview and confirmed modes", async () => {
	const data = await fixture();
	const first = fakeApp(data.active);
	const failingJudge: SciFactJudge = { identity: model, async judge(claim) { if (claim.claimId === "3") throw new Error("stop"); return abstain; } };
	await expect(runSciFactReasoning(input(data, first.app, failingJudge, passageLoader([])))).rejects.toThrow("stop");
	const checkpointPath = join(data.outputDirectory, "checkpoint.json");
	const checkpoint = JSON.parse(await readFile(checkpointPath, "utf8"));
	checkpoint.noEvidenceRetrievalRows[0].documents[0].documentId = "999";
	await writeFile(checkpointPath, JSON.stringify(checkpoint));
	for (const confirmProviderCost of [false, true]) {
		const resumed = fakeApp(data.active);
		const calls: string[] = [];
		await expect(runSciFactReasoning({ ...input(data, resumed.app, judge([support], calls), passageLoader([])), confirmProviderCost })).rejects.toThrow("Invalid SciFact reasoning checkpoint claim");
		expect(resumed.searchCalls).toEqual([]);
		expect(calls).toEqual([]);
	}
	checkpoint.noEvidenceRetrievalRows[0].documents[0].documentId = "1";
	checkpoint.resultRows[0].documents[0].bestChunkId = "stale-chunk";
	await writeFile(checkpointPath, JSON.stringify(checkpoint));
	const resumed = fakeApp(data.active);
	await expect(runSciFactReasoning({ ...input(data, resumed.app, judge([support], []), passageLoader([])), confirmProviderCost: false })).rejects.toThrow("Invalid SciFact reasoning checkpoint claim");
	expect(resumed.searchCalls).toEqual([]);
});

it("passes only claim ID and text to the judge", async () => {
	const data = await fixture();
	const { app } = fakeApp(data.active);
	const captured: unknown[] = [];
	const fakeJudge: SciFactJudge = { identity: model, async judge(claim) { captured.push(claim); return abstain; } };
	await runSciFactReasoning(input(data, app, fakeJudge, passageLoader([])));
	expect(captured).toEqual([{ claimId: "1", text: "private claim 1" }, { claimId: "3", text: "private claim 3" }, { claimId: "20", text: "private claim 20" }]);
});

it("checkpoints no-evidence top-ten retrieval before invoking its judge", async () => {
	const data = await fixture(11);
	const hits = [hit("11", 99), ...Array.from({ length: 10 }, (_, index) => hit(String(index + 1), 10 - index))];
	const { app } = fakeApp(data.active, hits);
	const fakeJudge: SciFactJudge = { identity: model, async judge(claim) {
		if (claim.claimId === "1") {
			const checkpoint = JSON.parse(await readFile(join(data.outputDirectory, "checkpoint.json"), "utf8"));
			expect(checkpoint.noEvidenceRetrievalRows[0].documents).toHaveLength(10);
			expect(checkpoint.noEvidenceRetrievalRows[0].documents[0]).toMatchObject({ documentId: "11", rank: 1, score: 99 });
		}
		return abstain;
	} };
	await runSciFactReasoning(input(data, app, fakeJudge, passageLoader([])));
});

it("executes judges one at a time in numeric claim order", async () => {
	const data = await fixture();
	const { app } = fakeApp(data.active);
	const calls: string[] = [];
	let active = 0;
	let maximum = 0;
	const fakeJudge: SciFactJudge = { identity: model, async judge(claim) {
		calls.push(claim.claimId);
		active += 1;
		maximum = Math.max(maximum, active);
		await Promise.resolve();
		active -= 1;
		return abstain;
	} };
	await runSciFactReasoning(input(data, app, fakeJudge, passageLoader([])));
	expect(calls).toEqual(["1", "3", "20"]);
	expect(maximum).toBe(1);
});

it("stops dense, passage, and invalid-latency failures with a readable checkpoint", async () => {
	const cases = [
		{
			name: "dense", configure: (data: Awaited<ReturnType<typeof fixture>>, app: ReturnType<typeof fakeApp>) => {
				(app.app.denseRetrieval as unknown as { search(): Promise<never> }).search = async () => { throw new Error("dense failed"); };
				return { judge: judge([abstain], []), loadPassages: passageLoader([]), error: "dense failed", rows: 0 };
			},
		},
		{
			name: "passages", configure: (_data: Awaited<ReturnType<typeof fixture>>, _app: ReturnType<typeof fakeApp>) => ({
				judge: judge([abstain], []), loadPassages: async () => { throw new Error("passages failed"); }, error: "passages failed", rows: 1,
			}),
		},
		{
			name: "latency", configure: (_data: Awaited<ReturnType<typeof fixture>>, _app: ReturnType<typeof fakeApp>) => ({
				judge: judge([{ ...abstain, latencyMs: -1 }], []), loadPassages: passageLoader([]), error: "Invalid SciFact checkpoint latency", rows: 1,
			}),
		},
	];
	for (const testCase of cases) {
		const data = await fixture();
		const app = fakeApp(data.active);
		const configured = testCase.configure(data, app);
		await expect(runSciFactReasoning(input(data, app.app, configured.judge, configured.loadPassages as ReturnType<typeof passageLoader>))).rejects.toThrow(configured.error);
		const checkpoint = JSON.parse(await readFile(join(data.outputDirectory, "checkpoint.json"), "utf8"));
		expect(checkpoint.noEvidenceRetrievalRows).toHaveLength(configured.rows);
		expect(checkpoint.resultRows).toEqual([]);
	}
});

it("rejects a checkpoint save failure without changing the last valid checkpoint", async () => {
	const data = await fixture();
	const { app } = fakeApp(data.active);
	let checkpointWrites = 0;
	let lastValid: Buffer | undefined;
	const fakeJudge: SciFactJudge = { identity: model, async judge(claim) {
		if (claim.claimId === "1") lastValid = await readFile(join(data.outputDirectory, "checkpoint.json"));
		return abstain;
	} };
	filesystem.writeFile.mockImplementation(async (file, contents) => {
		if (String(file).endsWith("checkpoint.json.tmp") && ++checkpointWrites === 3) throw new Error("checkpoint save failed");
		return filesystem.realWriteFile!(file, contents);
	});
	try {
		await expect(runSciFactReasoning(input(data, app, fakeJudge, passageLoader([])))).rejects.toThrow("checkpoint save failed");
		expect(await readFile(join(data.outputDirectory, "checkpoint.json"))).toEqual(lastValid);
		await expect(runSciFactReasoning({ ...input(data, app, judge([support], []), passageLoader([])), confirmProviderCost: false })).resolves.toMatchObject({ completed: 0 });
	} finally {
		filesystem.writeFile.mockImplementation(filesystem.realWriteFile!);
	}
});

it("resumes saved rows and continues after invalid model output", async () => {
	const data = await fixture();
	const first = fakeApp(data.active);
	const invalid: SciFactModelAttempt = { outcome: "invalid_model_output", reason: "missing_submission", latencyMs: 1, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 } };
	const failingJudge: SciFactJudge = { identity: model, async judge(claim) { if (claim.claimId === "3") throw new Error("provider failed"); return invalid; } };
	await expect(runSciFactReasoning(input(data, first.app, failingJudge, passageLoader([])))).rejects.toThrow("provider failed");
	const second = fakeApp(data.active);
	await expect(runSciFactReasoning(input(data, second.app, judge([support, abstain], []), passageLoader([])))).resolves.toMatchObject({ kind: "completed" });
	expect(second.searchCalls).toEqual([{ text: "private claim 20", limit: 100 }]);
	const rows = (await readFile(join(data.outputDirectory, "run.jsonl"), "utf8")).trimEnd().split("\n").map((line) => JSON.parse(line));
	expect(rows[0]).toMatchObject({ claimId: "1", outcome: "invalid_model_output" });
});

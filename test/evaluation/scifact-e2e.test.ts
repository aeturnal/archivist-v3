import { lstat, mkdir, readdir, symlink } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { ArchivistContainer } from "../../src/app/container.js";
import { createLayer2Fingerprint } from "../../src/config/fingerprint.js";
import type { ReadyDocumentVersion } from "../../src/domain/contracts.js";
import type { SciFactE2EManifest } from "../../src/evaluation/scifact-e2e-manifest.js";
import type { SciFactE2ERunner } from "../../src/evaluation/scifact-e2e-session.js";
import type { SciFactReasoningSource } from "../../src/evaluation/scifact-reasoning-source.js";
import type { SciFactCorpusSource, SciFactSplitSource } from "../../src/evaluation/scifact-source.js";
import { temporaryDirectory } from "../helpers.js";
import { runSciFactE2E } from "../../src/evaluation/scifact-e2e.js";

const fingerprint = createLayer2Fingerprint();
const model = { provider: "test", model: "test-model", thinkingLevel: "medium" } as const;

function questions(): SciFactE2EManifest["questions"] {
	const verification = Array.from({ length: 20 }, (_, index) => ({
		id: String(index + 1), kind: "verification" as const,
		selectionGroup: index < 10 ? "random" as const : "difficult" as const,
		claimId: String(index + 1), question: `Public question ${index + 1}`,
		expectedJudgment: index < 7 ? "SUPPORT" as const : index < 14 ? "CONTRADICT" as const : "NOT_ENOUGH_EVIDENCE" as const,
		expectedDocumentIds: ["1"], previouslyInspected: false,
	}));
	return [...verification, ...Array.from({ length: 5 }, (_, index) => ({
		id: String(index + 21), kind: "natural" as const, selectionGroup: "natural" as const,
		question: `Public natural question ${index + 1}`, expectedDocumentIds: ["1"], checklist: ["Public checklist."],
	}))];
}

async function fixture() {
	const root = await temporaryDirectory("scifact-e2e-");
	const source: SciFactCorpusSource = {
		root: join(root, "source"), documents: [{ sourceId: "1", normalizedName: "1.md", absolutePath: join(root, "source", "corpus", "1.md"), contentHash: "hash-1" }],
		batches: [[]], manifestSha256: "manifest",
	};
	await Promise.all([mkdir(join(root, "source")), mkdir(join(root, "home"))]);
	const manifest = { sha256: "manifest", questions: questions() } satisfies SciFactE2EManifest;
	const split: SciFactSplitSource = {
		split: "train", queries: manifest.questions.filter((question) => question.kind === "verification").map((question) => ({ queryId: question.claimId, text: `Claim ${question.claimId}`, relevantDocumentIds: ["1"] })), queriesSha256: "queries", qrelsSha256: "qrels",
	};
	const reasoning: SciFactReasoningSource = {
		split: "train", verificationSha256: "verification", claims: split.queries.map((query, index) => ({ claimId: query.queryId, text: query.text, expectedJudgment: manifest.questions[index]!.kind === "verification" ? manifest.questions[index].expectedJudgment : "SUPPORT", evidence: [{ documentId: "1", label: "SUPPORT", rationaleSets: [["Evidence."]] }] })),
	};
	const active: ReadyDocumentVersion[] = [{ batchLabel: "Fixture", documentId: "document-1", versionId: "version-1", mnemonic: "blue-sky-arch-0001", normalizedName: "1.md", displayName: "1.md", contentHash: "hash-1", mediaType: "text/markdown", expectedChunkCount: 1, actualChunkCount: 1, indexFingerprint: fingerprint.value, state: "ready" }];
	const check = vi.fn(async () => ({ embeddingCredential: "ready", conversationalCredential: "ready" }));
	const app = {
		layout: { home: join(root, "home") },
		registry: { readFingerprint: vi.fn(async () => fingerprint), listManagedActiveVersions: vi.fn(async () => active) },
		evidence: { getIssued: vi.fn(() => undefined) },
		check,
	} as unknown as Pick<ArchivistContainer, "layout" | "registry" | "check">;
	const outputDirectory = join(root, "output");
	return { root, source, manifest, split, reasoning, app, outputDirectory, check };
}

function runner(run = vi.fn(async () => ({
	trace: { searches: [], evidenceReads: { attempts: [], successes: [] }, submissionAttempts: [{ started: true, ended: true, outcome: "validated_final", status: "grounded", statusMatched: true }], submission: { started: true, ended: true, outcome: "validated_final", status: "grounded", statusMatched: true }, publication: { status: "grounded" as const, rendered: "Public answer.", answer: { status: "grounded" as const, sections: [{ heading: "Answer", claims: [{ text: "Yes, the evidence supports the quoted statement.", citations: [{ evidenceId: "evidence-1", quote: "Evidence." }] }] }], limitations: [] } }, malformedEvents: [] },
	answer: { status: "grounded" as const, sections: [{ heading: "Answer", claims: [{ text: "Yes, the evidence supports the quoted statement.", citations: [{ evidenceId: "evidence-1", quote: "Evidence." }] }] }], limitations: [] },
	latencyMs: 1, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0 },
}))) {
	return { identity: model, run } as SciFactE2ERunner;
}

it("previews a validated train run without credentials, provider work, or output", async () => {
	const data = await fixture(); const subject = runner();
	await expect(runSciFactE2E({ ...data, corpus: data.source, home: data.app.layout.home, runner: subject, confirmProviderCost: false, bundledPolicySha256: "policy", archivistVersion: "1.0.0" })).resolves.toEqual({ kind: "confirmation_required", total: 25, verification: 20, natural: 5, verificationExpectedLabels: { SUPPORT: 7, CONTRADICT: 7, NOT_ENOUGH_EVIDENCE: 6 }, verificationSelectionGroups: { random: 10, difficult: 10 }, maximumSearches: 75, completed: 0, remaining: 25, model });
	expect(data.check).not.toHaveBeenCalled();
	expect(subject.run).not.toHaveBeenCalled();
	await expect(lstat(data.outputDirectory)).rejects.toThrow();
});

it("creates the checkpoint before credentials, runs remaining numeric questions sequentially, scores locally, and publishes complete rows", async () => {
	const data = await fixture(); const calls: string[] = [];
	const subject = runner(vi.fn(async (question: string) => {
		calls.push(question);
		if (question === "Public question 3") throw new Error("provider failed");
		return { trace: { searches: [], evidenceReads: { attempts: [], successes: [] }, submissionAttempts: [], submission: { started: false, ended: false }, malformedEvents: [] }, latencyMs: 1, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }, failure: "missing_publication" as const };
	}));
	await expect(runSciFactE2E({ ...data, corpus: data.source, home: data.app.layout.home, runner: subject, confirmProviderCost: true, bundledPolicySha256: "policy", archivistVersion: "1.0.0" })).rejects.toThrow("provider failed");
	expect(calls).toEqual(["Public question 1", "Public question 2", "Public question 3"]);
	expect(data.check).toHaveBeenCalledOnce();
	expect(await readdir(data.outputDirectory)).toEqual(["checkpoint.json"]);
	await expect(runSciFactE2E({ ...data, corpus: data.source, home: data.app.layout.home, runner: subject, confirmProviderCost: false, bundledPolicySha256: "policy", archivistVersion: "1.0.0" })).resolves.toMatchObject({ verificationExpectedLabels: { SUPPORT: 7, CONTRADICT: 7, NOT_ENOUGH_EVIDENCE: 6 }, verificationSelectionGroups: { random: 10, difficult: 10 }, completed: 2, remaining: 23 });
	await expect(runSciFactE2E({ ...data, corpus: data.source, split: { ...data.split, qrelsSha256: "stale-qrels" }, home: data.app.layout.home, runner: subject, confirmProviderCost: false, bundledPolicySha256: "policy", archivistVersion: "1.0.0" })).rejects.toThrow("identity mismatch");

	const resumed = runner();
	await expect(runSciFactE2E({ ...data, corpus: data.source, home: data.app.layout.home, runner: resumed, confirmProviderCost: true, bundledPolicySha256: "policy", archivistVersion: "1.0.0" })).resolves.toEqual({ kind: "completed", total: 25, verification: 20, natural: 5 });
	expect(resumed.run.mock.calls.map(([question]) => question)).toEqual(Array.from({ length: 23 }, (_, index) => index < 1 ? "Public question 3" : index < 18 ? `Public question ${index + 3}` : `Public natural question ${index - 17}`));
	expect(await readdir(data.outputDirectory)).toEqual(["metrics.json", "run.jsonl"]);
});

it("publishes submission failure stages in final run artifacts", async () => {
	const data = await fixture();
	const subject = runner(vi.fn(async () => ({
		trace: { searches: [], evidenceReads: { attempts: [], successes: [] }, submissionAttempts: [{ started: true, ended: true, outcome: "error" as const, code: "ARCHIVIST_TOOL_INPUT_INVALID", stage: "input_validation" as const }], submission: { started: true, ended: true, outcome: "error" as const, code: "ARCHIVIST_TOOL_INPUT_INVALID", stage: "input_validation" as const }, malformedEvents: [] },
		latencyMs: 1, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }, failure: "missing_publication" as const,
	})));
	await runSciFactE2E({ ...data, corpus: data.source, home: data.app.layout.home, runner: subject, confirmProviderCost: true, bundledPolicySha256: "policy", archivistVersion: "1.0.0" });
	const output = await (await import("node:fs/promises")).readFile(join(data.outputDirectory, "run.jsonl"), "utf8");
	expect(output).toContain('"submissionAttempts":[{"started":true,"ended":true,"outcome":"error","code":"ARCHIVIST_TOOL_INPUT_INVALID","stage":"input_validation"}]');
	expect(output).not.toMatch(/args|raw|passages|reasoning|provider/i);
});

it("rejects non-train, mismatched home, stale corpus, and output paths inside source or home before provider work", async () => {
	const data = await fixture(); const subject = runner();
	const input = { ...data, corpus: data.source, home: data.app.layout.home, runner: subject, confirmProviderCost: false, bundledPolicySha256: "policy", archivistVersion: "1.0.0" };
	await expect(runSciFactE2E({ ...input, split: { ...data.split, split: "dev" } })).rejects.toThrow();
	await expect(runSciFactE2E({ ...input, manifest: { ...data.manifest, questions: [{ ...data.manifest.questions[0]!, id: "not-numeric" }, ...data.manifest.questions.slice(1)] } })).rejects.toThrow();
	await expect(runSciFactE2E({ ...input, home: join(data.root, "other-home") })).rejects.toThrow();
	await expect(runSciFactE2E({ ...input, outputDirectory: join(data.source.root, "output") })).rejects.toThrow();
	await expect(runSciFactE2E({ ...input, outputDirectory: join(input.home, "output") })).rejects.toThrow();
	await expect(runSciFactE2E({ ...input, home: join(data.source.root, "home") })).rejects.toThrow();
	await expect(symlink(data.source.root, join(data.root, "source-link"))).resolves.toBeUndefined();
	await expect(runSciFactE2E({ ...input, outputDirectory: join(data.root, "source-link", "output") })).rejects.toThrow();
	expect(subject.run).not.toHaveBeenCalled(); expect(data.check).not.toHaveBeenCalled();
});

it("normalizes corpus display names only while scoring and binds every train source digest", async () => {
	const data = await fixture();
	const issued = { evidenceId: "evidence-1", displayName: "1.md", text: "Evidence." };
	(data.app.evidence.getIssued as ReturnType<typeof vi.fn>).mockReturnValue(issued);
	const subject = runner(vi.fn(async () => ({
		trace: { searches: [{ query: "Public", queryRunId: "run-1", resultIds: [{ documentId: "1.md", chunkId: "chunk-1", evidenceId: "evidence-1", mnemonic: "blue-sky-arch-0001" }], latencyMs: 0, outcome: "success" as const }], evidenceReads: { attempts: [], successes: [] }, submissionAttempts: [{ started: true, ended: true, outcome: "validated_final", status: "grounded", statusMatched: true }], submission: { started: true, ended: true, outcome: "validated_final", status: "grounded", statusMatched: true }, publication: { status: "grounded" as const, rendered: "Public answer.", answer: { status: "grounded" as const, sections: [{ heading: "Answer", claims: [{ text: "Yes, the evidence supports the quoted statement.", citations: [{ evidenceId: "evidence-1", quote: "Evidence." }] }] }], limitations: [] } }, malformedEvents: [] },
		answer: { status: "grounded" as const, sections: [{ heading: "Answer", claims: [{ text: "Yes, the evidence supports the quoted statement.", citations: [{ evidenceId: "evidence-1", quote: "Evidence." }] }] }], limitations: [] }, latencyMs: 1, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0 },
	})));
	await runSciFactE2E({ ...data, corpus: data.source, home: data.app.layout.home, runner: subject, confirmProviderCost: true, bundledPolicySha256: "policy", archivistVersion: "1.0.0" });
	const metrics = JSON.parse(await (await import("node:fs/promises")).readFile(join(data.outputDirectory, "metrics.json"), "utf8"));
	expect(metrics.metrics.expectedDocumentRetrievalRate).toBe(1);
	expect(metrics.naturalMetrics).toMatchObject({ count: 5, publicationSuccessRate: 1, expectedDocumentRetrievalRate: 1, citationValidityRate: 1 });
	expect(metrics.identity).toMatchObject({ corpusManifestSha256: "manifest", queriesSha256: "queries", qrelsSha256: "qrels", verificationSha256: "verification" });
});

it("does not score a trace-only publication as natural success or citation validity", async () => {
	const data = await fixture();
	const subject = runner(vi.fn(async () => ({
		trace: { searches: [], evidenceReads: { attempts: [], successes: [] }, submissionAttempts: [{ started: true, ended: true, outcome: "validated_final", status: "grounded", statusMatched: true }], submission: { started: true, ended: true, outcome: "validated_final", status: "grounded", statusMatched: true }, publication: { status: "grounded" as const, rendered: "Unaccepted answer.", answer: { status: "grounded" as const, sections: [{ heading: "Answer", claims: [{ text: "Yes, the evidence supports the quoted statement.", citations: [{ evidenceId: "evidence-1", quote: "Evidence." }] }] }], limitations: [] } }, malformedEvents: [] },
		latencyMs: 1, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0 }, failure: "missing_publication" as const,
	})));
	await runSciFactE2E({ ...data, corpus: data.source, home: data.app.layout.home, runner: subject, confirmProviderCost: true, bundledPolicySha256: "policy", archivistVersion: "1.0.0" });
	const run = (await (await import("node:fs/promises")).readFile(join(data.outputDirectory, "run.jsonl"), "utf8")).trim().split("\n").map(JSON.parse) as Array<{ score?: { stanceCorrect: boolean; citationValid: boolean | null; publicationSucceeded: boolean }; natural?: { citationValid: boolean | null; publicationSucceeded: boolean } }>;
	expect(run.every((row) => row.score?.stanceCorrect !== true && row.score?.citationValid !== true && row.score?.publicationSucceeded !== true && row.natural?.citationValid !== true && row.natural?.publicationSucceeded !== true)).toBe(true);
	const metrics = JSON.parse(await (await import("node:fs/promises")).readFile(join(data.outputDirectory, "metrics.json"), "utf8"));
	expect(metrics.naturalMetrics).toMatchObject({ publicationSuccessRate: 0, citationValidityRate: 0 });
});

it("reports natural citation validity as N/A when no natural row has applicable citations", async () => {
	const data = await fixture();
	const noEvidence = { status: "no_evidence" as const, sections: [], limitations: [] };
	const subject = runner(vi.fn(async () => ({ trace: { searches: [], evidenceReads: { attempts: [], successes: [] }, submissionAttempts: [{ started: true, ended: true, outcome: "validated_final", status: "no_evidence", statusMatched: true }], submission: { started: true, ended: true, outcome: "validated_final", status: "no_evidence", statusMatched: true }, publication: { status: "no_evidence" as const, rendered: "No evidence.", answer: noEvidence }, malformedEvents: [] }, answer: noEvidence, latencyMs: 1, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 } })));
	await runSciFactE2E({ ...data, corpus: data.source, home: data.app.layout.home, runner: subject, confirmProviderCost: true, bundledPolicySha256: "policy", archivistVersion: "1.0.0" });
	const metrics = JSON.parse(await (await import("node:fs/promises")).readFile(join(data.outputDirectory, "metrics.json"), "utf8"));
	expect(metrics.naturalMetrics.citationValidityRate).toBeNull();
});

it("publishes resumed natural metrics from saved flags after issued evidence is gone", async () => {
	const data = await fixture(); let calls = 0;
	const first = runner(vi.fn(async (question: string) => {
		calls++;
		if (question === "Public natural question 2") throw new Error("stop");
		return { trace: { searches: [{ query: "q", queryRunId: "run", resultIds: [{ documentId: "1.md", chunkId: "chunk-1", evidenceId: "evidence-1", mnemonic: "blue-sky-arch-0001" }], latencyMs: 0, outcome: "success" as const }], evidenceReads: { attempts: [], successes: [] }, submissionAttempts: [{ started: true, ended: true, outcome: "validated_final", status: "grounded", statusMatched: true }], submission: { started: true, ended: true, outcome: "validated_final", status: "grounded", statusMatched: true }, publication: { status: "grounded" as const, rendered: "Public answer.", answer: { status: "grounded" as const, sections: [{ heading: "Answer", claims: [{ text: "Yes, the evidence supports the quoted statement.", citations: [{ evidenceId: "evidence-1", quote: "Evidence." }] }] }], limitations: [] } }, malformedEvents: [] }, answer: { status: "grounded" as const, sections: [{ heading: "Answer", claims: [{ text: "Yes, the evidence supports the quoted statement.", citations: [{ evidenceId: "evidence-1", quote: "Evidence." }] }] }], limitations: [] }, latencyMs: 1, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0 } };
	}));
	(data.app.evidence.getIssued as ReturnType<typeof vi.fn>).mockReturnValue({ displayName: "1.md", text: "Evidence." });
	await expect(runSciFactE2E({ ...data, corpus: data.source, home: data.app.layout.home, runner: first, confirmProviderCost: true, bundledPolicySha256: "policy", archivistVersion: "1.0.0" })).rejects.toThrow("stop");
	(data.app.evidence.getIssued as ReturnType<typeof vi.fn>).mockReturnValue(undefined);
	const resumed = runner();
	await runSciFactE2E({ ...data, corpus: data.source, home: data.app.layout.home, runner: resumed, confirmProviderCost: true, bundledPolicySha256: "policy", archivistVersion: "1.0.0" });
	const metrics = JSON.parse(await (await import("node:fs/promises")).readFile(join(data.outputDirectory, "metrics.json"), "utf8"));
	expect(metrics.naturalMetrics).toMatchObject({ count: 5, publicationSuccessRate: 1, expectedDocumentRetrievalRate: 0.2, citationValidityRate: 0.2 });
});

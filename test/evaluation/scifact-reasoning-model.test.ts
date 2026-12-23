import { readFile } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { Value } from "typebox/value";
import type { AgentSession, AgentSessionEvent, CreateAgentSessionOptions } from "@earendil-works/pi-coding-agent";
import type { ArchivistRuntime } from "../../src/pi/runtime.js";
import {
	createSciFactJudge,
	SCIFACT_REASONING_PROMPT_VERSION,
} from "../../src/evaluation/scifact-reasoning-model.js";

type Submission = {
	readonly judgment: "SUPPORT" | "CONTRADICT" | "NOT_ENOUGH_EVIDENCE";
	readonly citations: readonly { readonly documentId: string; readonly chunkId: string; readonly quote: string }[];
	readonly explanation: string;
};

const claim = { claimId: "1", text: "The claim." };
const passages = [{ documentId: "10", bestChunkId: "chunk-10", rank: 1, score: 0.9, headingPath: ["Results"], text: "The passage supports the claim." }];
const submission: Submission = {
	judgment: "SUPPORT",
	citations: [{ documentId: "10", chunkId: "chunk-10", quote: "The passage supports the claim." }],
	explanation: "The quoted passage establishes the claim.",
};
const usage = {
	input: 11, output: 13, cacheRead: 17, cacheWrite: 19, reasoning: 23, totalTokens: 83,
	cost: { input: 0.1, output: 0.2, cacheRead: 0.3, cacheWrite: 0.4, total: 1 },
};

function runtime(): ArchivistRuntime {
	return {
		session: { model: { provider: "test-provider", id: "test-model" }, thinkingLevel: "high" },
		services: { modelRuntime: { marker: "model-runtime" } },
	} as unknown as ArchivistRuntime;
}

function createSession(action: (options: CreateAgentSessionOptions, emit: (event: AgentSessionEvent) => void, prompt: string) => Promise<void> | void) {
	const captured: CreateAgentSessionOptions[] = [];
	const dispose = vi.fn();
	const factory = async (options: CreateAgentSessionOptions) => {
		captured.push(options);
		let listener: ((event: AgentSessionEvent) => void) | undefined;
		const session = {
			subscribe: (next: (event: AgentSessionEvent) => void) => { listener = next; return () => {}; },
			prompt: async (prompt: string) => action(options, (event) => listener?.(event), prompt),
			dispose,
		} as unknown as AgentSession;
		return { session, extensionsResult: {} };
	};
	return { captured, dispose, factory: factory as typeof import("@earendil-works/pi-coding-agent").createAgentSession };
}

async function submit(options: CreateAgentSessionOptions, value: unknown): Promise<unknown> {
	const tool = options.customTools?.[0];
	if (!tool) throw new Error("Expected judgment tool.");
	return tool.execute("call-1", tool.prepareArguments?.(value) ?? value as never, undefined, undefined, {} as never);
}

it("runs one fully isolated terminating judgment session and captures one public submission", async () => {
	let modelPrompt = "";
	const fake = createSession(async (options, emit, prompt) => {
		modelPrompt = prompt;
		await submit(options, submission);
		emit({ type: "agent_end", willRetry: false, messages: [
			{ role: "assistant", content: [], api: "test", provider: "test-provider", model: "test-model", usage, stopReason: "toolUse", timestamp: 1 },
			{ role: "assistant", content: [], api: "test", provider: "test-provider", model: "test-model", usage: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1, reasoning: 2, totalTokens: 6, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 } }, stopReason: "toolUse", timestamp: 2 },
		] });
	});
	const judge = createSciFactJudge({ runtime: runtime(), cwd: "/work", agentDir: "/agent", now: vi.fn().mockReturnValueOnce(10).mockReturnValueOnce(35), createSession: fake.factory });

	const result = await judge.judge(claim, passages);
	const options = fake.captured[0]!;
	const tool = options.customTools?.[0]!;

	expect(SCIFACT_REASONING_PROMPT_VERSION).toBe("scifact-reasoning-v1");
	expect(judge.identity).toEqual({ provider: "test-provider", model: "test-model", thinkingLevel: "high" });
	expect(options).toMatchObject({ cwd: "/work", agentDir: "/agent", model: runtime().session.model, modelRuntime: runtime().services.modelRuntime, thinkingLevel: "high", tools: ["submit_scifact_judgment"] });
	expect(options.sessionManager?.isPersisted()).toBe(false);
	expect(options.settingsManager?.getCompactionEnabled()).toBe(false);
	expect(options.settingsManager?.getRetryEnabled()).toBe(false);
	expect(options.resourceLoader?.getExtensions().extensions).toEqual([]);
	expect(options.resourceLoader?.getSkills().skills).toEqual([]);
	expect(options.resourceLoader?.getPrompts().prompts).toEqual([]);
	expect(options.resourceLoader?.getThemes().themes).toEqual([]);
	expect(options.resourceLoader?.getAgentsFiles().agentsFiles).toEqual([]);
	expect(options.resourceLoader?.getAppendSystemPrompt()).toEqual([]);
	expect(options.resourceLoader?.getSystemPrompt()).toContain("Use only the supplied passages");
	expect(options.resourceLoader?.getSystemPrompt()).not.toContain("0.9");
	expect(options.resourceLoader?.getSystemPrompt()).not.toContain("expectedJudgment");
	expect(modelPrompt).toContain("The claim.");
	expect(modelPrompt).toContain("The passage supports the claim.");
	expect(modelPrompt).not.toContain("0.9");
	expect(modelPrompt).not.toContain("expectedJudgment");
	expect(Value.Check(tool.parameters, submission)).toBe(true);
	for (const invalid of [{ ...submission, judgment: "OTHER" }, { ...submission, citations: Array.from({ length: 11 }, () => submission.citations[0]!) }, { ...submission, citations: [{ ...submission.citations[0]!, quote: "" }] }, { ...submission, explanation: "" }, { ...submission, explanation: "x".repeat(2001) }, { ...submission, extra: true }, { invalid: true }]) expect(Value.Check(tool.parameters, invalid)).toBe(false);
	expect(await submit(options, submission)).toMatchObject({ terminate: true });
	expect(result).toEqual({ outcome: "submitted", submission, latencyMs: 25, usage: { input: 12, output: 14, cacheRead: 18, cacheWrite: 20, reasoning: 25, cost: 1.5 } });
	expect(fake.dispose).toHaveBeenCalledOnce();
});

it("keeps the Google-compatible schema independent of pi-ai", async () => {
	const [source, manifestText, lockText] = await Promise.all([
		readFile(new URL("../../src/evaluation/scifact-reasoning-model.ts", import.meta.url), "utf8"),
		readFile(new URL("../../package.json", import.meta.url), "utf8"),
		readFile(new URL("../../package-lock.json", import.meta.url), "utf8"),
	]);
	const manifest = JSON.parse(manifestText) as Record<string, Record<string, string> | undefined>;
	const lock = JSON.parse(lockText) as { packages: Record<string, Record<string, Record<string, string> | undefined>> };

	expect(source).not.toMatch(/["']@earendil-works\/pi-ai(?:\/[^"']*)?["']/u);
	// The Pi integration tests use pi-ai directly; the evaluation runtime must not.
	for (const key of ["dependencies", "optionalDependencies", "peerDependencies"] as const) {
		expect(manifest[key]?.["@earendil-works/pi-ai"]).toBeUndefined();
		expect(lock.packages[""]?.[key]?.["@earendil-works/pi-ai"]).toBeUndefined();
	}
});

it("uses a Google-compatible judgment enum while retaining decision-specific validation", async () => {
	const malformed = { judgment: "NOT_ENOUGH_EVIDENCE", citations: submission.citations, explanation: submission.explanation };
	const fake = createSession(async (options) => { await submit(options, malformed); });
	const result = await createSciFactJudge({ runtime: runtime(), cwd: "/work", agentDir: "/agent", now: () => 1, createSession: fake.factory }).judge(claim, passages);
	const tool = fake.captured[0]!.customTools?.[0]!;

	const serializedParameters = JSON.stringify(tool.parameters);
	expect(serializedParameters).not.toContain("\"anyOf\"");
	expect(serializedParameters).not.toContain("\"const\"");
	expect(tool.parameters).toMatchObject({
		type: "object",
		additionalProperties: false,
		required: ["judgment", "citations", "explanation"],
		properties: { judgment: { type: "string", enum: ["SUPPORT", "CONTRADICT", "NOT_ENOUGH_EVIDENCE"] } },
	});
	expect(await submit(fake.captured[0]!, malformed)).toMatchObject({ terminate: true });
	expect(result).toEqual({ outcome: "invalid_model_output", reason: "malformed_submission", latencyMs: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 } });
});

it.each([
	["missing", async (_options: CreateAgentSessionOptions) => {}, "missing_submission"],
	["repeated", async (options: CreateAgentSessionOptions) => { await submit(options, submission); await submit(options, submission); }, "repeated_submission"],
	["malformed", async (options: CreateAgentSessionOptions) => { await submit(options, { ...submission, explanation: "" }); }, "malformed_submission"],
	["overlong quote", async (options: CreateAgentSessionOptions) => { await submit(options, { ...submission, citations: [{ ...submission.citations[0]!, quote: "x".repeat(99) }] }); }, "malformed_submission"],
] as const)("returns stable invalid output for %s submissions", async (_label, action, reason) => {
	const fake = createSession(action);
	const result = await createSciFactJudge({ runtime: runtime(), cwd: "/work", agentDir: "/agent", now: () => 1, createSession: fake.factory }).judge(claim, passages);
	expect(result).toEqual({ outcome: "invalid_model_output", reason, latencyMs: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 } });
	expect(fake.dispose).toHaveBeenCalledOnce();
});

it("throws an emitted provider error after the prompt settles", async () => {
	const failed = createSession(async (_options, emit) => emit({ type: "agent_end", willRetry: false, messages: [{ role: "assistant", content: [], api: "test", provider: "test", model: "test", usage, stopReason: "error", errorMessage: "provider failed", timestamp: 1 }] }));
	await expect(createSciFactJudge({ runtime: runtime(), cwd: "/work", agentDir: "/agent", createSession: failed.factory }).judge(claim, passages)).rejects.toThrow("provider failed");
	expect(failed.dispose).toHaveBeenCalledOnce();
});

it("throws provider rejections and rejects non-finite measurement data", async () => {
	const failure = new Error("provider failed");
	const rejected = createSession(async () => { throw failure; });
	await expect(createSciFactJudge({ runtime: runtime(), cwd: "/work", agentDir: "/agent", createSession: rejected.factory }).judge(claim, passages)).rejects.toBe(failure);
	expect(rejected.dispose).toHaveBeenCalledOnce();

	const invalid = createSession(async (_options, emit) => emit({ type: "agent_end", willRetry: false, messages: [{ role: "assistant", content: [], api: "test", provider: "test", model: "test", usage: { ...usage, input: -1 }, stopReason: "stop", timestamp: 1 }] }));
	await expect(createSciFactJudge({ runtime: runtime(), cwd: "/work", agentDir: "/agent", now: () => Number.NaN, createSession: invalid.factory }).judge(claim, passages)).rejects.toThrow("Invalid SciFact model measurement.");
	expect(invalid.dispose).toHaveBeenCalledOnce();
});

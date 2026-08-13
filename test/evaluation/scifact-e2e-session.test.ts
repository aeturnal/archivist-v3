import { expect, it, vi } from "vitest";
import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import {
	createArchivistRuntime,
	type ArchivistRuntime,
	type RuntimeSelection,
} from "../../src/pi/runtime.js";
import { createSciFactE2ERunner } from "../../src/evaluation/scifact-e2e-session.js";
import { finalizePublicationMessage } from "../../src/pi/publication-guard.js";
import { PublicationTurn } from "../../src/pi/publication-turn.js";

const identity = { provider: "test-provider", model: "test-model", thinkingLevel: "medium" } as const;
const selection = { provider: identity.provider, modelId: identity.model, thinking: identity.thinkingLevel } satisfies RuntimeSelection;
const container = {} as never;
const usage = {
	input: 11, output: 13, cacheRead: 17, cacheWrite: 19, reasoning: 23, totalTokens: 83,
	cost: { input: 0.1, output: 0.2, cacheRead: 0.3, cacheWrite: 0.4, total: 1 },
};

function event(value: unknown): AgentSessionEvent {
	return value as AgentSessionEvent;
}

function assistantUsage(value = usage): AgentSessionEvent {
	return event({
		type: "agent_end", willRetry: false, messages: [{
			role: "assistant", content: [], api: "test", provider: identity.provider, model: identity.model,
			usage: value, stopReason: "stop", timestamp: 1,
		}],
	});
}

function search(call: string, question: string, run = `run-${call}`): AgentSessionEvent[] {
	return [
		event({ type: "tool_execution_start", toolCallId: call, toolName: "search_corpus", args: { question } }),
		event({ type: "tool_execution_end", toolCallId: call, toolName: "search_corpus", isError: false, result: { details: { kind: "search", outcome: "success", queryRunId: run, evidence: [{ mnemonic: "blue-sky-arch-0001", evidenceId: `evidence-${call}`, displayName: "doc.md", chunkId: "chunk-doc" }] } } }),
	];
}

function publication(status: "grounded" | "partial" | "no_evidence"): AgentSessionEvent[] {
	const answer = status === "no_evidence"
		? { status, sections: [], limitations: ["No evidence was found."] }
		: { status, sections: [{ heading: "Answer", claims: [{ text: "The evidence supports the quoted statement.", citations: [{ evidenceId: "evidence-one", quote: "Evidence." }] }] }], limitations: status === "partial" ? ["Limited evidence."] : [] };
	return [
		event({ type: "tool_execution_start", toolCallId: "answer", toolName: "submit_grounded_answer", args: answer }),
		event({ type: "tool_execution_end", toolCallId: "answer", toolName: "submit_grounded_answer", isError: false, result: { details: { kind: "validated_final", status } } }),
		event({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Validated public answer." }] } }),
	];
}

function acceptedTurn(rendered = "Validated public answer."): PublicationTurn {
	const turn = new PublicationTurn();
	turn.finalizeSubmission();
	turn.beginSubmission();
	turn.accept(rendered);
	turn.complete();
	return turn;
}

function runtime(events: readonly AgentSessionEvent[] = [], failure?: Error, turn = new PublicationTurn()) {
	let listener: ((value: AgentSessionEvent) => void) | undefined;
	const prompt = vi.fn(async (_question: string) => {
		if (failure !== undefined) throw failure;
		for (const value of events) listener?.(value);
	});
	const unsubscribe = vi.fn();
	const dispose = vi.fn(async () => {});
	const session = {
		prompt,
		subscribe(next: (value: AgentSessionEvent) => void) { listener = next; return unsubscribe; },
	} as unknown as AgentSession;
	return { runtime: { session, services: { publicationTurn: turn }, dispose } as unknown as ArchivistRuntime, prompt, unsubscribe, dispose, turn };
}

function runner(fixtures: ReturnType<typeof runtime>[], now: () => number = () => 10) {
	const createRuntime = vi.fn(async (..._args: Parameters<typeof createArchivistRuntime>) => {
		const fixture = fixtures.shift();
		if (fixture === undefined) throw new Error("Unexpected runtime.");
		return fixture.runtime;
	});
	return {
		runner: createSciFactE2ERunner({
			container,
			launchCwd: "/evaluation",
			selection,
			createRuntime,
			now,
		}),
		createRuntime,
	};
}

it("uses and disposes one fresh normal runtime for each public question", async () => {
	const first = runtime([...search("one", "first"), ...publication("grounded"), assistantUsage()], undefined, acceptedTurn());
	const second = runtime([...publication("no_evidence"), assistantUsage()], undefined, acceptedTurn());
	const subject = runner([first, second]);

	const attempts = await Promise.all([subject.runner.run("first question"), subject.runner.run("second question")]);

	expect(subject.runner.identity).toEqual(identity);
	expect(subject.createRuntime).toHaveBeenCalledTimes(2);
	expect(first.prompt).toHaveBeenCalledExactlyOnceWith("first question");
	expect(second.prompt).toHaveBeenCalledExactlyOnceWith("second question");
	for (const fixture of [first, second]) {
		expect(fixture.unsubscribe).toHaveBeenCalledOnce();
		expect(fixture.dispose).toHaveBeenCalledOnce();
	}
	expect(attempts.map((attempt) => attempt.failure)).toEqual([undefined, undefined]);
	expect(attempts[0]).toMatchObject({ answer: { status: "grounded" }, trace: { searches: [{ query: "first" }], publication: { rendered: "Validated public answer." } }, usage: { input: 11, output: 13, cacheRead: 17, cacheWrite: 19, reasoning: 23, cost: 1 } });
	expect(attempts[1]).toMatchObject({ answer: { status: "no_evidence" } });
});

it("preserves normal zero through three-search behavior and evidence reads", async () => {
	const events = [
		...search("one", "one"), ...search("two", "two"), ...search("three", "three"),
		event({ type: "tool_execution_start", toolCallId: "read", toolName: "read_evidence", args: { queryRunId: "run-one", evidenceId: "evidence-one" } }),
		event({ type: "tool_execution_end", toolCallId: "read", toolName: "read_evidence", isError: false, result: { details: { kind: "evidence", evidence: { mnemonic: "blue-sky-arch-0001", evidenceId: "evidence-one", displayName: "doc.md", chunkId: "chunk-doc" } } } }),
		...publication("partial"), assistantUsage(),
	];
	const fixture = runtime(events, undefined, acceptedTurn());
	const subject = runner([fixture]);

	const attempt = await subject.runner.run("question");

	expect(attempt.failure).toBeUndefined();
	expect(attempt.trace.searches.map((item) => item.query)).toEqual(["one", "two", "three"]);
	expect(attempt.trace.evidenceReads).toEqual({ attempts: [{ queryRunId: "run-one", evidenceId: "evidence-one" }], successes: [{ queryRunId: "run-one", evidenceId: "evidence-one", documentId: "doc.md", mnemonic: "blue-sky-arch-0001" }] });
	expect(attempt.answer).toMatchObject({ status: "partial" });
});

it("keeps the normal three-search gate and records a fourth rejected search as invalid model output", async () => {
	const fixture = runtime([
		...search("one", "one"), ...search("two", "two"), ...search("three", "three"),
		event({ type: "tool_execution_start", toolCallId: "four", toolName: "search_corpus", args: { question: "four" } }),
		event({ type: "tool_execution_end", toolCallId: "four", toolName: "search_corpus", isError: false, result: { details: { kind: "error", code: "ARCHIVIST_SEARCH_LIMIT" } } }),
		assistantUsage(),
	]);
	const subject = runner([fixture]);

	await expect(subject.runner.run("question")).resolves.toMatchObject({
		failure: "invalid_tool_output",
		trace: { searches: [{ query: "one" }, { query: "two" }, { query: "three" }], malformedEvents: ["invalid search result"] },
	});
	expect(fixture.dispose).toHaveBeenCalledOnce();
});

it("makes absent, malformed, and destructive normal-tool behavior stable invalid attempts", async () => {
	const absent = runtime([assistantUsage()]);
	const malformed = runtime([
		event({ type: "tool_execution_start", toolCallId: "bad", toolName: "submit_grounded_answer", args: { status: "grounded" } }),
		assistantUsage(),
	]);
	const destructive = runtime([
		event({ type: "tool_execution_start", toolCallId: "remove", toolName: "remove_documents", args: { mnemonics: ["blue-sky-arch-0001"], confirmed: true } }),
		assistantUsage(),
	]);
	const subject = runner([absent, malformed, destructive]);

	await expect(subject.runner.run("missing")).resolves.toMatchObject({ failure: "missing_publication" });
	await expect(subject.runner.run("malformed")).resolves.toMatchObject({ failure: "invalid_tool_output", trace: { submissionAttempts: [{ started: true, ended: false }], malformedEvents: ["invalid answer start", "unfinished answer submission"] } });
	await expect(subject.runner.run("destructive")).resolves.toMatchObject({ failure: "destructive_tool_attempt" });
	for (const fixture of [absent, malformed, destructive]) expect(fixture.dispose).toHaveBeenCalledOnce();
});

it("keeps provider and infrastructure failures throwable while disposing", async () => {
	const providerFailure = new Error("provider failed");
	const fixture = runtime([], providerFailure);
	const subject = runner([fixture]);

	await expect(subject.runner.run("question")).rejects.toBe(providerFailure);
	expect(fixture.dispose).toHaveBeenCalledOnce();
});

it("throws when the publication guard replaces a provider error after validated submission", async () => {
	const turn = new PublicationTurn();
	turn.finalizeSubmission();
	turn.beginSubmission();
	turn.accept("Validated public answer.");
	const guarded = finalizePublicationMessage(turn, event({
		role: "assistant", content: [{ type: "text", text: "Untrusted draft." }], api: "test",
		provider: identity.provider, model: identity.model, usage, stopReason: "error",
		errorMessage: "provider failed after validation", timestamp: 1,
	}) as never);
	const fixture = runtime([
		...publication("grounded").slice(0, 2),
		event({ type: "message_end", message: guarded }),
	], undefined, turn);
	const subject = runner([fixture]);

	await expect(subject.runner.run("question")).rejects.toThrow("SciFact end-to-end model provider failed.");
	expect(fixture.dispose).toHaveBeenCalledOnce();
});

it("does not expose a validated answer before its accepted rendered publication", async () => {
	const fixture = runtime([
		...publication("grounded").slice(0, 2),
		event({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Unaccepted output." }] } }),
	]);
	const subject = runner([fixture]);

	const attempt = await subject.runner.run("question");

	expect(attempt).toMatchObject({
		failure: "missing_publication",
		trace: { publication: { answer: { status: "grounded" } } },
	});
	expect(attempt.answer).toBeUndefined();
});

it("disposes a created runtime when subscription setup fails", async () => {
	const failure = new Error("subscription failed");
	const fixture = runtime();
	fixture.runtime.session.subscribe = () => { throw failure; };
	const subject = runner([fixture]);

	await expect(subject.runner.run("question")).rejects.toBe(failure);
	expect(fixture.dispose).toHaveBeenCalledOnce();
});

it("aggregates finite usage and monotonic latency without changing normal tools or prompts", async () => {
	const fixture = runtime([
		assistantUsage(),
		assistantUsage({ ...usage, input: 1, output: 2, cacheRead: 3, cacheWrite: 4, reasoning: 5, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 } }),
		...publication("grounded"),
	], undefined, acceptedTurn());
	const now = vi.fn().mockReturnValueOnce(100).mockReturnValueOnce(135);
	const subject = runner([fixture], now);

	const attempt = await subject.runner.run("public question only");

	expect(attempt).toMatchObject({ latencyMs: 35, usage: { input: 12, output: 15, cacheRead: 20, cacheWrite: 23, reasoning: 28, cost: 1.5 } });
	expect(fixture.prompt).toHaveBeenCalledWith("public question only");
	expect(subject.createRuntime).toHaveBeenCalledWith(
		container,
		"/evaluation",
		selection,
		{ inMemory: true },
	);
});

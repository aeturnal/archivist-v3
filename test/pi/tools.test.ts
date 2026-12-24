import { unlink } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import type { MessageEndEvent } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { createArchivistContainer } from "../../src/app/container.js";
import { createLayer1Fingerprint } from "../../src/config/fingerprint.js";
import { DeterministicFakeEmbeddingProvider } from "../../src/embeddings/fake.js";
import { PublicationTurn } from "../../src/pi/publication-turn.js";
import { finalizePublicationMessage } from "../../src/pi/publication-guard.js";
import { SearchTurnGate } from "../../src/pi/search-turn-gate.js";
import { createArchivistTools } from "../../src/pi/tools.js";
import type { TrustedIssuedEvidence } from "../../src/evidence/run-store.js";
import type { SearchResponse } from "../../src/retrieval/search-service.js";
import {
	CountingFakeEmbeddingProvider,
	createSchema1InterruptedCorpusFixture,
	executeTool,
	makeOfflineContainer,
	previewReplacement,
	temporaryLayout,
	writeFixture,
} from "../helpers.js";

function createDeferred<T>() {
	let resolve: (value: T) => void;
	let reject: (cause: unknown) => void;
	const promise = new Promise<T>((valueResolver, causeReject) => {
		resolve = valueResolver;
		reject = causeReject;
	});
	return { promise, resolve: resolve!, reject: reject! };
}

class DeferredFakeEmbeddingProvider extends DeterministicFakeEmbeddingProvider {
	readonly entered = createDeferred<void>();
	readonly release = createDeferred<void>();

	override async embed(texts: readonly string[]): Promise<Float32Array[]> {
		this.entered.resolve();
		await this.release.promise;
		return super.embed(texts);
	}
}

type AssistantMessage = Extract<MessageEndEvent["message"], { role: "assistant" }>;

const usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistantTool(
	id: string,
	name: string,
	arguments_: Record<string, unknown>,
): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id, name, arguments: arguments_ }],
		api: "openai-responses",
		provider: "openai",
		model: "gpt-5",
		usage,
		stopReason: "toolUse",
		timestamp: 0,
	};
}

const corpusToolNames = [
	"ingest_documents",
	"list_documents",
	"inspect_document",
	"search_corpus",
	"read_evidence",
	"submit_grounded_answer",
	"corpus_status",
	"remove_documents",
	"rebuild_corpus",
] as const;

it("exposes exactly nine custom corpus tools including grounded answer submission", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const tools = createArchivistTools(app, undefined, new PublicationTurn());
	expect(tools.map((tool) => tool.name)).toEqual(corpusToolNames);
	const submission = tools.find((tool) => tool.name === "submit_grounded_answer");
	expect(submission).toBeDefined();
	const schema = submission?.parameters as { properties: Record<string, unknown> };
	expect(Object.keys(schema.properties)).toEqual(["status", "sections", "limitations"]);
	expect(schema.properties).not.toHaveProperty("queryRunId");
	expect(schema.properties).not.toHaveProperty("queryRunIds");
	expect(schema.properties).not.toHaveProperty("mnemonic");
	expect(tools.every((tool) => !("isTerminal" in tool))).toBe(true);
});

it("blocks corpus searches and evidence reads while a reminder is pending", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const turn = new PublicationTurn();
	const tools = createArchivistTools(app, new SearchTurnGate(), turn);
	turn.recordSearch({ kind: "success", queryRunId: "run" as never, results: [] });
	finalizePublicationMessage(turn, {
		role: "assistant",
		content: [{ type: "text", text: "Ordinary prose." }],
		api: "openai-responses",
		provider: "openai",
		model: "gpt-5",
		usage,
		stopReason: "stop",
		timestamp: 0,
	});

	await expect(executeTool(tools, "search_corpus", { question: "retry" })).resolves.toMatchObject({
		details: { kind: "error", code: "ARCHIVIST_TOOL_FAILED" },
	});
	await expect(executeTool(tools, "read_evidence", {
		queryRunId: "run",
		evidenceId: "evidence",
	})).resolves.toMatchObject({
		details: { kind: "error", code: "ARCHIVIST_TOOL_FAILED" },
	});
});

it("records every actual search response but not a gate rejection", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const turn = new PublicationTurn();
	const tools = createArchivistTools(app, new SearchTurnGate(), turn);
	const responses: SearchResponse[] = [
		{ kind: "success", queryRunId: "run_no_evidence", results: [] },
		{
			kind: "retrieval_error",
			queryRunId: "run_retrieval_error",
			results: [],
			error: { code: "ARCHIVIST_RETRIEVAL_FAILED", message: "private failure" },
		},
		{ kind: "success", queryRunId: "run_evidence", results: [] },
	];
	app.search.search = vi.fn(async () => responses.shift()!);

	await executeTool(tools, "search_corpus", { question: "no evidence" });
	await executeTool(tools, "search_corpus", { question: "retrieval error" });
	await executeTool(tools, "search_corpus", { question: "evidence" });
	const rejected = await executeTool(tools, "search_corpus", { question: "rejected" });

	expect(turn.searches()).toEqual([
		{ kind: "success", queryRunId: "run_no_evidence", results: [] },
		{
			kind: "retrieval_error",
			queryRunId: "run_retrieval_error",
			results: [],
			error: { code: "ARCHIVIST_RETRIEVAL_FAILED", message: "private failure" },
		},
		{ kind: "success", queryRunId: "run_evidence", results: [] },
	]);
	expect(app.search.search).toHaveBeenCalledTimes(3);
	expect(rejected.details).toMatchObject({
		kind: "error",
		code: "ARCHIVIST_SEARCH_LIMIT",
	});
});

it("permits only current successful evidence pairs and rejects stale reads before the store", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const source = await writeFixture(
		app.layout.home,
		"scope.md",
		"# Scope\nCurrent request evidence.",
	);
	await app.imports.import({ paths: [source] });
	const gate = new SearchTurnGate();
	const turn = new PublicationTurn();
	const tools = createArchivistTools(app, gate, turn);
	const firstSearch = await executeTool(tools, "search_corpus", {
		question: "current request evidence",
	});
	const first = firstSearch.details as {
		queryRunId: string;
		evidence: Array<{ evidenceId: string }>;
	};
	const firstEvidenceId = first.evidence[0]?.evidenceId;
	if (firstEvidenceId === undefined) throw new Error("Expected first issued evidence.");
	const read = vi.spyOn(app.evidence, "read");

	expect(await executeTool(tools, "read_evidence", {
		queryRunId: first.queryRunId,
		evidenceId: firstEvidenceId,
	})).toMatchObject({ details: { kind: "evidence" } });
	expect(read).toHaveBeenCalledTimes(1);

	turn.reset();
	gate.reset();
	read.mockClear();
	const stale = await executeTool(tools, "read_evidence", {
		queryRunId: first.queryRunId,
		evidenceId: firstEvidenceId,
	});
	expect(stale.details).toEqual({
		kind: "error",
		code: "ARCHIVIST_CITATION_EVIDENCE_INVALID",
	});
	expect(read).not.toHaveBeenCalled();
	expect(JSON.stringify(stale)).not.toContain(first.queryRunId);
	expect(JSON.stringify(stale)).not.toContain(firstEvidenceId);
	expect(JSON.stringify(stale)).not.toContain("Current request evidence.");

	const currentSearch = await executeTool(tools, "search_corpus", {
		question: "current request evidence",
	});
	const foreignSearch = await executeTool(tools, "search_corpus", {
		question: "current request evidence",
	});
	const current = currentSearch.details as {
		queryRunId: string;
		evidence: Array<{ evidenceId: string }>;
	};
	const foreign = foreignSearch.details as {
		queryRunId: string;
		evidence: Array<{ evidenceId: string }>;
	};
	const currentEvidenceId = current.evidence[0]?.evidenceId;
	const foreignEvidenceId = foreign.evidence[0]?.evidenceId;
	if (currentEvidenceId === undefined || foreignEvidenceId === undefined) {
		throw new Error("Expected current issued evidence.");
	}
	const rejected = await Promise.all([
		executeTool(tools, "read_evidence", {
			queryRunId: "unknown-run",
			evidenceId: currentEvidenceId,
		}),
		executeTool(tools, "read_evidence", {
			queryRunId: current.queryRunId,
			evidenceId: foreignEvidenceId,
		}),
	]);
	for (const result of rejected) {
		expect(result.details).toEqual({
			kind: "error",
			code: "ARCHIVIST_CITATION_EVIDENCE_INVALID",
		});
	}
	expect(read).not.toHaveBeenCalled();

	app.search.search = async () => ({
		kind: "retrieval_error" as const,
		queryRunId: "failed-run" as SearchResponse["queryRunId"],
		results: [],
		error: { code: "ARCHIVIST_RETRIEVAL_FAILED", message: "Private failure." },
	});
	const failedSearch = await executeTool(tools, "search_corpus", { question: "failed search" });
	expect(failedSearch.details).toMatchObject({
		kind: "search",
		outcome: "retrieval_error",
		queryRunId: "failed-run",
	});
	const gateRejected = await executeTool(tools, "search_corpus", { question: "rejected search" });
	expect(gateRejected.details).toMatchObject({
		kind: "error",
		code: "ARCHIVIST_SEARCH_LIMIT",
	});
	for (const queryRunId of ["failed-run", first.queryRunId]) {
		const rejectedRead = await executeTool(tools, "read_evidence", {
			queryRunId,
			evidenceId: currentEvidenceId,
		});
		expect(rejectedRead.details).toEqual({
			kind: "error",
			code: "ARCHIVIST_CITATION_EVIDENCE_INVALID",
		});
	}
	expect(read).not.toHaveBeenCalled();
});

it("submits a validated answer from two recorded searches without exposing its prose", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const firstPath = await writeFixture(
		app.layout.home,
		"first.md",
		"# First\nFirst document unique evidence.",
	);
	const secondPath = await writeFixture(
		app.layout.home,
		"second.md",
		"# Second\nSecond document unique evidence.",
	);
	await app.imports.import({ paths: [firstPath, secondPath] });
	const turn = new PublicationTurn();
	const tools = createArchivistTools(app, new SearchTurnGate(), turn);
	const first = await executeTool(tools, "search_corpus", { question: "first document unique evidence" });
	const second = await executeTool(tools, "search_corpus", { question: "second document unique evidence" });
	const firstEvidence = (first.details as { evidence: Array<{ evidenceId: string; mnemonic: string; text: string }> }).evidence
		.find((evidence) => evidence.text.includes("First document unique evidence."));
	const secondEvidence = (second.details as { evidence: Array<{ evidenceId: string; mnemonic: string; text: string }> }).evidence
		.find((evidence) => evidence.text.includes("Second document unique evidence."));
	if (firstEvidence === undefined || secondEvidence === undefined) {
		throw new Error("Expected evidence from both recorded searches.");
	}

	expect(first).toMatchObject({
		content: [{
			type: "text",
			text: expect.stringContaining(
				`Citation: [${firstEvidence.mnemonic}]\nEvidence ID: ${firstEvidence.evidenceId}`,
			),
		}],
	});
	const read = await executeTool(tools, "read_evidence", {
		queryRunId: (first.details as { queryRunId: string }).queryRunId,
		evidenceId: firstEvidence.evidenceId,
	});
	expect(read).toMatchObject({
		content: [{
			type: "text",
			text: expect.stringContaining(
				`Citation: [${firstEvidence.mnemonic}]\nEvidence ID: ${firstEvidence.evidenceId}`,
			),
		}],
	});

	const submitted = await executeTool(tools, "submit_grounded_answer", {
		status: "grounded",
		sections: [{
			heading: "Answer",
			claims: [{
				text: "Both documents provide unique evidence.",
				citations: [
					{ evidenceId: firstEvidence.evidenceId, quote: firstEvidence.text },
					{ evidenceId: secondEvidence.evidenceId, quote: secondEvidence.text },
				],
			}],
		}],
		limitations: [],
	});

	expect(turn.searches()).toHaveLength(2);
	expect(submitted.content).toEqual([
		{ type: "text", text: "Answer validated. Present the validated answer now." },
	]);
	expect(submitted.details).toEqual({ kind: "validated_final", status: "grounded" });
	expect(submitted.terminate).not.toBe(true);
	expect(turn.pendingRendering()).toContain(`[${firstEvidence.mnemonic}]`);
	expect(JSON.stringify(submitted)).not.toContain("Both documents provide unique evidence.");
});

it("redacts invalid grounded answer submissions without accepting a rendering", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const turn = new PublicationTurn();
	const tools = createArchivistTools(app, undefined, turn);

	const rejected = await executeTool(tools, "submit_grounded_answer", {
		status: "grounded",
		sections: [],
		limitations: [],
	});

	expect(rejected).toEqual({
		content: [{ type: "text", text: "The Archivist request could not be completed." }],
		details: {
			kind: "error",
			code: "ARCHIVIST_TOOL_FAILED",
			stage: "answer_validation",
		},
	});
	expect(turn.pendingRendering()).toBeUndefined();
});

it("classifies direct malformed grounded-answer input without exposing it", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const malformed = { status: "invalid", privateAnswer: "do not expose" };
	const rejected = await executeTool(
		createArchivistTools(app, undefined, new PublicationTurn()),
		"submit_grounded_answer",
		malformed,
	);

	expect(rejected).toEqual({
		content: [{ type: "text", text: "The Archivist request could not be completed." }],
		details: {
			kind: "error",
			code: "ARCHIVIST_TOOL_INPUT_INVALID",
			stage: "input_validation",
		},
	});
	expect(JSON.stringify(rejected)).not.toContain("do not expose");
});

it("keeps Pi validation output and renders a valid second submission in the agent loop", async () => {
	const [{ runAgentLoop }, { createAssistantMessageEventStream }] = await Promise.all([
		import("@earendil-works/pi-agent-core"),
		import("@earendil-works/pi-ai/utils/event-stream"),
	]);
	const app = await makeOfflineContainer({ embeddings: new DeterministicFakeEmbeddingProvider() });
	const source = await writeFixture(app.layout.home, "loop.md", "# Loop\nExact loop evidence.");
	await app.imports.import({ paths: [source] });
	const searched = await app.search.search("exact loop evidence");
	if (searched.kind !== "success" || searched.results[0] === undefined) throw new Error("Expected issued evidence.");
	const turn = new PublicationTurn();
	turn.recordSearch(searched);
	const tools = createArchivistTools(app, new SearchTurnGate(), turn);
	const valid = {
		status: "grounded",
		sections: [{ heading: "Answer", claims: [{ text: "Exact loop evidence.", citations: [{ evidenceId: searched.results[0].evidenceId, quote: searched.results[0].text }] }] }],
		limitations: [],
	};
	const messages = [
		assistantTool("submit-invalid", "submit_grounded_answer", { status: "invalid" }),
		assistantTool("submit-valid", "submit_grounded_answer", valid),
		{ ...assistantTool("render", "corpus_status", {}), content: [{ type: "text" as const, text: "Untrusted final prose." }], stopReason: "stop" as const },
	];
	const events: Array<{ type: string; [key: string]: unknown }> = [];
	await runAgentLoop(
		[{ role: "user", content: [{ type: "text", text: "Question" }], timestamp: 0 }],
		{ systemPrompt: "", messages: [], tools },
		{ model: { provider: "test", id: "test" }, convertToLlm: async (value: unknown) => value },
		async (event: { type: string; message?: MessageEndEvent["message"] }) => {
			if (event.type === "message_end" && event.message !== undefined) {
				const finalized = finalizePublicationMessage(turn, event.message);
				Object.assign(event.message, finalized);
			}
			events.push(event);
		},
		undefined,
		async () => {
			const stream = createAssistantMessageEventStream();
			stream.push({ type: "done", reason: messages[0]?.stopReason, message: messages.shift() });
			return stream;
		},
	);
	const validation = events.find((event) => event.type === "tool_execution_end" && event.toolCallId === "submit-invalid");
	expect(validation).toMatchObject({ isError: true, result: { details: {} } });
	expect((validation?.result as { content: Array<{ text: string }> }).content[0]?.text).toContain("Validation failed for tool");
	expect(events.find((event) => event.type === "tool_execution_end" && event.toolCallId === "submit-valid")).toMatchObject({
		isError: false,
		result: { details: { kind: "validated_final", status: "grounded" } },
	});
	expect(events.filter((event) => event.type === "tool_execution_start" && event.toolName === "submit_grounded_answer")).toHaveLength(2);
	const final = events.filter((event) => event.type === "message_end").at(-1)?.message as AssistantMessage;
	expect(final.content).toEqual([expect.objectContaining({ type: "text", text: expect.stringContaining("Exact loop evidence") })]);
});

it("exposes a safe answer-validation stage in Pi execution events", async () => {
	const [{ runAgentLoop }, { createAssistantMessageEventStream }] = await Promise.all([
		import("@earendil-works/pi-agent-core"),
		import("@earendil-works/pi-ai/utils/event-stream"),
	]);
	const app = await makeOfflineContainer({ embeddings: new DeterministicFakeEmbeddingProvider() });
	const turn = new PublicationTurn();
	const messages = [
		assistantTool("submit-semantic-invalid", "submit_grounded_answer", {
			status: "grounded",
			sections: [],
			limitations: [],
		}),
		{ ...assistantTool("final", "corpus_status", {}), content: [{ type: "text" as const, text: "Untrusted final prose." }], stopReason: "stop" as const },
	];
	const events: Array<{ type: string; [key: string]: unknown }> = [];
	await runAgentLoop(
		[{ role: "user", content: [{ type: "text", text: "Question" }], timestamp: 0 }],
		{ systemPrompt: "", messages: [], tools: createArchivistTools(app, new SearchTurnGate(), turn) },
		{ model: { provider: "test", id: "test" }, convertToLlm: async (value: unknown) => value },
		async (event: { type: string; message?: MessageEndEvent["message"] }) => {
			if (event.type === "message_end" && event.message !== undefined) {
				Object.assign(event.message, finalizePublicationMessage(turn, event.message));
			}
			events.push(event);
		},
		undefined,
		async () => {
			const stream = createAssistantMessageEventStream();
			stream.push({ type: "done", reason: messages[0]?.stopReason, message: messages.shift() });
			return stream;
		},
	);

	expect(events.find((event) =>
		event.type === "tool_execution_end" && event.toolCallId === "submit-semantic-invalid",
	)).toMatchObject({
		isError: false,
		result: {
			details: {
				kind: "error",
				code: "ARCHIVIST_TOOL_FAILED",
				stage: "answer_validation",
			},
		},
	});
});

it("reports an unknown evidence ID and a bad quote together so one correction succeeds", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const source = await writeFixture(app.layout.home, "correction.md", "# Correction\nExact evidence.");
	await app.imports.import({ paths: [source] });
	const turn = new PublicationTurn();
	const tools = createArchivistTools(app, new SearchTurnGate(), turn);
	const search = await executeTool(tools, "search_corpus", { question: "exact evidence" });
	const evidence = (search.details as { evidence: Array<{ evidenceId: string; text: string }> }).evidence[0];
	if (evidence === undefined) throw new Error("Expected issued evidence.");

	finalizePublicationMessage(turn, assistantTool("submit-1", "submit_grounded_answer", {}));
	const rejected = await executeTool(tools, "submit_grounded_answer", {
		status: "grounded",
		sections: [{ heading: "Answer", claims: [{ text: "Exact evidence.", citations: [
			{ evidenceId: "ev_3fake", quote: evidence.text },
			{ evidenceId: evidence.evidenceId, quote: "A paraphrase, not an exact quote." },
		] }] }],
		limitations: [],
	});
	expect(rejected.details).toEqual({
		kind: "error",
		code: "ARCHIVIST_CITATION_EVIDENCE_INVALID",
		stage: "citation_reference",
	});
	expect(rejected.content).toEqual([{ type: "text", text: [
		"Fix all of these citation problems before resubmitting:",
		"Section 1, claim 1, citation 1: Use an evidence ID issued for the current request.",
		"Section 1, claim 1, citation 2: Use a quote that selects one exact occurrence in the cited evidence.",
	].join("\n") }]);

	const correction = assistantTool("submit-2", "submit_grounded_answer", {});
	expect(finalizePublicationMessage(turn, correction)).toEqual(correction);
	const accepted = await executeTool(tools, "submit_grounded_answer", {
		status: "grounded",
		sections: [{ heading: "Answer", claims: [{ text: "Exact evidence.", citations: [{ evidenceId: evidence.evidenceId, quote: evidence.text }] }] }],
		limitations: [],
	});
	expect(accepted.details).toEqual({ kind: "validated_final", status: "grounded" });

	const rendered = finalizePublicationMessage(turn, assistantTool("ignored", "corpus_status", {}));
	if (rendered.role !== "assistant") throw new Error("Expected an assistant message.");
	expect(rendered.content).toEqual([expect.objectContaining({ type: "text", text: expect.stringContaining("Exact evidence") })]);
});

it("classifies an exact quote mismatch", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const source = await writeFixture(app.layout.home, "quote.md", "# Quote\nExact evidence.");
	await app.imports.import({ paths: [source] });
	const turn = new PublicationTurn();
	const tools = createArchivistTools(app, new SearchTurnGate(), turn);
	const search = await executeTool(tools, "search_corpus", { question: "exact evidence" });
	const evidence = (search.details as { evidence: Array<{ evidenceId: string }> }).evidence[0];
	if (evidence === undefined) throw new Error("Expected issued evidence.");

	const rejected = await executeTool(tools, "submit_grounded_answer", {
		status: "grounded",
		sections: [{ heading: "Answer", claims: [{ text: "Exact evidence.", citations: [{ evidenceId: evidence.evidenceId, quote: "not in evidence" }] }] }],
		limitations: [],
	});

	expect(rejected.details).toEqual({
		kind: "error",
		code: "ARCHIVIST_TOOL_FAILED",
		stage: "citation_quote_mismatch",
	});
	expect(JSON.stringify(rejected)).not.toContain("not in evidence");
});

it("ends after a second rejected grounded-answer submission", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	app.answers.submit = async () => {
		throw { code: "ARCHIVIST_CITATION_EVIDENCE_INVALID" };
	};
	const turn = new PublicationTurn();
	const tools = createArchivistTools(app, undefined, turn);
	const rejected = { status: "no_evidence", sections: [], limitations: ["No evidence."] };

	finalizePublicationMessage(turn, assistantTool("submit-1", "submit_grounded_answer", {}));
	await executeTool(tools, "submit_grounded_answer", rejected);
	const correction = assistantTool("submit-2", "submit_grounded_answer", {});
	expect(finalizePublicationMessage(turn, correction)).toEqual(correction);
	await executeTool(tools, "submit_grounded_answer", rejected);

	expect(finalizePublicationMessage(turn, assistantTool("late", "corpus_status", {}))).toEqual(expect.objectContaining({
		content: [{ type: "text", text: "Archivist could not publish a validated answer." }],
	}));
});

it("blocks search and evidence reads while a grounded answer is awaiting correction", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	app.answers.submit = async () => {
		throw { code: "ARCHIVIST_CITATION_EVIDENCE_INVALID" };
	};
	const turn = new PublicationTurn();
	const tools = createArchivistTools(app, new SearchTurnGate(), turn);
	const search = vi.spyOn(app.search, "search");
	const read = vi.spyOn(app.evidence, "read");

	finalizePublicationMessage(turn, assistantTool("submit-1", "submit_grounded_answer", {}));
	await executeTool(tools, "submit_grounded_answer", {
		status: "no_evidence",
		sections: [],
		limitations: ["No evidence."],
	});

	for (const [name, input] of [
		["search_corpus", { question: "another search" }],
		["read_evidence", { queryRunId: "run_unknown", evidenceId: "ev_unknown" }],
	] as const) {
		expect(await executeTool(tools, name, input)).toMatchObject({
			details: { kind: "error", code: "ARCHIVIST_TOOL_FAILED" },
		});
	}
	expect(search).not.toHaveBeenCalled();
	expect(read).not.toHaveBeenCalled();
});

it("keeps non-correctable grounded-answer failures terminal", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	app.answers.submit = async () => {
		throw {
			code: "PRIVATE_INTERNAL_FAILURE",
			message: "private provider message",
			stack: "private stack",
			providerData: "private raw result",
		};
	};
	const turn = new PublicationTurn();
	const tools = createArchivistTools(app, undefined, turn);

	finalizePublicationMessage(turn, assistantTool("submit-1", "submit_grounded_answer", {}));
	const rejected = await executeTool(tools, "submit_grounded_answer", {
		status: "grounded",
		sections: [{ heading: "private answer text", claims: [{
			text: "private answer text",
			citations: [{ evidenceId: "ev_private", quote: "private quote and passage" }],
		}] }],
		limitations: ["private answer text"],
	});
	expect(rejected).toMatchObject({
		details: {
			kind: "error",
			code: "ARCHIVIST_TOOL_FAILED",
			stage: "unexpected_internal",
		},
	});
	expect(JSON.stringify(rejected)).not.toMatch(
		/private (answer text|quote and passage|provider message|stack|raw result)/,
	);

	expect(finalizePublicationMessage(turn, assistantTool("submit-2", "submit_grounded_answer", {}))).toEqual(expect.objectContaining({
		content: [{ type: "text", text: "Archivist could not publish a validated answer." }],
	}));
});

it("rejects submission execution after the request has completed", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const turn = new PublicationTurn();
	turn.finalizeSubmission();
	turn.beginSubmission();
	turn.accept("Already published.");
	turn.complete();
	const submit = vi.spyOn(app.answers, "submit");
	const tools = createArchivistTools(app, undefined, turn);

	const rejected = await executeTool(tools, "submit_grounded_answer", {
		status: "no_evidence",
		sections: [],
		limitations: ["No evidence was found."],
	});

	expect(rejected).toEqual({
		content: [{ type: "text", text: "The Archivist request could not be completed." }],
		details: {
			kind: "error",
			code: "ARCHIVIST_TOOL_FAILED",
			stage: "unexpected_internal",
		},
	});
	expect(submit).not.toHaveBeenCalled();
});

it("validates every schema before calling a service", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const turn = new PublicationTurn();
	const tools = createArchivistTools(app, undefined, turn);
	const calls = { imports: 0, list: 0, inspect: 0, search: 0, read: 0, status: 0, remove: 0, rebuild: 0 };
	app.imports.import = async () => (calls.imports += 1, { items: [] });
	app.registry.listActive = async () => (calls.list += 1, []);
	app.registry.inspect = async () => (calls.inspect += 1, undefined);
	app.search.search = async () => (calls.search += 1, { kind: "success", queryRunId: "run_test", results: [] });
	app.evidence.read = async () => (calls.read += 1, {} as never);
	app.corpus.status = async () => (calls.status += 1, {} as never);
	app.corpus.remove = async () => (calls.remove += 1, {} as never);
	app.corpus.rebuild = async () => (calls.rebuild += 1, {} as never);

	for (const [name, input] of [
		["ingest_documents", { paths: [] }],
		["list_documents", { extra: true }],
		["inspect_document", { mnemonic: "", extra: true }],
		["search_corpus", { question: "", extra: true }],
		["read_evidence", { queryRunId: "", evidenceId: "x", extra: true }],
		["corpus_status", { extra: true }],
		["remove_documents", { mnemonics: [], confirmed: false }],
		["rebuild_corpus", { confirmed: false, extra: true }],
	] as const) {
		const result = await executeTool(tools, name, input);
		expect(result.details).toEqual({ kind: "error", code: "ARCHIVIST_TOOL_INPUT_INVALID" });
	}
	expect(calls).toEqual({ imports: 0, list: 0, inspect: 0, search: 0, read: 0, status: 0, remove: 0, rebuild: 0 });
	expect(turn.requiresEnforcement()).toBe(true);
});

it("returns only logical metadata, complete issued evidence, and redacted errors", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const tools = createArchivistTools(app, new SearchTurnGate());
	const originalPath = await writeFixture(
		app.layout.home,
		"private/source.md",
		"# Heading\nExact complete evidence text.",
	);
	const ingested = await executeTool(tools, "ingest_documents", {
		paths: [originalPath],
		batchLabel: "  Batch\0😀 end  ",
	});
	expect(JSON.stringify(ingested)).not.toContain(originalPath);
	expect(JSON.stringify(ingested)).not.toContain("hash");
	const active = (await app.registry.listActive())[0];
	if (active === undefined) throw new Error("Expected an active document.");
	expect(ingested.details).toMatchObject({
		items: [{ normalizedName: "source.md", outcome: "imported", mnemonic: active.mnemonic }],
	});
	expect(ingested).toMatchObject({
		content: [{
			type: "text",
			text: expect.stringContaining(`[${active.mnemonic}] source.md`),
		}],
	});

	const listed = await executeTool(tools, "list_documents", {});
	expect(listed.details).toMatchObject({
		documents: [{ mnemonic: expect.any(String), displayName: "source.md", batchLabel: "  Batch\0😀 end  " }],
	});
	expect(JSON.stringify(listed)).not.toContain(originalPath);
	expect(JSON.stringify(listed)).not.toMatch(/documentId|versionId|activeVersionId|contentHash/i);
	const mnemonic = (listed.details as { documents: Array<{ mnemonic: string }> }).documents[0]!.mnemonic;
	expect(listed).toMatchObject({
		content: [{
			type: "text",
			text: `[${mnemonic}] source.md —   Batch\0😀 end   — text/markdown — 1 chunks`,
		}],
	});
	const inspected = await executeTool(tools, "inspect_document", { mnemonic: `  ${mnemonic}\n` });
	expect(inspected.details).toMatchObject({
		kind: "document",
		document: { mnemonic, displayName: "source.md" },
	});
	expect(JSON.stringify(inspected)).not.toMatch(/documentId|versionId|activeVersionId|contentHash/);

	const searched = await executeTool(tools, "search_corpus", { question: "complete evidence" });
	expect(searched.details).toMatchObject({
		kind: "search",
		outcome: "success",
		queryRunId: expect.any(String),
	});
	const search = searched.details as { queryRunId: string; evidence: Array<{ chunkId: string; mnemonic: string; evidenceId: string; displayName: string; heading: string; text: string }> };
	expect(search.evidence).toHaveLength(1);
	expect(app.traces.get(search.queryRunId)).toMatchObject({
		status: "retrieval_complete",
		events: expect.arrayContaining([
			expect.objectContaining({
				type: "query_completed",
				details: { evidenceCount: search.evidence.length, success: true },
			}),
		]),
	});
	expect(search.evidence[0]).toEqual({
		chunkId: "fixture-docling-chunk",
		mnemonic: active.mnemonic,
		evidenceId: expect.any(String),
		displayName: "source.md",
		heading: "Heading",
		text: "# Heading\nExact complete evidence text.",
	});
	expect(searched.content).toEqual([{
		type: "text",
		text: expect.stringMatching(
			new RegExp(
				`^Search 1 of 3\\nQuery Run ID: ${search.queryRunId}\\n\\nCitation: \\[${active.mnemonic}\\]\\nEvidence ID: ${search.evidence[0]!.evidenceId}\\nDocument: source.md\\nHeading: Heading`,
			),
		),
	}]);
	expect(JSON.stringify(searched)).not.toMatch(/score|vector|rowId|documentId|versionId|hash|path/i);

	const read = await executeTool(tools, "read_evidence", {
		queryRunId: search.queryRunId,
		evidenceId: search.evidence[0]!.evidenceId,
	});
	expect(read.content).toEqual([{
		type: "text",
		text: expect.stringContaining(
			`Citation: [${active.mnemonic}]\nEvidence ID: ${search.evidence[0]!.evidenceId}\nDocument: source.md\nHeading: Heading`,
		),
	}]);
	const { chunkId: _chunkId, ...readEvidence } = search.evidence[0]!;
	expect(read.details).toMatchObject({ kind: "evidence", evidence: readEvidence });

	const status = await executeTool(tools, "corpus_status", {});
	expect(status.details).toEqual({
		kind: "status",
		health: "ready",
		incompleteVersionCount: 0,
		pendingCleanupCount: 0,
		codes: [],
	});
	expect(JSON.stringify(status)).not.toContain(app.layout.home);
	expect(JSON.stringify(status)).not.toContain("fingerprint");

	const missing = await executeTool(tools, "read_evidence", { queryRunId: "run_missing", evidenceId: "ev_missing" });
	expect(missing.details).toEqual({ kind: "error", code: "ARCHIVIST_CITATION_EVIDENCE_INVALID" });
	expect(JSON.stringify(missing)).not.toContain("run_missing");
});

it("renders an explicit fallback when no active documents exist", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});

	const listed = await executeTool(createArchivistTools(app), "list_documents", {});

	expect(listed).toEqual({
		content: [{ type: "text", text: "No active documents." }],
		details: { kind: "documents", documents: [] },
	});
});

it("returns redacted stable codes for invalid and unknown mnemonics", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const tools = createArchivistTools(app);

	const invalid = await executeTool(tools, "inspect_document", {
		mnemonic: "senso-udell-coarb-0000",
	});
	const unknown = await executeTool(tools, "inspect_document", {
		mnemonic: "senso-udell-coarb-3389",
	});

	expect(invalid.details).toEqual({ kind: "error", code: "ARCHIVIST_TOOL_FAILED" });
	expect(unknown.details).toEqual({ kind: "error", code: "ARCHIVIST_DOCUMENT_UNKNOWN" });
	expect(JSON.stringify([invalid, unknown])).not.toMatch(
		/documentId|versionId|activeVersionId|contentHash/,
	);
});

it("renders nonterminal redacted removal previews for invalid and unknown mnemonics", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const source = await writeFixture(app.layout.home, "fixture.md", "# Fixture\ntext");
	await app.imports.import({ paths: [source] });
	const active = (await app.registry.listActive())[0];
	if (active === undefined) throw new Error("Expected an active document.");
	const version = await app.registry.getActive(active.documentId);
	if (version === undefined) throw new Error("Expected an active version.");
	const tools = createArchivistTools(app);

	for (const mnemonic of [
		"not-a-mnemonic",
		"senso-udell-coarb-0000",
		"senso-udell-coarb-3389",
	]) {
		const preview = await executeTool(tools, "remove_documents", {
			mnemonics: [mnemonic],
			confirmed: false,
		});

		expect(preview).toEqual({
			content: [{ type: "text", text: "Document removal failed: 0 document(s)." }],
			details: {
				kind: "removal",
				outcome: "failed",
				documentCount: 0,
				mnemonics: [],
				displayNames: [],
				codes: ["ARCHIVIST_TOOL_FAILED"],
			},
		});
		expect(preview).not.toHaveProperty("terminate");
		expect(JSON.stringify(preview)).not.toMatch(/documentId|versionId|activeVersionId|contentHash/);
		expect(JSON.stringify(preview)).not.toContain(active.documentId);
		expect(JSON.stringify(preview)).not.toContain(active.activeVersionId);
		expect(JSON.stringify(preview)).not.toContain(version.contentHash);
	}
});

it("renders lean status and requires explicit administration confirmation", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const source = await writeFixture(app.layout.home, "guide.md", "# Guide\ntext");
	await app.imports.import({ paths: [source] });
	const active = (await app.registry.listActive())[0];
	if (active === undefined) throw new Error("Expected an active document.");
	const tools = createArchivistTools(app);

	const status = await executeTool(tools, "corpus_status", {});
	expect(status.details).toEqual({
		kind: "status",
		health: "ready",
		incompleteVersionCount: 0,
		pendingCleanupCount: 0,
		codes: [],
	});
	const preview = await executeTool(tools, "remove_documents", {
		mnemonics: [active.mnemonic],
		confirmed: false,
	});
	expect(preview).toMatchObject({
		details: {
			kind: "removal",
			outcome: "confirmation_required",
			documentCount: 1,
			mnemonics: [active.mnemonic],
			displayNames: ["guide.md"],
			codes: [],
		},
	});
	expect(preview).toMatchObject({
		content: [{
			type: "text",
			text: expect.stringContaining(`[${active.mnemonic}] guide.md`),
		}],
	});
	expect(JSON.stringify(preview)).not.toMatch(/documentId|versionId|activeVersionId|contentHash/);
	expect(preview).not.toHaveProperty("terminate");
	expect(await app.registry.getActive(active.documentId)).toBeDefined();
	const rebuildPreview = await executeTool(tools, "rebuild_corpus", { confirmed: false });
	expect(rebuildPreview).toMatchObject({
		details: { kind: "rebuild", outcome: "confirmation_required", documentCount: 1, codes: [] },
	});
	expect(rebuildPreview).not.toHaveProperty("terminate");

	const removed = await executeTool(tools, "remove_documents", {
		mnemonics: [active.mnemonic],
		confirmed: true,
	});
	expect(removed).toMatchObject({
		details: {
			kind: "removal",
			outcome: "removed",
			documentCount: 1,
			mnemonics: [active.mnemonic],
			codes: [],
		},
		terminate: true,
	});
	expect(removed).toMatchObject({
		content: [{
			type: "text",
			text: expect.stringContaining(`[${active.mnemonic}] guide.md`),
		}],
	});
});

it("renders only the safe legacy incomplete count and warning in a rebuild preview", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	app.corpus.rebuild = async () => ({
		outcome: "confirmation_required",
		documentCount: 2,
		errors: [],
		legacyIncompleteCount: 1,
		legacyIncompleteWarning: true,
	});

	const preview = await executeTool(createArchivistTools(app), "rebuild_corpus", { confirmed: false });

	expect(preview).toEqual({
		content: [{ type: "text", text: "Corpus rebuild confirmation_required: 2 document(s)." }],
		details: {
			kind: "rebuild",
			outcome: "confirmation_required",
			documentCount: 2,
			legacyIncompleteCount: 1,
			legacyIncompleteWarning: true,
			codes: [],
		},
	});
	expect(JSON.stringify(preview)).not.toMatch(/cleanupId|versionId|documentId|private/i);
});

it("renders redacted administration reports and makes confirmed failures terminal", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const tools = createArchivistTools(app);
	app.corpus.remove = async () => ({
		outcome: "failed",
		documentCount: 0,
		mnemonics: [],
		displayNames: [],
		errors: [{ code: "ARCHIVIST_REMOVAL_FAILED", message: "private exception at secret/path" }],
	});
	app.corpus.rebuild = async () => ({
		outcome: "failed",
		documentCount: 0,
		errors: [{ code: "ARCHIVIST_PRIVATE_FAILURE", message: "private exception at secret/path" }],
		legacyIncompleteCount: 0,
	});

	const removal = await executeTool(tools, "remove_documents", {
		mnemonics: ["senso-udell-coarb-3389"],
		confirmed: true,
	});
	const rebuild = await executeTool(tools, "rebuild_corpus", { confirmed: true });

	expect(removal).toMatchObject({
		details: { kind: "removal", outcome: "failed", codes: ["ARCHIVIST_REMOVAL_FAILED"] },
		terminate: true,
	});
	expect(rebuild).toMatchObject({
		details: { kind: "rebuild", outcome: "failed", codes: ["ARCHIVIST_TOOL_FAILED"] },
		terminate: true,
	});
	expect(JSON.stringify([removal, rebuild])).not.toMatch(/private exception|secret\/path|ARCHIVIST_PRIVATE_FAILURE/);

	app.corpus.remove = async () => {
		throw { code: "ARCHIVIST_REMOVAL_FAILED", message: "private exception at secret/path" };
	};
	app.corpus.rebuild = async () => {
		throw { code: "ARCHIVIST_PRIVATE_FAILURE", message: "private exception at secret/path" };
	};
	const removalError = await executeTool(tools, "remove_documents", {
		mnemonics: ["senso-udell-coarb-3389"], confirmed: true,
	});
	const rebuildError = await executeTool(tools, "rebuild_corpus", { confirmed: true });
	expect(removalError).toMatchObject({
		details: { kind: "error", code: "ARCHIVIST_REMOVAL_FAILED" }, terminate: true,
	});
	expect(rebuildError).toMatchObject({
		details: { kind: "error", code: "ARCHIVIST_TOOL_FAILED" }, terminate: true,
	});
	expect(JSON.stringify([removalError, rebuildError])).not.toMatch(/private exception|secret\/path|ARCHIVIST_PRIVATE_FAILURE/);
});

it("reports confirmed administration outcomes after cancellation begins during service work", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const tools = createArchivistTools(app);
	const removalEntered = createDeferred<void>();
	const rebuildEntered = createDeferred<void>();
	const removalReport = createDeferred<{ outcome: "removed"; documentCount: number; mnemonics: readonly string[]; displayNames: readonly string[]; errors: readonly [] }>();
	const rebuildReport = createDeferred<{ outcome: "rebuilt"; documentCount: number; errors: readonly []; legacyIncompleteCount: number }>();
	app.corpus.remove = async () => {
		removalEntered.resolve();
		return removalReport.promise;
	};
	app.corpus.rebuild = async () => {
		rebuildEntered.resolve();
		return rebuildReport.promise;
	};

	const removalController = new AbortController();
	const removalPending = executeTool(tools, "remove_documents", {
		mnemonics: ["senso-udell-coarb-3389"], confirmed: true,
	}, removalController.signal);
	await removalEntered.promise;
	removalController.abort();
	removalReport.resolve({
		outcome: "removed",
		documentCount: 1,
		mnemonics: ["senso-udell-coarb-3389"],
		displayNames: ["guide.md"],
		errors: [],
	});

	const rebuildController = new AbortController();
	const rebuildPending = executeTool(tools, "rebuild_corpus", { confirmed: true }, rebuildController.signal);
	await rebuildEntered.promise;
	rebuildController.abort();
	rebuildReport.resolve({ outcome: "rebuilt", documentCount: 1, errors: [], legacyIncompleteCount: 0 });

	await expect(removalPending).resolves.toMatchObject({
		details: { kind: "removal", outcome: "removed" }, terminate: true,
	});
	await expect(rebuildPending).resolves.toMatchObject({
		details: { kind: "rebuild", outcome: "rebuilt" }, terminate: true,
	});
});

it("closes redacted retrieval failures with an error trace", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const tools = createArchivistTools(app);
	const queryRunId = app.evidence.begin("private question", Date.now()).queryRunId;
	app.traces.start(queryRunId, "private question");
	app.traces.append(queryRunId, {
		type: "search_failed",
		elapsedMs: 1,
		code: "ARCHIVIST_RETRIEVAL_FAILED",
		details: {},
	});
	app.search.search = async () => ({
		kind: "retrieval_error",
		queryRunId,
		results: [],
		error: {
			code: "ARCHIVIST_RETRIEVAL_FAILED",
			message: "private retrieval at private/path",
		},
	});

	const failed = await executeTool(tools, "search_corpus", {
		question: "private question",
	});

	expect(failed.details).toEqual({
		kind: "search",
		outcome: "retrieval_error",
		queryRunId,
		searchCount: 1,
		searchLimit: 3,
		evidence: [],
		code: "ARCHIVIST_RETRIEVAL_FAILED",
	});
	expect(failed.content).toEqual([{
		type: "text",
		text: `Search 1 of 3\nQuery Run ID: ${queryRunId}\nCorpus retrieval failed: ARCHIVIST_RETRIEVAL_FAILED.`,
	}]);
	expect(failed).not.toHaveProperty("terminate");
	expect(app.traces.get(queryRunId)).toMatchObject({
		status: "retrieval_error",
		events: expect.arrayContaining([
			expect.objectContaining({
				type: "query_failed",
				code: "ARCHIVIST_RETRIEVAL_FAILED",
				details: { evidenceCount: 0, success: false },
			}),
		]),
	});
	expect(JSON.stringify(failed)).not.toMatch(/private retrieval|private\/path|private question/);
});

it("preserves evidence read count and deadline errors", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const tools = createArchivistTools(app);
	const path = await writeFixture(app.layout.home, "limits.md", "# Limits\nExact limit evidence.");
	await executeTool(tools, "ingest_documents", { paths: [path] });
	const search = await executeTool(tools, "search_corpus", { question: "limit evidence" });
	const details = search.details as { queryRunId: string; evidence: Array<{ evidenceId: string }> };
	const evidenceId = details.evidence[0]!.evidenceId;
	for (let read = 0; read < 8; read += 1) {
		await executeTool(tools, "read_evidence", { queryRunId: details.queryRunId, evidenceId });
	}
	expect((await executeTool(tools, "read_evidence", { queryRunId: details.queryRunId, evidenceId })).details).toEqual({
		kind: "error",
		code: "ARCHIVIST_EVIDENCE_READ_LIMIT",
	});

	const deadlineSearch = await executeTool(tools, "search_corpus", { question: "limit evidence" });
	const deadline = deadlineSearch.details as { queryRunId: string; evidence: Array<{ evidenceId: string }> };
	vi.spyOn(Date, "now").mockReturnValue(Date.now() + 120_001);
	try {
		expect((await executeTool(tools, "read_evidence", {
			queryRunId: deadline.queryRunId,
			evidenceId: deadline.evidence[0]!.evidenceId,
		})).details).toEqual({ kind: "error", code: "ARCHIVIST_QUERY_DEADLINE_EXCEEDED" });
	} finally {
		vi.restoreAllMocks();
	}
});

it("redacts unknown service failure codes", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const tools = createArchivistTools(app);
	app.registry.listActive = async () => {
		throw { code: "ARCHIVIST_DEPENDENCY_SECRET" };
	};

	expect((await executeTool(tools, "list_documents", {})).details).toEqual({
		kind: "error",
		code: "ARCHIVIST_TOOL_FAILED",
	});
});

it("redacts unknown ingest item failure codes to ARCHIVIST_TOOL_FAILED", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const tools = createArchivistTools(app);
	app.imports.import = async () => ({
		items: [{
			normalizedName: "private.md",
			outcome: "failed",
			error: { code: "ARCHIVIST_PRIVATE_FAILURE", message: "private failure" },
		}],
	});

	const report = await executeTool(tools, "ingest_documents", {
		paths: ["private.md"],
	});
	expect(report.details).toEqual({
		kind: "ingest",
		items: [{
			normalizedName: "private.md",
			outcome: "failed",
			code: "ARCHIVIST_TOOL_FAILED",
		}],
	});
});

it("redacts mixed ingest results and terminates with counts and public failure codes", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const tools = createArchivistTools(app);
	app.imports.import = async () => ({
		items: [
			{
				normalizedName: "imported.md",
				mnemonic: "senso-udell-coarb-3389",
				outcome: "imported",
			},
			{
				normalizedName: "skipped.md",
				mnemonic: "senso-udell-coarb-3389",
				outcome: "skipped",
			},
			{
				normalizedName: "failed.md",
				outcome: "failed",
				error: { code: "ARCHIVIST_EMBEDDING_AUTH_REQUIRED", message: "private message" },
			},
		],
	});

	const report = await executeTool(tools, "ingest_documents", {
		paths: ["private.md"],
	});
	expect(report).toMatchObject({
		content: [{
			type: "text",
			text: "Document ingestion completed: 1 imported, 1 skipped, 1 failed (ARCHIVIST_EMBEDDING_AUTH_REQUIRED).\n[senso-udell-coarb-3389] imported.md — imported\n[senso-udell-coarb-3389] skipped.md — skipped",
		}],
		details: {
			kind: "ingest",
			items: [
				{
					normalizedName: "imported.md",
					mnemonic: "senso-udell-coarb-3389",
					outcome: "imported",
				},
				{
					normalizedName: "skipped.md",
					mnemonic: "senso-udell-coarb-3389",
					outcome: "skipped",
				},
				{
					normalizedName: "failed.md",
					outcome: "failed",
					code: "ARCHIVIST_EMBEDDING_AUTH_REQUIRED",
				},
			],
		},
		terminate: true,
	});
	expect(JSON.stringify(report)).not.toMatch(/private failure|private\.md/);
});

it("reports replacement confirmations with active public mnemonics", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const tools = createArchivistTools(app);
	app.imports.import = async () => ({
		items: [{
			normalizedName: "guide.md",
			displayName: "Guide.MD",
			mnemonic: "senso-udell-coarb-3389" as const,
			previewRef: "2365ccd2-a328-4e7b-b437-4c72ad4fea5d",
			outcome: "replacement_confirmation_required" as const,
			documentId: "private-doc",
			versionId: "private-version",
			contentHash: "private-hash",
			originalPath: "private.md",
		}],
	});

	const report = await executeTool(tools, "ingest_documents", {
		paths: ["private.md"],
		replacement: { mnemonic: "senso-udell-coarb-3389" },
	});

	expect(report).toMatchObject({
		content: [{
			type: "text",
			text: expect.stringContaining("[senso-udell-coarb-3389] Guide.MD — replacement confirmation required\nPreview reference: 2365ccd2-a328-4e7b-b437-4c72ad4fea5d"),
		}],
		details: {
			kind: "ingest",
			items: [{
				normalizedName: "guide.md",
				mnemonic: "senso-udell-coarb-3389",
				displayName: "Guide.MD",
				previewRef: "2365ccd2-a328-4e7b-b437-4c72ad4fea5d",
				outcome: "replacement_confirmation_required",
			}],
		},
		terminate: true,
	});
	expect(JSON.stringify(report)).not.toMatch(/documentId|versionId|activeVersionId|contentHash|private[-.]/);
});

it.each(["preview", "confirmation"] as const)("preserves the pending replacement preview after a malformed label in a %s request", async (attempt) => {
	const app = await makeOfflineContainer();
	const tools = createArchivistTools(app);
	const first = await writeFixture(app.layout.home, "first/Guide.md", "original evidence");
	const candidate = await writeFixture(app.layout.home, "next/Guide.md", "different evidence");
	await app.imports.import({ paths: [first] });
	const [target] = await app.registry.listActive();
	if (!target) throw new Error("Expected an active target.");
	const confirmation = await previewReplacement(app.imports, candidate, target.mnemonic, "Revision");
	const malformed = await executeTool(tools, "ingest_documents", {
		...confirmation,
		replacement: attempt === "confirmation" ? confirmation.replacement : { mnemonic: target.mnemonic },
		batchLabel: "x\ud800y",
	});
	const corrected = await executeTool(tools, "ingest_documents", confirmation);
	expect(corrected.details).toMatchObject({ kind: "ingest", items: [{ outcome: "imported" }] });
	expect(malformed.details).toEqual({ kind: "error", code: "ARCHIVIST_TOOL_INPUT_INVALID" });
});

it("rejects legacy basename confirmation and asks for a fresh preview when an unknown ref has a missing source", async () => {
	const app = await makeOfflineContainer({ embeddings: new DeterministicFakeEmbeddingProvider() });
	const tools = createArchivistTools(app);
	const first = await writeFixture(app.layout.home, "first/Guide.md", "original evidence");
	const candidate = await writeFixture(app.layout.home, "next/Guide.md", "different evidence");
	await app.imports.import({ paths: [first] });
	const active = await app.registry.listActive();
	const [target] = active;
	if (!target) throw new Error("Expected an active target.");
	const legacy = await executeTool(tools, "ingest_documents", { paths: [candidate], confirmReplacement: true });
	expect(legacy.details).toEqual({ kind: "error", code: "ARCHIVIST_TOOL_INPUT_INVALID" });
	await unlink(candidate);
	const malformed = await executeTool(tools, "ingest_documents", {
		paths: [candidate], replacement: { mnemonic: target.mnemonic, previewRef: "not-a-uuid" },
	});
	expect(malformed.details).toEqual({ kind: "error", code: "ARCHIVIST_TOOL_INPUT_INVALID" });
	const stale = await executeTool(tools, "ingest_documents", {
		paths: [candidate], replacement: { mnemonic: target.mnemonic, previewRef: "2365ccd2-a328-4e7b-b437-4c72ad4fea5d" },
	});
	expect(stale).toMatchObject({
		content: [{ type: "text", text: expect.stringMatching(/preview again/i) }],
		details: { kind: "ingest", items: [{ outcome: "failed", code: "ARCHIVIST_REPLACEMENT_STALE" }] },
		terminate: true,
	});
	expect(JSON.stringify(stale)).not.toContain(candidate);
	expect(await app.registry.listActive()).toEqual(active);
});

it("reports only a safe pending-cleanup count for committed imports", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const tools = createArchivistTools(app);
	app.imports.import = async () => ({
		items: [
			{
				normalizedName: "first.md",
				mnemonic: "senso-udell-coarb-3389" as const,
				outcome: "imported" as const,
				cleanupPending: true as const,
			},
			{
				normalizedName: "second.md",
				mnemonic: "senso-udell-coarb-3389" as const,
				outcome: "imported" as const,
			},
		],
	});

	const report = await executeTool(tools, "ingest_documents", {
		paths: ["private.md"],
	});

	expect(report).toMatchObject({
		content: [{
			type: "text",
			text: "Document ingestion completed: 2 imported, 0 skipped, 0 failed; 1 pending cleanup.\n[senso-udell-coarb-3389] first.md — imported\n[senso-udell-coarb-3389] second.md — imported",
		}],
		details: {
			kind: "ingest",
			items: [
				{
					normalizedName: "first.md",
					mnemonic: "senso-udell-coarb-3389",
					outcome: "imported",
				},
				{
					normalizedName: "second.md",
					mnemonic: "senso-udell-coarb-3389",
					outcome: "imported",
				},
			],
			pendingCleanupCount: 1,
		},
		terminate: true,
	});
	expect(JSON.stringify(report)).not.toMatch(/cleanupId|versionId|documentId|private\.md/i);
});

it("summarizes all-imported batches as terminal redacted results", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const tools = createArchivistTools(app);
	app.imports.import = async () => ({
		items: [
			{
				normalizedName: "first.md",
				mnemonic: "senso-udell-coarb-3389",
				outcome: "imported",
			},
			{
				normalizedName: "second.md",
				mnemonic: "senso-udell-coarb-3389",
				outcome: "imported",
			},
		],
	});

	const report = await executeTool(tools, "ingest_documents", {
		paths: ["private.md"],
	});

	expect(report).toMatchObject({
		content: [{
			type: "text",
			text: "Document ingestion completed: 2 imported, 0 skipped, 0 failed.\n[senso-udell-coarb-3389] first.md — imported\n[senso-udell-coarb-3389] second.md — imported",
		}],
		details: {
			kind: "ingest",
			items: [
				{
					normalizedName: "first.md",
					mnemonic: "senso-udell-coarb-3389",
					outcome: "imported",
				},
				{
					normalizedName: "second.md",
					mnemonic: "senso-udell-coarb-3389",
					outcome: "imported",
				},
			],
		},
		terminate: true,
	});
	expect(JSON.stringify(report)).not.toContain("private.md");
});

it("summarizes all-failed batches with only public codes and terminates", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const tools = createArchivistTools(app);
	app.imports.import = async () => ({
		items: [
			{
				normalizedName: "first.md",
				outcome: "failed",
				error: { code: "ARCHIVIST_EMBEDDING_AUTH_REQUIRED", message: "private failure" },
			},
			{
				normalizedName: "second.md",
				outcome: "failed",
				error: { code: "ARCHIVIST_PRIVATE_FAILURE", message: "private failure" },
			},
		],
	});

	const report = await executeTool(tools, "ingest_documents", {
		paths: ["private.md"],
	});

	expect(report).toMatchObject({
		content: [{
			type: "text",
			text: "Document ingestion completed: 0 imported, 0 skipped, 2 failed (ARCHIVIST_EMBEDDING_AUTH_REQUIRED, ARCHIVIST_TOOL_FAILED).",
		}],
		details: {
			kind: "ingest",
			items: [
				{
					normalizedName: "first.md",
					outcome: "failed",
					code: "ARCHIVIST_EMBEDDING_AUTH_REQUIRED",
				},
				{
					normalizedName: "second.md",
					outcome: "failed",
					code: "ARCHIVIST_TOOL_FAILED",
				},
			],
		},
		terminate: true,
	});
	expect(JSON.stringify(report)).not.toMatch(/private failure|private\.md|ARCHIVIST_PRIVATE_FAILURE/);
});

it("terminates with redacted failure message when import fails", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const tools = createArchivistTools(app);
	app.imports.import = async () => {
		throw { code: "ARCHIVIST_EMBEDDING_AUTH_REQUIRED", message: "private message" };
	};

	const report = await executeTool(tools, "ingest_documents", {
		paths: ["private.md"],
	});

	expect(report).toMatchObject({
		content: [{
			type: "text",
			text: "Document ingestion failed: ARCHIVIST_EMBEDDING_AUTH_REQUIRED.",
		}],
		details: {
			kind: "error",
			code: "ARCHIVIST_EMBEDDING_AUTH_REQUIRED",
		},
		terminate: true,
	});
	expect(JSON.stringify(report)).not.toMatch(/private message|private\.md/);
});

it("atomically permits three parallel searches and visibly rejects the fourth", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const tools = createArchivistTools(app, new SearchTurnGate());
	let serviceCalls = 0;
	app.search.search = async () => {
		serviceCalls += 1;
		return { kind: "success", queryRunId: `run_${serviceCalls}`, results: [] };
	};

	const results = await Promise.all(
		["one", "two", "three", "four"].map((question) =>
			executeTool(tools, "search_corpus", { question }),
		),
	);

	expect(serviceCalls).toBe(3);
	expect(results.slice(0, 3).map((value) => value.content[0])).toEqual([
		{ type: "text", text: expect.stringContaining("Search 1 of 3") },
		{ type: "text", text: expect.stringContaining("Search 2 of 3") },
		{ type: "text", text: expect.stringContaining("Search 3 of 3") },
	]);
	expect(results[3]).toMatchObject({
		content: [{
			type: "text",
			text: "Search budget exhausted: 3 searches used for this request (ARCHIVIST_SEARCH_LIMIT).",
		}],
		details: {
			kind: "error",
			code: "ARCHIVIST_SEARCH_LIMIT",
			searchCount: 3,
			searchLimit: 3,
		},
	});
});

it("does not spend search budget on invalid input", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const consume = vi.fn(() => ({ allowed: true, used: 1, limit: 3 }));
	const tools = createArchivistTools(app, { consume, reset: vi.fn() });

	const invalid = await executeTool(tools, "search_corpus", {
		question: "",
		extra: true,
	});

	expect(invalid.details).toEqual({
		kind: "error",
		code: "ARCHIVIST_TOOL_INPUT_INVALID",
	});
	expect(consume).not.toHaveBeenCalled();
});

it("returns canceled nonterminal when awaited work resolves after abort for representative tools", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const tools = createArchivistTools(app);

	const ingestCalled = createDeferred<void>();
	const searchCalled = createDeferred<void>();
	const ingestResult = createDeferred<{ readonly items: readonly [] }>();
	const searchResult = createDeferred<{ readonly kind: "success"; readonly queryRunId: "run_fixture"; readonly results: readonly [] }>();
	const ingestSettled = { value: false };
	const searchSettled = { value: false };

	app.imports.import = async () => {
		ingestCalled.resolve();
		const result = await ingestResult.promise;
		ingestSettled.value = true;
		return result;
	};
	app.search.search = async () => {
		searchCalled.resolve();
		const result = await searchResult.promise;
		searchSettled.value = true;
		return result;
	};

	const scenarios = [
		{
			name: "ingest_documents",
			input: { paths: ["fixture.md"] } as const,
			entered: ingestCalled.promise,
			settled: ingestSettled,
			resolve: () => ingestResult.resolve({ items: [] }),
		},
		{
			name: "search_corpus",
			input: { question: "fixture" },
			entered: searchCalled.promise,
			settled: searchSettled,
			resolve: () => searchResult.resolve({ kind: "success", queryRunId: "run_fixture", results: [] }),
		},
	] as const;

	for (const scenario of scenarios) {
		const controller = new AbortController();
		const run = executeTool(tools, scenario.name, scenario.input, controller.signal);
		await scenario.entered;
		expect(scenario.settled.value).toBe(false);
		controller.abort();
		scenario.resolve();
		const cancelled = await run;
		expect(cancelled).toMatchObject({
			details: { kind: "error", code: "ARCHIVIST_TOOL_CANCELLED" },
		});
		expect(cancelled).not.toHaveProperty("terminate");
	}
});

it("preserves cancellation when an in-flight import rejects after abort", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const tools = createArchivistTools(app);
	const entered = createDeferred<void>();
	const rejected = createDeferred<never>();
	app.imports.import = async () => {
		entered.resolve();
		return rejected.promise;
	};
	const controller = new AbortController();
	const pending = executeTool(tools, "ingest_documents", {
		paths: ["private.md"],
	}, controller.signal);

	await entered.promise;
	controller.abort();
	rejected.reject({ code: "ARCHIVIST_EMBEDDING_AUTH_REQUIRED", message: "private failure" });
	const cancelled = await pending;

	expect(cancelled).toMatchObject({
		details: { kind: "error", code: "ARCHIVIST_TOOL_CANCELLED" },
	});
	expect(cancelled).not.toHaveProperty("terminate");
	expect(JSON.stringify(cancelled)).not.toMatch(/private failure|private\.md|ARCHIVIST_EMBEDDING_AUTH_REQUIRED/);
});

it("closes exactly one real search trace when its completed run is cancelled before the tool returns", async () => {
	const embeddings = new DeferredFakeEmbeddingProvider();
	const app = await makeOfflineContainer({ embeddings });
	const begin = vi.spyOn(app.evidence, "begin");
	const finish = vi.spyOn(app.traces, "finish");
	const search = app.search.search.bind(app.search);
	const controller = new AbortController();
	app.search.search = async (question) => {
		const searched = await search(question);
		controller.abort();
		return searched;
	};

	const pending = executeTool(
		createArchivistTools(app),
		"search_corpus",
		{ question: "private cancelled question" },
		controller.signal,
	);
	await embeddings.entered.promise;
	const run = begin.mock.results[0]?.value;
	if (run === undefined) throw new Error("Expected the real search to begin a run.");
	embeddings.release.resolve();
	const cancelled = await pending;

	expect(cancelled.details).toEqual({
		kind: "error",
		code: "ARCHIVIST_TOOL_CANCELLED",
	});
	expect(cancelled).not.toHaveProperty("terminate");
	expect(JSON.stringify(cancelled)).not.toContain(run.queryRunId);
	expect(JSON.stringify(cancelled)).not.toContain("private cancelled question");
	expect(finish).toHaveBeenCalledTimes(1);
	expect(finish).toHaveBeenCalledWith(
		run.queryRunId,
		"retrieval_cancelled",
		expect.objectContaining({
			type: "query_cancelled",
			code: "ARCHIVIST_TOOL_CANCELLED",
			details: { success: false },
		}),
	);
	const terminal = app.traces.get(run.queryRunId);
	expect(terminal?.status).toBe("retrieval_cancelled");
	expect(terminal?.events.at(-1)).toMatchObject({
		type: "query_cancelled",
		code: "ARCHIVIST_TOOL_CANCELLED",
		details: { success: false },
	});
	await new Promise<void>((resolve) => setImmediate(resolve));
	expect(app.traces.get(run.queryRunId)).toEqual(terminal);
});

it("leaves an already-terminal real-search trace unchanged on post-search cancellation", async () => {
	const embeddings = new DeferredFakeEmbeddingProvider();
	const app = await makeOfflineContainer({ embeddings });
	const begin = vi.spyOn(app.evidence, "begin");
	const finish = vi.spyOn(app.traces, "finish");
	const search = app.search.search.bind(app.search);
	const controller = new AbortController();
	app.search.search = async (question) => {
		const searched = await search(question);
		app.traces.finish(searched.queryRunId, "no_evidence", {
			type: "final_status",
			elapsedMs: 1,
			details: { status: "no_evidence" },
		});
		controller.abort();
		return searched;
	};

	const pending = executeTool(
		createArchivistTools(app),
		"search_corpus",
		{ question: "private terminal question" },
		controller.signal,
	);
	await embeddings.entered.promise;
	const run = begin.mock.results[0]?.value;
	if (run === undefined) throw new Error("Expected the real search to begin a run.");
	embeddings.release.resolve();
	const cancelled = await pending;

	expect(cancelled.details).toEqual({
		kind: "error",
		code: "ARCHIVIST_TOOL_CANCELLED",
	});
	expect(JSON.stringify(cancelled)).not.toContain(run.queryRunId);
	const terminal = app.traces.get(run.queryRunId);
	expect(terminal?.status).toBe("no_evidence");
	expect(finish).toHaveBeenCalledTimes(1);
	await new Promise<void>((resolve) => setImmediate(resolve));
	expect(app.traces.get(run.queryRunId)).toEqual(terminal);
});

it("does not create a real search run for a pre-aborted search call", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const begin = vi.spyOn(app.evidence, "begin");
	const controller = new AbortController();
	controller.abort();

	const cancelled = await executeTool(
		createArchivistTools(app),
		"search_corpus",
		{ question: "private pre-aborted question" },
		controller.signal,
	);

	expect(cancelled.details).toEqual({
		kind: "error",
		code: "ARCHIVIST_TOOL_CANCELLED",
	});
	expect(JSON.stringify(cancelled)).not.toContain("private pre-aborted question");
	expect(begin).not.toHaveBeenCalled();
});

it("rejects pre-aborted calls for all tools without service access", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const tools = createArchivistTools(app);
	const calls = { imports: 0, list: 0, inspect: 0, search: 0, read: 0, status: 0, remove: 0, rebuild: 0 };
	app.imports.import = vi.fn(async () => (calls.imports += 1, { items: [] }));
	app.registry.listActive = vi.fn(async () => (calls.list += 1, []));
	app.registry.inspect = vi.fn(async () => (calls.inspect += 1, undefined));
	const searchResponse = {
		kind: "success",
		queryRunId: "run_test",
		results: [],
	} satisfies SearchResponse;
	const trustedIssuedEvidence = {
		evidenceId: "ev",
		mnemonic: "senso-udell-coarb-3389",
		documentId: "doc_fixture",
		versionId: "ver_fixture",
		chunkId: "chunk_fixture",
		text: "fixture",
		displayName: "fixture",
		headingPath: [],
		characterStart: 0,
		characterEnd: 0,
		lineStart: 1,
		lineEnd: 1,
	} satisfies TrustedIssuedEvidence;
	app.search.search = vi.fn(async () => (calls.search += 1, searchResponse));
	app.evidence.read = vi.fn(async () => (calls.read += 1, trustedIssuedEvidence));
	app.corpus.status = vi.fn(async () => (calls.status += 1, {} as never));
	app.corpus.remove = vi.fn(async () => (calls.remove += 1, {} as never));
	app.corpus.rebuild = vi.fn(async () => (calls.rebuild += 1, {} as never));

	const controller = new AbortController();
	controller.abort();

	for (const [name, input] of [
		["ingest_documents", { paths: ["fixture.md"] }],
		["list_documents", {}],
		["inspect_document", { mnemonic: "senso-udell-coarb-3389" }],
		["search_corpus", { question: "fixture" }],
		["read_evidence", { queryRunId: "run_fixture", evidenceId: "ev_fixture" }],
		["corpus_status", {}],
		["remove_documents", { mnemonics: ["senso-udell-coarb-3389"], confirmed: true }],
		["rebuild_corpus", { confirmed: true }],
	] as const) {
		const cancelled = await executeTool(tools, name, input, controller.signal);
		expect(cancelled).toMatchObject({
			details: { kind: "error", code: "ARCHIVIST_TOOL_CANCELLED" },
		});
		expect(cancelled).not.toHaveProperty("terminate");
	}
	expect(calls).toEqual({ imports: 0, list: 0, inspect: 0, search: 0, read: 0, status: 0, remove: 0, rebuild: 0 });
});

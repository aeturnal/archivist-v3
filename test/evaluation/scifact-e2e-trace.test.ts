import { expect, it } from "vitest";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { DeterministicFakeEmbeddingProvider } from "../../src/embeddings/fake.js";
import { createArchivistTools } from "../../src/pi/tools.js";
import {
	createSciFactE2ETraceCollector,
	scoreSearchDiagnostics,
} from "../../src/evaluation/scifact-e2e-trace.js";
import { executeTool, makeOfflineContainer } from "../helpers.js";

function event(value: unknown): AgentSessionEvent {
	return value as AgentSessionEvent;
}

it("reduces only allowlisted public Archivist search and publication data", () => {
	const collector = createSciFactE2ETraceCollector();
	collector.record(event({
		type: "tool_execution_start",
		toolCallId: "search-1",
		toolName: "search_corpus",
		args: { question: "  exact model query?  ", hiddenReasoning: "omit" },
	}));
	collector.record(event({
		type: "tool_execution_end",
		toolCallId: "search-1",
		toolName: "search_corpus",
		isError: false,
		result: { details: {
			kind: "search",
			outcome: "success",
			queryRunId: "run-1",
			evidence: [
				{ mnemonic: "blue-sky-arch-0001", evidenceId: "ev-1", displayName: "doc-a", chunkId: "chunk-1", heading: "Results", text: "raw passage" },
				{ mnemonic: "blue-sky-arch-0001", evidenceId: "ev-2", displayName: "doc-a", chunkId: "chunk-2", heading: "More", text: "another raw passage", vector: [1, 2] },
			],
			providerPayload: { hidden: true },
		} },
	}));
	collector.record(event({
		type: "tool_execution_start",
		toolCallId: "search-2",
		toolName: "search_corpus",
		args: { question: "second query" },
	}));
	collector.record(event({
		type: "tool_execution_end",
		toolCallId: "search-2",
		toolName: "search_corpus",
		isError: false,
		result: { details: {
			kind: "search", outcome: "success", queryRunId: "run-2",
			evidence: [
				{ mnemonic: "blue-sky-arch-0001", evidenceId: "ev-3", displayName: "doc-a", chunkId: "chunk-1", text: "raw passage" },
				{ mnemonic: "red-river-elm-0002", evidenceId: "ev-4", displayName: "doc-b", chunkId: "chunk-3", text: "raw passage" },
			],
		} },
	}));
	collector.record(event({
		type: "tool_execution_start", toolCallId: "read-1", toolName: "read_evidence",
		args: { queryRunId: "run-1", evidenceId: "ev-1", raw: "omit" },
	}));
	collector.record(event({
		type: "tool_execution_end", toolCallId: "read-1", toolName: "read_evidence", isError: false,
		result: { details: { kind: "evidence", evidence: { mnemonic: "blue-sky-arch-0001", evidenceId: "ev-1", displayName: "doc-a", text: "raw passage" } } },
	}));
	collector.record(event({
		type: "tool_execution_start", toolCallId: "answer-1", toolName: "submit_grounded_answer",
		args: { status: "grounded", sections: [{ heading: "Answer", claims: [{ text: "The evidence supports it.", citations: [{ evidenceId: "ev-1", quote: "raw passage" }] }] }], limitations: [] },
	}));
	collector.record(event({
		type: "tool_execution_end", toolCallId: "answer-1", toolName: "submit_grounded_answer", isError: false,
		result: { details: { kind: "validated_final", status: "grounded", rawProviderPayload: { chainOfThought: "omit" } } },
	}));
	collector.record(event({
		type: "message_end",
		message: { role: "assistant", content: [{ type: "text", text: "Answer\nThe evidence supports it. [blue-sky-arch-0001]" }], hiddenReasoning: "omit" },
	}));
	collector.record(event({ type: "tool_execution_start", toolCallId: "bash-1", toolName: "bash", args: { command: "cat secret" } }));

	const trace = collector.trace();
	expect(trace.searches).toMatchObject([
		{ query: "  exact model query?  ", queryRunId: "run-1", outcome: "success", resultIds: [{ documentId: "doc-a", chunkId: "chunk-1", evidenceId: "ev-1", mnemonic: "blue-sky-arch-0001" }, { documentId: "doc-a", chunkId: "chunk-2", evidenceId: "ev-2", mnemonic: "blue-sky-arch-0001" }] },
		{ query: "second query", queryRunId: "run-2", outcome: "success", resultIds: [{ documentId: "doc-a", chunkId: "chunk-1", evidenceId: "ev-3", mnemonic: "blue-sky-arch-0001" }, { documentId: "doc-b", chunkId: "chunk-3", evidenceId: "ev-4", mnemonic: "red-river-elm-0002" }] },
	]);
	expect(trace.searches.every((search) => Number.isFinite(search.latencyMs) && search.latencyMs >= 0)).toBe(true);
	expect(trace.evidenceReads).toEqual({
		attempts: [{ queryRunId: "run-1", evidenceId: "ev-1" }],
		successes: [{ queryRunId: "run-1", evidenceId: "ev-1", documentId: "doc-a", mnemonic: "blue-sky-arch-0001" }],
	});
	expect(trace.submissionAttempts).toEqual([{ started: true, ended: true, outcome: "validated_final", status: "grounded", statusMatched: true }]);
	expect(trace.submission).toEqual({ started: true, ended: true, outcome: "validated_final", status: "grounded", statusMatched: true });
	expect(trace.publication).toEqual({
		status: "grounded",
		answer: { status: "grounded", sections: [{ heading: "Answer", claims: [{ text: "The evidence supports it.", citations: [{ evidenceId: "ev-1", quote: "raw passage" }] }] }], limitations: [] },
		rendered: "Answer\nThe evidence supports it. [blue-sky-arch-0001]",
	});
	expect(JSON.stringify(trace)).not.toMatch(/another raw passage|hiddenReasoning|providerPayload|chainOfThought|vector|secret|"raw"/u);
});

it("retains only allowlisted submission diagnostics for all terminal outcomes", () => {
	const cases = [
		{ name: "validated final", start: { status: "no_evidence", sections: [], limitations: ["No evidence was found."] }, end: { isError: false, details: { kind: "validated_final", status: "no_evidence", raw: "omit" } }, expected: { started: true, ended: true, outcome: "validated_final", status: "no_evidence", statusMatched: true } },
		{ name: "public error", start: { status: "no_evidence", sections: [], limitations: ["No evidence was found."] }, end: { isError: false, details: { kind: "error", code: "ARCHIVIST_TOOL_INPUT_INVALID", stage: "input_validation", providerPayload: "omit" } }, expected: { started: true, ended: true, outcome: "error", code: "ARCHIVIST_TOOL_INPUT_INVALID", stage: "input_validation" } },
		{ name: "cancelled", start: { status: "no_evidence", sections: [], limitations: ["No evidence was found."] }, end: { isError: false, details: { kind: "error", code: "ARCHIVIST_TOOL_CANCELLED" } }, expected: { started: true, ended: true, outcome: "cancelled", code: "ARCHIVIST_TOOL_CANCELLED" } },
		{ name: "runtime error", start: { status: "no_evidence", sections: [], limitations: ["No evidence was found."] }, end: { isError: true, details: { kind: "error", code: "ARCHIVIST_TOOL_FAILED", raw: "omit" } }, expected: { started: true, ended: true, outcome: "runtime_error" } },
		{ name: "status mismatch", start: { status: "no_evidence", sections: [], limitations: ["No evidence was found."] }, end: { isError: false, details: { kind: "validated_final", status: "partial" } }, expected: { started: true, ended: true, outcome: "validated_final", status: "partial", statusMatched: false } },
		{ name: "unmatched end", end: { isError: false, details: { kind: "error", code: "ARCHIVIST_TOOL_FAILED", raw: "omit" } }, expected: { started: false, ended: true, outcome: "error", code: "ARCHIVIST_TOOL_FAILED" } },
		{ name: "unknown details", end: { isError: false, details: { kind: "unknown", code: "ARCHIVIST_TOOL_FAILED", providerPayload: "omit" } }, expected: { started: false, ended: true, outcome: "invalid_result" } },
	] as const;
	for (const fixture of cases) {
		const collector = createSciFactE2ETraceCollector();
		if ("start" in fixture) collector.record(event({ type: "tool_execution_start", toolCallId: fixture.name, toolName: "submit_grounded_answer", args: fixture.start }));
		collector.record(event({ type: "tool_execution_end", toolCallId: fixture.name, toolName: "submit_grounded_answer", isError: fixture.end.isError, result: { details: fixture.end.details } }));
		const trace = collector.trace();
		expect(trace.submission, fixture.name).toEqual(fixture.expected);
		if (fixture.expected.outcome !== "validated_final") expect(JSON.stringify(trace), fixture.name).not.toMatch(/secret|providerPayload|raw|omit|sections|limitations/u);
	}
});

it("collects only known failure stages and structurally infers malformed pre-validation", () => {
	const cases = [
		["input_validation", "input_validation"],
		["answer_validation", "answer_validation"],
		["citation_reference", "citation_reference"],
		["citation_quote_mismatch", "citation_quote_mismatch"],
		["unexpected_internal", "unexpected_internal"],
	] as const;
	for (const [stage, expectedStage] of cases) {
		const collector = createSciFactE2ETraceCollector();
		collector.record(event({ type: "tool_execution_start", toolCallId: stage, toolName: "submit_grounded_answer", args: { status: "no_evidence", sections: [], limitations: ["No evidence."] } }));
		collector.record(event({ type: "tool_execution_end", toolCallId: stage, toolName: "submit_grounded_answer", isError: false, result: { details: { kind: "error", code: "ARCHIVIST_TOOL_FAILED", stage, raw: "omit" } } }));
		expect(collector.trace().submission).toEqual({ started: true, ended: true, outcome: "error", code: "ARCHIVIST_TOOL_FAILED", stage: expectedStage });
	}

	const unknown = createSciFactE2ETraceCollector();
	unknown.record(event({ type: "tool_execution_start", toolCallId: "unknown", toolName: "submit_grounded_answer", args: { status: "no_evidence", sections: [], limitations: ["No evidence."] } }));
	unknown.record(event({ type: "tool_execution_end", toolCallId: "unknown", toolName: "submit_grounded_answer", isError: false, result: { details: { kind: "error", code: "ARCHIVIST_TOOL_FAILED", stage: "private provider text", raw: "omit" } } }));
	expect(unknown.trace().submission).toEqual({ started: true, ended: true, outcome: "error", code: "ARCHIVIST_TOOL_FAILED" });
	expect(JSON.stringify(unknown.trace())).not.toContain("private provider text");

	const malformed = createSciFactE2ETraceCollector();
	malformed.record(event({ type: "tool_execution_start", toolCallId: "malformed", toolName: "submit_grounded_answer", args: { private: "malformed" } }));
	malformed.record(event({ type: "tool_execution_end", toolCallId: "malformed", toolName: "submit_grounded_answer", isError: true, result: { details: {} } }));
	expect(malformed.trace().submission).toEqual({ started: false, ended: true, outcome: "error", code: "ARCHIVIST_TOOL_INPUT_INVALID", stage: "input_validation" });
});

it("classifies strict answer-argument rejection before collection without leaking it", () => {
	const collector = createSciFactE2ETraceCollector();
	collector.record(event({ type: "tool_execution_start", toolCallId: "strict-invalid", toolName: "submit_grounded_answer", args: { status: "no_evidence", sections: [], limitations: ["No evidence."], sensitiveToken: "do-not-serialize" } }));
	collector.record(event({ type: "tool_execution_end", toolCallId: "strict-invalid", toolName: "submit_grounded_answer", isError: true, result: { details: {} } }));

	const trace = collector.trace();
	expect(trace.submissionAttempts).toEqual([{ started: false, ended: true, outcome: "error", code: "ARCHIVIST_TOOL_INPUT_INVALID", stage: "input_validation" }]);
	expect(JSON.stringify(trace)).not.toMatch(/sensitiveToken|do-not-serialize/u);
});

it("records two staged failures without leaking calls or results", () => {
	const collector = createSciFactE2ETraceCollector();
	for (const [toolCallId, args, details] of [
		["first", { status: "no_evidence", sections: [], limitations: ["No evidence."] }, { kind: "error", code: "ARCHIVIST_TOOL_INPUT_INVALID", stage: "input_validation", raw: "first result" }],
		["second", { status: "no_evidence", sections: [], limitations: ["No evidence."] }, { kind: "error", code: "ARCHIVIST_TOOL_FAILED", stage: "citation_reference", raw: "second result" }],
	] as const) {
		collector.record(event({ type: "tool_execution_start", toolCallId, toolName: "submit_grounded_answer", args }));
		collector.record(event({ type: "tool_execution_end", toolCallId, toolName: "submit_grounded_answer", isError: false, result: { details } }));
	}
	expect(collector.trace().submissionAttempts).toEqual([
		{ started: true, ended: true, outcome: "error", code: "ARCHIVIST_TOOL_INPUT_INVALID", stage: "input_validation" },
		{ started: true, ended: true, outcome: "error", code: "ARCHIVIST_TOOL_FAILED", stage: "citation_reference" },
	]);
	expect(JSON.stringify(collector.trace().submissionAttempts)).not.toMatch(/secret|result|sections|limitations|raw/u);
});

it("retains a staged invalid attempt before a valid correction", () => {
	const collector = createSciFactE2ETraceCollector();
	collector.record(event({ type: "tool_execution_start", toolCallId: "invalid", toolName: "submit_grounded_answer", args: { private: "omit" } }));
	collector.record(event({ type: "tool_execution_end", toolCallId: "invalid", toolName: "submit_grounded_answer", isError: false, result: { details: { kind: "error", code: "ARCHIVIST_TOOL_INPUT_INVALID", stage: "input_validation" } } }));
	collector.record(event({ type: "tool_execution_start", toolCallId: "valid", toolName: "submit_grounded_answer", args: { status: "no_evidence", sections: [], limitations: ["No evidence."] } }));
	collector.record(event({ type: "tool_execution_end", toolCallId: "valid", toolName: "submit_grounded_answer", isError: false, result: { details: { kind: "validated_final", status: "no_evidence", stage: "answer_validation" } } }));
	expect(collector.trace().submissionAttempts).toEqual([
		{ started: false, ended: true, outcome: "error", code: "ARCHIVIST_TOOL_INPUT_INVALID", stage: "input_validation" },
		{ started: true, ended: true, outcome: "validated_final", status: "no_evidence", statusMatched: true },
	]);
});

it("pairs reversed submission ends to start-ordered attempts without leakage", () => {
	const collector = createSciFactE2ETraceCollector();
	const answer = { status: "no_evidence", sections: [], limitations: ["No evidence was found."] };
	collector.record(event({ type: "tool_execution_start", toolCallId: "first", toolName: "submit_grounded_answer", args: answer }));
	collector.record(event({ type: "tool_execution_start", toolCallId: "second", toolName: "submit_grounded_answer", args: answer }));
	collector.record(event({ type: "tool_execution_end", toolCallId: "second", toolName: "submit_grounded_answer", isError: false, result: { details: { kind: "validated_final", status: "no_evidence", raw: "second raw" } } }));
	collector.record(event({ type: "tool_execution_end", toolCallId: "first", toolName: "submit_grounded_answer", isError: false, result: { details: { kind: "error", code: "ARCHIVIST_TOOL_INPUT_INVALID", raw: "first raw" } } }));
	const trace = collector.trace();
	expect(trace.submissionAttempts).toEqual([
		{ started: true, ended: true, outcome: "error", code: "ARCHIVIST_TOOL_INPUT_INVALID" },
		{ started: true, ended: true, outcome: "validated_final", status: "no_evidence", statusMatched: true },
	]);
	expect(trace.submission).toEqual({ started: true, ended: true, outcome: "validated_final", status: "no_evidence", statusMatched: true });
	expect(JSON.stringify({ submissionAttempts: trace.submissionAttempts, submission: trace.submission })).not.toMatch(/first args|second args|first raw|second raw|sections|limitations/u);
});

it("caps submission diagnostics at the initial attempt and one correction", () => {
	const collector = createSciFactE2ETraceCollector();
	for (const toolCallId of ["first", "second", "third"]) {
		collector.record(event({ type: "tool_execution_start", toolCallId, toolName: "submit_grounded_answer", args: { status: "no_evidence", sections: [], limitations: ["No evidence."] } }));
		collector.record(event({ type: "tool_execution_end", toolCallId, toolName: "submit_grounded_answer", isError: false, result: { details: { kind: "error", code: "ARCHIVIST_TOOL_INPUT_INVALID" } } }));
	}
	expect(collector.trace().submissionAttempts).toEqual([
		{ started: true, ended: true, outcome: "error", code: "ARCHIVIST_TOOL_INPUT_INVALID" },
		{ started: true, ended: true, outcome: "error", code: "ARCHIVIST_TOOL_INPUT_INVALID" },
	]);
});

it("records an omitted submission after three searches without assistant text", () => {
	const collector = createSciFactE2ETraceCollector();
	for (const number of [1, 2, 3]) {
		collector.record(event({ type: "tool_execution_start", toolCallId: `search-${number}`, toolName: "search_corpus", args: { question: `query ${number}` } }));
		collector.record(event({ type: "tool_execution_end", toolCallId: `search-${number}`, toolName: "search_corpus", isError: false, result: { details: { kind: "search", outcome: "success", queryRunId: `run-${number}`, evidence: [] } } }));
	}
	expect(collector.trace()).toMatchObject({ searches: [{}, {}, {}], submissionAttempts: [], submission: { started: false, ended: false } });
});

it("keeps search and diagnostics order from starts when completions are reversed", () => {
	const collector = createSciFactE2ETraceCollector();
	collector.record(event({ type: "tool_execution_start", toolCallId: "a", toolName: "search_corpus", args: { question: "A" } }));
	collector.record(event({ type: "tool_execution_start", toolCallId: "b", toolName: "search_corpus", args: { question: "B" } }));
	collector.record(event({
		type: "tool_execution_end", toolCallId: "b", toolName: "search_corpus", isError: false,
		result: { details: { kind: "search", outcome: "success", queryRunId: "run-b", evidence: [{ mnemonic: "red-river-elm-0002", evidenceId: "ev-b", displayName: "doc-b", chunkId: "chunk-b" }] } },
	}));
	collector.record(event({
		type: "tool_execution_end", toolCallId: "a", toolName: "search_corpus", isError: false,
		result: { details: { kind: "search", outcome: "success", queryRunId: "run-a", evidence: [{ mnemonic: "blue-sky-arch-0001", evidenceId: "ev-a", displayName: "doc-a", chunkId: "chunk-a" }] } },
	}));

	const trace = collector.trace();
	expect(trace.searches.map((search) => search.query)).toEqual(["A", "B"]);
	expect(scoreSearchDiagnostics(trace, ["doc-a", "doc-b"])).toMatchObject({
		documentOverlapBySearch: [0, 0], chunkOverlapBySearch: [0, 0],
		firstExpectedDocument: { documentId: "doc-a", searchIndex: 0, rank: 1 },
	});
});

it("marks an unfinished public tool call as malformed", () => {
	const collector = createSciFactE2ETraceCollector();
	collector.record(event({
		type: "tool_execution_start", toolCallId: "unfinished", toolName: "search_corpus",
		args: { question: "unfinished query" },
	}));
	expect(collector.trace()).toMatchObject({ searches: [], malformedEvents: ["unfinished search"] });
});

it("scores set-based overlap and the first expected document deterministically", () => {
	const collector = createSciFactE2ETraceCollector();
	for (const [toolCallId, queryRunId, evidence] of [
		["one", "run-1", [{ mnemonic: "blue-sky-arch-0001", evidenceId: "ev-1", displayName: "doc-a", chunkId: "chunk-a" }, { mnemonic: "blue-sky-arch-0001", evidenceId: "ev-2", displayName: "doc-a", chunkId: "chunk-a" }]],
		["two", "run-2", [{ mnemonic: "red-river-elm-0002", evidenceId: "ev-3", displayName: "doc-b", chunkId: "chunk-b" }, { mnemonic: "blue-sky-arch-0001", evidenceId: "ev-4", displayName: "doc-a", chunkId: "chunk-a" }]],
	] as const) {
		collector.record(event({ type: "tool_execution_start", toolCallId, toolName: "search_corpus", args: { question: queryRunId } }));
		collector.record(event({ type: "tool_execution_end", toolCallId, toolName: "search_corpus", isError: false, result: { details: { kind: "search", outcome: "success", queryRunId, evidence } } }));
	}

	expect(scoreSearchDiagnostics(collector.trace(), ["doc-b", "doc-a"])).toEqual({
		documentOverlapBySearch: [0, 0.5],
		chunkOverlapBySearch: [0, 0.5],
		firstExpectedDocument: { documentId: "doc-a", searchIndex: 0, rank: 1 },
	});
});

it("passes the exact model search argument through the normal tool and embedding boundary", async () => {
	class CapturingEmbeddings extends DeterministicFakeEmbeddingProvider {
		readonly inputs: string[][] = [];
		override async embed(texts: readonly string[]): Promise<Float32Array[]> {
			this.inputs.push([...texts]);
			return super.embed(texts);
		}
	}
	const embeddings = new CapturingEmbeddings();
	const app = await makeOfflineContainer({ embeddings });
	const query = "  What is the exact model query?  ";
	await executeTool(createArchivistTools(app), "search_corpus", { question: query });
	expect(embeddings.inputs.at(-1)).toEqual([query]);
});

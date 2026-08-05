import { expect, it } from "vitest";
import { ProcessTraceStore } from "../../src/trace/trace.js";

function expectCode(action: () => void, code: string): void {
	try {
		action();
	} catch (error) {
		expect(error).toMatchObject({ code });
		return;
	}
	throw new Error(`Expected ${code} to be thrown.`);
}

it.each([
	["retrieval_complete", "query_completed", undefined],
	["retrieval_error", "query_failed", "ARCHIVIST_RETRIEVAL_FAILED"],
	["retrieval_cancelled", "query_cancelled", "ARCHIVIST_TOOL_CANCELLED"],
] as const)("accepts the %s query trace status", (status, eventType, code) => {
	const traces = new ProcessTraceStore();
	const queryRunId = `run_${status}`;
	traces.start(queryRunId, "private question");
	traces.finish(queryRunId, status, {
		type: eventType,
		elapsedMs: 2,
		...(code === undefined ? {} : { code }),
		details: { success: status === "retrieval_complete" },
	});

	expect(traces.get(queryRunId)?.status).toBe(status);
	expect(traces.render(queryRunId)).toContain(eventType);
	expect(traces.render(queryRunId)).toContain(`status=${status}`);
});

it("rejects an unknown trace status", () => {
	const traces = new ProcessTraceStore();

	expectCode(
		() =>
			traces.finish("run_invalid_status", "unknown_status" as never, {
				type: "query_failed",
				elapsedMs: 2,
				details: { success: false },
			}),
		"ARCHIVIST_TRACE_STATUS_INVALID",
	);
});

it("creates, appends, gets, finishes, and renders events in order", () => {
	const traces = new ProcessTraceStore();
	traces.start("run_trace", "What does the private guide say?");
	traces.append("run_trace", {
		type: "search_completed",
		elapsedMs: 4,
		details: { hitCount: 2, ignored: "private evidence" },
	});
	traces.finish("run_trace", "grounded", {
		type: "answer_completed",
		elapsedMs: 9,
		code: "ARCHIVIST_ANSWER_ACCEPTED",
		details: { evidenceCount: 1, accepted: true },
	});

	const trace = traces.get("run_trace");
	expect(trace?.status).toBe("grounded");
	expect(trace?.events.map((event) => event.type)).toEqual([
		"search_completed",
		"answer_completed",
	]);
	const rendered = traces.render("run_trace");
	expect(rendered.indexOf("search_completed")).toBeLessThan(
		rendered.indexOf("answer_completed"),
	);
	expect(rendered).toContain("hitCount=2");
	expect(rendered).toContain("evidenceCount=1");
	expect(rendered).toContain("accepted=true");
	expect(rendered).toContain("ARCHIVIST_ANSWER_ACCEPTED");
	expect(rendered).toContain("grounded");
});

it("renders terminal trace types exactly while filtering their details", () => {
	const traces = new ProcessTraceStore();
	traces.append("run_safe_events", {
		type: "answer_validation_failed",
		elapsedMs: 3,
		code: "ARCHIVIST_ANSWER_INVALID",
		details: {
			accepted: false,
			message: "private validation failure",
			evidenceText: "private evidence",
			path: "/private/source.md",
		},
	});
	traces.finish("run_safe_events", "grounded", {
		type: "final_status",
		elapsedMs: 4,
		details: {
			evidenceCount: 1,
			status: "private-unrendered-string",
			question: "private question",
		},
	});

	expect(traces.render("run_safe_events").split("\n")).toEqual([
		"answer_validation_failed elapsedMs=3 code=ARCHIVIST_ANSWER_INVALID accepted=false",
		"final_status elapsedMs=4 evidenceCount=1",
		"status=grounded",
	]);
});

it("preserves append-first history when start records a private question", () => {
	const traces = new ProcessTraceStore();
	traces.append("run_append", {
		type: "evidence_issued",
		elapsedMs: 1,
		details: { evidenceCount: 1 },
	});
	traces.start("run_append", "append-first question-secret");

	const trace = traces.get("run_append");
	expect(trace?.events).toEqual([
		{ type: "evidence_issued", elapsedMs: 1, details: { evidenceCount: 1 } },
	]);
	expect(JSON.stringify(trace)).not.toContain("append-first question-secret");
	expect(traces.render("run_append")).not.toContain("append-first question-secret");
});

it("clones accepted events so caller and reader mutation cannot alter history", () => {
	const traces = new ProcessTraceStore();
	const event = {
		type: "evidence_issued",
		elapsedMs: 1,
		details: { evidenceCount: 1 },
	};
	traces.append("run_clone", event);
	event.details.evidenceCount = 99;
	const read = traces.get("run_clone");
	if (!read) throw new Error("trace was not created");
	read.events[0]!.details.evidenceCount = 50;

	expect(traces.get("run_clone")?.events[0]?.details.evidenceCount).toBe(1);
});

it("rejects malformed event shapes before storing them", () => {
	const traces = new ProcessTraceStore();

	expectCode(
		() =>
			traces.append("run_invalid", {
				type: "search_completed",
				elapsedMs: -1,
				details: {},
			}),
		"ARCHIVIST_TRACE_EVENT_INVALID",
	);
	expectCode(
		() =>
			traces.append("run_invalid", {
				type: "search_completed",
				elapsedMs: 1,
				details: {},
				unknown: true,
			}),
		"ARCHIVIST_TRACE_EVENT_INVALID",
	);
	expectCode(
		() =>
			traces.append("run_invalid", {
				type: "search_completed",
				elapsedMs: 1,
				details: { evidenceCount: Number.NaN },
			}),
		"ARCHIVIST_TRACE_EVENT_INVALID",
	);
	expect(traces.get("run_invalid")).toBeUndefined();
});

it("redacts question, evidence text, paths, hashes, credentials, and arbitrary strings", () => {
	const traces = new ProcessTraceStore();
	traces.start("run_private", "question-secret");
	traces.append("run_private", {
		type: "evidence_issued",
		elapsedMs: 1,
		code: "ARCHIVIST_EVIDENCE_ISSUED",
		details: {
			evidenceCount: 1,
			evidenceText: "private evidence",
			path: "/private/source.md",
			contentHash: "raw-hash",
			credential: "token-secret",
			arbitrary: "do-not-render",
		},
	});
	traces.append("run_private", {
		type: "untrusted_secret_name",
		elapsedMs: 2,
		code: "not a stable code: token-secret",
		details: { opaqueCount: 3 },
	});

	const rendered = traces.render("run_private");
	for (const privateValue of [
		"question-secret",
		"private evidence",
		"/private/source.md",
		"raw-hash",
		"token-secret",
		"do-not-render",
		"untrusted_secret_name",
		"opaqueCount",
	]) {
		expect(rendered).not.toContain(privateValue);
	}
	expect(rendered).toContain("evidence_issued");
	expect(rendered).toContain("evidenceCount=1");
	expect(rendered).toContain("ARCHIVIST_EVIDENCE_ISSUED");
});

it("appends the supplied finish event once", () => {
	const traces = new ProcessTraceStore();
	traces.start("run_finish", "one");
	const finalEvent = {
		type: "answer_completed",
		elapsedMs: 1,
		details: { claimCount: 1 },
	};

	traces.finish("run_finish", "partial", finalEvent);
	expect(traces.get("run_finish")?.events).toEqual([finalEvent]);
});

it("rejects duplicate finish and append without changing a terminal trace", () => {
	const traces = new ProcessTraceStore();
	traces.start("run_terminal", "terminal question-secret");
	traces.finish("run_terminal", "partial", {
		type: "answer_completed",
		elapsedMs: 1,
		details: { claimCount: 1 },
	});
	const finished = traces.get("run_terminal");

	expectCode(
		() =>
			traces.finish("run_terminal", "grounded", {
				type: "answer_completed",
				elapsedMs: 2,
				details: { claimCount: 2 },
			}),
		"ARCHIVIST_TRACE_FINISHED",
	);
	expect(traces.get("run_terminal")).toEqual(finished);

	expectCode(
		() =>
			traces.append("run_terminal", {
				type: "query_completed",
				elapsedMs: 3,
				details: { success: true },
			}),
		"ARCHIVIST_TRACE_FINISHED",
	);
	expect(traces.get("run_terminal")).toEqual(finished);
});

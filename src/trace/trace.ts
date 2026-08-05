import { Value } from "typebox/value";
import {
	ProcessTraceStatusSchema,
	TraceEventSchema,
	type ProcessTraceStatus,
	type QueryRunId,
	type StableError,
	type TraceEvent,
} from "../domain/contracts.js";

export interface ProcessTrace {
	readonly queryRunId: QueryRunId;
	readonly status?: ProcessTraceStatus;
	readonly events: readonly TraceEvent[];
}

interface TraceState {
	question?: string;
	status?: ProcessTraceStatus;
	readonly events: TraceEvent[];
}

const safeEventTypes = new Set([
	"query_started",
	"embedding_started",
	"embedding_completed",
	"embedding_failed",
	"search_started",
	"search_completed",
	"search_failed",
	"candidates_selected",
	"evidence_issued",
	"evidence_read",
	"answer_submitted",
	"answer_validated",
	"answer_validation_failed",
	"answer_rejected",
	"answer_completed",
	"query_completed",
	"query_failed",
	"query_cancelled",
	"final_status",
]);

const safeDetails = new Set([
	"searchCount",
	"evidenceReadCount",
	"exposedCharacters",
	"deadlineMs",
	"candidateCount",
	"evidenceCount",
	"hitCount",
	"claimCount",
	"citationCount",
	"correctionCount",
	"accepted",
	"success",
]);

function stableError(code: string, message: string): StableError {
	return { code, message };
}

function event(value: unknown): TraceEvent {
	if (!Value.Check(TraceEventSchema, value)) {
		throw stableError(
			"ARCHIVIST_TRACE_EVENT_INVALID",
			"The trace event does not match the required shape.",
		);
	}
	return Value.Clone(value);
}

function renderEvent(event: TraceEvent): string {
	const rendered = [`elapsedMs=${event.elapsedMs}`];
	if (safeEventTypes.has(event.type)) rendered.unshift(event.type);
	if (event.code && /^ARCHIVIST_[A-Z0-9_]+$/.test(event.code)) {
		rendered.push(`code=${event.code}`);
	}
	for (const [name, value] of Object.entries(event.details)) {
		if (safeDetails.has(name) && (typeof value === "number" || typeof value === "boolean")) {
			rendered.push(`${name}=${value}`);
		}
	}
	return rendered.join(" ");
}

export class ProcessTraceStore {
	readonly #traces = new Map<QueryRunId, TraceState>();

	start(queryRunId: QueryRunId, question: string): void {
		const trace = this.#traces.get(queryRunId);
		if (trace) {
			trace.question ??= question;
			return;
		}
		this.#traces.set(queryRunId, { question, events: [] });
	}

	append(queryRunId: QueryRunId, input: unknown): void {
		const trace = this.#traces.get(queryRunId);
		if (trace?.status !== undefined) {
			throw stableError("ARCHIVIST_TRACE_FINISHED", "The trace is already finished.");
		}
		const traceEvent = event(input);
		const activeTrace = trace ?? { events: [] };
		activeTrace.events.push(traceEvent);
		this.#traces.set(queryRunId, activeTrace);
	}

	get(queryRunId: QueryRunId): ProcessTrace | undefined {
		const trace = this.#traces.get(queryRunId);
		if (!trace) return undefined;
		return {
			queryRunId,
			...(trace.status === undefined ? {} : { status: trace.status }),
			events: trace.events.map(event),
		};
	}

	finish(queryRunId: QueryRunId, status: ProcessTraceStatus, input: unknown): void {
		if (this.#traces.get(queryRunId)?.status !== undefined) {
			throw stableError("ARCHIVIST_TRACE_FINISHED", "The trace is already finished.");
		}
		if (!Value.Check(ProcessTraceStatusSchema, status)) {
			throw stableError(
				"ARCHIVIST_TRACE_STATUS_INVALID",
				"The trace status is not recognized.",
			);
		}
		this.append(queryRunId, input);
		const trace = this.#traces.get(queryRunId);
		if (trace) trace.status = status;
	}

	render(queryRunId: QueryRunId): string {
		const trace = this.#traces.get(queryRunId);
		if (!trace) return "";
		const lines = trace.events.map(renderEvent);
		if (trace.status) lines.push(`status=${trace.status}`);
		return lines.join("\n");
	}
}

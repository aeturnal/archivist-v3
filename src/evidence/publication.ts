import {
	type AnswerStatus,
	type EvidenceId,
	type GroundedAnswer,
	type QueryRunId,
	type StableError,
	validateGroundedAnswer,
} from "../domain/contracts.js";
import type { SearchFailure, SearchResponse, SearchSuccess } from "../retrieval/search-service.js";
import type { ProcessTrace, ProcessTraceStore } from "../trace/trace.js";
import {
	validateCitations,
	type CitationEvidence,
	type ValidatedAnswer,
} from "./citations.js";
import type { RunEvidenceStore } from "./run-store.js";
import { renderAnswer } from "./render.js";

export interface AnswerPublicationServiceDependencies {
	readonly evidence: Pick<RunEvidenceStore, "assertDeadline" | "getIssued">;
	readonly traces: Pick<ProcessTraceStore, "get" | "append" | "finish">;
}

export interface AnswerSubmission {
	readonly queryRunId: QueryRunId;
	readonly answer: unknown;
}

export interface PublishedAnswer {
	readonly status: AnswerStatus;
	readonly rendered: string;
}

function stableError(code: string, message: string): StableError {
	return { code, message };
}

const deadlineFailure = stableError(
	"ARCHIVIST_QUERY_DEADLINE_EXCEEDED",
	"The query deadline has been exceeded.",
);

function maximumElapsed(trace: ProcessTrace): number {
	return trace.events.reduce(
		(maximum, event) => Math.max(maximum, event.elapsedMs),
		0,
	);
}

function elapsedValues(trace: ProcessTrace): () => number {
	const base = maximumElapsed(trace);
	const startedAt = Date.now();
	let localElapsed = 0;
	return () => {
		localElapsed = Math.max(localElapsed, Date.now() - startedAt, 0);
		return base + localElapsed;
	};
}

function submissionIsClosed(trace: ProcessTrace): boolean {
	if (trace.status !== undefined) return true;
	return trace.events.filter((event) => event.type === "answer_submitted").length >= 2;
}

function searchState(
	trace: ProcessTrace,
	queryRunId: QueryRunId,
	evidence: ReadonlyMap<EvidenceId, CitationEvidence>,
): SearchResponse | undefined {
	const searchEvents = trace.events.filter(
		(event) => event.type === "search_completed" || event.type === "search_failed",
	);
	if (searchEvents.length !== 1) return undefined;

	const searchEvent = searchEvents[0];
	if (searchEvent?.type === "search_failed") {
		const failure: SearchFailure = {
			kind: "retrieval_error",
			queryRunId,
			results: [],
			error: {
				code: "ARCHIVIST_RETRIEVAL_FAILED",
				message: "The corpus retrieval could not be completed.",
			},
		};
		return failure;
	}

	const evidenceCount = searchEvent?.details.evidenceCount;
	if (
		typeof evidenceCount !== "number" ||
		!Number.isSafeInteger(evidenceCount) ||
		evidenceCount < 0
	) {
		return undefined;
	}
	const results = evidenceCount === 0
		? []
		: [...evidence].map(([evidenceId, issued]) => ({
				evidenceId,
				text: issued.text,
				displayName: issued.displayName,
				heading: "",
			}));
	if (results.length === 0 && evidenceCount > 0) {
		results.push({
			evidenceId: "ev_search_result" as EvidenceId,
			text: "",
			displayName: "",
			heading: "",
		});
	}
	const success: SearchSuccess = {
		kind: "success",
		queryRunId,
		results,
	};
	return success;
}

function issuedEvidence(
	queryRunId: QueryRunId,
	answer: GroundedAnswer,
	evidenceStore: Pick<RunEvidenceStore, "getIssued">,
): ReadonlyMap<EvidenceId, CitationEvidence> | undefined {
	const evidence = new Map<EvidenceId, CitationEvidence>();
	for (const citation of answer.sections.flatMap((section) =>
		section.claims.flatMap((claim) => claim.citations),
	)) {
		if (evidence.has(citation.evidenceId)) continue;
		const issued = evidenceStore.getIssued(queryRunId, citation.evidenceId);
		if (issued === undefined) return undefined;
		evidence.set(citation.evidenceId, {
			text: issued.text,
			displayName: issued.displayName,
			lineStart: issued.lineStart,
		});
	}
	return evidence;
}

function assertPublicationDeadline(
	dependencies: AnswerPublicationServiceDependencies,
	queryRunId: QueryRunId,
): void {
	try {
		dependencies.evidence.assertDeadline(queryRunId);
	} catch (cause) {
		if (
			typeof cause !== "object" ||
			cause === null ||
			!("code" in cause) ||
			cause.code !== deadlineFailure.code
		) {
			throw cause;
		}
		const trace = dependencies.traces.get(queryRunId);
		if (trace !== undefined && trace.status === undefined) {
			dependencies.traces.finish(queryRunId, "weak_evidence", {
				type: "query_failed",
				elapsedMs: maximumElapsed(trace),
				code: deadlineFailure.code,
				details: {},
			});
		}
		throw deadlineFailure;
	}
}

function validationError(
	traces: Pick<ProcessTraceStore, "append">,
	queryRunId: QueryRunId,
	nextElapsed: () => number,
	error: StableError,
): never {
	traces.append(queryRunId, {
		type: "answer_validation_failed",
		elapsedMs: nextElapsed(),
		code: error.code,
		details: {},
	});
	throw error;
}

export class AnswerPublicationService {
	constructor(private readonly dependencies: AnswerPublicationServiceDependencies) {}

	async submit(input: AnswerSubmission): Promise<PublishedAnswer> {
		const trace = this.dependencies.traces.get(input.queryRunId);
		if (trace === undefined) {
			throw stableError(
				"ARCHIVIST_ANSWER_SEARCH_REQUIRED",
				"A completed search trace is required before submitting an answer.",
			);
		}
		if (submissionIsClosed(trace)) {
			throw stableError(
				"ARCHIVIST_ANSWER_SUBMISSION_CLOSED",
				"This query run no longer accepts answer submissions.",
			);
		}
		assertPublicationDeadline(this.dependencies, input.queryRunId);

		const nextElapsed = elapsedValues(trace);
		this.dependencies.traces.append(input.queryRunId, {
			type: "answer_submitted",
			elapsedMs: nextElapsed(),
			details: {},
		});

		const answer = validateGroundedAnswer(input.answer);
		if (!answer.ok) {
			return validationError(
				this.dependencies.traces,
				input.queryRunId,
				nextElapsed,
				answer.error,
			);
		}

		const evidence = issuedEvidence(
			input.queryRunId,
			answer.value,
			this.dependencies.evidence,
		);
		if (evidence === undefined) {
			return validationError(
				this.dependencies.traces,
				input.queryRunId,
				nextElapsed,
				stableError(
					"ARCHIVIST_CITATION_EVIDENCE_INVALID",
					"The citation evidence was not issued by this successful search.",
				),
			);
		}

		const search = searchState(trace, input.queryRunId, evidence);
		if (search === undefined) {
			return validationError(
				this.dependencies.traces,
				input.queryRunId,
				nextElapsed,
				stableError(
					"ARCHIVIST_ANSWER_SEARCH_REQUIRED",
					"A completed search trace is required before submitting an answer.",
				),
			);
		}

		if (
			search.kind === "success" &&
			search.results.length === 0 &&
			answer.value.status !== "no_evidence"
		) {
			return validationError(
				this.dependencies.traces,
				input.queryRunId,
				nextElapsed,
				stableError(
					"ARCHIVIST_CITATION_NO_EVIDENCE_REQUIRED",
					"An empty successful search requires a no-evidence answer.",
				),
			);
		}

		const validated = validateCitations(answer.value, { search, evidence });
		if (!validated.ok) {
			return validationError(
				this.dependencies.traces,
				input.queryRunId,
				nextElapsed,
				validated.error,
			);
		}

		assertPublicationDeadline(this.dependencies, input.queryRunId);
		this.dependencies.traces.append(input.queryRunId, {
			type: "answer_validated",
			elapsedMs: nextElapsed(),
			details: {},
		});
		this.dependencies.traces.finish(input.queryRunId, validated.value.status, {
			type: "final_status",
			elapsedMs: nextElapsed(),
			details: { status: validated.value.status },
		});
		return published(validated.value);
	}
}

function published(validated: ValidatedAnswer): PublishedAnswer {
	return { status: validated.status, rendered: renderAnswer(validated) };
}

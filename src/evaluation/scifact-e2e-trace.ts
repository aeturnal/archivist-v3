import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { isPublicToolCode } from "../pi/tools.js";
import { SUBMISSION_FAILURE_STAGES, type SubmissionFailureStage } from "../domain/submission-failure-stage.js";
import {
	type AnswerStatus,
	type GroundedAnswer,
	validateGroundedAnswer,
} from "../domain/contracts.js";

export interface SciFactE2ESearchResultId {
	readonly documentId: string;
	readonly chunkId: string;
	readonly evidenceId: string;
	readonly mnemonic: string;
}

export interface SciFactE2ESearch {
	readonly query: string;
	readonly queryRunId: string;
	readonly resultIds: readonly SciFactE2ESearchResultId[];
	readonly latencyMs: number;
	readonly outcome: "success" | "retrieval_error";
}

export interface SciFactE2EEvidenceReadId {
	readonly queryRunId: string;
	readonly evidenceId: string;
}

export type SciFactE2ESubmissionDiagnostic =
	| { readonly started: boolean; readonly ended: false }
	| { readonly started: boolean; readonly ended: true; readonly outcome: "validated_final"; readonly status: AnswerStatus; readonly statusMatched?: boolean }
	| { readonly started: boolean; readonly ended: true; readonly outcome: "error"; readonly code: string; readonly stage?: SubmissionFailureStage }
	| { readonly started: boolean; readonly ended: true; readonly outcome: "cancelled"; readonly code: string }
	| { readonly started: boolean; readonly ended: true; readonly outcome: "runtime_error" | "invalid_result" };

const maxSubmissionAttempts = 2;

export interface SciFactE2ETrace {
	readonly searches: readonly SciFactE2ESearch[];
	readonly evidenceReads: {
		readonly attempts: readonly SciFactE2EEvidenceReadId[];
		readonly successes: readonly (SciFactE2EEvidenceReadId & {
			readonly documentId: string;
			readonly mnemonic: string;
		})[];
	};
	readonly submissionAttempts: readonly SciFactE2ESubmissionDiagnostic[];
	/** Final attempt summary retained for compatibility. */
	readonly submission: SciFactE2ESubmissionDiagnostic;
	readonly publication?: {
		readonly answer: GroundedAnswer;
		readonly rendered?: string;
		readonly status: AnswerStatus;
	};
	readonly malformedEvents: readonly string[];
}

export interface SciFactE2ETraceCollector {
	record(event: AgentSessionEvent): void;
	trace(): SciFactE2ETrace;
}

export interface SciFactSearchDiagnostics {
	readonly documentOverlapBySearch: readonly number[];
	readonly chunkOverlapBySearch: readonly number[];
	readonly firstExpectedDocument?: {
		readonly documentId: string;
		readonly searchIndex: number;
		readonly rank: number;
	};
}

type PendingSearch = { readonly query: string; readonly startedAt: number; readonly ordinal: number };
type FinalizedSearch = SciFactE2ESearch & { readonly ordinal: number };
type PendingEvidenceRead = SciFactE2EEvidenceReadId;

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

function answerStatus(value: unknown): value is AnswerStatus {
	return value === "grounded" || value === "partial" || value === "weak_evidence" ||
		value === "no_evidence" || value === "retrieval_error";
}

function details(result: unknown): Record<string, unknown> | undefined {
	return record(result) && record(result.details) ? result.details : undefined;
}

function safeAnswer(value: unknown): GroundedAnswer | undefined {
	if (!record(value)) return undefined;
	const validated = validateGroundedAnswer({
		status: value.status,
		sections: value.sections,
		limitations: value.limitations,
	});
	return validated.ok ? validated.value : undefined;
}

function safeResultIds(value: unknown): readonly SciFactE2ESearchResultId[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const resultIds: SciFactE2ESearchResultId[] = [];
	for (const item of value) {
		if (!record(item) || !nonEmptyString(item.displayName) || !nonEmptyString(item.chunkId) ||
			!nonEmptyString(item.evidenceId) || !nonEmptyString(item.mnemonic)) return undefined;
		resultIds.push({
			documentId: item.displayName,
			chunkId: item.chunkId,
			evidenceId: item.evidenceId,
			mnemonic: item.mnemonic,
		});
	}
	return resultIds;
}

function submissionStage(value: unknown): SubmissionFailureStage | undefined {
	return typeof value === "string" && (SUBMISSION_FAILURE_STAGES as readonly string[]).includes(value)
		? value as SubmissionFailureStage
		: undefined;
}

function submissionDiagnostic(
	started: boolean,
	event: Extract<AgentSessionEvent, { readonly type: "tool_execution_end" }>,
	resultDetails: Record<string, unknown> | undefined,
	answer: GroundedAnswer | undefined,
): SciFactE2ESubmissionDiagnostic {
	if (!started && event.isError && resultDetails !== undefined && Object.keys(resultDetails).length === 0) {
		return { started: false, ended: true, outcome: "error", code: "ARCHIVIST_TOOL_INPUT_INVALID", stage: "input_validation" };
	}
	if (event.isError) return { started, ended: true, outcome: "runtime_error" };
	if (resultDetails?.kind === "validated_final" && answerStatus(resultDetails.status)) {
		return {
			started,
			ended: true,
			outcome: "validated_final",
			status: resultDetails.status,
			...(answer === undefined ? {} : { statusMatched: resultDetails.status === answer.status }),
		};
	}
	if (resultDetails?.kind === "error" && isPublicToolCode(resultDetails.code)) {
		if (resultDetails.code === "ARCHIVIST_TOOL_CANCELLED") return { started, ended: true, outcome: "cancelled", code: resultDetails.code };
		const stage = submissionStage(resultDetails.stage);
		return { started, ended: true, outcome: "error", code: resultDetails.code, ...(stage === undefined ? {} : { stage }) };
	}
	return { started, ended: true, outcome: "invalid_result" };
}

function renderedAssistantText(event: AgentSessionEvent): string | undefined {
	if (event.type !== "message_end" || event.message.role !== "assistant") return undefined;
	const blocks = event.message.content;
	if (!blocks.every((block) => block.type === "text")) return undefined;
	return blocks.map((block) => block.text).join("");
}

export function createSciFactE2ETraceCollector(): SciFactE2ETraceCollector {
	const searches: FinalizedSearch[] = [];
	const attempts: SciFactE2EEvidenceReadId[] = [];
	const successes: (SciFactE2EEvidenceReadId & { documentId: string; mnemonic: string })[] = [];
	const malformedEvents: string[] = [];
	const pendingSearches = new Map<string, PendingSearch>();
	const pendingEvidenceReads = new Map<string, PendingEvidenceRead>();
	const pendingAnswers = new Map<string, GroundedAnswer>();
	const pendingAnswerAttempts = new Map<string, number>();
	const submissionAttempts: SciFactE2ESubmissionDiagnostic[] = [];
	let nextSearchOrdinal = 0;
	let publication: SciFactE2ETrace["publication"];

	function malformed(message: string): void {
		malformedEvents.push(message);
	}

	return {
		record(event) {
			if (event.type === "tool_execution_start") {
				if (event.toolName === "search_corpus") {
					if (!record(event.args) || !nonEmptyString(event.args.question) || pendingSearches.has(event.toolCallId)) {
						malformed("invalid search start");
						return;
					}
					pendingSearches.set(event.toolCallId, {
						query: event.args.question,
						startedAt: performance.now(),
						ordinal: nextSearchOrdinal++,
					});
				} else if (event.toolName === "read_evidence") {
					if (!record(event.args) || !nonEmptyString(event.args.queryRunId) ||
						!nonEmptyString(event.args.evidenceId) || pendingEvidenceReads.has(event.toolCallId)) {
						malformed("invalid evidence read start");
						return;
					}
					const attempt = { queryRunId: event.args.queryRunId, evidenceId: event.args.evidenceId };
					attempts.push(attempt);
					pendingEvidenceReads.set(event.toolCallId, attempt);
				} else if (event.toolName === "submit_grounded_answer") {
					if (pendingAnswerAttempts.has(event.toolCallId) || submissionAttempts.length === maxSubmissionAttempts) {
						malformed("excess answer submission");
						return;
					}
					const answer = safeAnswer(event.args);
					if (answer === undefined) {
						malformed("invalid answer start");
						return;
					}
					const index = submissionAttempts.push({ started: true, ended: false }) - 1;
					pendingAnswerAttempts.set(event.toolCallId, index);
					pendingAnswers.set(event.toolCallId, answer);
				}
				return;
			}

			if (event.type === "tool_execution_end") {
				const resultDetails = details(event.result);
				if (event.toolName === "search_corpus") {
					const pending = pendingSearches.get(event.toolCallId);
					pendingSearches.delete(event.toolCallId);
					const resultIds = resultDetails === undefined ? undefined : safeResultIds(resultDetails.evidence);
					if (pending === undefined || event.isError || resultDetails?.kind !== "search" ||
						(resultDetails.outcome !== "success" && resultDetails.outcome !== "retrieval_error") ||
						!nonEmptyString(resultDetails.queryRunId) || resultIds === undefined) {
						malformed("invalid search result");
						return;
					}
					searches.push({
						query: pending.query,
						queryRunId: resultDetails.queryRunId,
						resultIds,
						latencyMs: Math.max(0, performance.now() - pending.startedAt),
						outcome: resultDetails.outcome,
						ordinal: pending.ordinal,
					});
				} else if (event.toolName === "read_evidence") {
					const attempt = pendingEvidenceReads.get(event.toolCallId);
					pendingEvidenceReads.delete(event.toolCallId);
					const evidence = resultDetails?.evidence;
					if (attempt === undefined || event.isError || resultDetails?.kind !== "evidence" || !record(evidence) ||
						!nonEmptyString(evidence.evidenceId) || !nonEmptyString(evidence.displayName) || !nonEmptyString(evidence.mnemonic) ||
						evidence.evidenceId !== attempt.evidenceId) {
						if (attempt === undefined) malformed("invalid evidence read result");
						return;
					}
					successes.push({ ...attempt, documentId: evidence.displayName, mnemonic: evidence.mnemonic });
				} else if (event.toolName === "submit_grounded_answer") {
					const answer = pendingAnswers.get(event.toolCallId);
					pendingAnswers.delete(event.toolCallId);
					const index = pendingAnswerAttempts.get(event.toolCallId);
					pendingAnswerAttempts.delete(event.toolCallId);
					const diagnostic = submissionDiagnostic(index !== undefined, event, resultDetails, answer);
					if (index === undefined) {
						if (submissionAttempts.length === maxSubmissionAttempts) {
							malformed("excess answer submission");
							return;
						}
						submissionAttempts.push(diagnostic);
					} else submissionAttempts[index] = diagnostic;
					if (answer === undefined || event.isError || resultDetails?.kind !== "validated_final" ||
						!answerStatus(resultDetails.status) || resultDetails.status !== answer.status) {
						malformed("invalid answer result");
						return;
					}
					publication = { answer, status: resultDetails.status };
				}
				return;
			}

			const rendered = renderedAssistantText(event);
			if (rendered !== undefined && publication !== undefined && publication.rendered === undefined) {
				publication = { ...publication, rendered };
			}
		},
		trace() {
			const unfinished = [
				...[...pendingSearches.keys()].map(() => "unfinished search"),
				...[...pendingEvidenceReads.keys()].map(() => "unfinished evidence read"),
				...[...pendingAnswerAttempts.keys()].map(() => "unfinished answer submission"),
			];
			return structuredClone({
				searches: searches.toSorted((left, right) => left.ordinal - right.ordinal)
					.map(({ ordinal: _ordinal, ...search }) => search),
				evidenceReads: { attempts, successes },
				submissionAttempts,
				submission: submissionAttempts.at(-1) ?? { started: false, ended: false },
				...(publication === undefined ? {} : { publication }),
				malformedEvents: [...malformedEvents, ...unfinished],
			});
		},
	};
}

export function scoreSearchDiagnostics(
	trace: SciFactE2ETrace,
	expectedDocumentIds: readonly string[],
): SciFactSearchDiagnostics {
	const expected = new Set(expectedDocumentIds);
	const seenDocuments = new Set<string>();
	const seenChunks = new Set<string>();
	const documentOverlapBySearch: number[] = [];
	const chunkOverlapBySearch: number[] = [];
	let firstExpectedDocument: SciFactSearchDiagnostics["firstExpectedDocument"];

	for (const [searchIndex, search] of trace.searches.entries()) {
		const documents = new Set(search.resultIds.map((result) => result.documentId));
		const chunks = new Set(search.resultIds.map((result) => result.chunkId));
		documentOverlapBySearch.push(documents.size === 0 ? 0 : [...documents].filter((documentId) => seenDocuments.has(documentId)).length / documents.size);
		chunkOverlapBySearch.push(chunks.size === 0 ? 0 : [...chunks].filter((chunkId) => seenChunks.has(chunkId)).length / chunks.size);
		if (firstExpectedDocument === undefined) {
			for (const [rank, result] of search.resultIds.entries()) {
				if (expected.has(result.documentId)) {
					firstExpectedDocument = { documentId: result.documentId, searchIndex, rank: rank + 1 };
					break;
				}
			}
		}
		for (const documentId of documents) seenDocuments.add(documentId);
		for (const chunkId of chunks) seenChunks.add(chunkId);
	}
	return {
		documentOverlapBySearch,
		chunkOverlapBySearch,
		...(firstExpectedDocument === undefined ? {} : { firstExpectedDocument }),
	};
}

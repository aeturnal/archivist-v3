import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { ArchivistContainer } from "../app/container.js";
import { hasValidImportRequestShape } from "../documents/import-request.js";
import type { SubmissionFailureStage } from "../domain/submission-failure-stage.js";
import { CitationProblems } from "../evidence/citations.js";
import { PublicationTurn } from "./publication-turn.js";
import {
	SEARCHES_PER_USER_MESSAGE,
	type SearchTurnGateLike,
} from "./search-turn-gate.js";
import {
	AnswerSchema,
	EvidenceReadRequestSchema,
	ImportRequestSchema,
	RebuildRequestSchema,
	RemovalRequestSchema,
	SearchRequestSchema,
	type QueryRunId,
	type QueryTraceStatus,
} from "../domain/contracts.js";

export type CustomTool = ToolDefinition;
type ToolDetails = Record<string, unknown>;

const EmptySchema = Type.Object({}, { additionalProperties: false });
const InspectDocumentSchema = Type.Object(
	{ mnemonic: Type.String({ minLength: 1 }) },
	{ additionalProperties: false },
);

function result<T>(text: string, details: T, terminate = false) {
	return {
		content: [{ type: "text" as const, text }],
		details,
		...(terminate ? { terminate: true } : {}),
	};
}

const PUBLIC_TOOL_CODES = new Set([
	"ARCHIVIST_TOOL_INPUT_INVALID",
	"ARCHIVIST_TOOL_CANCELLED",
	"ARCHIVIST_TOOL_FAILED",
	"ARCHIVIST_DOCUMENT_UNKNOWN",
	"ARCHIVIST_IMPORT_PATH_LIMIT",
	"ARCHIVIST_IMPORT_SOURCE_INVALID",
	"ARCHIVIST_IMPORT_SIZE_LIMIT",
	"ARCHIVIST_IMPORT_REQUEST_INVALID",
	"ARCHIVIST_IMPORT_PATH_INVALID",
	"ARCHIVIST_BATCH_CONFIRMATION_REQUIRED",
	"ARCHIVIST_IMPORT_FAILED",
	"ARCHIVIST_EMBEDDING_AUTH_REQUIRED",
	"ARCHIVIST_ZERO_CHUNKS",
	"ARCHIVIST_REPLACEMENT_STALE",
	"ARCHIVIST_RETRIEVAL_FAILED",
	"ARCHIVIST_QUERY_DEADLINE_EXCEEDED",
	"ARCHIVIST_SEARCH_LIMIT",
	"ARCHIVIST_EVIDENCE_READ_LIMIT",
	"ARCHIVIST_QUERY_RUN_UNKNOWN",
	"ARCHIVIST_EVIDENCE_UNKNOWN",
	"ARCHIVIST_EVIDENCE_RUN_MISMATCH",
	"ARCHIVIST_CITATION_EVIDENCE_INVALID",
	"ARCHIVIST_REBUILD_REQUIRED",
	"ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN",
	"ARCHIVIST_CORPUS_RECOVERING",
	"ARCHIVIST_REBUILD_IN_PROGRESS",
	"ARCHIVIST_REBUILD_INTERRUPTED",
	"ARCHIVIST_REBUILD_FAILED",
	"ARCHIVIST_REMOVAL_FAILED",
	"ARCHIVIST_CLEANUP_FAILED",
	"ARCHIVIST_RECOVERY_PENDING",
	"ARCHIVIST_CLEANUP_PENDING",
]);

export function isPublicToolCode(value: unknown): value is string {
	return typeof value === "string" && PUBLIC_TOOL_CODES.has(value);
}

function publicCode(value: unknown): string {
	return isPublicToolCode(value) ? value : "ARCHIVIST_TOOL_FAILED";
}

function error(code: string, terminate = false) {
	return result("The Archivist request could not be completed.", {
		kind: "error" as const,
		code: publicCode(code),
	}, terminate);
}

function submissionFailureStage(value: unknown): SubmissionFailureStage {
	const code = typeof value === "string"
		? value
		: typeof value === "object" && value !== null && "code" in value
			? value.code
			: undefined;
	if (code === "ARCHIVIST_TOOL_INPUT_INVALID") return "input_validation";
	if (code === "ARCHIVIST_CITATION_EVIDENCE_INVALID") return "citation_reference";
	if (code === "ARCHIVIST_CITATION_QUOTE_INVALID") return "citation_quote_mismatch";
	if (
		code === "ARCHIVIST_ANSWER_INVALID" ||
		code === "ARCHIVIST_ANSWER_CLAIMS_FORBIDDEN" ||
		code === "ARCHIVIST_ANSWER_CLAIM_LIMIT" ||
		code === "ARCHIVIST_ANSWER_CITATION_REQUIRED" ||
		code === "ARCHIVIST_CITATION_NO_EVIDENCE_SEARCH_REQUIRED" ||
		code === "ARCHIVIST_CITATION_SEARCH_REQUIRED" ||
		code === "ARCHIVIST_CITATION_RETRIEVAL_ERROR_REQUIRED" ||
		code === "ARCHIVIST_CITATION_NO_EVIDENCE_EMPTY_REQUIRED"
	) return "answer_validation";
	return "unexpected_internal";
}

function submissionError(code: string, source: unknown = code, correctionAllowed = false) {
	return result(correctionAllowed && source instanceof CitationProblems
		? source.message
		: "The Archivist request could not be completed.", {
		kind: "error" as const,
		code: publicCode(code),
		stage: submissionFailureStage(source),
	});
}

function isCorrectableAnswerFailure(code: string): boolean {
	return code === "ARCHIVIST_TOOL_INPUT_INVALID" ||
		code === "ARCHIVIST_CITATION_EVIDENCE_INVALID";
}

export function renderEvidence(evidence: {
	readonly mnemonic: string;
	readonly evidenceId: string;
	readonly displayName: string;
	readonly heading: string;
	readonly text: string;
}): string {
	return `Citation: [${evidence.mnemonic}]\nEvidence ID: ${evidence.evidenceId}\nDocument: ${evidence.displayName}\nHeading: ${evidence.heading}\n${evidence.text}`;
}

export function searchHeader(used: number, limit: number, queryRunId: string): string {
	return `Search ${used} of ${limit}\nQuery Run ID: ${queryRunId}`;
}

function stableCode(value: unknown): string {
	if (typeof value === "object" && value !== null && "code" in value) {
		return publicCode(value.code);
	}
	return "ARCHIVIST_TOOL_FAILED";
}

function summarizeImportReport(items: ReadonlyArray<{
	readonly normalizedName: string;
	readonly mnemonic?: string;
	readonly displayName?: string;
	readonly previewRef?: string;
	readonly outcome: "imported" | "skipped" | "failed" | string;
	readonly error?: { readonly code: string };
	readonly code?: string;
}>, pendingCleanupCount: number): string {
	const failedCodes = new Set<string>();
	for (const item of items) {
		if (item.outcome === "failed") {
			failedCodes.add(publicCode(item.code ?? item.error?.code));
		}
	}
	const imported = items.filter((item) => item.outcome === "imported").length;
	const skipped = items.filter((item) => item.outcome === "skipped").length;
	const failed = items.filter((item) => item.outcome === "failed").length;
	const replacementConfirmationRequired = items.filter(
		(item) => item.outcome === "replacement_confirmation_required",
	).length;
	const uniqueFailedCodes = [...failedCodes];
	const codeSummary = uniqueFailedCodes.length === 0
		? ""
		: ` (${uniqueFailedCodes.join(", ")})`;
	const replacementSummary = replacementConfirmationRequired === 0
		? ""
		: `; ${replacementConfirmationRequired} replacement confirmation required`;
	const cleanupSummary = pendingCleanupCount === 0
		? ""
		: `; ${pendingCleanupCount} pending cleanup`;
	const itemSummary = items
		.filter((item) =>
			item.outcome === "imported" ||
			item.outcome === "skipped" ||
			item.outcome === "replacement_confirmation_required",
		)
		.map((item) =>
			`[${item.mnemonic}] ${item.displayName ?? item.normalizedName} — ${
				item.outcome === "replacement_confirmation_required"
					? `replacement confirmation required\nPreview reference: ${item.previewRef}`
					: item.outcome
			}`,
		)
		.join("\n");
	const headline = `Document ingestion completed: ${imported} imported, ${skipped} skipped, ${failed} failed${codeSummary}${replacementSummary}${cleanupSummary}.`;
	const stale = failedCodes.has("ARCHIVIST_REPLACEMENT_STALE")
		? "\nChoose the current citation ID and preview again before confirming."
		: "";
	return (itemSummary === "" ? headline : `${headline}\n${itemSummary}`) + stale;
}

function cancelled(signal: AbortSignal | undefined) {
	return signal?.aborted === true
		? error("ARCHIVIST_TOOL_CANCELLED")
		: undefined;
}

function finishSearchTrace(
	container: ArchivistContainer,
	queryRunId: QueryRunId,
	status: QueryTraceStatus,
	terminal: {
		readonly type: "query_completed" | "query_failed" | "query_cancelled";
		readonly code?: string;
		readonly details: Readonly<Record<string, number | boolean>>;
	},
): void {
	const trace = container.traces.get(queryRunId);
	if (trace === undefined || trace.status !== undefined) return;
	let elapsedMs: number;
	try {
		elapsedMs = Math.max(
			container.evidence.elapsedMs(queryRunId),
			...trace.events.map((event) => event.elapsedMs),
		);
	} catch (cause) {
		if (
			typeof cause === "object" && cause !== null &&
			"code" in cause && cause.code === "ARCHIVIST_QUERY_RUN_UNKNOWN"
		) return;
		throw cause;
	}
	try {
		container.traces.finish(queryRunId, status, {
			type: terminal.type,
			elapsedMs,
			...(terminal.code === undefined ? {} : { code: terminal.code }),
			details: terminal.details,
		});
	} catch (cause) {
		if (
			typeof cause === "object" && cause !== null &&
			"code" in cause && cause.code === "ARCHIVIST_TRACE_FINISHED"
		) return;
		throw cause;
	}
}

export function createArchivistTools(
	container: ArchivistContainer,
	searchGate?: SearchTurnGateLike,
	publicationTurn: PublicationTurn = new PublicationTurn(),
): readonly CustomTool[] {
	return [
		defineTool<typeof ImportRequestSchema, ToolDetails>({
			name: "ingest_documents",
			label: "Ingest documents",
			description: "Add text or Markdown files as documents, including different files with the same filename. Verified duplicate content is skipped without changing existing labels or consuming a generated batch-label suffix. To replace one, submit the file with its current citation mnemonic to preview; confirm with the same file and mnemonic, the same batchLabel (or omit it in both requests), and the returned previewRef. A matching previewRef is consumed by its first confirmation attempt, including rejected stale attempts.",
			parameters: ImportRequestSchema,
			async execute(_toolCallId, params, signal) {
				const stopped = cancelled(signal);
				if (stopped !== undefined) return stopped;
				if (!hasValidImportRequestShape(params)) {
					return error("ARCHIVIST_TOOL_INPUT_INVALID");
				}
				try {
					const report = await container.imports.import(params);
					const stoppedAfterCall = cancelled(signal);
					if (stoppedAfterCall !== undefined) return stoppedAfterCall;
					const pendingCleanupCount = report.items.filter(
						(item) => item.outcome === "imported" && item.cleanupPending === true,
					).length;
					const detailItems = report.items.map((item) => {
						if (item.outcome === "failed") {
							return {
								normalizedName: item.normalizedName,
								outcome: item.outcome,
								code: publicCode(item.error.code),
							};
						}
						if (item.outcome === "replacement_confirmation_required") {
							return {
								normalizedName: item.normalizedName,
								displayName: item.displayName,
								mnemonic: item.mnemonic,
								previewRef: item.previewRef,
								outcome: item.outcome,
							};
						}
						return {
							normalizedName: item.normalizedName,
							mnemonic: item.mnemonic,
							outcome: item.outcome,
						};
					});
					return result(summarizeImportReport(detailItems, pendingCleanupCount), {
						kind: "ingest" as const,
						items: detailItems,
						...(pendingCleanupCount === 0 ? {} : { pendingCleanupCount }),
					}, true);
				} catch (cause) {
					const stoppedAfterCall = cancelled(signal);
					if (stoppedAfterCall !== undefined) return stoppedAfterCall;
					const code = publicCode(stableCode(cause));
					return result(`Document ingestion failed: ${code}.`, {
						kind: "error" as const,
						code,
					}, true);
				}
			},
		}),
		defineTool<typeof EmptySchema, ToolDetails>({
			name: "list_documents",
			label: "List documents",
			description: "List safe logical metadata for active corpus documents.",
			parameters: EmptySchema,
			async execute(_toolCallId, params, signal) {
				const stopped = cancelled(signal);
				if (stopped !== undefined) return stopped;
				if (!Value.Check(EmptySchema, params)) return error("ARCHIVIST_TOOL_INPUT_INVALID");
				try {
					const documents = await container.registry.listActive();
					const stoppedAfterCall = cancelled(signal);
					if (stoppedAfterCall !== undefined) return stoppedAfterCall;
					const publicDocuments = documents.map(({ mnemonic, displayName, normalizedName, batchLabel, mediaType, chunkCount }) => ({
						mnemonic,
						displayName,
						normalizedName,
						batchLabel,
						mediaType,
						chunkCount,
					}));
					return result(
						publicDocuments.length === 0
							? "No active documents."
							: publicDocuments.map((document) =>
								`[${document.mnemonic}] ${document.displayName} — ${document.batchLabel} — ${document.mediaType} — ${document.chunkCount} chunks`,
							).join("\n"),
						{ kind: "documents" as const, documents: publicDocuments },
					);
				} catch (cause) {
					return cancelled(signal) ?? error(stableCode(cause));
				}
			},
		}),
		defineTool<typeof InspectDocumentSchema, ToolDetails>({
			name: "inspect_document",
			label: "Inspect document",
			description: "Inspect safe logical metadata for one corpus document.",
			parameters: InspectDocumentSchema,
			async execute(_toolCallId, params, signal) {
				const stopped = cancelled(signal);
				if (stopped !== undefined) return stopped;
				if (!Value.Check(InspectDocumentSchema, params)) return error("ARCHIVIST_TOOL_INPUT_INVALID");
				try {
					const mnemonic = container.mnemonics.normalize(params.mnemonic);
					const document = await container.registry.findActiveByMnemonic(mnemonic);
					const stoppedAfterCall = cancelled(signal);
					if (stoppedAfterCall !== undefined) return stoppedAfterCall;
					if (document === undefined) return error("ARCHIVIST_DOCUMENT_UNKNOWN");
					const { displayName, normalizedName, mediaType, actualChunkCount: chunkCount } = document;
					return result(
						`Document inspected: [${mnemonic}] ${displayName}.`,
						{
							kind: "document" as const,
							document: { mnemonic, displayName, normalizedName, mediaType, chunkCount, state: "ready" as const },
						},
					);
				} catch (cause) {
					return cancelled(signal) ?? error(stableCode(cause));
				}
			},
		}),
		defineTool<typeof SearchRequestSchema, ToolDetails>({
			name: "search_corpus",
			label: "Search corpus",
			description: "Search the corpus and return issued, complete evidence chunks.",
			parameters: SearchRequestSchema,
			async execute(_toolCallId, params, signal) {
				const stopped = cancelled(signal);
				if (stopped !== undefined) return stopped;
				if (publicationTurn.awaitingCorrection() || publicationTurn.awaitingReminder()) return error("ARCHIVIST_TOOL_FAILED");
				if (!Value.Check(SearchRequestSchema, params)) return error("ARCHIVIST_TOOL_INPUT_INVALID");
				const allowance = searchGate?.consume() ?? {
					allowed: true,
					used: 1,
					limit: SEARCHES_PER_USER_MESSAGE,
				};
				if (!allowance.allowed) {
					return result(
						`Search budget exhausted: ${allowance.used} searches used for this request (ARCHIVIST_SEARCH_LIMIT).`,
						{
							kind: "error" as const,
							code: "ARCHIVIST_SEARCH_LIMIT",
							searchCount: allowance.used,
							searchLimit: allowance.limit,
						},
					);
				}
				try {
					const searched = await container.search.search(params.question);
					publicationTurn.recordSearch(searched);
					const stoppedAfterCall = cancelled(signal);
					if (stoppedAfterCall !== undefined) {
						finishSearchTrace(container, searched.queryRunId, "retrieval_cancelled", {
							type: "query_cancelled",
							code: "ARCHIVIST_TOOL_CANCELLED",
							details: { success: false },
						});
						return stoppedAfterCall;
					}
					if (searched.kind === "retrieval_error") {
						const code = publicCode(searched.error.code);
						finishSearchTrace(container, searched.queryRunId, "retrieval_error", {
							type: "query_failed",
							code,
							details: { evidenceCount: 0, success: false },
						});
						return result(
							`${searchHeader(allowance.used, allowance.limit, searched.queryRunId)}\nCorpus retrieval failed: ${code}.`,
							{
								kind: "search" as const,
								outcome: "retrieval_error" as const,
								queryRunId: searched.queryRunId,
								searchCount: allowance.used,
								searchLimit: allowance.limit,
								evidence: [],
								code,
							},
						);
					}
					const evidence = searched.results.slice(0, 8).map(({ chunkId, mnemonic, evidenceId, displayName, heading, text }) => ({ chunkId, mnemonic, evidenceId, displayName, heading, text }));
					finishSearchTrace(container, searched.queryRunId, "retrieval_complete", {
						type: "query_completed",
						details: { evidenceCount: evidence.length, success: true },
					});
					const header = searchHeader(allowance.used, allowance.limit, searched.queryRunId);
					const body = evidence.map(renderEvidence).join("\n\n");
					return result(body.length === 0 ? header : `${header}\n\n${body}`, {
						kind: "search" as const,
						outcome: "success" as const,
						queryRunId: searched.queryRunId,
						searchCount: allowance.used,
						searchLimit: allowance.limit,
						evidence,
					});
				} catch (cause) {
					return cancelled(signal) ?? error(stableCode(cause));
				}
			},
		}),
		defineTool<typeof EvidenceReadRequestSchema, ToolDetails>({
			name: "read_evidence",
			label: "Read evidence",
			description: "Read one complete issued evidence chunk from its query run.",
			parameters: EvidenceReadRequestSchema,
			async execute(_toolCallId, params, signal) {
				const stopped = cancelled(signal);
				if (stopped !== undefined) return stopped;
				if (publicationTurn.awaitingCorrection() || publicationTurn.awaitingReminder()) return error("ARCHIVIST_TOOL_FAILED");
				publicationTurn.recordEvidenceReadAttempt();
				if (!Value.Check(EvidenceReadRequestSchema, params)) return error("ARCHIVIST_TOOL_INPUT_INVALID");
				if (!publicationTurn.permitsEvidenceRead(params.queryRunId, params.evidenceId)) {
					return error("ARCHIVIST_CITATION_EVIDENCE_INVALID");
				}
				try {
					const issued = await container.evidence.read(params.queryRunId, params.evidenceId);
					const stoppedAfterCall = cancelled(signal);
					if (stoppedAfterCall !== undefined) return stoppedAfterCall;
					const evidence = { mnemonic: issued.mnemonic, evidenceId: issued.evidenceId, displayName: issued.displayName, heading: issued.headingPath.join(" > "), text: issued.text };
					return result(renderEvidence(evidence), { kind: "evidence" as const, evidence });
				} catch (cause) {
					return cancelled(signal) ?? error(stableCode(cause));
				}
			},
		}),
		defineTool<typeof AnswerSchema, ToolDetails>({
			name: "submit_grounded_answer",
			label: "Submit grounded answer",
			description: "Submit a structured answer for citation validation and trusted rendering.",
			parameters: AnswerSchema,
			prepareArguments(params) {
				if (!Value.Check(AnswerSchema, params)) publicationTurn.allowCorrection();
				return params as never;
			},
			async execute(_toolCallId, params, signal) {
				const stopped = cancelled(signal);
				if (stopped !== undefined) return stopped;
				if (!Value.Check(AnswerSchema, params)) return submissionError("ARCHIVIST_TOOL_INPUT_INVALID");
				if (!publicationTurn.beginSubmission()) {
					return submissionError("ARCHIVIST_TOOL_FAILED");
				}
				try {
					const published = await container.answers.submit({
						searches: publicationTurn.searches(),
						answer: params,
					});
					const stoppedAfterCall = cancelled(signal);
					if (stoppedAfterCall !== undefined) return stoppedAfterCall;
					publicationTurn.accept(published.rendered);
					return result(
						"Answer validated. Present the validated answer now.",
						{ kind: "validated_final" as const, status: published.status },
					);
				} catch (cause) {
					const stoppedAfterCall = cancelled(signal);
					if (stoppedAfterCall !== undefined) return stoppedAfterCall;
					const code = stableCode(cause);
					const correctionAllowed = (cause instanceof CitationProblems || isCorrectableAnswerFailure(code)) &&
						publicationTurn.allowCorrection();
					return submissionError(code, cause, correctionAllowed);
				}
			},
		}),
		defineTool<typeof EmptySchema, ToolDetails>({
			name: "corpus_status",
			label: "Corpus status",
			description: "Report redacted Archivist corpus health.",
			parameters: EmptySchema,
			async execute(_toolCallId, params, signal) {
				const stopped = cancelled(signal);
				if (stopped !== undefined) return stopped;
				if (!Value.Check(EmptySchema, params)) return error("ARCHIVIST_TOOL_INPUT_INVALID");
				try {
					const status = await container.corpus.status();
					const stoppedAfterCall = cancelled(signal);
					if (stoppedAfterCall !== undefined) return stoppedAfterCall;
					return result("Corpus status retrieved.", {
						kind: "status" as const,
						health: status.health,
						incompleteVersionCount: status.incompleteVersionCount,
						pendingCleanupCount: status.pendingCleanupCount,
						codes: status.codes.map(publicCode),
					});
				} catch (cause) {
					return cancelled(signal) ?? error(stableCode(cause));
				}
			},
		}),
		defineTool<typeof RemovalRequestSchema, ToolDetails>({
			name: "remove_documents",
			label: "Remove documents",
			description: "Preview or confirm removal of logical corpus documents.",
			parameters: RemovalRequestSchema,
			async execute(_toolCallId, params, signal) {
				const stopped = cancelled(signal);
				if (stopped !== undefined) return stopped;
				if (!Value.Check(RemovalRequestSchema, params)) return error("ARCHIVIST_TOOL_INPUT_INVALID");
				try {
					const report = await container.corpus.remove(params);
					if (!params.confirmed) {
						const stoppedAfterPreview = cancelled(signal);
						if (stoppedAfterPreview !== undefined) return stoppedAfterPreview;
					}
					const removedDocuments = report.mnemonics.map((mnemonic, index) =>
						`[${mnemonic}] ${report.displayNames[index] ?? "Document"}`,
					).join("\n");
					const headline = `Document removal ${report.outcome}: ${report.documentCount} document(s).`;
					return result(removedDocuments === "" ? headline : `${headline}\n${removedDocuments}`, {
						kind: "removal" as const,
						outcome: report.outcome,
						documentCount: report.documentCount,
						mnemonics: report.mnemonics,
						displayNames: report.displayNames,
						codes: report.errors.map((item) => publicCode(item.code)),
					}, params.confirmed);
				} catch (cause) {
					if (params.confirmed) return error(stableCode(cause), true);
					return cancelled(signal) ?? error(stableCode(cause));
				}
			},
		}),
		defineTool<typeof RebuildRequestSchema, ToolDetails>({
			name: "rebuild_corpus",
			label: "Rebuild corpus",
			description: "Preview or confirm a corpus rebuild from managed sources.",
			parameters: RebuildRequestSchema,
			async execute(_toolCallId, params, signal) {
				const stopped = cancelled(signal);
				if (stopped !== undefined) return stopped;
				if (!Value.Check(RebuildRequestSchema, params)) return error("ARCHIVIST_TOOL_INPUT_INVALID");
				try {
					const report = await container.corpus.rebuild(params);
					if (!params.confirmed) {
						const stoppedAfterPreview = cancelled(signal);
						if (stoppedAfterPreview !== undefined) return stoppedAfterPreview;
					}
					return result(`Corpus rebuild ${report.outcome}: ${report.documentCount} document(s).`, {
						kind: "rebuild" as const,
						outcome: report.outcome,
						documentCount: report.documentCount,
						legacyIncompleteCount: report.legacyIncompleteCount,
						...(report.legacyIncompleteWarning === true ? { legacyIncompleteWarning: true as const } : {}),
						codes: report.errors.map((item) => publicCode(item.code)),
					}, params.confirmed);
				} catch (cause) {
					if (params.confirmed) return error(stableCode(cause), true);
					return cancelled(signal) ?? error(stableCode(cause));
				}
			},
		}),
	];
}

import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { ArchivistContainer } from "../app/container.js";
import {
	SEARCHES_PER_USER_MESSAGE,
	type SearchTurnGateLike,
} from "./search-turn-gate.js";
import {
	AnswerSchema,
	EvidenceReadRequestSchema,
	ImportRequestSchema,
	SearchRequestSchema,
	type QueryRunId,
} from "../domain/contracts.js";

export type CustomTool = ToolDefinition;
type ToolDetails = Record<string, unknown>;

const EmptySchema = Type.Object({}, { additionalProperties: false });
const InspectDocumentSchema = Type.Object(
	{ documentId: Type.String({ minLength: 1 }) },
	{ additionalProperties: false },
);
const SubmitAnswerSchema = Type.Object(
	{
		queryRunId: Type.String({ minLength: 1 }),
		answer: AnswerSchema,
	},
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
	"ARCHIVIST_REPLACEMENT_NOT_AVAILABLE",
	"ARCHIVIST_RETRIEVAL_FAILED",
	"ARCHIVIST_QUERY_DEADLINE_EXCEEDED",
	"ARCHIVIST_SEARCH_LIMIT",
	"ARCHIVIST_EVIDENCE_READ_LIMIT",
	"ARCHIVIST_QUERY_RUN_UNKNOWN",
	"ARCHIVIST_EVIDENCE_UNKNOWN",
	"ARCHIVIST_EVIDENCE_RUN_MISMATCH",
]);

const PUBLIC_VALIDATION_CODES = new Set([
	"ARCHIVIST_ANSWER_INVALID",
	"ARCHIVIST_ANSWER_CLAIM_LIMIT",
	"ARCHIVIST_ANSWER_CITATION_REQUIRED",
	"ARCHIVIST_ANSWER_CLAIMS_FORBIDDEN",
	"ARCHIVIST_ANSWER_SEARCH_REQUIRED",
	"ARCHIVIST_CITATION_EVIDENCE_INVALID",
	"ARCHIVIST_CITATION_QUOTE_INVALID",
	"ARCHIVIST_CITATION_NO_EVIDENCE_SEARCH_REQUIRED",
	"ARCHIVIST_CITATION_SEARCH_REQUIRED",
	"ARCHIVIST_CITATION_RETRIEVAL_ERROR_REQUIRED",
	"ARCHIVIST_CITATION_NO_EVIDENCE_EMPTY_REQUIRED",
	"ARCHIVIST_CITATION_NO_EVIDENCE_REQUIRED",
]);

function publicCode(value: unknown): string {
	return typeof value === "string" &&
		(PUBLIC_TOOL_CODES.has(value) || PUBLIC_VALIDATION_CODES.has(value))
		? value
		: "ARCHIVIST_TOOL_FAILED";
}

function error(code: string) {
	return result("The Archivist request could not be completed.", {
		kind: "error" as const,
		code: publicCode(code),
	});
}

function renderEvidence(evidence: {
	readonly evidenceId: string;
	readonly displayName: string;
	readonly heading: string;
	readonly text: string;
}): string {
	return `Evidence ID: ${evidence.evidenceId}\n${evidence.displayName}\n${evidence.heading}\n${evidence.text}`;
}

function searchHeader(used: number, limit: number, queryRunId: string): string {
	return `Search ${used} of ${limit}\nQuery Run ID: ${queryRunId}`;
}

function stableCode(value: unknown): string {
	if (typeof value === "object" && value !== null && "code" in value) {
		return publicCode(value.code);
	}
	return "ARCHIVIST_TOOL_FAILED";
}

function validationCode(value: unknown): string | undefined {
	if (
		typeof value === "object" &&
		value !== null &&
		"code" in value &&
		typeof value.code === "string" &&
		PUBLIC_VALIDATION_CODES.has(value.code)
	) {
		return value.code;
	}
	return undefined;
}

function summarizeImportReport(items: ReadonlyArray<{
	readonly normalizedName: string;
	readonly outcome: "imported" | "skipped" | "failed" | string;
	readonly error?: { readonly code: string };
	readonly code?: string;
}>): string {
	const failedCodes = new Set<string>();
	for (const item of items) {
		if (item.outcome === "failed") {
			failedCodes.add(publicCode(item.code ?? item.error?.code));
		}
	}
	const imported = items.filter((item) => item.outcome === "imported").length;
	const skipped = items.filter((item) => item.outcome === "skipped").length;
	const failed = items.filter((item) => item.outcome === "failed").length;
	const uniqueFailedCodes = [...failedCodes];
	const codeSummary = uniqueFailedCodes.length === 0
		? ""
		: ` (${uniqueFailedCodes.join(", ")})`;
	return `Document ingestion completed: ${imported} imported, ${skipped} skipped, ${failed} failed${codeSummary}.`;
}

function cancelled(signal: AbortSignal | undefined) {
	return signal?.aborted === true
		? error("ARCHIVIST_TOOL_CANCELLED")
		: undefined;
}

function finishCancelledSearch(
	container: ArchivistContainer,
	queryRunId: QueryRunId,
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
			typeof cause === "object" &&
			cause !== null &&
			"code" in cause &&
			cause.code === "ARCHIVIST_QUERY_RUN_UNKNOWN"
		) return;
		throw cause;
	}
	try {
		container.traces.finish(queryRunId, "weak_evidence", {
			type: "query_failed",
			elapsedMs,
			code: "ARCHIVIST_TOOL_CANCELLED",
			details: {},
		});
	} catch (cause) {
		if (
			typeof cause === "object" &&
			cause !== null &&
			"code" in cause &&
			cause.code === "ARCHIVIST_TRACE_FINISHED"
		) return;
		throw cause;
	}
}

export function createArchivistTools(
	container: ArchivistContainer,
	searchGate?: SearchTurnGateLike,
): readonly CustomTool[] {
	return [
		defineTool<typeof ImportRequestSchema, ToolDetails>({
			name: "ingest_documents",
			label: "Ingest documents",
			description: "Ingest approved text or Markdown documents into the Archivist corpus.",
			parameters: ImportRequestSchema,
			async execute(_toolCallId, params, signal) {
				const stopped = cancelled(signal);
				if (stopped !== undefined) return stopped;
				if (!Value.Check(ImportRequestSchema, params)) {
					return error("ARCHIVIST_TOOL_INPUT_INVALID");
				}
				try {
					const report = await container.imports.import(params);
					const stoppedAfterCall = cancelled(signal);
					if (stoppedAfterCall !== undefined) return stoppedAfterCall;
					const detailItems = report.items.map((item) =>
						item.outcome === "failed"
							? {
								normalizedName: item.normalizedName,
								outcome: item.outcome,
								code: publicCode(item.error.code),
							}
							: { normalizedName: item.normalizedName, outcome: item.outcome },
					);
					return result(summarizeImportReport(detailItems), {
						kind: "ingest" as const,
						items: detailItems,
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
					return result("Active documents listed.", {
						kind: "documents" as const,
						documents: documents.map(({ documentId, displayName, normalizedName, mediaType, chunkCount }) => ({ documentId, displayName, normalizedName, mediaType, chunkCount })),
					});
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
					const document = await container.registry.inspect(params.documentId);
					const stoppedAfterCall = cancelled(signal);
					if (stoppedAfterCall !== undefined) return stoppedAfterCall;
					if (document === undefined) return error("ARCHIVIST_DOCUMENT_UNKNOWN");
					const { documentId, displayName, normalizedName, mediaType, chunkCount, state } = document;
					return result("Document inspected.", { kind: "document" as const, document: { documentId, displayName, normalizedName, mediaType, chunkCount, state } });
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
					const stoppedAfterCall = cancelled(signal);
					if (stoppedAfterCall !== undefined) {
						finishCancelledSearch(container, searched.queryRunId);
						return stoppedAfterCall;
					}
					if (searched.kind === "retrieval_error") {
						const code = publicCode(searched.error.code);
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
					const evidence = searched.results.slice(0, 8).map(({ evidenceId, displayName, heading, text }) => ({ evidenceId, displayName, heading, text }));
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
				if (!Value.Check(EvidenceReadRequestSchema, params)) return error("ARCHIVIST_TOOL_INPUT_INVALID");
				try {
					const issued = await container.evidence.read(params.queryRunId, params.evidenceId);
					const stoppedAfterCall = cancelled(signal);
					if (stoppedAfterCall !== undefined) return stoppedAfterCall;
					const evidence = { evidenceId: issued.evidenceId, displayName: issued.displayName, heading: issued.headingPath.join(" > "), text: issued.text };
					return result(renderEvidence(evidence), { kind: "evidence" as const, evidence });
				} catch (cause) {
					return cancelled(signal) ?? error(stableCode(cause));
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
					const health = await container.check();
					const stoppedAfterCall = cancelled(signal);
					if (stoppedAfterCall !== undefined) return stoppedAfterCall;
					return result("Corpus status retrieved.", { kind: "status" as const, embeddingProvider: health.embeddingProvider, embeddingModel: health.embeddingModel, registry: health.registry, index: health.index, credential: health.credential });
				} catch (cause) {
					return cancelled(signal) ?? error(stableCode(cause));
				}
			},
		}),
		defineTool<typeof SubmitAnswerSchema, ToolDetails>({
			name: "submit_grounded_answer",
			label: "Submit grounded answer",
			description: "Submit a citation-grounded answer for final validation and publication.",
			parameters: SubmitAnswerSchema,
			async execute(_toolCallId, params, signal) {
				const stopped = cancelled(signal);
				if (stopped !== undefined) return stopped;
				if (!Value.Check(SubmitAnswerSchema, params)) return error("ARCHIVIST_TOOL_INPUT_INVALID");
				try {
					const published = await container.answers.submit(params);
					const stoppedAfterCall = cancelled(signal);
					if (stoppedAfterCall !== undefined) return stoppedAfterCall;
					return result(published.rendered, { kind: "validated_final" as const, queryRunId: params.queryRunId }, true);
				} catch (cause) {
					const stoppedAfterCall = cancelled(signal);
					if (stoppedAfterCall !== undefined) return stoppedAfterCall;
					const code = validationCode(cause);
					if (code !== undefined) {
						return result("The submitted answer needs correction.", {
							kind: "invalid_final" as const,
							code,
						});
					}
					const failureCode = stableCode(cause);
					return failureCode === "ARCHIVIST_QUERY_DEADLINE_EXCEEDED"
						? error(failureCode)
						: error("ARCHIVIST_TOOL_FAILED");
				}
			},
		}),
	];
}

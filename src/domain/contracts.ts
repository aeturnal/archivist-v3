import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

export type Brand<T, Name extends string> = T & { readonly __brand?: Name };
export type DocumentId = Brand<string, "DocumentId">;
export type VersionId = Brand<string, "VersionId">;
export type ChunkId = Brand<string, "ChunkId">;
export type EvidenceId = Brand<string, "EvidenceId">;
export type QueryRunId = Brand<string, "QueryRunId">;
export type ClaimId = Brand<string, "ClaimId">;

export const QUERY_LIMITS = {
	searchCount: 1,
	candidates: 12,
	evidenceReads: 8,
	claims: 24,
	citationsPerClaim: 4,
	corrections: 1,
	deadlineMs: 120_000,
} as const;
export type EvidenceStrength = "strong" | "partial" | "weak" | "absent";
export type RoleName =
	| "query_distillation"
	| "query_expansion"
	| "answer_synthesis"
	| "citation_repair"
	| "weak_evidence_synthesis"
	| "claim_extraction"
	| "grounding_judge"
	| "answer_regeneration"
	| "document_card_generation"
	| "document_card_repair"
	| "suggested_prompts"
	| "trace_explanation";
export type DocumentVersionState =
	| "pending"
	| "copied"
	| "chunking"
	| "embedding"
	| "indexed"
	| "ready"
	| "failed";
export interface NewDocumentVersion {
	documentId: DocumentId;
	versionId: VersionId;
	normalizedName: string;
	displayName: string;
	contentHash: string;
	mediaType: "text/markdown" | "text/plain";
	expectedChunkCount: number;
	indexFingerprint: string;
}
export interface VersionPatch {
	actualChunkCount?: number;
	stableErrorCode?: string;
}
export interface PendingDocumentVersion extends NewDocumentVersion {
	state: DocumentVersionState;
}
export interface ReadyDocumentVersion extends PendingDocumentVersion {
	state: "ready";
	actualChunkCount: number;
}
export interface DocumentInspection extends DocumentSummary {
	state: DocumentVersionState;
}
export interface RecoveryReport {
	resumed: readonly VersionId[];
	failed: readonly VersionId[];
	cleanupRequired: readonly VersionId[];
}
export interface IndexedChunk {
	rowId: string;
	documentId: DocumentId;
	versionId: VersionId;
	chunkId: ChunkId;
	text: string;
	vector: Float32Array;
	headingPath: readonly string[];
	characterStart: number;
	characterEnd: number;
	lineStart: number;
	lineEnd: number;
	contentHash: string;
	chunkingVersion: "heading-v1";
	indexFingerprint: string;
}
export interface VectorHit extends Omit<IndexedChunk, "vector"> {
	score: number;
}
export interface RetrievalCandidate {
	hit: VectorHit;
	attributableScore: number;
}
export interface QueryRunBudget {
	searchCount: number;
	evidenceReadCount: number;
	exposedCharacters: number;
	deadlineMs: number;
}
export interface RoleRunOptions {
	timeoutMs?: number;
	maxRetries?: number;
}
export interface RoleResult<Output> {
	ok: boolean;
	output?: Output;
	error?: StableError;
}
export interface CompletedTrace {
	queryRunId: QueryRunId;
	status: AnswerStatus;
	events: readonly TraceEvent[];
}
export interface TraceSummary {
	queryRunId: QueryRunId;
	status: AnswerStatus;
	eventCount: number;
}

export interface EmbeddingProvider {
	readonly provider: "openai" | "fake";
	readonly model: string;
	readonly dimensions: 1536;
	embed(texts: readonly string[]): Promise<Float32Array[]>;
}
export interface CorpusRegistry {
	createPending(input: NewDocumentVersion): Promise<PendingDocumentVersion>;
	setExpectedChunkCount(versionId: VersionId, count: number): Promise<void>;
	discardFailedNeverActiveVersion(versionId: VersionId): Promise<void>;
	markState(
		versionId: VersionId,
		state: DocumentVersionState,
		patch?: VersionPatch,
	): Promise<void>;
	activateReady(versionId: VersionId): Promise<ReadyDocumentVersion>;
	getActive(documentId: DocumentId): Promise<ReadyDocumentVersion | undefined>;
	listActive(): Promise<readonly DocumentSummary[]>;
	listActiveVersionIds(): Promise<readonly VersionId[]>;
	findByNormalizedName(
		normalizedName: string,
	): Promise<DocumentSummary | undefined>;
	inspect(documentId: DocumentId): Promise<DocumentInspection | undefined>;
	recover(): Promise<RecoveryReport>;
}
export interface VectorIndex {
	assertFingerprint(fingerprint: IndexFingerprint): Promise<void>;
	index(chunks: readonly IndexedChunk[]): Promise<void>;
	verify(
		versionId: VersionId,
		expectedChunkIds: readonly ChunkId[],
		fingerprint: IndexFingerprint,
	): Promise<void>;
	search(vector: Float32Array, limit: number): Promise<readonly VectorHit[]>;
	deleteVersion(versionId: VersionId): Promise<void>;
}
export interface QueryQualityPolicy {
	begin(question: string, nowMs: number): QueryRunBudget;
	permitSearch(budget: QueryRunBudget, nowMs: number): QueryRunBudget;
	permitEvidenceRead(
		budget: QueryRunBudget,
		characterCount: number,
		nowMs: number,
	): QueryRunBudget;
	classify(hits: readonly VectorHit[]): EvidenceStrength;
	mergeCandidates(
		candidates: readonly RetrievalCandidate[],
	): readonly RetrievalCandidate[];
	selectEvidence(
		candidates: readonly RetrievalCandidate[],
	): readonly RetrievalCandidate[];
}
export interface RoleRunner {
	run<Input, Output>(
		role: RoleName,
		input: Input,
		options?: RoleRunOptions,
	): Promise<RoleResult<Output>>;
}
export interface TraceHistory {
	append(trace: CompletedTrace): Promise<void>;
	get(queryRunId: QueryRunId): Promise<CompletedTrace | undefined>;
	list(limit: number): Promise<readonly TraceSummary[]>;
}

export type Result<Value, Error> =
	| { ok: true; value: Value }
	| { ok: false; error: Error };

const DocumentIdSchema = Type.Unsafe<DocumentId>(Type.String({ minLength: 1 }));
const VersionIdSchema = Type.Unsafe<VersionId>(Type.String({ minLength: 1 }));
const EvidenceIdSchema = Type.Unsafe<EvidenceId>(Type.String({ minLength: 1 }));
const QueryRunIdSchema = Type.Unsafe<QueryRunId>(Type.String({ minLength: 1 }));

export const AnswerStatusSchema = Type.Union([
	Type.Literal("grounded"),
	Type.Literal("partial"),
	Type.Literal("weak_evidence"),
	Type.Literal("no_evidence"),
	Type.Literal("retrieval_error"),
]);
export type AnswerStatus = Static<typeof AnswerStatusSchema>;

export const QueryTraceStatusSchema = Type.Union([
	Type.Literal("retrieval_complete"),
	Type.Literal("retrieval_error"),
	Type.Literal("retrieval_cancelled"),
]);
export type QueryTraceStatus = Static<typeof QueryTraceStatusSchema>;

export const ProcessTraceStatusSchema = Type.Union([
	AnswerStatusSchema,
	QueryTraceStatusSchema,
]);
export type ProcessTraceStatus = Static<typeof ProcessTraceStatusSchema>;

export const CitationSchema = Type.Object(
	{
		evidenceId: EvidenceIdSchema,
		quote: Type.String({ minLength: 1 }),
		occurrence: Type.Optional(Type.Integer({ minimum: 1 })),
	},
	{ additionalProperties: false },
);
export type Citation = Static<typeof CitationSchema>;

export const AnswerClaimSchema = Type.Object(
	{
		text: Type.String({ minLength: 1 }),
		citations: Type.Immutable(
			Type.Array(CitationSchema, {
				maxItems: QUERY_LIMITS.citationsPerClaim,
			}),
		),
	},
	{ additionalProperties: false },
);
export type AnswerClaim = Static<typeof AnswerClaimSchema>;

export const AnswerSectionSchema = Type.Object(
	{
		heading: Type.String({ minLength: 1 }),
		claims: Type.Immutable(
			Type.Array(AnswerClaimSchema, { maxItems: QUERY_LIMITS.claims }),
		),
	},
	{ additionalProperties: false },
);
export type AnswerSection = Static<typeof AnswerSectionSchema>;

export const AnswerSchema = Type.Object(
	{
		status: AnswerStatusSchema,
		sections: Type.Immutable(Type.Array(AnswerSectionSchema)),
		limitations: Type.Immutable(Type.Array(Type.String({ minLength: 1 }))),
	},
	{ additionalProperties: false },
);
export type GroundedAnswer = Static<typeof AnswerSchema>;

export const SearchRequestSchema = Type.Object(
	{ question: Type.String({ minLength: 1 }) },
	{ additionalProperties: false },
);
export type SearchRequest = Static<typeof SearchRequestSchema>;

export const EvidenceReadRequestSchema = Type.Object(
	{
		queryRunId: QueryRunIdSchema,
		evidenceId: EvidenceIdSchema,
	},
	{ additionalProperties: false },
);
export type EvidenceReadRequest = Static<typeof EvidenceReadRequestSchema>;

export const ImportRequestSchema = Type.Object(
	{
		paths: Type.Array(Type.String({ minLength: 1 }), {
			minItems: 1,
			maxItems: 50,
		}),
		confirmReplacement: Type.Boolean(),
		confirmBatch: Type.Optional(Type.Boolean()),
	},
	{ additionalProperties: false },
);
export type ImportRequest = Static<typeof ImportRequestSchema>;

export const DocumentSummarySchema = Type.Object(
	{
		documentId: DocumentIdSchema,
		displayName: Type.String({ minLength: 1 }),
		normalizedName: Type.String({ minLength: 1 }),
		activeVersionId: VersionIdSchema,
		mediaType: Type.Union([
			Type.Literal("text/markdown"),
			Type.Literal("text/plain"),
		]),
		chunkCount: Type.Integer({ minimum: 0 }),
	},
	{ additionalProperties: false },
);
export type DocumentSummary = Static<typeof DocumentSummarySchema>;

const TraceDetailValueSchema = Type.Union([
	Type.Number(),
	Type.String(),
	Type.Boolean(),
]);
export const TraceEventSchema = Type.Object(
	{
		type: Type.String({ minLength: 1 }),
		elapsedMs: Type.Number({ minimum: 0 }),
		code: Type.Optional(Type.String({ minLength: 1 })),
		details: Type.Record(Type.String(), TraceDetailValueSchema),
	},
	{ additionalProperties: false },
);
export type TraceEvent = Static<typeof TraceEventSchema>;

export const IndexFingerprintSchema = Type.Object(
	{
		value: Type.String({ minLength: 1 }),
		provider: Type.Literal("openai"),
		model: Type.Literal("text-embedding-3-small"),
		dimensions: Type.Literal(1536),
		normalization: Type.Literal("l2-v1"),
		metric: Type.Literal("cosine"),
		embeddingImplementation: Type.Literal("openai-v1"),
		chunkingVersion: Type.Literal("heading-v1"),
		targetChunkCharacters: Type.Literal(1800),
		overlapCharacters: Type.Literal(0),
		schemaVersion: Type.Literal(1),
	},
	{ additionalProperties: false },
);
export type IndexFingerprint = Static<typeof IndexFingerprintSchema>;

export const StableErrorSchema = Type.Object(
	{
		code: Type.String({ minLength: 1 }),
		message: Type.String({ minLength: 1 }),
	},
	{ additionalProperties: false },
);
export type StableError = Static<typeof StableErrorSchema>;

export function validateGroundedAnswer(
	input: unknown,
): Result<GroundedAnswer, StableError> {
	if (!Value.Check(AnswerSchema, input)) {
		return {
			ok: false,
			error: {
				code: "ARCHIVIST_ANSWER_INVALID",
				message: "The submitted answer does not match the required shape.",
			},
		};
	}

	const claimFreeStatus =
		input.status === "no_evidence" || input.status === "retrieval_error";
	if (claimFreeStatus && input.sections.length > 0) {
		return {
			ok: false,
			error: {
				code: "ARCHIVIST_ANSWER_CLAIMS_FORBIDDEN",
				message: `Answers with status ${input.status} cannot contain claims.`,
			},
		};
	}

	const claims = input.sections.flatMap((section) => section.claims);
	if (claims.length > QUERY_LIMITS.claims) {
		return {
			ok: false,
			error: {
				code: "ARCHIVIST_ANSWER_CLAIM_LIMIT",
				message: `An answer cannot contain more than ${QUERY_LIMITS.claims} total claims.`,
			},
		};
	}

	const requiresEvidence = !claimFreeStatus;
	if (
		(requiresEvidence &&
			(input.sections.length === 0 ||
				input.sections.some((section) => section.claims.length === 0))) ||
		claims.some((claim) => claim.citations.length === 0)
	) {
		return {
			ok: false,
			error: {
				code: "ARCHIVIST_ANSWER_CITATION_REQUIRED",
				message: "Every factual claim must include a citation.",
			},
		};
	}

	return { ok: true, value: Value.Clone(input) };
}

import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

export type Brand<T, Name extends string> = T & { readonly __brand?: Name };
export type DocumentId = Brand<string, "DocumentId">;
export type VersionId = Brand<string, "VersionId">;
export type ChunkId = Brand<string, "ChunkId">;
export type EvidenceId = Brand<string, "EvidenceId">;
export type QueryRunId = Brand<string, "QueryRunId">;
export type ClaimId = Brand<string, "ClaimId">;
export type DocumentMnemonic = Brand<string, "DocumentMnemonic">;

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
export type ImportBatchLabel =
	| { readonly kind: "supplied"; readonly label: string }
	| { readonly kind: "generated"; readonly batchId: string; readonly base: string; readonly allocatedLabel?: string };

export interface NewDocumentVersion {
	batch: ImportBatchLabel;
	documentId: DocumentId;
	versionId: VersionId;
	mnemonic: DocumentMnemonic;
	normalizedName: string;
	displayName: string;
	contentHash: string;
	mediaType: "text/markdown" | "text/plain";
	expectedChunkCount: number;
	indexFingerprint: string;
	expectedActiveVersionId?: VersionId;
}
export interface VersionPatch {
	actualChunkCount?: number;
	stableErrorCode?: string;
}
export interface PendingDocumentVersion extends Omit<NewDocumentVersion, "batch"> {
	state: DocumentVersionState;
	batchLabel: string;
}
export interface ReadyDocumentVersion extends PendingDocumentVersion {
	state: "ready";
	actualChunkCount: number;
}
export interface DocumentInspection extends DocumentSummary {
	state: DocumentVersionState;
}
export interface ExpectedChunkIdentity {
	readonly chunkId: ChunkId;
	readonly rowId: string;
	readonly payloadDigest: string;
}
export type CleanupKind =
	| "superseded_version"
	| "removed_document"
	| "failed_version"
	| "staged_source";
export type CleanupStep = "pending" | "vectors_deleted" | "source_deleted";
export const MANAGED_SOURCE_DESTINATION_OCCUPIED = "ARCHIVIST_MANAGED_SOURCE_DESTINATION_OCCUPIED";
export interface CleanupRecord {
	readonly cleanupId: string;
	readonly kind: CleanupKind;
	readonly documentId: DocumentId;
	readonly versionId: VersionId;
	readonly step: CleanupStep;
	readonly preserveFinal?: true;
}
export interface IncompleteVersion {
	readonly documentId: DocumentId;
	readonly versionId: VersionId;
	readonly mnemonic: DocumentMnemonic;
	readonly state: Exclude<DocumentVersionState, "ready" | "failed">;
	readonly contentHash: string;
	readonly mediaType: "text/markdown" | "text/plain";
	readonly fingerprint?: IndexFingerprint;
	readonly expected?: readonly ExpectedChunkIdentity[];
	readonly actualChunkCount?: number;
	readonly verificationCompleted: boolean;
}
export interface VersionVerification {
	readonly versionId: VersionId;
	readonly expectedChunkCount: number;
	readonly actualChunkCount: number;
}
export interface ActivationResult {
	readonly ready: ReadyDocumentVersion;
	readonly cleanupId?: string;
}
export interface RegistryCounts {
	readonly incompleteVersionCount: number;
	readonly pendingCleanupCount: number;
}
export type RebuildOperation = {
	readonly operationId: string;
	readonly state: "running" | "failed";
	readonly targetFingerprint: IndexFingerprintV2;
	readonly stableErrorCode?: string;
};
export interface RebuildPreview {
	readonly documentCount: number;
	readonly legacyIncompleteCount: number;
}
export interface RebuildStart extends RebuildOperation {
	readonly cleanupIds: readonly string[];
	readonly legacyIncompleteCount: number;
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
	chunkingVersion: ChunkingVersion;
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
	readFingerprint(): Promise<IndexFingerprint>;
	recordExpectedChunks(
		versionId: VersionId,
		expected: readonly ExpectedChunkIdentity[],
	): Promise<void>;
	recordVerification(versionId: VersionId, actualChunkCount: number): Promise<void>;
	activateReady(versionId: VersionId): Promise<ActivationResult>;
	listIncomplete(limit: number): Promise<readonly IncompleteVersion[]>;
	failAndScheduleCleanup(versionId: VersionId, error: StableError): Promise<string>;
	scheduleStagedSourceCleanup(
		documentId: DocumentId,
		versionId: VersionId,
	): Promise<string>;
	listPendingCleanup(limit: number): Promise<readonly CleanupRecord[]>;
	advanceCleanup(cleanupId: string, from: CleanupStep, to: CleanupStep): Promise<void>;
	finishCleanup(cleanupId: string): Promise<void>;
	getCleanup(cleanupId: string): Promise<CleanupRecord | undefined>;
	getActiveByVersionIds(versionIds: readonly VersionId[]): Promise<readonly DocumentSummary[]>;
	expectedChunks(versionId: VersionId): Promise<readonly ExpectedChunkIdentity[]>;
	counts(): Promise<RegistryCounts>;
	deactivateDocuments(documentIds: readonly DocumentId[]): Promise<{
		readonly displayNames: readonly string[];
		readonly cleanupIds: readonly string[];
	}>;
	listManagedActiveVersions(): Promise<readonly ReadyDocumentVersion[]>;
	rebuildPreview(): Promise<RebuildPreview>;
	beginRebuild(target: IndexFingerprintV2): Promise<RebuildStart>;
	readRebuildOperation(): Promise<RebuildOperation | undefined>;
	markInterruptedRebuildFailed(): Promise<boolean>;
	failRebuild(operationId: string, error: StableError): Promise<void>;
	completeRebuild(
		operationId: string,
		input: readonly {
			readonly versionId: VersionId;
			readonly expected: readonly ExpectedChunkIdentity[];
			readonly actualChunkCount: number;
		}[],
		fingerprint: IndexFingerprintV2,
	): Promise<void>;
	finishRebuild(operationId: string, fingerprint: IndexFingerprintV2): Promise<void>;
	getActive(documentId: DocumentId): Promise<ReadyDocumentVersion | undefined>;
	countActiveDocuments(): Promise<number>;
	listActive(): Promise<readonly DocumentSummary[]>;
	listActiveVersionIds(): Promise<readonly VersionId[]>;
	findActiveByContentHash(contentHash: string): Promise<ReadyDocumentVersion | undefined>;
	findActiveByMnemonic(mnemonic: DocumentMnemonic): Promise<ReadyDocumentVersion | undefined>;
	inspect(documentId: DocumentId): Promise<DocumentInspection | undefined>;
}
export interface VectorIndex {
	readFingerprint(): Promise<IndexFingerprint>;
	assertFingerprint(fingerprint: IndexFingerprint): Promise<void>;
	index(chunks: readonly IndexedChunk[]): Promise<void>;
	verify(
		versionId: VersionId,
		expected: readonly (ExpectedChunkIdentity | ChunkId)[],
		fingerprint: IndexFingerprint,
	): Promise<VersionVerification>;
	search(vector: Float32Array, limit: number): Promise<readonly VectorHit[]>;
	deleteVersion(versionId: VersionId): Promise<void>;
	resetForConfirmedRebuild(fingerprint: IndexFingerprintV2): Promise<void>;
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
const DocumentMnemonicSchema = Type.Unsafe<DocumentMnemonic>(
	Type.String({ pattern: "^[a-z]+-[a-z]+-[a-z]+-[0-9]{4}(?![\\s\\S])" }),
);
const EvidenceIdSchema = Type.Unsafe<EvidenceId>(Type.String({ minLength: 1 }));
const QueryRunIdSchema = Type.Unsafe<QueryRunId>(Type.String({ minLength: 1 }));

export const PayloadDigestSchema = Type.String({
	pattern: "^[0-9a-f]{64}$",
});
export const ExpectedChunkIdentitySchema = Type.Object(
	{
		chunkId: Type.Unsafe<ChunkId>(Type.String({ minLength: 1 })),
		rowId: Type.String({ minLength: 1 }),
		payloadDigest: PayloadDigestSchema,
	},
	{ additionalProperties: false },
);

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
			maxItems: 250,
		}),
		confirmBatch: Type.Optional(Type.Boolean()),
		replacement: Type.Optional(Type.Object({
			mnemonic: Type.Unsafe<DocumentMnemonic>(Type.String({ minLength: 1 })),
			previewRef: Type.Optional(Type.String({ format: "uuid" })),
		}, { additionalProperties: false })),
		batchLabel: Type.Optional(Type.String({ minLength: 1, pattern: "^[^\\uD800-\\uDFFF]*(?![\\s\\S])" })),
	},
	{ additionalProperties: false },
);
export type ImportRequest = Static<typeof ImportRequestSchema>;

export const DocumentSummarySchema = Type.Object(
	{
		documentId: DocumentIdSchema,
		mnemonic: DocumentMnemonicSchema,
		displayName: Type.String({ minLength: 1 }),
		normalizedName: Type.String({ minLength: 1 }),
		activeVersionId: VersionIdSchema,
		batchLabel: Type.String({ minLength: 1 }),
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

export const IndexFingerprintV1Schema = Type.Object(
	{
		value: Type.Literal("ce83bf9c99fdd02ebceb9cbee3f873c8599d480e92fed0849f066323375cbdff"),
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
export type IndexFingerprintV1 = Static<typeof IndexFingerprintV1Schema>;

export const IndexFingerprintV2Schema = Type.Object(
	{
		value: Type.Literal("606340c860d9b2f73a274d06eeeb911506bd2f60c448ff0eddaadfd9aed1c935"),
		provider: Type.Literal("openai"),
		model: Type.Literal("text-embedding-3-small"),
		dimensions: Type.Literal(1536),
		normalization: Type.Literal("l2-v1"),
		metric: Type.Literal("cosine"),
		embeddingImplementation: Type.Literal("openai-v1"),
		chunkingVersion: Type.Literal("docling-hybrid-v1"),
		workerProtocolVersion: Type.Literal("archivist-docling-v1"),
		conversionVersion: Type.Literal("docling-markdown-v1"),
		doclingVersion: Type.Literal("2.118.1"),
		doclingCoreVersion: Type.Literal("2.91.0"),
		tiktokenVersion: Type.Literal("0.12.0"),
		semchunkVersion: Type.Literal("3.2.5"),
		tokenizerEncoding: Type.Literal("cl100k_base"),
		maxChunkTokens: Type.Literal(1024),
		mergePeers: Type.Literal(true),
		repeatTableHeader: Type.Literal(true),
		omitHeaderOnOverflow: Type.Literal(false),
		alwaysEmitHeadings: Type.Literal(false),
		overlapTokens: Type.Literal(0),
		contextualizationVersion: Type.Literal("docling-stock-contextualize-v1"),
		canonicalStreamSeparator: Type.Literal("\n\n"),
		schemaVersion: Type.Literal(2),
	},
	{ additionalProperties: false },
);
export type IndexFingerprintV2 = Static<typeof IndexFingerprintV2Schema>;

export const IndexFingerprintSchema = Type.Union([
	IndexFingerprintV1Schema,
	IndexFingerprintV2Schema,
]);
export type IndexFingerprint = Static<typeof IndexFingerprintSchema>;
export type ChunkingVersion = IndexFingerprint["chunkingVersion"];

export const StableErrorSchema = Type.Object(
	{
		code: Type.String({ minLength: 1 }),
		message: Type.String({ minLength: 1 }),
	},
	{ additionalProperties: false },
);
export type StableError = Static<typeof StableErrorSchema>;

export type FingerprintAgreement =
	| { readonly kind: "current"; readonly fingerprint: IndexFingerprintV2 }
	| { readonly kind: "legacy"; readonly fingerprint: IndexFingerprintV1 }
	| { readonly kind: "integrity_error"; readonly error: StableError };

export type CorpusHealth = "ready" | "blocked" | "recovering";

export const CorpusStatusCodeSchema = Type.Union([
	Type.Literal("ARCHIVIST_REBUILD_REQUIRED"),
	Type.Literal("ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN"),
	Type.Literal("ARCHIVIST_REBUILD_IN_PROGRESS"),
	Type.Literal("ARCHIVIST_REBUILD_INTERRUPTED"),
	Type.Literal("ARCHIVIST_REBUILD_FAILED"),
	Type.Literal("ARCHIVIST_RECOVERY_PENDING"),
	Type.Literal("ARCHIVIST_CLEANUP_PENDING"),
]);
export type CorpusStatusCode = Static<typeof CorpusStatusCodeSchema>;

export const CorpusStatusSchema = Type.Object(
	{
		health: Type.Union([
			Type.Literal("ready"),
			Type.Literal("blocked"),
			Type.Literal("recovering"),
		]),
		incompleteVersionCount: Type.Integer({ minimum: 0 }),
		pendingCleanupCount: Type.Integer({ minimum: 0 }),
		codes: Type.Immutable(Type.Array(CorpusStatusCodeSchema, { uniqueItems: true })),
	},
	{ additionalProperties: false },
);
export type CorpusStatus = Static<typeof CorpusStatusSchema>;

export const RemovalRequestSchema = Type.Object(
	{
		mnemonics: Type.Immutable(
			Type.Array(Type.String({ minLength: 1 }), {
				minItems: 1,
				maxItems: 50,
				uniqueItems: true,
			}),
		),
		confirmed: Type.Boolean(),
	},
	{ additionalProperties: false },
);
export type RemovalRequest = Static<typeof RemovalRequestSchema>;

export const RebuildRequestSchema = Type.Object(
	{ confirmed: Type.Boolean() },
	{ additionalProperties: false },
);
export type RebuildRequest = Static<typeof RebuildRequestSchema>;

export const RemovalReportSchema = Type.Object(
	{
		outcome: Type.Union([
			Type.Literal("confirmation_required"),
			Type.Literal("removed"),
			Type.Literal("failed"),
		]),
		documentCount: Type.Integer({ minimum: 0 }),
		mnemonics: Type.Immutable(Type.Array(DocumentMnemonicSchema)),
		displayNames: Type.Immutable(Type.Array(Type.String({ minLength: 1 }))),
		errors: Type.Immutable(Type.Array(StableErrorSchema)),
	},
	{ additionalProperties: false },
);
export type RemovalReport = Static<typeof RemovalReportSchema>;

export const RebuildReportSchema = Type.Object(
	{
		outcome: Type.Union([
			Type.Literal("confirmation_required"),
			Type.Literal("rebuilt"),
			Type.Literal("failed"),
		]),
		documentCount: Type.Integer({ minimum: 0 }),
		errors: Type.Immutable(Type.Array(StableErrorSchema)),
		legacyIncompleteCount: Type.Integer({ minimum: 0 }),
		legacyIncompleteWarning: Type.Optional(Type.Literal(true)),
	},
	{ additionalProperties: false },
);
export type RebuildReport = Static<typeof RebuildReportSchema>;

export interface CorpusHealthServiceLike {
	status(): Promise<CorpusStatus>;
	assertReadyForRebuildCompletion(operationId: string): Promise<void>;
	assertImportable(): Promise<void>;
	preflightSearch(): Promise<CorpusStatus>;
}

export interface CorpusAdminServiceLike {
	status(): Promise<CorpusStatus>;
	remove(request: RemovalRequest): Promise<RemovalReport>;
	rebuild(request: RebuildRequest): Promise<RebuildReport>;
}

const mnemonicCitationLabel = /\[[a-z]+-[a-z]+-[a-z]+-[0-9]{4}\]/;
const reservedIdentity = /(?:ev|run|doc|ver)_[a-zA-Z0-9][a-zA-Z0-9_-]*/;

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

	if (
		input.sections.some((section) =>
			section.claims.some(
				(claim) =>
					mnemonicCitationLabel.test(claim.text) || reservedIdentity.test(claim.text),
			),
		)
	) {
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

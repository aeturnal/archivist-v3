import type { TSchema } from "typebox";
import { Value } from "typebox/value";
import { describe, expect, it } from "vitest";
import {
	SUBMISSION_FAILURE_STAGES,
} from "../../src/domain/submission-failure-stage.js";
import {
	AnswerClaimSchema,
	AnswerSchema,
	AnswerSectionSchema,
	CitationSchema,
	CorpusStatusSchema,
	DocumentSummarySchema,
	ExpectedChunkIdentitySchema,
	EvidenceReadRequestSchema,
	ImportRequestSchema,
	IndexFingerprintSchema,
	RemovalReportSchema,
	RemovalRequestSchema,
	SearchRequestSchema,
	StableErrorSchema,
	TraceEventSchema,
	validateGroundedAnswer,
} from "../../src/domain/contracts.js";

const citation = { evidenceId: "evidence-1", quote: "Fact" } as const;
const claim = { text: "Fact", citations: [citation] } as const;
const section = { heading: "Result", claims: [claim] } as const;
const groundedAnswer = {
	status: "grounded",
	limitations: [],
	sections: [section],
} as const;
const documentSummary = {
	documentId: "document-1",
	mnemonic: "senso-udell-coarb-3389",
	displayName: "Document",
	normalizedName: "document.md",
	activeVersionId: "version-1",
	batchLabel: "Batch\0😀",
	mediaType: "text/markdown",
	chunkCount: 1,
} as const;
const fingerprint = {
	value: "ce83bf9c99fdd02ebceb9cbee3f873c8599d480e92fed0849f066323375cbdff",
	provider: "openai",
	model: "text-embedding-3-small",
	dimensions: 1536,
	normalization: "l2-v1",
	metric: "cosine",
	embeddingImplementation: "openai-v1",
	chunkingVersion: "heading-v1",
	targetChunkCharacters: 1800,
	overlapCharacters: 0,
	schemaVersion: 1,
} as const;
const layer2Fingerprint = {
	value: "606340c860d9b2f73a274d06eeeb911506bd2f60c448ff0eddaadfd9aed1c935",
	provider: "openai",
	model: "text-embedding-3-small",
	dimensions: 1536,
	normalization: "l2-v1",
	metric: "cosine",
	embeddingImplementation: "openai-v1",
	chunkingVersion: "docling-hybrid-v1",
	workerProtocolVersion: "archivist-docling-v1",
	conversionVersion: "docling-markdown-v1",
	doclingVersion: "2.118.1",
	doclingCoreVersion: "2.91.0",
	tiktokenVersion: "0.12.0",
	semchunkVersion: "3.2.5",
	tokenizerEncoding: "cl100k_base",
	maxChunkTokens: 1024,
	mergePeers: true,
	repeatTableHeader: true,
	omitHeaderOnOverflow: false,
	alwaysEmitHeadings: false,
	overlapTokens: 0,
	contextualizationVersion: "docling-stock-contextualize-v1",
	canonicalStreamSeparator: "\n\n",
	schemaVersion: 2,
} as const;

const validSchemas: readonly [string, TSchema, unknown][] = [
	["citation", CitationSchema, citation],
	["answer claim", AnswerClaimSchema, claim],
	["answer section", AnswerSectionSchema, section],
	["grounded answer", AnswerSchema, groundedAnswer],
	["search request", SearchRequestSchema, { question: "What happened?" }],
	[
		"evidence-read request",
		EvidenceReadRequestSchema,
		{ queryRunId: "query-1", evidenceId: "evidence-1" },
	],
	[
		"import request",
		ImportRequestSchema,
		{ paths: ["/tmp/document.md"] },
	],
	["document summary", DocumentSummarySchema, documentSummary],
	[
		"removal request",
		RemovalRequestSchema,
		{ mnemonics: ["senso-udell-coarb-3389"], confirmed: false },
	],
	[
		"removal report",
		RemovalReportSchema,
		{
			outcome: "confirmation_required",
			documentCount: 1,
			mnemonics: ["senso-udell-coarb-3389"],
			displayNames: ["Document"],
			errors: [],
		},
	],
	[
		"expected chunk identity",
		ExpectedChunkIdentitySchema,
		{
			chunkId: "chunk-1",
			rowId: "row-1",
			payloadDigest:
				"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
		},
	],
	[
		"trace event",
		TraceEventSchema,
		{ type: "search", elapsedMs: 4, details: { hitCount: 1 } },
	],
	["index fingerprint", IndexFingerprintSchema, fingerprint],
	[
		"stable error",
		StableErrorSchema,
		{ code: "ARCHIVIST_TEST", message: "Test failure" },
	],
];

it("allows only the submission failure stages supported by validation paths", () => {
	expect(SUBMISSION_FAILURE_STAGES).toEqual([
		"input_validation",
		"answer_validation",
		"citation_reference",
		"citation_quote_mismatch",
		"unexpected_internal",
	]);
});

it.each(validSchemas)("accepts a valid %s", (_name, schema, input) => {
	expect(Value.Check(schema, input)).toBe(true);
});

it("returns a detached validated answer", () => {
	const result = validateGroundedAnswer(groundedAnswer);

	expect(result).toEqual({ ok: true, value: groundedAnswer });
	if (result.ok) expect(result.value).not.toBe(groundedAnswer);
});

it.each([
	{
		name: "an empty heading",
		input: { ...groundedAnswer, sections: [{ ...section, heading: "" }] },
	},
	{
		name: "an unknown nested field",
		input: {
			...groundedAnswer,
			sections: [{ ...section, claims: [{ ...claim, unknown: true }] }],
		},
	},
])("returns the stable invalid-shape code for $name", ({ input }) => {
	expect(validateGroundedAnswer(input)).toMatchObject({
		ok: false,
		error: { code: "ARCHIVIST_ANSWER_INVALID" },
	});
});

describe("answer claim semantics", () => {
	function answerWithClaimCounts(...counts: readonly number[]) {
		return {
			...groundedAnswer,
			sections: counts.map((count, sectionIndex) => ({
				heading: `Section ${sectionIndex + 1}`,
				claims: Array.from({ length: count }, (_, claimIndex) => ({
					text: `Fact ${sectionIndex + 1}.${claimIndex + 1}`,
					citations: [citation],
				})),
			})),
		};
	}

	it("rejects 25 total claims split across sections", () => {
		const answer = answerWithClaimCounts(12, 13);

		expect(Value.Check(AnswerSchema, answer)).toBe(true);
		expect(validateGroundedAnswer(answer)).toMatchObject({
			ok: false,
			error: { code: "ARCHIVIST_ANSWER_CLAIM_LIMIT" },
		});
	});

	it("accepts 24 total claims split across sections", () => {
		const answer = answerWithClaimCounts(12, 12);

		expect(validateGroundedAnswer(answer)).toMatchObject({ ok: true });
	});

	it.each([
		"Fact [senso-udell-coarb-3389]",
		"Fact\n[senso-udell-coarb-3389]\nMore fact",
	])("rejects a model-controlled mnemonic-looking citation label", (text) => {
		const answer = {
			...groundedAnswer,
			sections: [{ ...section, claims: [{ ...claim, text }] }],
		};

		expect(Value.Check(AnswerSchema, answer)).toBe(true);
		expect(validateGroundedAnswer(answer)).toMatchObject({
			ok: false,
			error: { code: "ARCHIVIST_ANSWER_INVALID" },
		});
	});

	it.each([
		"ev_6c094ae5-359a-4eb5-a5e9-a17351726d8a",
		"run_0947c0bc-2661-4c69-8261-a7f0393faa0b",
		"doc_internal_document",
		"ver_internal_version",
		"xev_abc",
		"prefixrun_abc",
		"xdoc_abc",
		"xver_abc",
	])("rejects a reserved internal identity in claim text: %s", (identity) => {
		const answer = {
			...groundedAnswer,
			sections: [{ ...section, claims: [{ ...claim, text: `Fact (${identity}).` }] }],
		};

		expect(Value.Check(AnswerSchema, answer)).toBe(true);
		expect(validateGroundedAnswer(answer)).toMatchObject({
			ok: false,
			error: { code: "ARCHIVIST_ANSWER_INVALID" },
		});
	});

	it("accepts ordinary punctuation and Markdown-like prose in claim text", () => {
		const answer = {
			...groundedAnswer,
			sections: [{
				...section,
				claims: [{
					...claim,
					text: "Use *literal* punctuation: [guide](https://example.test), 1. then <tag> & more.",
				}],
			}],
		};

		expect(validateGroundedAnswer(answer)).toMatchObject({ ok: true });
	});

	it.each([
		["grounded", [], "ARCHIVIST_ANSWER_CITATION_REQUIRED"],
		["no_evidence", [citation], "ARCHIVIST_ANSWER_CLAIMS_FORBIDDEN"],
		["retrieval_error", [citation], "ARCHIVIST_ANSWER_CLAIMS_FORBIDDEN"],
	] as const)(
		"rejects invalid claims for %s",
		(status, citations, expectedCode) => {
			const result = validateGroundedAnswer({
				...groundedAnswer,
				status,
				sections: [{ ...section, claims: [{ ...claim, citations }] }],
			});

			expect(result).toMatchObject({
				ok: false,
				error: { code: expectedCode },
			});
		},
	);

	it.each([
		["grounded", [], "ARCHIVIST_ANSWER_CITATION_REQUIRED"],
		["partial", [], "ARCHIVIST_ANSWER_CITATION_REQUIRED"],
		["weak_evidence", [], "ARCHIVIST_ANSWER_CITATION_REQUIRED"],
		[
			"no_evidence",
			[{ heading: "User heading", claims: [] }],
			"ARCHIVIST_ANSWER_CLAIMS_FORBIDDEN",
		],
		[
			"retrieval_error",
			[{ heading: "User heading", claims: [] }],
			"ARCHIVIST_ANSWER_CLAIMS_FORBIDDEN",
		],
	] as const)(
		"rejects sections that violate the answer content policy for %s",
		(status, sections, expectedCode) => {
			expect(
				validateGroundedAnswer({ ...groundedAnswer, status, sections }),
			).toMatchObject({ ok: false, error: { code: expectedCode } });
		},
	);
});

describe("public removal mnemonic", () => {
	it("accepts public mnemonic strings without performing identity validation", () => {
		expect(Value.Check(RemovalRequestSchema, {
			mnemonics: ["not-a-verified-mnemonic"],
			confirmed: false,
		})).toBe(true);
	});

	it("rejects legacy internal document identifiers", () => {
		expect(Value.Check(RemovalRequestSchema, {
			documentIds: ["doc_1"],
			confirmed: false,
		})).toBe(false);
	});
});

it("requires a batch label in document summaries", () => {
	const { batchLabel: _batchLabel, ...withoutLabel } = documentSummary;
	expect(Value.Check(DocumentSummarySchema, withoutLabel)).toBe(false);
});

describe("document summary mnemonic", () => {
	it.each([
		"mn1:senso-udell-coarb-3389",
		"arbitrary text",
		"Senso-udell-coarb-3389",
		"senso-udell-3389",
		"senso-udell-coarb-delta-3389",
		"senso-udell-coarb-338",
		"senso-udell-coarb-33890",
		" senso-udell-coarb-3389",
		"senso-udell-coarb-3389\n",
		"senso-udell-coarb-3389\r\n",
	])("rejects malformed public mnemonic %s", (mnemonic) => {
		expect(
			Value.Check(DocumentSummarySchema, { ...documentSummary, mnemonic }),
		).toBe(false);
	});
});

describe("import bounds", () => {
	it("accepts only the strict replacement shape and an optional UUID reference", () => {
		const paths = ["/tmp/document.md"];
		const mnemonic = "senso-udell-coarb-3389";
		const previewRef = "2365ccd2-a328-4e7b-b437-4c72ad4fea5d";
		for (const replacement of [{ mnemonic }, { mnemonic, previewRef }]) {
			expect(Value.Check(ImportRequestSchema, { paths, replacement })).toBe(true);
		}
		for (const replacement of [{ previewRef }, { mnemonic, previewRef: "not-a-uuid" },
			{ mnemonic, previewRef: `${previewRef}\n` }, { mnemonic, previewRef, documentId: "internal" }]) {
			expect(Value.Check(ImportRequestSchema, { paths, replacement })).toBe(false);
		}
		expect(Value.Check(ImportRequestSchema, { paths, confirmReplacement: false })).toBe(false);
		expect(Value.Check(ImportRequestSchema, { paths, confirmBatch: true })).toBe(false);
	});
	it("publishes batchLabel as a nonempty string without a regex", () => {
		const schema = JSON.parse(JSON.stringify(ImportRequestSchema));
		expect(schema.properties.batchLabel).toEqual({ type: "string", minLength: 1 });
	});
	it.each([["", false], ["  Q4 Notes  ", true], ["  ", true], ["A\0😀", true]] as const)(
		"validates batch label %j as %s",
		(batchLabel, expected) => {
			expect(Value.Check(ImportRequestSchema, {
				paths: ["/tmp/document.md"], batchLabel,
			})).toBe(expected);
		},
	);
	it.each([
		[0, false],
		[1, true],
		[250, true],
		[251, false],
	] as const)("validates %i paths as %s", (pathCount, expected) => {
		expect(
			Value.Check(ImportRequestSchema, {
				paths: Array.from({ length: pathCount }, (_, index) => `/tmp/${index}`),
			}),
		).toBe(expected);
	});
});

describe("expected chunk identity", () => {
	it.each([
		"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
		"ABCDEF0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
		"abcdef",
	])("accepts only exact lowercase SHA-256 digest %s", (payloadDigest) => {
		expect(
			Value.Check(ExpectedChunkIdentitySchema, {
				chunkId: "chunk-1",
				rowId: "row-1",
				payloadDigest,
			}),
		).toBe(
			payloadDigest.length === 64 &&
				payloadDigest === payloadDigest.toLowerCase(),
		);
	});
});

describe("exact fingerprint union", () => {
	it("accepts only the two canonical fingerprint objects", () => {
		expect(Value.Check(IndexFingerprintSchema, fingerprint)).toBe(true);
		expect(Value.Check(IndexFingerprintSchema, layer2Fingerprint)).toBe(true);
		expect(
			Value.Check(IndexFingerprintSchema, {
				...layer2Fingerprint,
				value: "not-a-canonical-hash",
			}),
		).toBe(false);
		expect(
			Value.Check(IndexFingerprintSchema, {
				...layer2Fingerprint,
				chunkingVersion: "heading-v1",
			}),
		).toBe(false);
		expect(
			Value.Check(IndexFingerprintSchema, {
				...layer2Fingerprint,
				targetChunkCharacters: 1800,
				overlapCharacters: 0,
			}),
		).toBe(false);
		expect(
			Value.Check(IndexFingerprintSchema, {
				...layer2Fingerprint,
				unknown: true,
			}),
		).toBe(false);
	});

	it("keeps corpus status limited to readiness counts and public codes", () => {
		const status = {
			health: "recovering",
			incompleteVersionCount: 2,
			pendingCleanupCount: 1,
			codes: ["ARCHIVIST_RECOVERY_PENDING", "ARCHIVIST_CLEANUP_PENDING"],
		} as const;

		expect(Value.Check(CorpusStatusSchema, status)).toBe(true);
		for (const field of [
			"fingerprint",
			"registry",
			"lance",
			"matches",
			"unknown",
		]) {
			expect(
				Value.Check(CorpusStatusSchema, { ...status, [field]: true }),
			).toBe(false);
		}
	});

	it.each([
		["provider", "fake"],
		["model", "text-embedding-3-large"],
		["dimensions", 3072],
		["normalization", "none"],
		["metric", "dot"],
		["embeddingImplementation", "openai-v2"],
		["chunkingVersion", "heading-v2"],
		["workerProtocolVersion", "archivist-docling-v2"],
		["conversionVersion", "docling-markdown-v2"],
		["doclingVersion", "2.118.2"],
		["doclingCoreVersion", "2.91.1"],
		["tiktokenVersion", "0.12.1"],
		["semchunkVersion", "3.2.6"],
		["tokenizerEncoding", "o200k_base"],
		["maxChunkTokens", 1025],
		["mergePeers", false],
		["repeatTableHeader", false],
		["omitHeaderOnOverflow", true],
		["alwaysEmitHeadings", true],
		["overlapTokens", 1],
		["contextualizationVersion", "docling-stock-contextualize-v2"],
		["canonicalStreamSeparator", "\n"],
		["schemaVersion", 3],
	] as const)("rejects a noncanonical Layer 2 %s", (field, value) => {
		expect(
			Value.Check(IndexFingerprintSchema, { ...layer2Fingerprint, [field]: value }),
		).toBe(false);
	});
});

const unknownPropertyCases: readonly [string, TSchema, unknown][] = [
	["answer", AnswerSchema, { ...groundedAnswer, unknown: true }],
	[
		"answer section",
		AnswerSchema,
		{ ...groundedAnswer, sections: [{ ...section, unknown: true }] },
	],
	[
		"answer claim",
		AnswerSchema,
		{
			...groundedAnswer,
			sections: [{ ...section, claims: [{ ...claim, unknown: true }] }],
		},
	],
	[
		"citation",
		AnswerSchema,
		{
			...groundedAnswer,
			sections: [
				{
					...section,
					claims: [{ ...claim, citations: [{ ...citation, unknown: true }] }],
				},
			],
		},
	],
	[
		"search request",
		SearchRequestSchema,
		{ question: "What happened?", unknown: true },
	],
	[
		"evidence-read request",
		EvidenceReadRequestSchema,
		{ queryRunId: "query-1", evidenceId: "evidence-1", unknown: true },
	],
	[
		"import request",
		ImportRequestSchema,
		{ paths: ["/tmp/document.md"], unknown: true },
	],
	[
		"document summary",
		DocumentSummarySchema,
		{ ...documentSummary, unknown: true },
	],
	[
		"removal request",
		RemovalRequestSchema,
		{ mnemonics: ["senso-udell-coarb-3389"], confirmed: false, unknown: true },
	],
	[
		"trace event",
		TraceEventSchema,
		{ type: "search", elapsedMs: 4, details: {}, unknown: true },
	],
	[
		"index fingerprint",
		IndexFingerprintSchema,
		{ ...fingerprint, unknown: true },
	],
	[
		"stable error",
		StableErrorSchema,
		{ code: "ARCHIVIST_TEST", message: "Test failure", unknown: true },
	],
];

it.each(unknownPropertyCases)(
	"rejects unknown properties in a %s",
	(_name, schema, input) => {
		expect(Value.Check(schema, input)).toBe(false);
	},
);

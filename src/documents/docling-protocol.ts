import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

const protocolVersion = "archivist-docling-v1";

const DoclingChunkCandidateSchema = Type.Object(
	{
		sourceText: Type.String({ minLength: 1 }),
		embeddingText: Type.String({ minLength: 1 }),
		headingPath: Type.Array(Type.String({ minLength: 1 })),
		docItemRefs: Type.Array(Type.String({ pattern: "^#/" })),
		tokenCount: Type.Integer({ minimum: 1 }),
	},
	{ additionalProperties: false },
);

type ValidatedDoclingChunkCandidate = Static<
	typeof DoclingChunkCandidateSchema
>;

const DoclingSuccessResponseSchema = Type.Object(
	{
		protocolVersion: Type.Literal(protocolVersion),
		requestId: Type.String(),
		ok: Type.Literal(true),
		candidates: Type.Array(DoclingChunkCandidateSchema),
	},
	{ additionalProperties: false },
);

const DoclingErrorResponseSchema = Type.Object(
	{
		protocolVersion: Type.Literal(protocolVersion),
		requestId: Type.Union([Type.String(), Type.Null()]),
		ok: Type.Literal(false),
		code: Type.Literal("DOCLING_REQUEST_FAILED"),
	},
	{ additionalProperties: false },
);

const DoclingWorkerResponseSchema = Type.Union([
	DoclingSuccessResponseSchema,
	DoclingErrorResponseSchema,
]);

type DoclingWorkerResponse = Static<typeof DoclingWorkerResponseSchema>;

export interface DoclingChunkCandidate {
	readonly sourceText: string;
	readonly embeddingText: string;
	readonly headingPath: readonly string[];
	readonly docItemRefs: readonly string[];
	readonly tokenCount: number;
}

function invalidResponse(): never {
	throw new Error("Invalid Docling worker response.");
}

export function parseWorkerResponse(
	input: unknown,
	requestId: string,
): readonly DoclingChunkCandidate[] {
	if (!Value.Check(DoclingWorkerResponseSchema, input)) invalidResponse();

	const response = input as DoclingWorkerResponse;
	if (response.requestId !== requestId) {
		throw new Error("Docling worker response request ID mismatch.");
	}
	if (!response.ok) {
		throw new Error("Docling worker returned an error.");
	}
	if (
		response.candidates.some(
			(candidate: ValidatedDoclingChunkCandidate) =>
				candidate.embeddingText !== candidate.sourceText &&
				!candidate.embeddingText.endsWith(`\n${candidate.sourceText}`),
		)
	) {
		throw new Error("Docling worker returned invalid contextual text.");
	}

	return response.candidates;
}

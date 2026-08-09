import { expect, it } from "vitest";
import { parseWorkerResponse } from "../../src/documents/docling-protocol.js";

const requestId = "req-1";

function candidate(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		sourceText: "Body.",
		embeddingText: "Title\nBody.",
		headingPath: ["Title"],
		docItemRefs: ["#/texts/1"],
		tokenCount: 4,
		...overrides,
	};
}

function successResponse(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		protocolVersion: "archivist-docling-v1",
		requestId,
		ok: true,
		candidates: [candidate()],
		...overrides,
	};
}

function errorResponse(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		protocolVersion: "archivist-docling-v1",
		requestId,
		ok: false,
		code: "DOCLING_REQUEST_FAILED",
		...overrides,
	};
}

it("returns exact validated candidates from a successful worker response", () => {
	expect(parseWorkerResponse(successResponse(), requestId)).toEqual([
		{
			sourceText: "Body.",
			embeddingText: "Title\nBody.",
			headingPath: ["Title"],
			docItemRefs: ["#/texts/1"],
			tokenCount: 4,
		},
	]);
});

it("accepts empty heading labels from the worker", () => {
	const response = successResponse({
		candidates: [candidate({ headingPath: [""] })],
	});

	expect(parseWorkerResponse(response, requestId)).toEqual([
		{
			sourceText: "Body.",
			embeddingText: "Title\nBody.",
			headingPath: [""],
			docItemRefs: ["#/texts/1"],
			tokenCount: 4,
		},
	]);
});

it("rejects an explicit worker error response", () => {
	expect(() => parseWorkerResponse(errorResponse(), requestId)).toThrow();
});

it("rejects extra keys in a worker response", () => {
	expect(() =>
		parseWorkerResponse(successResponse({ extra: true }), requestId),
	).toThrow();
});

it("rejects the wrong protocol version", () => {
	expect(() =>
		parseWorkerResponse(
			successResponse({ protocolVersion: "wrong-protocol" }),
			requestId,
		),
	).toThrow();
});

it("rejects a response for the wrong request ID", () => {
	expect(() =>
		parseWorkerResponse(successResponse({ requestId: "req-2" }), requestId),
	).toThrow();
});

it("rejects empty candidate text", () => {
	expect(() =>
		parseWorkerResponse(
			successResponse({ candidates: [candidate({ sourceText: "" })] }),
			requestId,
		),
	).toThrow();
});

it("rejects invalid document item references", () => {
	expect(() =>
		parseWorkerResponse(
			successResponse({ candidates: [candidate({ docItemRefs: ["texts/1"] })] }),
			requestId,
		),
	).toThrow();
});

it("rejects non-positive or non-integer token counts", () => {
	for (const tokenCount of [0, -1, 1.5]) {
		expect(() =>
			parseWorkerResponse(
				successResponse({ candidates: [candidate({ tokenCount })] }),
				requestId,
			),
		).toThrow();
	}
});

it("rejects contextual text that does not end with canonical source text", () => {
	expect(() =>
		parseWorkerResponse(
			successResponse({
				candidates: [candidate({ embeddingText: "Body.\nTitle" })],
			}),
			requestId,
		),
	).toThrow();
});

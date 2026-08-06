import { expect, it } from "vitest";
import { nonVectorChunkPayloadDigest } from "../../src/storage/chunk-payload.js";

it("hashes every non-vector indexed field with a fixed canonical encoding", () => {
	const payload = {
		rowId: "row_1",
		documentId: "doc_1",
		versionId: "ver_1",
		chunkId: "chunk_1",
		contentHash: "content_hash_1",
		chunkingVersion: "markdown-atomic-v2" as const,
		indexFingerprint: "fingerprint_1",
		headingPath: ["Guide", "Part"],
		text: "Hello\nworld",
		characterStart: 3,
		characterEnd: 14,
		lineStart: 2,
		lineEnd: 3,
	};

	expect(nonVectorChunkPayloadDigest(payload)).toBe(
		"5efbb9ac5cee1ac80f8d401ad3e6be0ed8b934ead912c3881c85893cc38e75f3",
	);
	expect(nonVectorChunkPayloadDigest({ ...payload, text: "Changed" })).not.toBe(
		nonVectorChunkPayloadDigest(payload),
	);
});

it.each([
	["row ID", { rowId: "row_2" }],
	["document ID", { documentId: "doc_2" }],
	["version ID", { versionId: "ver_2" }],
	["chunk ID", { chunkId: "chunk_2" }],
	["content hash", { contentHash: "content_hash_2" }],
	["chunking identity", { chunkingVersion: "heading-v1" as const }],
	["index fingerprint", { indexFingerprint: "fingerprint_2" }],
	["heading path", { headingPath: ["Guide", "Other"] }],
	["text", { text: "Changed" }],
	["character start", { characterStart: 4 }],
	["character end", { characterEnd: 15 }],
	["line start", { lineStart: 3 }],
	["line end", { lineEnd: 4 }],
] as const)("changes the digest when the %s changes", (_field, change) => {
	const payload = {
		rowId: "row_1",
		documentId: "doc_1",
		versionId: "ver_1",
		chunkId: "chunk_1",
		contentHash: "content_hash_1",
		chunkingVersion: "markdown-atomic-v2" as const,
		indexFingerprint: "fingerprint_1",
		headingPath: ["Guide", "Part"],
		text: "Hello\nworld",
		characterStart: 3,
		characterEnd: 14,
		lineStart: 2,
		lineEnd: 3,
	};

	expect(nonVectorChunkPayloadDigest({ ...payload, ...change })).not.toBe(
		nonVectorChunkPayloadDigest(payload),
	);
});

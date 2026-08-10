import { expect, it } from "vitest";
import { nonVectorChunkPayloadDigest } from "../../src/storage/chunk-payload.js";

it("hashes every non-vector indexed field with a fixed canonical encoding", () => {
	const payload = {
		rowId: "row_1",
		documentId: "doc_1",
		versionId: "ver_1",
		chunkId: "chunk_1",
		contentHash: "content_hash_1",
		chunkingVersion: "docling-hybrid-v1" as const,
		indexFingerprint: "fingerprint_1",
		headingPath: ["Guide", "Part"],
		text: "Hello\nworld",
		characterStart: 3,
		characterEnd: 14,
		lineStart: 2,
		lineEnd: 3,
	};

	expect(nonVectorChunkPayloadDigest(payload)).toBe(
		"6aaa3d515f429c0c2d7fa988ca183baa53b9337aa52106bf2d8c8bde4b51d82f",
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
		chunkingVersion: "docling-hybrid-v1" as const,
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

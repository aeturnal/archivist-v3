import { createHash } from "node:crypto";
import type { IndexedChunk } from "../domain/contracts.js";

export type NonVectorChunkPayload = Omit<IndexedChunk, "vector">;

export function nonVectorChunkPayloadDigest(
	chunk: NonVectorChunkPayload,
): string {
	const canonical = JSON.stringify([
		chunk.rowId,
		chunk.documentId,
		chunk.versionId,
		chunk.chunkId,
		chunk.contentHash,
		chunk.chunkingVersion,
		chunk.indexFingerprint,
		chunk.headingPath,
		chunk.text,
		chunk.characterStart,
		chunk.characterEnd,
		chunk.lineStart,
		chunk.lineEnd,
	]);
	return createHash("sha256").update(canonical, "utf8").digest("hex");
}

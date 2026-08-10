import { createHash } from "node:crypto";
import type { ChunkId, VersionId } from "../domain/contracts.js";
import type { DoclingChunkCandidate } from "./docling-protocol.js";

export interface DoclingChunkDraft {
	readonly chunkId: ChunkId;
	readonly versionId: VersionId;
	readonly text: string;
	readonly embeddingText: string;
	readonly tokenCount: number;
	readonly headingPath: readonly string[];
	readonly characterStart: number;
	readonly characterEnd: number;
	readonly lineStart: number;
	readonly lineEnd: number;
}

export function buildChunkDrafts(
	candidates: readonly DoclingChunkCandidate[],
	versionId: VersionId,
	maxTokens: number,
): readonly DoclingChunkDraft[] {
	for (const candidate of candidates) {
		if (candidate.tokenCount > maxTokens) {
			throw new Error("Docling candidate exceeds maxTokens.");
		}
	}

	const stream = candidates.map((candidate) => candidate.sourceText).join("\n\n");
	const lineStarts = findLineStarts(stream);
	let characterStart = 0;

	return candidates.map((candidate, ordinal) => {
		const characterEnd = characterStart + candidate.sourceText.length;
		const draft: DoclingChunkDraft = {
			chunkId: createChunkId(versionId, ordinal, candidate.sourceText),
			versionId,
			text: candidate.sourceText,
			embeddingText: candidate.embeddingText,
			tokenCount: candidate.tokenCount,
			headingPath: candidate.headingPath,
			characterStart,
			characterEnd,
			lineStart: lineNumberAt(lineStarts, characterStart),
			lineEnd: lineNumberAt(lineStarts, characterEnd - 1),
		};
		characterStart = characterEnd + 2;
		return draft;
	});
}

function createChunkId(
	versionId: VersionId,
	ordinal: number,
	sourceText: string,
): ChunkId {
	return createHash("sha256")
		.update(`${versionId}\0${ordinal}\0${sourceText}`)
		.digest("hex")
		.slice(0, 32) as ChunkId;
}

function findLineStarts(text: string): readonly number[] {
	const lineStarts = [0];

	for (let index = 0; index < text.length; index += 1) {
		if (text[index] === "\n") lineStarts.push(index + 1);
	}

	return lineStarts;
}

function lineNumberAt(
	lineStarts: readonly number[],
	characterOffset: number,
): number {
	let low = 0;
	let high = lineStarts.length;

	while (low + 1 < high) {
		const middle = Math.floor((low + high) / 2);
		if ((lineStarts[middle] ?? 0) <= characterOffset) low = middle;
		else high = middle;
	}

	return low + 1;
}

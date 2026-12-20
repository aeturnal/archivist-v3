import type { DoclingChunkDraft } from "../../src/documents/docling-chunks.js";
import type {
	ChunkingInput,
	ChunkingSession,
	DocumentChunker,
} from "../../src/documents/docling-worker-client.js";

export function fixedDoclingDraft(
	input: ChunkingInput,
	overrides: Partial<DoclingChunkDraft> = {},
): DoclingChunkDraft {
	const text = overrides.text ?? input.text;
	return {
		chunkId: "fixture-docling-chunk" as DoclingChunkDraft["chunkId"],
		versionId: input.versionId,
		text,
		embeddingText: text,
		tokenCount: 1,
		headingPath: ["Heading"],
		characterStart: 0,
		characterEnd: text.length,
		lineStart: 1,
		lineEnd: text.split("\n").length,
		...overrides,
	};
}

export class FixedDocumentChunker implements DocumentChunker {
	openSession(): ChunkingSession {
		return {
			chunk: async (input) => [fixedDoclingDraft(input)],
			close: async () => undefined,
		};
	}
}

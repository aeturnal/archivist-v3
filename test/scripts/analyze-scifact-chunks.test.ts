import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { ChunkId, VersionId } from "../../src/domain/contracts.js";
import type {
	ChunkingInput,
	ChunkingSession,
	DocumentChunker,
} from "../../src/documents/docling-worker-client.js";
import type { DoclingChunkDraft } from "../../src/documents/docling-chunks.js";
import { temporaryDirectory } from "../helpers.js";
import {
	analyzeSciFactChunks,
	parseAnalysisArguments,
	runAnalysisCli,
} from "../../scripts/analyze-scifact-chunks.ts";

function draft(input: ChunkingInput, tokenCount: number): DoclingChunkDraft {
	return {
		chunkId: "chunk" as ChunkId,
		versionId: input.versionId,
		text: input.text,
		embeddingText: input.text,
		tokenCount,
		headingPath: [],
		characterStart: 0,
		characterEnd: input.text.length,
		lineStart: 1,
		lineEnd: 1,
	};
}

class FakeDocumentChunker implements DocumentChunker {
	readonly inputs: ChunkingInput[] = [];
	openedSessions = 0;
	closedSessions = 0;

	constructor(
		private readonly handleChunk: (input: ChunkingInput) => Promise<readonly DoclingChunkDraft[]>,
	) {}

	openSession(): ChunkingSession {
		this.openedSessions += 1;
		return {
			chunk: async (input) => {
				this.inputs.push(input);
				return this.handleChunk(input);
			},
			close: async () => {
				this.closedSessions += 1;
			},
		};
	}
}

it("selects only direct lowercase .md files in code-unit path order for every maximum", async () => {
	const corpus = await temporaryDirectory();
	await Promise.all([
		writeFile(join(corpus, "a.md"), "alpha", "utf8"),
		writeFile(join(corpus, "B.md"), "B\r\nline", "utf8"),
		writeFile(join(corpus, "ignored.markdown"), "ignored", "utf8"),
		writeFile(join(corpus, "ignored.MD"), "ignored", "utf8"),
		writeFile(join(corpus, "ignored.txt"), "ignored", "utf8"),
		mkdir(join(corpus, "nested.md")),
	]);
	const chunker = new FakeDocumentChunker(async (input) => [draft(input, input.text.length)]);

	const summaries = await analyzeSciFactChunks({
		corpus,
		expectedDocuments: 2,
		chunker,
	});

	expect(chunker.inputs.map((input) => [input.maxTokens, input.text])).toEqual([
		[512, "B\nline"], [512, "alpha"],
		[768, "B\nline"], [768, "alpha"],
		[1024, "B\nline"], [1024, "alpha"],
		[1536, "B\nline"], [1536, "alpha"],
	]);
	expect(summaries.map((summary) => summary.maxTokens)).toEqual([512, 768, 1024, 1536]);
	expect(summaries.every((summary) => summary.documentCount === 2)).toBe(true);
	expect(summaries.every((summary) => summary.tokenMax === 6)).toBe(true);
});

it("rejects an unexpected direct Markdown document count before opening a worker session", async () => {
	const corpus = await temporaryDirectory();
	await writeFile(join(corpus, "only.md"), "body", "utf8");
	const chunker = new FakeDocumentChunker(async (input) => [draft(input, 1)]);

	await expect(analyzeSciFactChunks({
		corpus,
		expectedDocuments: 2,
		chunker,
	})).rejects.toThrow("Expected 2 Markdown documents but found 1.");
	expect(chunker.openedSessions).toBe(0);
});

it("records each request failure, reuses one session, and closes it after the run", async () => {
	const corpus = await temporaryDirectory();
	await Promise.all([
		writeFile(join(corpus, "good.md"), "good", "utf8"),
		writeFile(join(corpus, "bad.md"), "bad", "utf8"),
	]);
	const chunker = new FakeDocumentChunker(async (input) => {
		if (input.maxTokens === 768 && input.text === "bad") {
			throw new Error("injected worker failure");
		}
		return [draft(input, 7)];
	});

	const summaries = await analyzeSciFactChunks({
		corpus,
		expectedDocuments: 2,
		chunker,
	});

	expect(summaries).toMatchObject([
		{ maxTokens: 512, workerFailures: 0, chunkCount: 2 },
		{ maxTokens: 768, workerFailures: 1, chunkCount: 1 },
		{ maxTokens: 1024, workerFailures: 0, chunkCount: 2 },
		{ maxTokens: 1536, workerFailures: 0, chunkCount: 2 },
	]);
	expect(chunker.openedSessions).toBe(1);
	expect(chunker.closedSessions).toBe(1);
	expect(chunker.inputs).toHaveLength(8);
});

it("requires both CLI arguments", () => {
	expect(() => parseAnalysisArguments([])).toThrow("Missing required --corpus argument.");
	expect(() => parseAnalysisArguments(["--corpus", "/tmp/corpus"])).toThrow(
		"Missing required --expected-documents argument.",
	);
});

it("writes stable JSON summaries to stdout", async () => {
	const corpus = await temporaryDirectory();
	await writeFile(join(corpus, "one.md"), "body", "utf8");
	const chunker = new FakeDocumentChunker(async (input) => [draft(input, 1)]);
	let stdout = "";

	await runAnalysisCli(
		["--corpus", corpus, "--expected-documents", "1"],
		chunker,
		{ write: (text) => { stdout += text; } },
	);

	expect(stdout).toBe(
		'[{"maxTokens":512,"documentCount":1,"workerFailures":0,"chunkCount":1,"singleChunkDocuments":1,"tokenP50":1,"tokenP90":1,"tokenP99":1,"tokenMax":1,"chunksBelow64Tokens":1,"chunksBelow128Tokens":1},{"maxTokens":768,"documentCount":1,"workerFailures":0,"chunkCount":1,"singleChunkDocuments":1,"tokenP50":1,"tokenP90":1,"tokenP99":1,"tokenMax":1,"chunksBelow64Tokens":1,"chunksBelow128Tokens":1},{"maxTokens":1024,"documentCount":1,"workerFailures":0,"chunkCount":1,"singleChunkDocuments":1,"tokenP50":1,"tokenP90":1,"tokenP99":1,"tokenMax":1,"chunksBelow64Tokens":1,"chunksBelow128Tokens":1},{"maxTokens":1536,"documentCount":1,"workerFailures":0,"chunkCount":1,"singleChunkDocuments":1,"tokenP50":1,"tokenP90":1,"tokenP99":1,"tokenMax":1,"chunksBelow64Tokens":1,"chunksBelow128Tokens":1}]\n',
	);
});

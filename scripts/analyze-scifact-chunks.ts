import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { VersionId } from "../src/domain/contracts.js";
import {
	DoclingWorkerChunker,
	type DocumentChunker,
} from "../src/documents/docling-worker-client.js";
import { normalizeText } from "../src/documents/text.js";
import {
	summarizeChunkRun,
	type ChunkSizeSummary,
	type DocumentResult,
} from "./scifact-chunk-metrics.js";

const tokenMaxima = [512, 768, 1024, 1536] as const;

export interface AnalyzeSciFactChunksOptions {
	readonly corpus: string;
	readonly expectedDocuments: number;
	readonly chunker: DocumentChunker;
}

export interface AnalysisArguments {
	readonly corpus: string;
	readonly expectedDocuments: number;
}

interface Output {
	write(text: string): unknown;
}

export function parseAnalysisArguments(arguments_: readonly string[]): AnalysisArguments {
	const corpus = requiredArgument(arguments_, "--corpus");
	const expectedDocumentsText = requiredArgument(arguments_, "--expected-documents");
	const expectedDocuments = Number(expectedDocumentsText);
	if (!Number.isSafeInteger(expectedDocuments) || expectedDocuments < 0) {
		throw new Error("Invalid --expected-documents argument.");
	}
	return { corpus, expectedDocuments };
}

export async function analyzeSciFactChunks(
	options: AnalyzeSciFactChunksOptions,
): Promise<readonly ChunkSizeSummary[]> {
	const paths = await markdownPaths(options.corpus);
	if (paths.length !== options.expectedDocuments) {
		throw new Error(
			`Expected ${options.expectedDocuments} Markdown documents but found ${paths.length}.`,
		);
	}

	const session = options.chunker.openSession();
	try {
		const summaries: ChunkSizeSummary[] = [];
		for (const maxTokens of tokenMaxima) {
			const documents: DocumentResult[] = [];
			for (const path of paths) {
				const text = normalizeText(await readFile(path)).text;
				try {
					const drafts = await session.chunk({
						text,
						mediaType: "text/markdown",
						versionId: path as VersionId,
						maxTokens,
					});
					documents.push({
						ok: true,
						tokenCounts: drafts.map((draft) => draft.tokenCount),
					});
				} catch {
					documents.push({ ok: false });
				}
			}
			summaries.push(summarizeChunkRun(maxTokens, documents));
		}
		return summaries;
	} finally {
		await session.close();
	}
}

export async function runAnalysisCli(
	arguments_: readonly string[],
	chunker: DocumentChunker,
	stdout: Output,
): Promise<void> {
	const { corpus, expectedDocuments } = parseAnalysisArguments(arguments_);
	const summaries = await analyzeSciFactChunks({
		corpus,
		expectedDocuments,
		chunker,
	});
	stdout.write(`${JSON.stringify(summaries)}\n`);
}

async function markdownPaths(corpus: string): Promise<string[]> {
	const entries = await readdir(corpus, { withFileTypes: true });
	return entries
		.filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
		.map((entry) => join(corpus, entry.name))
		.sort();
}

function requiredArgument(arguments_: readonly string[], name: string): string {
	const index = arguments_.indexOf(name);
	const value = index === -1 ? undefined : arguments_[index + 1];
	if (value === undefined || value.length === 0 || value.startsWith("--")) {
		throw new Error(`Missing required ${name} argument.`);
	}
	return value;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
	void runAnalysisCli(
		process.argv.slice(2),
		new DoclingWorkerChunker(),
		process.stdout,
	).catch((error: unknown) => {
		const message = error instanceof Error ? error.message : "SciFact chunk analysis failed.";
		process.stderr.write(`${message}\n`);
		process.exitCode = 1;
	});
}

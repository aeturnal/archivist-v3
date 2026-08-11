import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";

export type SciFactSplit = "smoke" | "train" | "dev";

export interface SciFactCorpusSource {
	readonly root: string;
	readonly documents: readonly {
		readonly sourceId: string;
		readonly normalizedName: string;
		readonly absolutePath: string;
		readonly contentHash: string;
	}[];
	readonly batches: readonly (readonly string[])[];
	readonly manifestSha256: string;
}

export interface SciFactSplitSource {
	readonly split: SciFactSplit;
	readonly queries: readonly {
		readonly queryId: string;
		readonly text: string;
		readonly relevantDocumentIds: readonly string[];
	}[];
	readonly queriesSha256: string;
	readonly qrelsSha256: string;
}

type ManifestRow = { readonly source_id: string; readonly path: string };
type QueryRow = { readonly query_id: string; readonly text: string };
type QrelRow = { readonly query_id: string; readonly corpus_id: string };
type BatchFile = {
	readonly batch_size: number;
	readonly batches: readonly {
		readonly number: number;
		readonly paths: readonly string[];
	}[];
};

const decimalIdPattern = /^(?:0|[1-9]\d*)$/u;
const maximumBatchFiles = 250;
const maximumImportBytes = 100 * 1024 * 1024;

function sha256(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function exactObject(value: unknown, keys: readonly string[], label: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error(`Invalid ${label}.`);
	}
	const object = value as Record<string, unknown>;
	const actualKeys = Object.keys(object);
	if (actualKeys.length !== keys.length || keys.some((key) => !Object.hasOwn(object, key))) {
		throw new Error(`Invalid ${label} keys.`);
	}
	return object;
}

function stringField(row: Record<string, unknown>, key: string, label: string): string {
	const value = row[key];
	if (typeof value !== "string") throw new Error(`Invalid ${label} field: ${key}.`);
	return value;
}

function decimalId(value: string, label: string): string {
	if (!decimalIdPattern.test(value) || !Number.isSafeInteger(Number(value))) {
		throw new Error(`Invalid ${label} ID: ${value}.`);
	}
	return value;
}

function numericSort(left: string, right: string): number {
	return Number(left) - Number(right);
}

function parseJsonLines(bytes: Uint8Array, label: string): unknown[] {
	const rows: unknown[] = [];
	for (const line of Buffer.from(bytes).toString("utf8").split("\n")) {
		if (line.trim().length === 0) continue;
		try {
			rows.push(JSON.parse(line));
		} catch {
			throw new Error(`Invalid ${label} JSONL.`);
		}
	}
	return rows;
}

function manifestRow(value: unknown): ManifestRow {
	const row = exactObject(value, ["source_id", "path"], "manifest row");
	return {
		source_id: decimalId(stringField(row, "source_id", "manifest source"), "manifest source"),
		path: stringField(row, "path", "manifest"),
	};
}

function queryRow(value: unknown): QueryRow {
	const row = exactObject(value, ["query_id", "text"], "query row");
	return {
		query_id: decimalId(stringField(row, "query_id", "query"), "query"),
		text: stringField(row, "text", "query"),
	};
}

function qrelRow(value: unknown): QrelRow {
	const row = exactObject(value, ["query_id", "corpus_id"], "qrel row");
	return {
		query_id: decimalId(stringField(row, "query_id", "qrel query"), "qrel query"),
		corpus_id: decimalId(stringField(row, "corpus_id", "qrel corpus"), "qrel corpus"),
	};
}

function batchFile(value: unknown): BatchFile {
	const file = exactObject(value, ["batch_size", "batches"], "batch file");
	if (typeof file.batch_size !== "number" || !Array.isArray(file.batches)) {
		throw new Error("Invalid batch file.");
	}
	const batchSize = file.batch_size;
	if (!Number.isSafeInteger(batchSize) || batchSize <= 0 || batchSize > maximumBatchFiles) {
		throw new Error("Invalid batch size.");
	}
	if (file.batches.length === 0) throw new Error("Batches cannot be empty.");
	return {
		batch_size: batchSize,
		batches: file.batches.map((value, index) => {
			const batch = exactObject(value, ["number", "paths"], "batch");
			if (typeof batch.number !== "number" || !Array.isArray(batch.paths)
				|| !batch.paths.every((path) => typeof path === "string")) {
				throw new Error("Invalid batch.");
			}
			if (!Number.isSafeInteger(batch.number) || batch.number !== index + 1) {
				throw new Error("Invalid batch number.");
			}
			if (batch.paths.length === 0) throw new Error("Batch paths cannot be empty.");
			if (batch.paths.length > maximumBatchFiles) throw new Error("Batch exceeds 250-file maximum.");
			if (batch.paths.length > batchSize) throw new Error("Batch exceeds declared batch size.");
			return { number: batch.number, paths: batch.paths };
		}),
	};
}

async function validateBatchByteLengths(batches: readonly (readonly string[])[]): Promise<void> {
	for (const batch of batches) {
		let totalBytes = 0;
		for (const path of batch) {
			totalBytes += (await stat(path)).size;
			if (totalBytes > maximumImportBytes) {
				throw new Error("Batch exceeds 100 MiB import maximum.");
			}
		}
	}
}

export function parseSciFactSplit(value: string): SciFactSplit {
	if (value === "smoke" || value === "train" || value === "dev") return value;
	throw new Error(`Unsupported SciFact split: ${value}.`);
}

export async function loadSciFactCorpus(root: string): Promise<SciFactCorpusSource> {
	const resolvedRoot = resolve(root);
	const [manifestBytes, batchesBytes] = await Promise.all([
		readFile(resolve(resolvedRoot, "manifest.jsonl")),
		readFile(resolve(resolvedRoot, "import-batches.json")),
	]);
	let parsedBatches: unknown;
	try {
		parsedBatches = JSON.parse(Buffer.from(batchesBytes).toString("utf8"));
	} catch {
		throw new Error("Invalid batch file JSON.");
	}

	const manifest = parseJsonLines(manifestBytes, "manifest").map(manifestRow);
	const sourceIds = new Set<string>();
	const pathsBySourceId = new Map<string, string>();
	for (const row of manifest) {
		if (sourceIds.has(row.source_id)) throw new Error(`Duplicate manifest source ID: ${row.source_id}.`);
		sourceIds.add(row.source_id);
		const expectedPath = `corpus/${row.source_id}.md`;
		if (row.path !== expectedPath) throw new Error(`Invalid manifest path: ${row.path}.`);
		pathsBySourceId.set(row.source_id, resolve(resolvedRoot, row.path));
	}

	const parsedBatchFile = batchFile(parsedBatches);
	const batches = parsedBatchFile.batches.map((batch) => batch.paths);
	const manifestPaths = new Set(pathsBySourceId.values());
	const batchPaths = new Set<string>();
	for (const batch of batches) {
		for (const path of batch) {
			if (!isAbsolute(path) || !manifestPaths.has(path) || batchPaths.has(path)) {
				throw new Error(`Invalid batch path: ${path}.`);
			}
			batchPaths.add(path);
		}
	}
	if (batchPaths.size !== manifestPaths.size) throw new Error("Batches do not cover every manifest document exactly once.");
	await validateBatchByteLengths(batches);

	const documents = await Promise.all([...pathsBySourceId].map(async ([sourceId, absolutePath]) => ({
		sourceId,
		normalizedName: `${sourceId}.md`,
		absolutePath,
		contentHash: sha256(await readFile(absolutePath)),
	})));
	documents.sort((left, right) => numericSort(left.sourceId, right.sourceId));

	return {
		root: resolvedRoot,
		documents,
		batches,
		manifestSha256: sha256(manifestBytes),
	};
}

export async function loadSciFactSplit(
	corpus: SciFactCorpusSource,
	split: SciFactSplit,
): Promise<SciFactSplitSource> {
	const sourceRoot = resolve(corpus.root);
	const splitDirectory = resolve(sourceRoot, "eval", split);
	const [queriesBytes, qrelsBytes] = await Promise.all([
		readFile(resolve(splitDirectory, "queries.jsonl")),
		readFile(resolve(splitDirectory, "qrels.jsonl")),
	]);
	const queries = parseJsonLines(queriesBytes, "queries").map(queryRow);
	const qrels = parseJsonLines(qrelsBytes, "qrels").map(qrelRow);

	const queryIds = new Set<string>();
	for (const query of queries) {
		if (queryIds.has(query.query_id)) throw new Error(`Duplicate query ID: ${query.query_id}.`);
		queryIds.add(query.query_id);
	}
	const documentIds = new Set(corpus.documents.map((document) => document.sourceId));
	const relevantIdsByQuery = new Map<string, string[]>();
	const qrelPairs = new Set<string>();
	for (const qrel of qrels) {
		if (!queryIds.has(qrel.query_id)) throw new Error(`Unknown qrel query ID: ${qrel.query_id}.`);
		if (!documentIds.has(qrel.corpus_id)) throw new Error(`Unknown qrel document ID: ${qrel.corpus_id}.`);
		const pair = `${qrel.query_id}\u0000${qrel.corpus_id}`;
		if (qrelPairs.has(pair)) throw new Error(`Duplicate qrel pair: ${qrel.query_id}, ${qrel.corpus_id}.`);
		qrelPairs.add(pair);
		const relevantIds = relevantIdsByQuery.get(qrel.query_id) ?? [];
		relevantIds.push(qrel.corpus_id);
		relevantIdsByQuery.set(qrel.query_id, relevantIds);
	}

	return {
		split,
		queries: queries.map((query) => ({
			queryId: query.query_id,
			text: query.text,
			relevantDocumentIds: (relevantIdsByQuery.get(query.query_id) ?? []).sort(numericSort),
		})),
		queriesSha256: sha256(queriesBytes),
		qrelsSha256: sha256(qrelsBytes),
	};
}

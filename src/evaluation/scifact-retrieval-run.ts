import { createHash } from "node:crypto";
import { lstat, readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { IR_MEASURES_VERSION } from "./scifact-metrics.js";
import {
	SCIFACT_CANDIDATE_DEPTH,
	SCIFACT_DOCUMENT_DEPTH,
	type SciFactRetrievalRunRow,
} from "./scifact-retrieval.js";
import type { SciFactCorpusSource, SciFactSplitSource } from "./scifact-source.js";

export interface LoadedSciFactRetrievalRun {
	readonly directory: string;
	readonly runSha256: string;
	readonly metricsSha256: string;
	readonly rowsByClaimId: ReadonlyMap<string, SciFactRetrievalRunRow>;
	readonly embedding: { readonly provider: string; readonly model: string };
}

function sha256(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function exactObject(value: unknown, keys: readonly string[], label: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Invalid ${label}.`);
	const row = value as Record<string, unknown>;
	if (Object.keys(row).length !== keys.length || keys.some((key) => !Object.hasOwn(row, key))) {
		throw new Error(`Invalid ${label} keys.`);
	}
	return row;
}

function nonemptyString(value: unknown, label: string): string {
	if (typeof value !== "string" || value.length === 0) throw new Error(`Invalid ${label}.`);
	return value;
}

function finiteNumber(value: unknown, label: string): number {
	if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`Invalid ${label}.`);
	return value;
}

function parseJson(value: Uint8Array, label: string): unknown {
	try {
		return JSON.parse(Buffer.from(value).toString("utf8"));
	} catch {
		throw new Error(`Invalid ${label} JSON.`);
	}
}

function parseRun(bytes: Uint8Array, documentIds: ReadonlySet<string>): SciFactRetrievalRunRow[] {
	const rows: SciFactRetrievalRunRow[] = [];
	for (const line of Buffer.from(bytes).toString("utf8").split("\n")) {
		if (line.trim().length === 0) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			throw new Error("Invalid SciFact retrieval run JSONL.");
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new Error("Invalid retrieval row.");
		}
		const status = (parsed as Record<string, unknown>).status;
		if (status === "excluded_no_evidence") {
			const row = exactObject(parsed, ["claimId", "status", "documents"], "excluded retrieval row");
			if (!Array.isArray(row.documents) || row.documents.length !== 0) throw new Error("Invalid excluded retrieval row.");
			rows.push({ claimId: nonemptyString(row.claimId, "claim ID"), status, documents: [] });
			continue;
		}
		if (status !== "success") throw new Error("Unsupported retrieval row status.");
		const row = exactObject(parsed, ["claimId", "status", "latencyMs", "documents"], "successful retrieval row");
		if (!Array.isArray(row.documents) || row.documents.length !== SCIFACT_DOCUMENT_DEPTH) {
			throw new Error("Invalid successful retrieval documents.");
		}
		const seenDocumentIds = new Set<string>();
		const seenChunkIds = new Set<string>();
		const documents = row.documents.map((value, index) => {
			const document = exactObject(value, ["documentId", "rank", "score", "bestChunkId"], "retrieval document");
			const documentId = nonemptyString(document.documentId, "retrieval document ID");
			const bestChunkId = nonemptyString(document.bestChunkId, "retrieval chunk ID");
			if (!documentIds.has(documentId) || seenDocumentIds.has(documentId) || seenChunkIds.has(bestChunkId)
				|| document.rank !== index + 1 || !Number.isSafeInteger(document.rank)) {
				throw new Error("Invalid retrieval document.");
			}
			seenDocumentIds.add(documentId);
			seenChunkIds.add(bestChunkId);
			return { documentId, rank: document.rank, score: finiteNumber(document.score, "retrieval score"), bestChunkId };
		});
		const latencyMs = finiteNumber(row.latencyMs, "retrieval latency");
		if (latencyMs < 0) throw new Error("Invalid retrieval latency.");
		rows.push({ claimId: nonemptyString(row.claimId, "claim ID"), status, latencyMs, documents });
	}
	return rows;
}

function metrics(value: unknown, input: {
	readonly corpus: SciFactCorpusSource;
	readonly split: SciFactSplitSource;
	readonly indexFingerprint: string;
	readonly embedding: { readonly provider: string; readonly model: string };
	readonly rows: readonly SciFactRetrievalRunRow[];
}): void {
	const summary = exactObject(value, ["split", "sourceDigests", "indexFingerprint", "embedding", "depths", "versions", "counts", "metrics", "latencyMs"], "retrieval metrics");
	if (summary.split !== input.split.split || summary.indexFingerprint !== input.indexFingerprint) {
		throw new Error("Retrieval metrics identity mismatch.");
	}
	const sourceDigests = exactObject(summary.sourceDigests, ["manifestSha256", "queriesSha256", "qrelsSha256"], "retrieval source digests");
	if (sourceDigests.manifestSha256 !== input.corpus.manifestSha256 || sourceDigests.queriesSha256 !== input.split.queriesSha256 || sourceDigests.qrelsSha256 !== input.split.qrelsSha256) {
		throw new Error("Retrieval source digest mismatch.");
	}
	const embedding = exactObject(summary.embedding, ["provider", "model"], "retrieval embedding");
	if (embedding.provider !== input.embedding.provider || embedding.model !== input.embedding.model) {
		throw new Error("Retrieval embedding mismatch.");
	}
	const depths = exactObject(summary.depths, ["candidate", "document"], "retrieval depths");
	if (depths.candidate !== SCIFACT_CANDIDATE_DEPTH || depths.document !== SCIFACT_DOCUMENT_DEPTH) {
		throw new Error("Retrieval depth mismatch.");
	}
	const versions = exactObject(summary.versions, ["archivist", "irMeasures"], "retrieval versions");
	if (typeof versions.archivist !== "string" || versions.archivist.length === 0 || versions.irMeasures !== IR_MEASURES_VERSION) throw new Error("Invalid retrieval versions.");
	const counts = exactObject(summary.counts, ["total", "eligible", "excludedNoEvidence"], "retrieval counts");
	const eligible = input.rows.filter((row) => row.status === "success").length;
	if (counts.total !== input.split.queries.length || counts.eligible !== eligible || counts.excludedNoEvidence !== input.rows.length - eligible) {
		throw new Error("Retrieval count mismatch.");
	}
	const metricValues = exactObject(summary.metrics, ["recallAt1", "recallAt5", "recallAt10", "mrrAt10", "ndcgAt10"], "retrieval metric values");
	for (const value of Object.values(metricValues)) finiteNumber(value, "retrieval metric value");
	const latency = exactObject(summary.latencyMs, ["p50", "p95", "max"], "retrieval latency summary");
	const latencies = input.rows.filter((row): row is Extract<SciFactRetrievalRunRow, { status: "success" }> => row.status === "success").map((row) => row.latencyMs).sort((left, right) => left - right);
	const expected = latencies.length === 0 ? null : {
		p50: latencies[Math.ceil(latencies.length * 0.5) - 1],
		p95: latencies[Math.ceil(latencies.length * 0.95) - 1],
		max: latencies.at(-1),
	};
	if (latency.p50 !== (expected?.p50 ?? null) || latency.p95 !== (expected?.p95 ?? null) || latency.max !== (expected?.max ?? null)) {
		throw new Error("Retrieval latency summary mismatch.");
	}
}

export async function loadSciFactRetrievalRun(input: {
	readonly directory: string;
	readonly corpus: SciFactCorpusSource;
	readonly split: SciFactSplitSource;
	readonly indexFingerprint: string;
	readonly embedding: { readonly provider: string; readonly model: string };
}): Promise<LoadedSciFactRetrievalRun> {
	const directory = resolve(input.directory);
	const directoryStat = await lstat(directory);
	if (!directoryStat.isDirectory()) throw new Error("SciFact retrieval artifact path must be a directory.");
	const names = await readdir(directory);
	if (names.length !== 2 || !names.includes("run.jsonl") || !names.includes("metrics.json")) {
		throw new Error("SciFact retrieval directory must contain only run.jsonl and metrics.json.");
	}
	const runPath = resolve(directory, "run.jsonl");
	const metricsPath = resolve(directory, "metrics.json");
	const [runStat, metricsStat] = await Promise.all([lstat(runPath), lstat(metricsPath)]);
	if (!runStat.isFile() || !metricsStat.isFile()) throw new Error("SciFact retrieval artifacts must be regular files.");
	const [runBytes, metricsBytes] = await Promise.all([readFile(runPath), readFile(metricsPath)]);
	const rows = parseRun(runBytes, new Set(input.corpus.documents.map((document) => document.sourceId)));
	const rowsByClaimId = new Map<string, SciFactRetrievalRunRow>();
	for (const row of rows) {
		if (rowsByClaimId.has(row.claimId)) throw new Error(`Duplicate retrieval claim ID: ${row.claimId}.`);
		rowsByClaimId.set(row.claimId, row);
	}
	for (const query of input.split.queries) {
		const row = rowsByClaimId.get(query.queryId);
		if (!row) throw new Error(`Missing retrieval claim ID: ${query.queryId}.`);
		if ((query.relevantDocumentIds.length > 0) !== (row.status === "success")) {
			throw new Error(`Invalid retrieval status for claim ID: ${query.queryId}.`);
		}
	}
	if (rowsByClaimId.size !== input.split.queries.length) throw new Error("Unknown retrieval claim ID.");
	metrics(parseJson(metricsBytes, "retrieval metrics"), { ...input, rows });
	return { directory, runSha256: sha256(runBytes), metricsSha256: sha256(metricsBytes), rowsByClaimId, embedding: input.embedding };
}

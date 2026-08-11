import { lstat, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ArchivistContainer } from "../app/container.js";
import { assertSameFingerprint } from "../config/fingerprint.js";
import {
	calculateSciFactMetrics,
	IR_MEASURES_VERSION,
	type SciFactMetricInput,
	type SciFactMetrics,
} from "./scifact-metrics.js";
import {
	rankSciFactDocuments,
	type RankedSciFactDocument,
} from "./scifact-ranking.js";
import { matchSciFactCorpus } from "./scifact-setup.js";
import type {
	SciFactCorpusSource,
	SciFactSplitSource,
} from "./scifact-source.js";

export const SCIFACT_CANDIDATE_DEPTH = 100;
export const SCIFACT_DOCUMENT_DEPTH = 10;

interface SuccessfulRunRow {
	readonly claimId: string;
	readonly status: "success";
	readonly latencyMs: number;
	readonly documents: readonly RankedSciFactDocument[];
}

interface ExcludedRunRow {
	readonly claimId: string;
	readonly status: "excluded_no_evidence";
	readonly documents: readonly [];
}

export type SciFactRetrievalRunRow = SuccessfulRunRow | ExcludedRunRow;

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
	return error instanceof Error && "code" in error;
}

async function assertOutputDoesNotExist(outputDirectory: string): Promise<void> {
	try {
		await lstat(outputDirectory);
	} catch (error) {
		if (isNodeError(error) && error.code === "ENOENT") return;
		throw error;
	}
	throw new Error(`SciFact retrieval output already exists: ${outputDirectory}`);
}

function nearestRank(sorted: readonly number[], percentile: number): number | null {
	if (sorted.length === 0) return null;
	return sorted[Math.ceil(percentile * sorted.length) - 1] ?? null;
}

function metricInput(
	split: SciFactSplitSource,
	rows: readonly SciFactRetrievalRunRow[],
): SciFactMetricInput {
	const eligibleQueryIds = new Set(
		rows
			.filter((row): row is SuccessfulRunRow => row.status === "success")
			.map((row) => row.claimId),
	);
	return {
		qrels: split.queries.flatMap((query) =>
			eligibleQueryIds.has(query.queryId)
				? query.relevantDocumentIds.map((documentId) => ({
					queryId: query.queryId,
					documentId,
				}))
				: []),
		run: rows.flatMap((row) =>
			row.status === "success"
				? row.documents.map((document) => ({
					queryId: row.claimId,
					documentId: document.documentId,
					rank: document.rank,
				}))
				: []),
	};
}

function summary(input: {
	readonly corpus: SciFactCorpusSource;
	readonly split: SciFactSplitSource;
	readonly app: Pick<ArchivistContainer, "denseRetrieval">;
	readonly archivistVersion: string;
	readonly rows: readonly SciFactRetrievalRunRow[];
	readonly metrics: SciFactMetrics;
}) {
	const latencies = input.rows
		.filter((row): row is SuccessfulRunRow => row.status === "success")
		.map((row) => row.latencyMs)
		.sort((left, right) => left - right);
	const eligible = latencies.length;
	const excluded = input.rows.length - eligible;
	return {
		split: input.split.split,
		sourceDigests: {
			manifestSha256: input.corpus.manifestSha256,
			queriesSha256: input.split.queriesSha256,
			qrelsSha256: input.split.qrelsSha256,
		},
		indexFingerprint: input.app.denseRetrieval.fingerprint.value,
		embedding: {
			provider: input.app.denseRetrieval.provider,
			model: input.app.denseRetrieval.model,
		},
		depths: { candidate: SCIFACT_CANDIDATE_DEPTH, document: SCIFACT_DOCUMENT_DEPTH },
		versions: {
			archivist: input.archivistVersion,
			irMeasures: IR_MEASURES_VERSION,
		},
		counts: {
			total: input.rows.length,
			eligible,
			excludedNoEvidence: excluded,
		},
		metrics: input.metrics,
		latencyMs: {
			p50: nearestRank(latencies, 0.5),
			p95: nearestRank(latencies, 0.95),
			max: latencies.at(-1) ?? null,
		},
	};
}

export async function runSciFactRetrieval(input: {
	readonly corpus: SciFactCorpusSource;
	readonly split: SciFactSplitSource;
	readonly app: Pick<ArchivistContainer, "registry" | "denseRetrieval">;
	readonly outputDirectory: string;
	readonly confirmProviderCost: boolean;
	readonly archivistVersion: string;
	readonly calculateMetrics?: typeof calculateSciFactMetrics;
	readonly now?: () => number;
}): Promise<
	| { readonly kind: "confirmation_required"; readonly eligible: number; readonly excluded: number }
	| { readonly kind: "completed"; readonly eligible: number; readonly excluded: number }
> {
	await assertOutputDoesNotExist(input.outputDirectory);
	assertSameFingerprint(
		await input.app.registry.readFingerprint(),
		input.app.denseRetrieval.fingerprint,
	);
	const active = await input.app.registry.listManagedActiveVersions();
	const { sourceIdByVersionId } = matchSciFactCorpus(input.corpus, active, true);
	const eligible = input.split.queries.filter(
		(query) => query.relevantDocumentIds.length > 0,
	).length;
	const excluded = input.split.queries.length - eligible;

	if (!input.confirmProviderCost) {
		return { kind: "confirmation_required", eligible, excluded };
	}

	const now = input.now ?? (() => performance.now());
	const rows: SciFactRetrievalRunRow[] = [];
	for (const query of input.split.queries) {
		if (query.relevantDocumentIds.length === 0) {
			rows.push({
				claimId: query.queryId,
				status: "excluded_no_evidence",
				documents: [],
			});
			continue;
		}

		const startedAt = now();
		const hits = await input.app.denseRetrieval.search(query.text, SCIFACT_CANDIDATE_DEPTH);
		const documents = rankSciFactDocuments(hits, sourceIdByVersionId, SCIFACT_DOCUMENT_DEPTH);
		const latencyMs = now() - startedAt;
		if (!Number.isFinite(latencyMs) || latencyMs < 0) {
			throw new RangeError("SciFact retrieval latency must be finite and non-negative.");
		}
		rows.push({ claimId: query.queryId, status: "success", latencyMs, documents });
	}

	const calculateMetrics = input.calculateMetrics ?? calculateSciFactMetrics;
	const metrics = await calculateMetrics(metricInput(input.split, rows));
	const metricsSummary = summary({
		corpus: input.corpus,
		split: input.split,
		app: input.app,
		archivistVersion: input.archivistVersion,
		rows,
		metrics,
	});
	const runJsonLines = `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
	const metricsJson = `${JSON.stringify(metricsSummary, null, 2)}\n`;

	await mkdir(input.outputDirectory);
	await Promise.all([
		writeFile(join(input.outputDirectory, "run.jsonl"), runJsonLines, { flag: "wx" }),
		writeFile(join(input.outputDirectory, "metrics.json"), metricsJson, { flag: "wx" }),
	]);

	return { kind: "completed", eligible, excluded };
}

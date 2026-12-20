import { mkdir, readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { ArchivistContainer } from "../../src/app/container.js";
import { createLayer2Fingerprint } from "../../src/config/fingerprint.js";
import type {
	ChunkId,
	DocumentId,
	IndexFingerprintV2,
	ReadyDocumentVersion,
	VectorHit,
	VersionId,
} from "../../src/domain/contracts.js";
import type {
	SciFactMetricInput,
	SciFactMetrics,
} from "../../src/evaluation/scifact-metrics.js";
import {
	SCIFACT_CANDIDATE_DEPTH,
	SCIFACT_DOCUMENT_DEPTH,
	runSciFactRetrieval,
} from "../../src/evaluation/scifact-retrieval.js";
import type {
	SciFactCorpusSource,
	SciFactSplitSource,
} from "../../src/evaluation/scifact-source.js";
import { temporaryDirectory } from "../helpers.js";

const fingerprint = createLayer2Fingerprint();
it("exports the fixed SciFact retrieval depths", () => {
	expect(SCIFACT_CANDIDATE_DEPTH).toBe(100);
	expect(SCIFACT_DOCUMENT_DEPTH).toBe(10);
});

const metrics: SciFactMetrics = {
	recallAt1: 0.1,
	recallAt5: 0.5,
	recallAt10: 0.75,
	mrrAt10: 0.25,
	ndcgAt10: 0.4,
};

function readyVersion(sourceId: string): ReadyDocumentVersion {
	return {
		batchLabel: "Fixture",
		documentId: `document-${sourceId}` as DocumentId,
		versionId: `version-${sourceId}` as VersionId,
		mnemonic: `mnemonic-${sourceId}`,
		normalizedName: `${sourceId}.md`,
		displayName: `${sourceId}.md`,
		contentHash: `content-hash-${sourceId}`,
		mediaType: "text/markdown",
		expectedChunkCount: 1,
		indexFingerprint: fingerprint.value,
		state: "ready",
		actualChunkCount: 1,
	};
}

function hit(sourceId: string, score: number, text = `corpus text ${sourceId}`): VectorHit {
	return {
		rowId: `row-${sourceId}`,
		documentId: `ignored-${sourceId}` as DocumentId,
		versionId: `version-${sourceId}` as VersionId,
		chunkId: `chunk-${sourceId.padStart(2, "0")}` as ChunkId,
		text,
		headingPath: [],
		characterStart: 0,
		characterEnd: text.length,
		lineStart: 1,
		lineEnd: 1,
		contentHash: `private-hit-hash-${sourceId}`,
		chunkingVersion: fingerprint.chunkingVersion,
		indexFingerprint: fingerprint.value,
		score,
	};
}

async function fixture(documentCount = 11): Promise<{
	readonly corpus: SciFactCorpusSource;
	readonly split: SciFactSplitSource;
	readonly active: readonly ReadyDocumentVersion[];
	readonly outputDirectory: string;
}> {
	const root = await temporaryDirectory("scifact-retrieval-");
	const documents = Array.from({ length: documentCount }, (_, index) => {
		const sourceId = String(index + 1);
		return {
			sourceId,
			normalizedName: `${sourceId}.md`,
			absolutePath: join(root, "corpus", `${sourceId}.md`),
			contentHash: `content-hash-${sourceId}`,
		};
	});
	return {
		corpus: {
			root,
			documents,
			batches: [documents.map((document) => document.absolutePath)],
			manifestSha256: "manifest-sha256",
		},
		split: {
			split: "smoke",
			queries: [
				{
					queryId: "100",
					text: "eligible private claim",
					relevantDocumentIds: ["1", String(documentCount)],
				},
				{
					queryId: "200",
					text: "no evidence private claim",
					relevantDocumentIds: [],
				},
			],
			queriesSha256: "queries-sha256",
			qrelsSha256: "qrels-sha256",
		},
		active: documents.map((document) => readyVersion(document.sourceId)),
		outputDirectory: join(root, "output"),
	};
}

function fakeApp(input: {
	readonly active: readonly ReadyDocumentVersion[];
	readonly hits?: readonly VectorHit[];
	readonly registryFingerprint?: Omit<IndexFingerprintV2, "value"> & { readonly value: string };
	readonly searchError?: Error;
}) {
	const searchCalls: { readonly text: string; readonly limit: number }[] = [];
	let fingerprintReads = 0;
	let activeReads = 0;
	const denseRetrieval = {
		provider: "fake" as const,
		model: "fixture-dense-model",
		fingerprint,
		credential: "private-provider-credential",
		async search(text: string, limit: number): Promise<readonly VectorHit[]> {
			searchCalls.push({ text, limit });
			if (input.searchError !== undefined) throw input.searchError;
			return input.hits ?? [];
		},
	};
	const app = {
		registry: {
			async readFingerprint() {
				fingerprintReads += 1;
				return input.registryFingerprint ?? fingerprint;
			},
			async listManagedActiveVersions() {
				activeReads += 1;
				return input.active;
			},
		},
		denseRetrieval,
	} as unknown as Pick<ArchivistContainer, "registry" | "denseRetrieval">;
	return {
		app,
		searchCalls,
		fingerprintReads: () => fingerprintReads,
		activeReads: () => activeReads,
	};
}

function baseInput(
	data: Awaited<ReturnType<typeof fixture>>,
	app: Pick<ArchivistContainer, "registry" | "denseRetrieval">,
) {
	return {
		corpus: data.corpus,
		split: data.split,
		app,
		outputDirectory: data.outputDirectory,
		confirmProviderCost: true,
		archivistVersion: "9.8.7",
	};
}

it("validates integrity but makes no dense or metric call without cost confirmation", async () => {
	const data = await fixture();
	const { app, searchCalls } = fakeApp({ active: data.active });
	const calculateMetrics = vi.fn(async (): Promise<SciFactMetrics> => metrics);

	await expect(runSciFactRetrieval({
		...baseInput(data, app),
		confirmProviderCost: false,
		calculateMetrics,
	})).resolves.toEqual({ kind: "confirmation_required", eligible: 1, excluded: 1 });

	expect(searchCalls).toEqual([]);
	expect(calculateMetrics).not.toHaveBeenCalled();
	await expect(stat(data.outputDirectory)).rejects.toMatchObject({ code: "ENOENT" });
});

it("rejects a registry and dense fingerprint mismatch before searching", async () => {
	const data = await fixture();
	const { app, searchCalls } = fakeApp({
		active: data.active,
		registryFingerprint: { ...fingerprint, value: "wrong-fingerprint" },
	});
	const calculateMetrics = vi.fn(async (): Promise<SciFactMetrics> => metrics);

	await expect(runSciFactRetrieval({
		...baseInput(data, app),
		calculateMetrics,
	})).rejects.toMatchObject({ code: "ARCHIVIST_FINGERPRINT_MISMATCH" });

	expect(searchCalls).toEqual([]);
	expect(calculateMetrics).not.toHaveBeenCalled();
});

it("rejects a stale active-version fingerprint before dense retrieval, metrics, or output", async () => {
	const data = await fixture();
	const active = data.active.map((version, index) => index === 0
		? { ...version, indexFingerprint: "stale-fingerprint" }
		: version);
	const { app, searchCalls } = fakeApp({ active });
	const calculateMetrics = vi.fn(async (): Promise<SciFactMetrics> => metrics);

	await expect(runSciFactRetrieval({
		...baseInput(data, app),
		calculateMetrics,
	})).rejects.toThrow();

	expect(searchCalls).toEqual([]);
	expect(calculateMetrics).not.toHaveBeenCalled();
	await expect(stat(data.outputDirectory)).rejects.toMatchObject({ code: "ENOENT" });
});

it("requires the complete active corpus before confirmation or provider work", async () => {
	const data = await fixture();
	const { app, searchCalls } = fakeApp({ active: data.active.slice(1) });
	const calculateMetrics = vi.fn(async (): Promise<SciFactMetrics> => metrics);

	await expect(runSciFactRetrieval({
		...baseInput(data, app),
		confirmProviderCost: false,
		calculateMetrics,
	})).rejects.toThrow("SciFact corpus is incomplete.");

	expect(searchCalls).toEqual([]);
	expect(calculateMetrics).not.toHaveBeenCalled();
	await expect(stat(data.outputDirectory)).rejects.toMatchObject({ code: "ENOENT" });
});

it("retrieves eligible claims at depth 100, ranks 10 active documents, and writes only redacted outputs", async () => {
	const data = await fixture();
	const corpusSecret = "private corpus sentence that must not be serialized";
	const hits = [
		{
			...hit("inactive", 200, corpusSecret),
			versionId: "inactive-version" as VersionId,
		},
		{
			...hit("1", 100, corpusSecret),
			vector: ["private-vector-marker"],
		} as unknown as VectorHit,
		...Array.from({ length: 10 }, (_, index) =>
			hit(String(index + 2), 99 - index)),
	];
	const { app, searchCalls } = fakeApp({ active: data.active, hits });
	const metricInputs: SciFactMetricInput[] = [];
	const calculateMetrics = vi.fn(async (input: SciFactMetricInput): Promise<SciFactMetrics> => {
		metricInputs.push(input);
		return metrics;
	});
	const times = [1_000, 1_037];

	await expect(runSciFactRetrieval({
		...baseInput(data, app),
		calculateMetrics,
		now: () => times.shift()!,
	})).resolves.toEqual({ kind: "completed", eligible: 1, excluded: 1 });

	expect(searchCalls).toEqual([{ text: "eligible private claim", limit: 100 }]);
	expect(metricInputs).toEqual([{
		qrels: [
			{ queryId: "100", documentId: "1" },
			{ queryId: "100", documentId: "11" },
		],
		run: Array.from({ length: 10 }, (_, index) => ({
			queryId: "100",
			documentId: String(index + 1),
			rank: index + 1,
		})),
	}]);

	const runText = await readFile(join(data.outputDirectory, "run.jsonl"), "utf8");
	const metricsText = await readFile(join(data.outputDirectory, "metrics.json"), "utf8");
	const runRows = runText.trimEnd().split("\n").map((line) => JSON.parse(line));
	expect(runText.endsWith("\n")).toBe(true);
	expect(metricsText.endsWith("\n")).toBe(true);
	expect(runRows).toEqual([
		{
			claimId: "100",
			status: "success",
			latencyMs: 37,
			documents: Array.from({ length: 10 }, (_, index) => ({
				documentId: String(index + 1),
				rank: index + 1,
				score: 100 - index,
				bestChunkId: `chunk-${String(index + 1).padStart(2, "0")}`,
			})),
		},
		{ claimId: "200", status: "excluded_no_evidence", documents: [] },
	]);
	expect(JSON.parse(metricsText)).toEqual({
		split: "smoke",
		sourceDigests: {
			manifestSha256: "manifest-sha256",
			queriesSha256: "queries-sha256",
			qrelsSha256: "qrels-sha256",
		},
		indexFingerprint: fingerprint.value,
		embedding: { provider: "fake", model: "fixture-dense-model" },
		depths: { candidate: 100, document: 10 },
		versions: { archivist: "9.8.7", irMeasures: "0.4.3" },
		counts: { total: 2, eligible: 1, excludedNoEvidence: 1 },
		metrics,
		latencyMs: { p50: 37, p95: 37, max: 37 },
	});
	expect(await readdir(data.outputDirectory)).toEqual(["metrics.json", "run.jsonl"]);
	for (const privateValue of [
		"eligible private claim",
		"no evidence private claim",
		corpusSecret,
		"private-hit-hash-1",
		"private-provider-credential",
		"private-vector-marker",
	]) {
		expect(runText).not.toContain(privateValue);
		expect(metricsText).not.toContain(privateValue);
	}
});

it("uses nearest-rank P50 and P95 over sorted eligible latencies", async () => {
	const data = await fixture(1);
	const split: SciFactSplitSource = {
		...data.split,
		queries: [9, 1, 5, 3, 2].map((_latency, index) => ({
			queryId: String(index + 1),
			text: `claim-${index + 1}`,
			relevantDocumentIds: ["1"],
		})),
	};
	const { app } = fakeApp({ active: data.active });
	const times = [0, 9, 100, 101, 200, 205, 300, 303, 400, 402];

	await runSciFactRetrieval({
		...baseInput({ ...data, split }, app),
		split,
		calculateMetrics: async () => metrics,
		now: () => times.shift()!,
	});

	const summary = JSON.parse(await readFile(join(data.outputDirectory, "metrics.json"), "utf8"));
	expect(summary.latencyMs).toEqual({ p50: 3, p95: 9, max: 9 });
});

it("rejects a backward injected retrieval duration before metrics or output", async () => {
	const data = await fixture();
	const { app } = fakeApp({ active: data.active });
	let metricsCalls = 0;
	const calculateMetrics = async (): Promise<SciFactMetrics> => {
		metricsCalls += 1;
		return metrics;
	};
	const times = [100, 99];

	await expect(runSciFactRetrieval({
		...baseInput(data, app),
		calculateMetrics,
		now: () => times.shift()!,
	})).rejects.toThrow("SciFact retrieval latency must be finite and non-negative.");

	expect(metricsCalls).toBe(0);
	await expect(stat(data.outputDirectory)).rejects.toMatchObject({ code: "ENOENT" });
});

it("rejects a non-finite injected retrieval duration before metrics or output", async () => {
	const data = await fixture();
	const { app } = fakeApp({ active: data.active });
	let metricsCalls = 0;
	const calculateMetrics = async (): Promise<SciFactMetrics> => {
		metricsCalls += 1;
		return metrics;
	};
	const times = [100, Number.NaN];

	await expect(runSciFactRetrieval({
		...baseInput(data, app),
		calculateMetrics,
		now: () => times.shift()!,
	})).rejects.toThrow("SciFact retrieval latency must be finite and non-negative.");

	expect(metricsCalls).toBe(0);
	await expect(stat(data.outputDirectory)).rejects.toMatchObject({ code: "ENOENT" });
});

it("leaves no output directory when retrieval or metrics fails", async () => {
	const retrievalData = await fixture();
	const retrieval = fakeApp({ active: retrievalData.active, searchError: new Error("retrieval failed") });
	const retrievalMetrics = vi.fn(async (): Promise<SciFactMetrics> => metrics);

	await expect(runSciFactRetrieval({
		...baseInput(retrievalData, retrieval.app),
		calculateMetrics: retrievalMetrics,
	})).rejects.toThrow("retrieval failed");
	expect(retrievalMetrics).not.toHaveBeenCalled();
	await expect(stat(retrievalData.outputDirectory)).rejects.toMatchObject({ code: "ENOENT" });

	const metricsData = await fixture();
	const metricRun = fakeApp({ active: metricsData.active });
	await expect(runSciFactRetrieval({
		...baseInput(metricsData, metricRun.app),
		calculateMetrics: async () => {
			throw new Error("metrics failed");
		},
	})).rejects.toThrow("metrics failed");
	await expect(stat(metricsData.outputDirectory)).rejects.toMatchObject({ code: "ENOENT" });
});

it("rejects an existing output path before registry or dense work", async () => {
	const data = await fixture();
	const { app, searchCalls, fingerprintReads, activeReads } = fakeApp({ active: data.active });
	const calculateMetrics = vi.fn(async (): Promise<SciFactMetrics> => metrics);
	await mkdir(data.outputDirectory);

	await expect(runSciFactRetrieval({
		...baseInput(data, app),
		calculateMetrics,
	})).rejects.toThrow(/already exists/u);

	expect(fingerprintReads()).toBe(0);
	expect(activeReads()).toBe(0);
	expect(searchCalls).toEqual([]);
	expect(calculateMetrics).not.toHaveBeenCalled();
});

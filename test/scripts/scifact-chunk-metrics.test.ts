import { expect, it } from "vitest";
import { summarizeChunkRun, type DocumentResult } from "../../scripts/scifact-chunk-metrics.ts";

const maxTokens = 1024 as const;

it("returns zero metrics for an empty run", () => {
	expect(summarizeChunkRun(maxTokens, [])).toEqual({
		maxTokens,
		documentCount: 0,
		workerFailures: 0,
		chunkCount: 0,
		singleChunkDocuments: 0,
		tokenP50: 0,
		tokenP90: 0,
		tokenP99: 0,
		tokenMax: 0,
		chunksBelow64Tokens: 0,
		chunksBelow128Tokens: 0,
	});
});

it("uses nearest-rank percentile boundaries over sorted token counts", () => {
	const documents: readonly DocumentResult[] = [
		{ ok: true, tokenCounts: [1, 2, 3, 4, 5] },
		{ ok: true, tokenCounts: [6, 7, 8, 9, 10] },
	];

	expect(summarizeChunkRun(maxTokens, documents)).toMatchObject({
		tokenP50: 5,
		tokenP90: 9,
		tokenP99: 10,
		tokenMax: 10,
	});
});

it("counts failed documents separately from successful document metrics", () => {
	const summary = summarizeChunkRun(maxTokens, [
		{ ok: true, tokenCounts: [100] },
		{ ok: false },
		{ ok: true, tokenCounts: [200, 300] },
	]);

	expect(summary).toMatchObject({
		documentCount: 3,
		workerFailures: 1,
		chunkCount: 3,
		singleChunkDocuments: 1,
	});
});

it("counts documents that produced exactly one chunk", () => {
	const summary = summarizeChunkRun(maxTokens, [
		{ ok: true, tokenCounts: [20] },
		{ ok: true, tokenCounts: [20, 21] },
		{ ok: true, tokenCounts: [] },
	]);

	expect(summary.singleChunkDocuments).toBe(1);
});

it("counts only chunks strictly below the tiny-chunk thresholds", () => {
	const summary = summarizeChunkRun(maxTokens, [
		{ ok: true, tokenCounts: [63, 64, 127, 128] },
	]);

	expect(summary).toMatchObject({
		chunksBelow64Tokens: 1,
		chunksBelow128Tokens: 3,
	});
});

it("serializes summary properties in the required stable order", () => {
	const summary = summarizeChunkRun(512, [{ ok: true, tokenCounts: [12] }]);

	expect(JSON.stringify(summary)).toBe(
		'{"maxTokens":512,"documentCount":1,"workerFailures":0,"chunkCount":1,"singleChunkDocuments":1,"tokenP50":12,"tokenP90":12,"tokenP99":12,"tokenMax":12,"chunksBelow64Tokens":1,"chunksBelow128Tokens":1}',
	);
});

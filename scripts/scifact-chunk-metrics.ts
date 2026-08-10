export type DocumentResult =
	| { readonly ok: true; readonly tokenCounts: readonly number[] }
	| { readonly ok: false };

export interface ChunkSizeSummary {
	readonly maxTokens: 512 | 768 | 1024 | 1536;
	readonly documentCount: number;
	readonly workerFailures: number;
	readonly chunkCount: number;
	readonly singleChunkDocuments: number;
	readonly tokenP50: number;
	readonly tokenP90: number;
	readonly tokenP99: number;
	readonly tokenMax: number;
	readonly chunksBelow64Tokens: number;
	readonly chunksBelow128Tokens: number;
}

function nearestRank(sortedTokenCounts: readonly number[], percentile: number): number {
	if (sortedTokenCounts.length === 0) return 0;
	const index = Math.ceil(percentile * sortedTokenCounts.length) - 1;
	return sortedTokenCounts[index] ?? 0;
}

export function summarizeChunkRun(
	maxTokens: 512 | 768 | 1024 | 1536,
	documents: readonly DocumentResult[],
): ChunkSizeSummary {
	const successfulDocuments = documents.filter((document) => document.ok);
	const tokenCounts = successfulDocuments.flatMap((document) => document.tokenCounts);
	const sortedTokenCounts = [...tokenCounts].sort((left, right) => left - right);

	return {
		maxTokens,
		documentCount: documents.length,
		workerFailures: documents.length - successfulDocuments.length,
		chunkCount: tokenCounts.length,
		singleChunkDocuments: successfulDocuments.filter((document) => document.tokenCounts.length === 1).length,
		tokenP50: nearestRank(sortedTokenCounts, 0.5),
		tokenP90: nearestRank(sortedTokenCounts, 0.9),
		tokenP99: nearestRank(sortedTokenCounts, 0.99),
		tokenMax: sortedTokenCounts[sortedTokenCounts.length - 1] ?? 0,
		chunksBelow64Tokens: tokenCounts.filter((tokenCount) => tokenCount < 64).length,
		chunksBelow128Tokens: tokenCounts.filter((tokenCount) => tokenCount < 128).length,
	};
}

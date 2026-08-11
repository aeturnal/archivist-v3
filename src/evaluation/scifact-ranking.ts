import type { VectorHit, VersionId } from "../domain/contracts.js";

export interface RankedSciFactDocument {
	readonly documentId: string;
	readonly rank: number;
	readonly score: number;
	readonly bestChunkId: string;
}

interface BestDocumentHit {
	readonly documentId: string;
	readonly score: number;
	readonly bestChunkId: string;
}

function assertDocumentLimit(documentLimit: number): void {
	if (!Number.isSafeInteger(documentLimit) || documentLimit < 0) {
		throw new RangeError("SciFact document limit must be a non-negative safe integer.");
	}
}

function numericSort(left: BestDocumentHit, right: BestDocumentHit): number {
	return Number(left.documentId) - Number(right.documentId);
}

function isBetterChunk(hit: VectorHit, current: BestDocumentHit): boolean {
	return hit.score > current.score
		|| (hit.score === current.score && hit.chunkId < current.bestChunkId);
}

export function rankSciFactDocuments(
	hits: readonly VectorHit[],
	sourceIdByVersionId: ReadonlyMap<VersionId, string>,
	documentLimit: number,
): readonly RankedSciFactDocument[] {
	assertDocumentLimit(documentLimit);

	const bestByDocumentId = new Map<string, BestDocumentHit>();
	for (const hit of hits) {
		if (!Number.isFinite(hit.score)) {
			throw new RangeError("SciFact hit scores must be finite.");
		}
		const documentId = sourceIdByVersionId.get(hit.versionId);
		if (documentId === undefined) continue;

		const current = bestByDocumentId.get(documentId);
		if (current === undefined || isBetterChunk(hit, current)) {
			bestByDocumentId.set(documentId, {
				documentId,
				score: hit.score,
				bestChunkId: hit.chunkId,
			});
		}
	}

	return [...bestByDocumentId.values()]
		.sort((left, right) => right.score - left.score || numericSort(left, right))
		.slice(0, documentLimit)
		.map((document, index) => ({
			documentId: document.documentId,
			rank: index + 1,
			score: document.score,
			bestChunkId: document.bestChunkId,
		}));
}

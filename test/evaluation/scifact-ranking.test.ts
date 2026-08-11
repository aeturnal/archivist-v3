import { expect, it } from "vitest";
import type {
	ChunkId,
	DocumentId,
	VectorHit,
	VersionId,
} from "../../src/domain/contracts.js";
import { rankSciFactDocuments } from "../../src/evaluation/scifact-ranking.js";

function hit(
	rowId: string,
	documentId: string,
	versionId: string,
	chunkId: string,
	score: number,
): VectorHit {
	return {
		rowId,
		documentId: documentId as DocumentId,
		versionId: versionId as VersionId,
		chunkId: chunkId as ChunkId,
		text: `Text for ${chunkId}`,
		headingPath: [],
		characterStart: 0,
		characterEnd: 1,
		lineStart: 1,
		lineEnd: 1,
		contentHash: `hash-${rowId}`,
		chunkingVersion: "docling-hybrid-v1",
		indexFingerprint: "fingerprint",
		score,
	};
}

it("filters inactive versions and ranks collapsed SciFact documents deterministically", () => {
	const hits = [
		hit("inactive", "1", "inactive-version", "chunk-z", 1),
		hit("doc-2-later", "ignored", "active-version-2", "chunk-c", 0.8),
		hit("doc-2-first", "ignored", "active-version-2", "chunk-b", 0.9),
		hit("doc-2-tie", "ignored", "active-version-2", "chunk-a", 0.9),
		hit("doc-10", "ignored", "active-version-10", "chunk-b", 0.9),
		hit("doc-3", "ignored", "active-version-3", "chunk-d", 0.7),
	] satisfies readonly VectorHit[];
	const active = new Map<VersionId, string>([
		["active-version-2" as VersionId, "2"],
		["active-version-10" as VersionId, "10"],
		["active-version-3" as VersionId, "3"],
	]);

	expect(rankSciFactDocuments(hits, active, 2)).toEqual([
		{ documentId: "2", rank: 1, score: 0.9, bestChunkId: "chunk-a" },
		{ documentId: "10", rank: 2, score: 0.9, bestChunkId: "chunk-b" },
	]);
});

it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
	"rejects a non-finite hit score",
	(score) => {
		const hits = [hit("bad-score", "2", "active-version", "chunk-a", score)];
		const active = new Map<VersionId, string>([["active-version" as VersionId, "2"]]);

		expect(() => rankSciFactDocuments(hits, active, 1)).toThrow(RangeError);
	},
);

it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
	"rejects an invalid document limit",
	(documentLimit) => {
		expect(() => rankSciFactDocuments([], new Map<VersionId, string>(), documentLimit)).toThrow(
			RangeError,
		);
	},
);

import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import type { DoclingChunkCandidate } from "../../src/documents/docling-protocol.js";
import { buildChunkDrafts } from "../../src/documents/docling-chunks.js";
import type { VersionId } from "../../src/domain/contracts.js";

const versionId = "ver-1" as VersionId;

function candidate(
	sourceText: string,
	tokenCount = 1,
	overrides: Partial<DoclingChunkCandidate> = {},
): DoclingChunkCandidate {
	return {
		sourceText,
		embeddingText: sourceText,
		headingPath: [],
		docItemRefs: [],
		tokenCount,
		...overrides,
	};
}

function expectedChunkId(
	version: VersionId,
	ordinal: number,
	sourceText: string,
): string {
	return createHash("sha256")
		.update(`${version}\0${ordinal}\0${sourceText}`)
		.digest("hex")
		.slice(0, 32);
}

it("builds stable IDs from version, ordinal, and source text", () => {
	const [draft] = buildChunkDrafts(
		[candidate("First"), candidate("Second")],
		versionId,
		10,
	);

	expect(draft?.chunkId).toBe(expectedChunkId(versionId, 0, "First"));
	expect(draft?.versionId).toBe(versionId);
	expect(draft?.tokenCount).toBe(1);
});

it("uses the ordinal to distinguish duplicate source text", () => {
	const drafts = buildChunkDrafts(
		[candidate("Same"), candidate("Same")],
		versionId,
		10,
	);

	expect(drafts.map((draft) => draft.chunkId)).toEqual([
		expectedChunkId(versionId, 0, "Same"),
		expectedChunkId(versionId, 1, "Same"),
	]);
	expect(drafts[0]?.chunkId).not.toBe(drafts[1]?.chunkId);
});

it("preserves Unicode text and counts UTF-16 stream offsets", () => {
	const drafts = buildChunkDrafts(
		[candidate("😀a"), candidate("é")],
		versionId,
		10,
	);

	expect(drafts).toMatchObject([
		{ text: "😀a", characterStart: 0, characterEnd: 3, lineStart: 1, lineEnd: 1 },
		{ text: "é", characterStart: 5, characterEnd: 6, lineStart: 3, lineEnd: 3 },
	]);
});

it("assigns multiline coordinates in the virtual canonical stream", () => {
	const drafts = buildChunkDrafts(
		[candidate("one\ntwo"), candidate("three\nfour")],
		versionId,
		10,
	);

	expect(drafts).toMatchObject([
		{ characterStart: 0, characterEnd: 7, lineStart: 1, lineEnd: 2 },
		{ characterStart: 9, characterEnd: 19, lineStart: 4, lineEnd: 5 },
	]);
});

it("returns no drafts for empty candidates", () => {
	expect(buildChunkDrafts([], versionId, 10)).toEqual([]);
});

it("preserves each candidate's validated contextualized token count", () => {
	expect(
		buildChunkDrafts([candidate("First", 2), candidate("Second", 3)], versionId, 10)
			.map((draft) => draft.tokenCount),
	).toEqual([2, 3]);
});

it("rejects candidates above the token limit", () => {
	expect(() =>
		buildChunkDrafts([candidate("Too large", 11)], versionId, 10),
	).toThrow(/maxTokens/);
});

it("uses the exact source-text join as the virtual canonical stream", () => {
	const candidates = [
		candidate("alpha\nbeta", 2, { embeddingText: "Heading\nalpha\nbeta", headingPath: ["Heading"] }),
		candidate("gamma", 3, { embeddingText: "gamma", headingPath: ["Other"] }),
	];
	const drafts = buildChunkDrafts(candidates, versionId, 10);
	const stream = candidates.map((item) => item.sourceText).join("\n\n");

	expect(
		drafts.map((draft) => stream.slice(draft.characterStart, draft.characterEnd)),
	).toEqual(candidates.map((item) => item.sourceText));
	expect(drafts.map((draft) => draft.embeddingText)).toEqual(
		candidates.map((item) => item.embeddingText),
	);
	expect(drafts.map((draft) => draft.headingPath)).toEqual(
		candidates.map((item) => item.headingPath),
	);
});

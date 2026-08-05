import { expect, it } from "vitest";
import type { VersionId } from "../../src/domain/contracts.js";
import { chunkMarkdown } from "../../src/documents/chunker.js";
import { normalizeText } from "../../src/documents/text.js";

const versionId = "ver_1" as VersionId;

it("replaces invalid UTF-8 and canonicalizes every newline form", () => {
	expect(
		normalizeText(new Uint8Array([0x61, 0x0d, 0x0a, 0xff, 0x0d, 0x62, 0x0a])),
	).toEqual({ text: "a\n�\nb\n" });
});

it("normalizes heading coordinates to half-open characters and inclusive lines", () => {
	const chunks = chunkMarkdown("# Alpha\r\nOne\r\n## Beta\r\nTwo", versionId);

	expect(chunks).toHaveLength(2);
	expect(chunks[0]).toMatchObject({
		headingPath: ["Alpha"],
		text: "# Alpha\nOne\n",
		characterStart: 0,
		characterEnd: 12,
		lineStart: 1,
		lineEnd: 2,
		chunkingVersion: "heading-v1",
	});
	expect(chunks[1]).toMatchObject({
		headingPath: ["Alpha", "Beta"],
		text: "## Beta\nTwo",
		characterStart: 12,
		characterEnd: 23,
		lineStart: 3,
		lineEnd: 4,
	});
});

it("tracks heading hierarchy and resets it when a shallower heading starts", () => {
	const chunks = chunkMarkdown(
		"# Alpha\nA\n## Beta\nB\n### Gamma\nC\n# Delta\nD",
		versionId,
	);

	expect(chunks.map((chunk) => chunk.headingPath)).toEqual([
		["Alpha"],
		["Alpha", "Beta"],
		["Alpha", "Beta", "Gamma"],
		["Delta"],
	]);
});

it("derives a stable chunk ID from the version and normalized character range", () => {
	const [chunk] = chunkMarkdown("# Alpha\nOne", versionId);

	expect(chunk?.chunkId).toBe("af4e2da49fc28b07f5bdb6b894530f58");
});

it("starts a separate chunk when a heading changes", () => {
	const chunks = chunkMarkdown("# Alpha\nOne\n# Beta\nTwo", versionId);

	expect(chunks.map((chunk) => chunk.text)).toEqual([
		"# Alpha\nOne\n",
		"# Beta\nTwo",
	]);
});

it("does not split a section at exactly 1,800 characters", () => {
	const text = `# Long\n${"x".repeat(1_793)}`;

	const chunks = chunkMarkdown(text, versionId);

	expect(chunks).toHaveLength(1);
	expect(chunks[0]).toMatchObject({ characterStart: 0, characterEnd: 1_800 });
});

it("splits an oversized section at the last eligible whitespace", () => {
	const text = `# Long\n${"x".repeat(1_792)} tail`;

	const chunks = chunkMarkdown(text, versionId);

	expect(chunks).toHaveLength(2);
	expect(
		chunks.map((chunk) => [chunk.characterStart, chunk.characterEnd]),
	).toEqual([
		[0, 1_800],
		[1_800, 1_804],
	]);
	expect(chunks.map((chunk) => chunk.text)).toEqual([
		`${"# Long\n"}${"x".repeat(1_792)} `,
		"tail",
	]);
});

it("hard-splits when the only whitespace would create a chunk below 400 characters", () => {
	const text = `# Long\n${"x".repeat(391)} ${"y".repeat(1_501)}`;

	const chunks = chunkMarkdown(text, versionId);

	expect(chunks).toHaveLength(2);
	expect(
		chunks.map((chunk) => [chunk.characterStart, chunk.characterEnd]),
	).toEqual([
		[0, 1_800],
		[1_800, 1_900],
	]);
});

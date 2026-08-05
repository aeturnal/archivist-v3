import { expect, it } from "vitest";
import type { VersionId } from "../../src/domain/contracts.js";
import {
	chunkMarkdownAtomicV2,
	type ChunkDraft,
} from "../../src/documents/chunker.js";

const versionId = "ver_atomic" as VersionId;

function atomicChunks(text: string): readonly ChunkDraft[] {
	return chunkMarkdownAtomicV2(text, versionId);
}

it("keeps a fenced block whole when it exceeds the target", () => {
	const fence = `~~~ts\n${"const x = 1;\n".repeat(170)}~~~\n`;
	const chunks = atomicChunks(`# Code\n${fence}After\n`);
	const fenceChunk = chunks.find((chunk) => chunk.text.includes("~~~ts"));

	expect(chunks.filter((chunk) => chunk.text.includes("~~~ts"))).toHaveLength(1);
	expect(fenceChunk?.text).toContain(fence);
	expect(fenceChunk?.text.length).toBeGreaterThan(1_800);
});

it("keeps a table whole and has zero overlap with stable coordinates", () => {
	const table = `| A | B |\n| --- | --- |\n${"| one | two |\n".repeat(160)}`;
	const text = `# Data\n${table}Tail`;
	const chunks = atomicChunks(text);

	expect(chunks.find((chunk) => chunk.text.includes("| --- | --- |"))?.text).toContain(
		table,
	);
	for (let index = 1; index < chunks.length; index += 1) {
		expect(chunks[index]?.characterStart).toBe(
			chunks[index - 1]?.characterEnd,
		);
	}
	expect(chunks.map((chunk) => chunk.text).join("")).toBe(text);
});

it("keeps backtick fences whole only when their closing run is long enough", () => {
	const fence = `\`\`\`\`ts\n${"line\n".repeat(500)}\`\`\`\ninside\n\`\`\`\`\n`;
	const chunks = atomicChunks(`# Code\n${fence}After`);
	const fenceChunk = chunks.find((chunk) => chunk.text.includes("````ts"));

	expect(fenceChunk?.text).toContain(fence);
	expect(chunks.filter((chunk) => chunk.text.includes("````ts"))).toHaveLength(1);
});

it("keeps tilde fences whole only when their closing run is long enough", () => {
	const fence = `~~~~\n${"line\n".repeat(500)}~~~\ninside\n~~~~\n`;
	const chunks = atomicChunks(`# Code\n${fence}After`);
	const fenceChunk = chunks.find((chunk) => chunk.text.includes("~~~~"));

	expect(fenceChunk?.text).toContain(fence);
	expect(chunks.filter((chunk) => chunk.text.includes("~~~~"))).toHaveLength(1);
});

it("does not close an oversized fence when a fence-like line has trailing text", () => {
	const fence = `~~~ts\n${"const value = 1;\n".repeat(150)}~~~~ trailing text\n${"const value = 2;\n".repeat(150)}~~~~\t\n`;
	const chunks = atomicChunks(`# Code\n${fence}After`);
	const fenceChunk = chunks.find((chunk) => chunk.text.includes("~~~ts"));

	expect(fenceChunk?.text).toContain(fence);
	expect(fenceChunk?.text.length).toBeGreaterThan(1_800);
});

it("starts a new chunk for repeated physical headings with the same path", () => {
	const chunks = atomicChunks("# Same\nFirst\n# Same\nSecond");

	expect(chunks.map((chunk) => chunk.text)).toEqual([
		"# Same\nFirst\n",
		"# Same\nSecond",
	]);
	expect(chunks.map((chunk) => chunk.headingPath)).toEqual([
		["Same"],
		["Same"],
	]);
});

it("does not treat ordinary pipe prose as a table", () => {
	const text = `# Notes\n${"alpha | beta ".repeat(200)}`;
	const chunks = atomicChunks(text);

	expect(chunks).toHaveLength(2);
	expect(chunks.every((chunk) => chunk.text.length <= 1_800)).toBe(true);
	expect(chunks.map((chunk) => chunk.text).join("")).toBe(text);
});

it("splits ordinary prose at the last eligible whitespace near the target", () => {
	const text = `${"a".repeat(1_700)} ${"b".repeat(200)}`;
	const chunks = atomicChunks(text);

	expect(chunks.map((chunk) => [chunk.characterStart, chunk.characterEnd])).toEqual([
		[0, 1_701],
		[1_701, 1_901],
	]);
	expect(chunks.map((chunk) => chunk.text)).toEqual([
		`${"a".repeat(1_700)} `,
		"b".repeat(200),
	]);
});

it("tracks headings, normalizes newlines, and marks v2 chunks", () => {
	const chunks = atomicChunks("# Alpha\r\nOne\r## Beta\nTwo");

	expect(chunks).toMatchObject([
		{
			text: "# Alpha\nOne\n",
			headingPath: ["Alpha"],
			characterStart: 0,
			characterEnd: 12,
			lineStart: 1,
			lineEnd: 2,
			chunkingVersion: "markdown-atomic-v2",
		},
		{
			text: "## Beta\nTwo",
			headingPath: ["Alpha", "Beta"],
			characterStart: 12,
			characterEnd: 23,
			lineStart: 3,
			lineEnd: 4,
			chunkingVersion: "markdown-atomic-v2",
		},
	]);
});

it("returns no chunks for empty input", () => {
	expect(atomicChunks("")).toEqual([]);
});

it("derives stable IDs from the normalized character ranges", () => {
	const text = "# Alpha\r\nOne\r\n## Beta\r\nTwo";
	const first = atomicChunks(text);
	const second = atomicChunks(text);

	expect(first.map((chunk) => chunk.chunkId)).toEqual(
		second.map((chunk) => chunk.chunkId),
	);
	expect(first.map((chunk) => chunk.chunkId)).toEqual([
		"96020403313d67364e4891ff6dac8505",
		"a9c7aa624152a84d47c41acbb2b5d087",
	]);
});

it("hard-splits oversized indivisible prose", () => {
	const chunks = atomicChunks("x".repeat(3_601));

	expect(chunks.map((chunk) => [chunk.characterStart, chunk.characterEnd])).toEqual([
		[0, 1_800],
		[1_800, 3_600],
		[3_600, 3_601],
	]);
});

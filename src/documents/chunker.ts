import { createHash } from "node:crypto";
import type { ChunkId, VersionId } from "../domain/contracts.js";

const TARGET_CHUNK_CHARACTERS = 1_800;
const MINIMUM_WHITESPACE_SPLIT_CHARACTERS = 400;

export interface ChunkDraft {
	readonly chunkId: ChunkId;
	readonly versionId: VersionId;
	readonly text: string;
	readonly headingPath: readonly string[];
	readonly characterStart: number;
	readonly characterEnd: number;
	readonly lineStart: number;
	readonly lineEnd: number;
}

interface Section {
	readonly characterStart: number;
	readonly characterEnd: number;
	readonly headingPath: readonly string[];
}

export function chunkMarkdown(
	text: string,
	versionId: VersionId,
): readonly ChunkDraft[] {
	const normalizedText = text.replace(/\r\n?|\n/g, "\n");
	const lineStarts = findLineStarts(normalizedText);

	return findSections(normalizedText).flatMap((section) =>
		splitSection(normalizedText, section).map(
			({ characterStart, characterEnd }) => ({
				chunkId: createChunkId(versionId, characterStart, characterEnd),
				versionId,
				text: normalizedText.slice(characterStart, characterEnd),
				headingPath: section.headingPath,
				characterStart,
				characterEnd,
				lineStart: lineNumberAt(lineStarts, characterStart),
				lineEnd: lineNumberAt(lineStarts, characterEnd - 1),
			}),
		),
	);
}

function findSections(text: string): readonly Section[] {
	if (text.length === 0) return [];

	const sections: Section[] = [];
	let activeHeadingPath: readonly string[] = [];
	let sectionStart = 0;
	let lineStart = 0;

	while (lineStart < text.length) {
		const newline = text.indexOf("\n", lineStart);
		const lineEnd = newline === -1 ? text.length : newline;
		const heading = parseHeading(text.slice(lineStart, lineEnd));

		if (heading !== undefined) {
			if (sectionStart < lineStart) {
				sections.push({
					characterStart: sectionStart,
					characterEnd: lineStart,
					headingPath: activeHeadingPath,
				});
			}

			activeHeadingPath = [
				...activeHeadingPath.slice(0, heading.level - 1),
				heading.title,
			];
			sectionStart = lineStart;
		}

		lineStart = newline === -1 ? text.length : newline + 1;
	}

	if (sectionStart < text.length) {
		sections.push({
			characterStart: sectionStart,
			characterEnd: text.length,
			headingPath: activeHeadingPath,
		});
	}

	return sections;
}

function parseHeading(
	line: string,
): { readonly level: number; readonly title: string } | undefined {
	const match = /^(#{1,6})[ \t]+(.*)$/.exec(line);
	if (match === null) return undefined;

	const markers = match[1];
	const title = match[2];
	if (markers === undefined || title === undefined) return undefined;

	return { level: markers.length, title: title.trim() };
}

function splitSection(
	text: string,
	section: Section,
): readonly Pick<ChunkDraft, "characterStart" | "characterEnd">[] {
	const chunks: Pick<ChunkDraft, "characterStart" | "characterEnd">[] = [];
	let characterStart = section.characterStart;

	while (characterStart < section.characterEnd) {
		const maximumEnd = Math.min(
			characterStart + TARGET_CHUNK_CHARACTERS,
			section.characterEnd,
		);
		const characterEnd =
			maximumEnd === section.characterEnd
				? maximumEnd
				: (whitespaceSplitEnd(text, characterStart, maximumEnd) ?? maximumEnd);

		chunks.push({ characterStart, characterEnd });
		characterStart = characterEnd;
	}

	return chunks;
}

function whitespaceSplitEnd(
	text: string,
	characterStart: number,
	maximumEnd: number,
): number | undefined {
	for (
		let characterEnd = maximumEnd;
		characterEnd >= characterStart + MINIMUM_WHITESPACE_SPLIT_CHARACTERS;
		characterEnd -= 1
	) {
		if (/\s/.test(text[characterEnd - 1] ?? "")) return characterEnd;
	}

	return undefined;
}

function findLineStarts(text: string): readonly number[] {
	const lineStarts = [0];

	for (let index = 0; index < text.length; index += 1) {
		if (text[index] === "\n") lineStarts.push(index + 1);
	}

	return lineStarts;
}

function lineNumberAt(
	lineStarts: readonly number[],
	characterOffset: number,
): number {
	let low = 0;
	let high = lineStarts.length;

	while (low + 1 < high) {
		const middle = Math.floor((low + high) / 2);
		if ((lineStarts[middle] ?? 0) <= characterOffset) low = middle;
		else high = middle;
	}

	return low + 1;
}

function createChunkId(
	versionId: VersionId,
	characterStart: number,
	characterEnd: number,
): ChunkId {
	return createHash("sha256")
		.update(`${versionId}\0${characterStart}\0${characterEnd}`)
		.digest("hex")
		.slice(0, 32) as ChunkId;
}

import { createHash } from "node:crypto";
import type {
	ChunkId,
	ChunkingVersion,
	VersionId,
} from "../domain/contracts.js";

const TARGET_CHUNK_CHARACTERS = 1_800;
const MINIMUM_WHITESPACE_SPLIT_CHARACTERS = 400;

export interface ChunkDraft {
	readonly chunkId: ChunkId;
	readonly versionId: VersionId;
	readonly chunkingVersion: ChunkingVersion;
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
				chunkingVersion: "heading-v1",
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

interface LineSpan {
	readonly characterStart: number;
	readonly characterEnd: number;
	readonly text: string;
}

interface AtomicSegment extends Section {
	readonly atomic: boolean;
	readonly sectionKey: number;
}

interface ChunkRange extends Section {
	readonly sectionKey: number;
}

export function chunkMarkdownAtomicV2(
	text: string,
	versionId: VersionId,
): readonly ChunkDraft[] {
	const normalizedText = text.replace(/\r\n?|\n/g, "\n");
	const lineStarts = findLineStarts(normalizedText);

	return packAtomicSegments(normalizedText, findAtomicSegments(normalizedText)).map(
		({ characterStart, characterEnd, headingPath }) => ({
			chunkId: createChunkId(versionId, characterStart, characterEnd),
			versionId,
			chunkingVersion: "markdown-atomic-v2",
			text: normalizedText.slice(characterStart, characterEnd),
			headingPath,
			characterStart,
			characterEnd,
			lineStart: lineNumberAt(lineStarts, characterStart),
			lineEnd: lineNumberAt(lineStarts, characterEnd - 1),
		}),
	);
}

function findAtomicSegments(text: string): readonly AtomicSegment[] {
	if (text.length === 0) return [];

	const lines = findLineSpans(text);
	const segments: AtomicSegment[] = [];
	let headingPath: readonly string[] = [];
	let sectionKey = 0;
	let proseStart: number | undefined;
	let proseHeadingPath: readonly string[] = [];
	let proseSectionKey = sectionKey;

	const flushProse = (characterEnd: number): void => {
		if (proseStart === undefined || proseStart === characterEnd) return;
		segments.push({
			characterStart: proseStart,
			characterEnd,
			headingPath: proseHeadingPath,
			atomic: false,
			sectionKey: proseSectionKey,
		});
		proseStart = undefined;
	};

	for (let index = 0; index < lines.length;) {
		const line = lines[index];
		if (line === undefined) break;
		const heading = parseHeading(line.text);
		if (heading !== undefined) {
			flushProse(line.characterStart);
			headingPath = [
				...headingPath.slice(0, heading.level - 1),
				heading.title,
			];
			sectionKey += 1;
			proseStart = line.characterStart;
			proseHeadingPath = headingPath;
			proseSectionKey = sectionKey;
			index += 1;
			continue;
		}

		const fence = fenceOpener(line.text);
		if (fence !== undefined) {
			flushProse(line.characterStart);
			let endIndex = lines.length - 1;
			for (let closingIndex = index + 1; closingIndex < lines.length; closingIndex += 1) {
				const closing = lines[closingIndex];
				if (closing !== undefined && closesFence(closing.text, fence)) {
					endIndex = closingIndex;
					break;
				}
			}
			const endLine = lines[endIndex];
			if (endLine === undefined) break;
			segments.push({
				characterStart: line.characterStart,
				characterEnd: endLine.characterEnd,
				headingPath,
				atomic: true,
				sectionKey,
			});
			index = endIndex + 1;
			continue;
		}

		if (isTableStart(lines, index)) {
			flushProse(line.characterStart);
			let endIndex = index + 1;
			while (endIndex + 1 < lines.length) {
				const next = lines[endIndex + 1];
				if (
					next === undefined ||
					next.text.trim() === "" ||
					!next.text.includes("|")
				) {
					break;
				}
				endIndex += 1;
			}
			const endLine = lines[endIndex];
			if (endLine === undefined) break;
			segments.push({
				characterStart: line.characterStart,
				characterEnd: endLine.characterEnd,
				headingPath,
				atomic: true,
				sectionKey,
			});
			index = endIndex + 1;
			continue;
		}

		if (proseStart === undefined) {
			proseStart = line.characterStart;
			proseHeadingPath = headingPath;
			proseSectionKey = sectionKey;
		}
		index += 1;
	}

	flushProse(text.length);
	return segments;
}

function findLineSpans(text: string): readonly LineSpan[] {
	const lines: LineSpan[] = [];
	let characterStart = 0;

	while (characterStart < text.length) {
		const newline = text.indexOf("\n", characterStart);
		const textEnd = newline === -1 ? text.length : newline;
		const characterEnd = newline === -1 ? text.length : newline + 1;
		lines.push({
			characterStart,
			characterEnd,
			text: text.slice(characterStart, textEnd),
		});
		characterStart = characterEnd;
	}

	return lines;
}

function fenceOpener(line: string): { readonly character: string; readonly length: number } | undefined {
	const match = /^ {0,3}(`{3,}|~{3,})/.exec(line);
	const delimiter = match?.[1];
	if (delimiter === undefined) return undefined;
	return { character: delimiter[0] ?? "", length: delimiter.length };
}

function closesFence(
	line: string,
	fence: { readonly character: string; readonly length: number },
): boolean {
	return new RegExp(
		`^ {0,3}${fence.character}{${fence.length},}[ \t]*$`,
	).test(line);
}

function isTableStart(lines: readonly LineSpan[], index: number): boolean {
	const header = lines[index];
	const delimiter = lines[index + 1];
	return (
		header !== undefined &&
		delimiter !== undefined &&
		header.text.trim() !== "" &&
		header.text.includes("|") &&
		isTableDelimiter(delimiter.text)
	);
}

function isTableDelimiter(line: string): boolean {
	if (!line.includes("|")) return false;
	const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
	const cells = trimmed.split("|").map((cell) => cell.trim());
	return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

function packAtomicSegments(
	text: string,
	segments: readonly AtomicSegment[],
): readonly ChunkRange[] {
	const chunks: ChunkRange[] = [];
	let current: ChunkRange | undefined;

	const flush = (): void => {
		if (current !== undefined) chunks.push(current);
		current = undefined;
	};

	for (const segment of segments) {
		if (current !== undefined && current.sectionKey !== segment.sectionKey) {
			flush();
		}

		if (segment.atomic) {
			if (
				current !== undefined &&
				current.characterEnd - current.characterStart +
					segment.characterEnd -
					segment.characterStart >
					TARGET_CHUNK_CHARACTERS
			) {
				flush();
			}
			if (current === undefined) {
				current = { ...segment };
			} else {
				current = { ...current, characterEnd: segment.characterEnd };
			}
			continue;
		}

		let characterStart = segment.characterStart;
		while (characterStart < segment.characterEnd) {
			if (current === undefined) {
				current = {
					characterStart,
					characterEnd: characterStart,
					headingPath: segment.headingPath,
					sectionKey: segment.sectionKey,
				};
			}
			if (current.characterEnd - current.characterStart >= TARGET_CHUNK_CHARACTERS) {
				flush();
				continue;
			}

			const maximumEnd = current.characterStart + TARGET_CHUNK_CHARACTERS;
			if (segment.characterEnd <= maximumEnd) {
				current = { ...current, characterEnd: segment.characterEnd };
				break;
			}

			const characterEnd =
				whitespaceSplitEndInProse(
					text,
					characterStart,
					current.characterStart + MINIMUM_WHITESPACE_SPLIT_CHARACTERS,
					maximumEnd,
				) ?? maximumEnd;
			current = { ...current, characterEnd };
			flush();
			characterStart = characterEnd;
		}
	}

	flush();
	return chunks;
}

function whitespaceSplitEndInProse(
	text: string,
	proseStart: number,
	minimumEnd: number,
	maximumEnd: number,
): number | undefined {
	for (let characterEnd = maximumEnd; characterEnd >= minimumEnd; characterEnd -= 1) {
		if (characterEnd > proseStart && /\s/.test(text[characterEnd - 1] ?? "")) {
			return characterEnd;
		}
	}
	return undefined;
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

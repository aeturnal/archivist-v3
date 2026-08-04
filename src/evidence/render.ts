import type { Citation } from "../domain/contracts.js";

export interface CitationEvidence {
	readonly text: string;
	readonly displayName: string;
	readonly lineStart: number;
}

export interface ResolvedCitation {
	readonly displayName: string;
	readonly lineStart: number;
	readonly lineEnd: number;
}

interface QuoteMatch {
	readonly offset: number;
	readonly length: number;
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function selectedQuoteMatch(
	citation: Citation,
	evidence: CitationEvidence,
): QuoteMatch | undefined {
	const matches = [...evidence.text.matchAll(new RegExp(escapeRegExp(citation.quote), "g"))];
	if (matches.length === 0) return undefined;
	if (citation.occurrence === undefined) {
		if (matches.length !== 1) return undefined;
		const match = matches[0];
		if (match?.index === undefined) return undefined;
		return { offset: match.index, length: match[0].length };
	}

	const match = matches[citation.occurrence - 1];
	if (match?.index === undefined) return undefined;
	return { offset: match.index, length: match[0].length };
}

export function resolveCitation(
	citation: Citation,
	evidence: CitationEvidence,
): ResolvedCitation {
	const match = selectedQuoteMatch(citation, evidence);
	if (match === undefined) throw new Error("Citation must be validated before resolution.");

	const lineStarts = findLineStarts(evidence.text);
	return {
		displayName: evidence.displayName,
		lineStart: evidence.lineStart + lineNumberAt(lineStarts, match.offset) - 1,
		lineEnd:
			evidence.lineStart +
			lineNumberAt(lineStarts, match.offset + match.length - 1) -
			1,
	};
}

function findLineStarts(text: string): readonly number[] {
	const starts = [0];
	for (let index = 0; index < text.length; index += 1) {
		if (text[index] === "\n") starts.push(index + 1);
	}
	return starts;
}

function lineNumberAt(lineStarts: readonly number[], offset: number): number {
	let low = 0;
	let high = lineStarts.length;
	while (low + 1 < high) {
		const middle = Math.floor((low + high) / 2);
		if ((lineStarts[middle] ?? 0) <= offset) low = middle;
		else high = middle;
	}
	return low + 1;
}

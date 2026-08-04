import type { Citation } from "../domain/contracts.js";
import type { ValidatedAnswer } from "./citations.js";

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

function appendLimitations(lines: string[], limitations: readonly string[]): void {
	if (limitations.length === 0) return;
	if (lines.length > 0) lines.push("");
	lines.push("Limitations:", ...limitations.map((limitation) => `- ${limitation}`));
}

/** Renders only the resolved, citation-validated answer structure. */
export function renderAnswer(answer: ValidatedAnswer): string {
	const lines: string[] = [];
	if (answer.status === "no_evidence") {
		lines.push("No evidence was found in the corpus.");
		appendLimitations(lines, answer.limitations);
		return lines.join("\n");
	}
	if (answer.status === "retrieval_error") {
		lines.push("The corpus retrieval could not be completed.");
		appendLimitations(lines, answer.limitations);
		return lines.join("\n");
	}

	for (const section of answer.sections) {
		lines.push(section.heading);
		for (const claim of section.claims) {
			lines.push(claim.text);
			for (const citation of claim.citations) {
				lines.push(
					`Source: ${citation.resolved.displayName}, lines ${citation.resolved.lineStart}-${citation.resolved.lineEnd}`,
				);
			}
		}
	}
	appendLimitations(lines, answer.limitations);
	return lines.join("\n");
}

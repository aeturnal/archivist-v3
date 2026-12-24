import type { Citation, DocumentMnemonic } from "../domain/contracts.js";
import type { ValidatedAnswer } from "./citations.js";

export interface CitationEvidence {
	readonly mnemonic: DocumentMnemonic;
	readonly text: string;
	readonly displayName: string;
	readonly lineStart: number;
}

export interface ResolvedCitation {
	readonly mnemonic: DocumentMnemonic;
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
		mnemonic: evidence.mnemonic,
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

function escapeClaimText(text: string): string {
	return text.replace(/[&<>\\`*_{}\[\]()#+\-.!|=~]/g, (character) => {
		if (character === "&") return "&amp;";
		if (character === "<") return "&lt;";
		if (character === ">") return "&gt;";
		return `\\${character}`;
	});
}

function fixedLimitation(status: ValidatedAnswer["status"]): string | undefined {
	if (status === "grounded") {
		return "This answer is limited to claims supported by the cited corpus evidence.";
	}
	if (status === "partial") {
		return "Some parts of the question were not supported by the available corpus evidence.";
	}
	if (status === "weak_evidence") {
		return "The available corpus evidence is weak; treat this answer with caution.";
	}
	return undefined;
}

/** Renders plain-text section headings and citation-validated claims. */
export function renderAnswer(answer: ValidatedAnswer): string {
	if (answer.status === "no_evidence") {
		return "No evidence was found in the corpus.";
	}
	if (answer.status === "retrieval_error") {
		return "The corpus retrieval could not be completed.";
	}

	const blocks: string[] = [];
	const numberedSections = answer.sections.length > 1;
	for (const [index, section] of answer.sections.entries()) {
		const heading = section.heading.replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, " ").trim();
		blocks.push(heading ? escapeClaimText(heading) : numberedSections ? `Answer ${index + 1}` : "Answer");
		for (const claim of section.claims) {
			const labels = [...new Set(
				claim.citations.map((citation) => `[${citation.resolved.mnemonic}]`),
			)];
			blocks.push([escapeClaimText(claim.text), ...labels].join(" "));
		}
	}
	const limitation = fixedLimitation(answer.status);
	if (limitation !== undefined) blocks.push(`Limitations:\n- ${limitation}`);
	return blocks.join("\n\n");
}

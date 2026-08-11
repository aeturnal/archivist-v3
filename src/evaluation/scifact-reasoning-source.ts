import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { SciFactCorpusSource, SciFactSplitSource } from "./scifact-source.js";

export type SciFactJudgment = "SUPPORT" | "CONTRADICT" | "NOT_ENOUGH_EVIDENCE";

export interface SciFactReasoningEvidence {
	readonly documentId: string;
	readonly label: "SUPPORT" | "CONTRADICT";
	readonly rationaleSets: readonly (readonly string[])[];
}

export interface SciFactReasoningClaim {
	readonly claimId: string;
	readonly text: string;
	readonly expectedJudgment: SciFactJudgment;
	readonly evidence: readonly SciFactReasoningEvidence[];
}

export interface SciFactReasoningSource {
	readonly split: SciFactSplitSource["split"];
	readonly claims: readonly SciFactReasoningClaim[];
	readonly verificationSha256: string;
}

type VerificationRow = {
	readonly claimId: string;
	readonly claim: string;
	readonly citedDocumentIds: readonly string[];
	readonly evidence: readonly SciFactReasoningEvidence[];
};

const decimalIdPattern = /^(?:0|[1-9]\d*)$/u;

function sha256(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function exactObject(value: unknown, keys: readonly string[], label: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Invalid ${label}.`);
	const object = value as Record<string, unknown>;
	if (Object.keys(object).length !== keys.length || keys.some((key) => !Object.hasOwn(object, key))) {
		throw new Error(`Invalid ${label} keys.`);
	}
	return object;
}

function decimalId(value: unknown, label: string): string {
	if (typeof value !== "string" || !decimalIdPattern.test(value) || !Number.isSafeInteger(Number(value))) {
		throw new Error(`Invalid ${label} ID.`);
	}
	return value;
}

function nonemptyString(value: unknown, label: string): string {
	if (typeof value !== "string" || value.length === 0) throw new Error(`Invalid ${label}.`);
	return value;
}

function rationale(value: unknown): readonly string[] {
	const row = exactObject(value, ["sentence_indices", "sentences"], "rationale");
	if (!Array.isArray(row.sentence_indices) || !Array.isArray(row.sentences)
		|| row.sentence_indices.length === 0 || row.sentences.length === 0
		|| row.sentence_indices.length !== row.sentences.length
		|| !row.sentence_indices.every((index) => Number.isSafeInteger(index) && index >= 0)) {
		throw new Error("Invalid rationale.");
	}
	return row.sentences.map((sentence) => nonemptyString(sentence, "rationale sentence"));
}

function evidence(value: unknown): SciFactReasoningEvidence {
	const row = exactObject(value, ["document_id", "label", "rationales"], "evidence");
	if (row.label !== "SUPPORT" && row.label !== "CONTRADICT") throw new Error("Unsupported evidence label.");
	if (!Array.isArray(row.rationales) || row.rationales.length === 0) throw new Error("Invalid evidence rationales.");
	return {
		documentId: decimalId(row.document_id, "evidence document"),
		label: row.label,
		rationaleSets: row.rationales.map(rationale),
	};
}

function verificationRow(value: unknown): VerificationRow {
	const row = exactObject(value, ["claim_id", "claim", "cited_document_ids", "evidence"], "verification row");
	if (!Array.isArray(row.cited_document_ids) || !Array.isArray(row.evidence)) {
		throw new Error("Invalid verification row.");
	}
	return {
		claimId: decimalId(row.claim_id, "claim"),
		claim: nonemptyString(row.claim, "claim"),
		citedDocumentIds: row.cited_document_ids.map((id) => decimalId(id, "cited document")),
		evidence: row.evidence.map(evidence),
	};
}

function parseJsonLines(bytes: Uint8Array): unknown[] {
	const rows: unknown[] = [];
	for (const line of Buffer.from(bytes).toString("utf8").split("\n")) {
		if (line.trim().length === 0) continue;
		try {
			rows.push(JSON.parse(line));
		} catch {
			throw new Error("Invalid verification JSONL.");
		}
	}
	return rows;
}

export async function loadSciFactReasoningSource(
	corpus: SciFactCorpusSource,
	split: SciFactSplitSource,
): Promise<SciFactReasoningSource> {
	const verificationBytes = await readFile(resolve(corpus.root, "eval", split.split, "verification.jsonl"));
	const rows = parseJsonLines(verificationBytes).map(verificationRow);
	const rowsByClaimId = new Map<string, VerificationRow>();
	const documentIds = new Set(corpus.documents.map((document) => document.sourceId));
	for (const row of rows) {
		if (rowsByClaimId.has(row.claimId)) throw new Error(`Duplicate verification claim ID: ${row.claimId}.`);
		if (!row.citedDocumentIds.every((id) => documentIds.has(id))) throw new Error("Unknown cited document ID.");
		rowsByClaimId.set(row.claimId, row);
	}

	const claims = split.queries.map((query) => {
		const row = rowsByClaimId.get(query.queryId);
		if (!row) throw new Error(`Missing verification claim ID: ${query.queryId}.`);
		if (row.claim !== query.text) throw new Error(`Verification claim text mismatch: ${query.queryId}.`);
		const labels = new Set(row.evidence.map((item) => item.label));
		if (labels.size > 1) throw new Error(`Conflicting evidence labels: ${query.queryId}.`);
		if (!row.evidence.every((item) => documentIds.has(item.documentId))) throw new Error("Unknown evidence document ID.");
		const relevantDocumentIds = new Set(query.relevantDocumentIds);
		if (!row.evidence.every((item) => relevantDocumentIds.has(item.documentId))) {
			throw new Error(`Missing qrel evidence: ${query.queryId}.`);
		}
		const expectedJudgment: SciFactJudgment = row.evidence.length === 0
			? "NOT_ENOUGH_EVIDENCE"
			: row.evidence[0]!.label;
		return {
			claimId: query.queryId,
			text: query.text,
			expectedJudgment,
			evidence: row.evidence,
		};
	});
	if (rowsByClaimId.size !== claims.length) throw new Error("Unknown verification claim ID.");

	return { split: split.split, claims, verificationSha256: sha256(verificationBytes) };
}

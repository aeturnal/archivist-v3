import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { SciFactJudgment, SciFactReasoningSource } from "./scifact-reasoning-source.js";
import type { SciFactSplitSource } from "./scifact-source.js";

export type SciFactE2EQuestionKind = "verification" | "natural";
export type SciFactE2ESelectionGroup = "random" | "difficult" | "natural";

interface SciFactE2EQuestionBase {
	readonly id: string;
	readonly question: string;
	readonly expectedDocumentIds: readonly string[];
}

export interface SciFactE2EVerificationQuestion extends SciFactE2EQuestionBase {
	readonly kind: "verification";
	readonly selectionGroup: "random" | "difficult";
	readonly claimId: string;
	readonly expectedJudgment: SciFactJudgment;
	readonly previouslyInspected: boolean;
}

export interface SciFactE2ENaturalQuestion extends SciFactE2EQuestionBase {
	readonly kind: "natural";
	readonly selectionGroup: "natural";
	readonly checklist: readonly string[];
}

export interface SciFactE2EManifest {
	readonly sha256: string;
	readonly questions: readonly (SciFactE2EVerificationQuestion | SciFactE2ENaturalQuestion)[];
}

function exactObject(value: unknown, keys: readonly string[], label: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Invalid ${label}.`);
	const object = value as Record<string, unknown>;
	if (Object.keys(object).length !== keys.length || keys.some((key) => !Object.hasOwn(object, key))) {
		throw new Error(`Invalid ${label} keys.`);
	}
	return object;
}

function nonemptyString(value: unknown, label: string): string {
	if (typeof value !== "string" || value.length === 0) throw new Error(`Invalid ${label}.`);
	return value;
}

function strings(value: unknown, label: string): readonly string[] {
	if (!Array.isArray(value)) throw new Error(`Invalid ${label}.`);
	return value.map((item) => nonemptyString(item, label));
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
	return left.length === right.length && left.every((value, index) => value === right[index]);
}

function sourceClaims(split: SciFactSplitSource, reasoning: SciFactReasoningSource): ReadonlyMap<string, SciFactReasoningSource["claims"][number]> {
	if (split.split !== "train" || reasoning.split !== "train") throw new Error("SciFact end-to-end evaluation requires train sources.");
	const queries = new Map(split.queries.map((query) => [query.queryId, query]));
	if (queries.size !== split.queries.length) throw new Error("Duplicate SciFact train query ID.");
	const claims = new Map(reasoning.claims.map((claim) => [claim.claimId, claim]));
	if (claims.size !== reasoning.claims.length) throw new Error("Duplicate SciFact train claim ID.");
	for (const claim of claims.values()) {
		const query = queries.get(claim.claimId);
		if (!query || query.text !== claim.text) throw new Error(`SciFact train source mismatch: ${claim.claimId}.`);
	}
	return claims;
}

function verificationQuestion(value: unknown, claims: ReadonlyMap<string, SciFactReasoningSource["claims"][number]>): SciFactE2EVerificationQuestion {
	const row = exactObject(value, [
		"id", "kind", "selectionGroup", "claimId", "question", "expectedJudgment", "expectedDocumentIds", "previouslyInspected",
	], "verification question");
	if (row.kind !== "verification" || (row.selectionGroup !== "random" && row.selectionGroup !== "difficult")
		|| typeof row.previouslyInspected !== "boolean") throw new Error("Invalid verification question.");
	const claimId = nonemptyString(row.claimId, "claim ID");
	const claim = claims.get(claimId);
	const expectedDocumentIds = strings(row.expectedDocumentIds, "expected document IDs");
	if (!claim || row.expectedJudgment !== claim.expectedJudgment
		|| !sameStrings(expectedDocumentIds, claim.evidence.map((evidence) => evidence.documentId))) {
		throw new Error(`SciFact train source mismatch: ${claimId}.`);
	}
	return {
		id: nonemptyString(row.id, "question ID"),
		kind: "verification",
		selectionGroup: row.selectionGroup,
		claimId,
		question: nonemptyString(row.question, "question"),
		expectedJudgment: claim.expectedJudgment,
		expectedDocumentIds,
		previouslyInspected: row.previouslyInspected,
	};
}

function naturalQuestion(value: unknown, evidenceDocumentIds: ReadonlySet<string>): SciFactE2ENaturalQuestion {
	const row = exactObject(value, ["id", "kind", "selectionGroup", "question", "expectedDocumentIds", "checklist"], "natural question");
	if (row.kind !== "natural" || row.selectionGroup !== "natural") throw new Error("Invalid natural question.");
	const expectedDocumentIds = strings(row.expectedDocumentIds, "expected document IDs");
	const checklist = strings(row.checklist, "natural checklist");
	if (expectedDocumentIds.length === 0 || !expectedDocumentIds.every((id) => evidenceDocumentIds.has(id))
		|| checklist.length === 0 || checklist.length > 5 || checklist.some((item) => item.length > 240)) {
		throw new Error("Invalid natural question.");
	}
	return {
		id: nonemptyString(row.id, "question ID"),
		kind: "natural",
		selectionGroup: "natural",
		question: nonemptyString(row.question, "question"),
		expectedDocumentIds,
		checklist,
	};
}

function validateQuestions(value: unknown, split: SciFactSplitSource, reasoning: SciFactReasoningSource): SciFactE2EManifest["questions"] {
	if (!Array.isArray(value)) throw new Error("Invalid SciFact end-to-end questions.");
	const claims = sourceClaims(split, reasoning);
	const evidenceDocumentIds = new Set([...claims.values()].flatMap((claim) => claim.evidence.map((evidence) => evidence.documentId)));
	const questions = value.map((question) => {
		if (!question || typeof question !== "object" || Array.isArray(question)) throw new Error("Invalid SciFact end-to-end question.");
		const kind = (question as Record<string, unknown>).kind;
		if (kind === "verification") return verificationQuestion(question, claims);
		if (kind === "natural") return naturalQuestion(question, evidenceDocumentIds);
		throw new Error("Invalid SciFact end-to-end question kind.");
	});
	if (questions.length !== 25 || new Set(questions.map((question) => question.id)).size !== questions.length) {
		throw new Error("Invalid SciFact end-to-end question IDs.");
	}
	const verification = questions.filter((question): question is SciFactE2EVerificationQuestion => question.kind === "verification");
	if (verification.length !== 20 || questions.length - verification.length !== 5
		|| verification.filter(({ selectionGroup }) => selectionGroup === "random").length !== 10
		|| verification.filter(({ selectionGroup }) => selectionGroup === "difficult").length !== 10
		|| verification.filter(({ expectedJudgment }) => expectedJudgment === "SUPPORT").length !== 7
		|| verification.filter(({ expectedJudgment }) => expectedJudgment === "CONTRADICT").length !== 7
		|| verification.filter(({ expectedJudgment }) => expectedJudgment === "NOT_ENOUGH_EVIDENCE").length !== 6) {
		throw new Error("Invalid SciFact end-to-end question balance.");
	}
	return questions;
}

export async function loadSciFactE2EManifest(
	path: string,
	split: SciFactSplitSource,
	reasoning: SciFactReasoningSource,
): Promise<SciFactE2EManifest> {
	const bytes = await readFile(path);
	let value: unknown;
	try {
		value = JSON.parse(Buffer.from(bytes).toString("utf8"));
	} catch {
		throw new Error("Invalid SciFact end-to-end manifest JSON.");
	}
	const manifest = exactObject(value, ["version", "randomSeed", "questions"], "SciFact end-to-end manifest");
	if (manifest.version !== "scifact-e2e-train-v1") throw new Error("Unsupported SciFact end-to-end manifest version.");
	nonemptyString(manifest.randomSeed, "SciFact end-to-end random seed");
	return {
		sha256: createHash("sha256").update(bytes).digest("hex"),
		questions: validateQuestions(manifest.questions, split, reasoning),
	};
}

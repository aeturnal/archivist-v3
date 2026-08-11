import type { ArchivistContainer } from "../app/container.js";
import { assertSameFingerprint } from "../config/fingerprint.js";
import { rankSciFactDocuments, type RankedSciFactDocument } from "./scifact-ranking.js";
import {
	openSciFactReasoningCheckpoint,
	type SciFactReasoningIdentity,
	type SciFactReasoningRunRow,
} from "./scifact-reasoning-checkpoint.js";
import {
	loadSciFactReasoningPassages,
	type SciFactReasoningPassage,
} from "./scifact-reasoning-evidence.js";
import {
	SCIFACT_REASONING_PROMPT_VERSION,
	type SciFactJudge,
	type SciFactModelAttempt,
	type SciFactModelIdentity,
	type SciFactModelUsage,
} from "./scifact-reasoning-model.js";
import { scoreSciFactJudgment } from "./scifact-reasoning-score.js";
import type { SciFactReasoningClaim, SciFactReasoningSource } from "./scifact-reasoning-source.js";
import type { LoadedSciFactRetrievalRun } from "./scifact-retrieval-run.js";
import { SCIFACT_CANDIDATE_DEPTH, SCIFACT_DOCUMENT_DEPTH } from "./scifact-retrieval.js";
import { matchSciFactCorpus } from "./scifact-setup.js";
import type { SciFactCorpusSource, SciFactSplitSource } from "./scifact-source.js";

export type { SciFactReasoningRunRow } from "./scifact-reasoning-checkpoint.js";

export interface SciFactReasoningPreview {
	readonly kind: "confirmation_required";
	readonly total: number;
	readonly evidence: number;
	readonly noEvidence: number;
	readonly completed: number;
	readonly remaining: number;
	readonly noEvidenceEmbeddingsRequired: number;
	readonly model: SciFactModelIdentity;
}

function rate(numerator: number, denominator: number): number | null {
	return denominator === 0 ? null : numerator / denominator;
}

function nearestRank(values: readonly number[], percentile: number): number | null {
	return values.length === 0 ? null : values[Math.ceil(values.length * percentile) - 1] ?? null;
}

function identity(input: {
	readonly corpus: SciFactCorpusSource;
	readonly split: SciFactSplitSource;
	readonly reasoning: SciFactReasoningSource;
	readonly retrieval: LoadedSciFactRetrievalRun;
	readonly app: Pick<ArchivistContainer, "denseRetrieval">;
	readonly judge: SciFactJudge;
}): SciFactReasoningIdentity {
	return {
		split: input.split.split,
		sourceDigests: {
			manifestSha256: input.corpus.manifestSha256, queriesSha256: input.split.queriesSha256,
			qrelsSha256: input.split.qrelsSha256, verificationSha256: input.reasoning.verificationSha256,
		},
		retrievalDigests: { runSha256: input.retrieval.runSha256, metricsSha256: input.retrieval.metricsSha256 },
		indexFingerprint: input.app.denseRetrieval.fingerprint.value,
		embedding: { provider: input.app.denseRetrieval.provider, model: input.app.denseRetrieval.model },
		conversationalModel: input.judge.identity,
		promptVersion: SCIFACT_REASONING_PROMPT_VERSION,
	};
}

function validateInputs(input: {
	readonly split: SciFactSplitSource;
	readonly reasoning: SciFactReasoningSource;
	readonly retrieval: LoadedSciFactRetrievalRun;
	readonly app: Pick<ArchivistContainer, "denseRetrieval">;
}): void {
	if (input.reasoning.split !== input.split.split ||
		input.retrieval.embedding.provider !== input.app.denseRetrieval.provider ||
		input.retrieval.embedding.model !== input.app.denseRetrieval.model) {
		throw new Error("SciFact reasoning input identity mismatch.");
	}
	const queries = new Map(input.split.queries.map((query) => [query.queryId, query]));
	if (queries.size !== input.reasoning.claims.length || input.retrieval.rowsByClaimId.size !== queries.size) {
		throw new Error("SciFact reasoning claim coverage mismatch.");
	}
	for (const claim of input.reasoning.claims) {
		const query = queries.get(claim.claimId);
		const row = input.retrieval.rowsByClaimId.get(claim.claimId);
		if (query === undefined || row === undefined || query.text !== claim.text || (claim.evidence.length > 0) !== (row.status === "success")) {
			throw new Error(`SciFact reasoning claim mismatch: ${claim.claimId}.`);
		}
	}
}

function validateCheckpoint(input: {
	readonly claims: readonly SciFactReasoningClaim[];
	readonly retrieval: LoadedSciFactRetrievalRun;
	readonly sourceIdByVersionId: ReturnType<typeof matchSciFactCorpus>["sourceIdByVersionId"];
	readonly checkpoint: Awaited<ReturnType<typeof openSciFactReasoningCheckpoint>>;
}): void {
	const claims = new Map(input.claims.map((claim) => [claim.claimId, claim]));
	const sourceIds = new Set(input.sourceIdByVersionId.values());
	const matches = (left: readonly RankedSciFactDocument[], right: readonly RankedSciFactDocument[]) => left.length === right.length && left.every((document, index) =>
		document.documentId === right[index]?.documentId && document.rank === right[index]?.rank && document.score === right[index]?.score && document.bestChunkId === right[index]?.bestChunkId,
	);
	for (const [claimId, documents] of input.checkpoint.noEvidenceDocumentsByClaimId) {
		if (claims.get(claimId)?.evidence.length !== 0 || !documents.every((document) => sourceIds.has(document.documentId))) {
			throw new Error(`Invalid SciFact reasoning checkpoint claim: ${claimId}.`);
		}
	}
	for (const [claimId, row] of input.checkpoint.resultRowsByClaimId) {
		const claim = claims.get(claimId);
		const expectedDocuments = claim?.evidence.length === 0
			? input.checkpoint.noEvidenceDocumentsByClaimId.get(claimId)
			: claim === undefined ? undefined : successfulRetrievalDocuments(input.retrieval, claimId);
		if (claim?.expectedJudgment !== row.expectedJudgment || expectedDocuments === undefined || !matches(row.documents, expectedDocuments)) {
			throw new Error(`Invalid SciFact reasoning checkpoint claim: ${claimId}.`);
		}
	}
}

function successfulRetrievalDocuments(retrieval: LoadedSciFactRetrievalRun, claimId: string): readonly RankedSciFactDocument[] {
	const row = retrieval.rowsByClaimId.get(claimId);
	if (row?.status !== "success" || row.documents.length !== SCIFACT_DOCUMENT_DEPTH) {
		throw new Error(`Missing successful SciFact retrieval row: ${claimId}.`);
	}
	return row.documents;
}

async function retrieveOrResumeNoEvidenceDocuments(input: {
	readonly claim: SciFactReasoningClaim;
	readonly checkpoint: Awaited<ReturnType<typeof openSciFactReasoningCheckpoint>>;
	readonly app: Pick<ArchivistContainer, "denseRetrieval">;
	readonly sourceIdByVersionId: ReturnType<typeof matchSciFactCorpus>["sourceIdByVersionId"];
}): Promise<readonly RankedSciFactDocument[]> {
	const saved = input.checkpoint.noEvidenceDocumentsByClaimId.get(input.claim.claimId);
	if (saved !== undefined) return saved;
	const hits = await input.app.denseRetrieval.search(input.claim.text, SCIFACT_CANDIDATE_DEPTH);
	const documents = rankSciFactDocuments(hits, input.sourceIdByVersionId, SCIFACT_DOCUMENT_DEPTH);
	if (documents.length !== SCIFACT_DOCUMENT_DEPTH) throw new Error(`SciFact no-evidence retrieval returned fewer than ten documents: ${input.claim.claimId}.`);
	await input.checkpoint.saveNoEvidenceDocuments(input.claim.claimId, documents);
	return documents;
}

function resultRow(claim: SciFactReasoningClaim, documents: readonly RankedSciFactDocument[], passages: readonly SciFactReasoningPassage[], attempt: SciFactModelAttempt): SciFactReasoningRunRow {
	if (attempt.outcome === "invalid_model_output") {
		return { claimId: claim.claimId, outcome: attempt.outcome, expectedJudgment: claim.expectedJudgment, reason: attempt.reason, documents, latencyMs: attempt.latencyMs, usage: attempt.usage };
	}
	return {
		claimId: claim.claimId, outcome: "submitted", expectedJudgment: claim.expectedJudgment,
		judgment: attempt.submission.judgment, explanation: attempt.submission.explanation, citations: attempt.submission.citations,
		documents, score: scoreSciFactJudgment({ claim, passages, submission: attempt.submission }), latencyMs: attempt.latencyMs, usage: attempt.usage,
	};
}

function summary(input: {
	readonly identity: SciFactReasoningIdentity;
	readonly archivistVersion: string;
	readonly claims: readonly SciFactReasoningClaim[];
	readonly rows: readonly SciFactReasoningRunRow[];
}) {
	const evidenceClaims = new Set(input.claims.filter((claim) => claim.evidence.length > 0).map((claim) => claim.claimId));
	const submitted = input.rows.filter((row): row is Extract<SciFactReasoningRunRow, { outcome: "submitted" }> => row.outcome === "submitted");
	const evidenceRows = submitted.filter((row) => evidenceClaims.has(row.claimId));
	const noEvidenceRows = submitted.filter((row) => !evidenceClaims.has(row.claimId));
	const count = (rows: readonly typeof submitted[number][], key: keyof typeof submitted[number]["score"]): number => rows.filter((row) => row.score[key]).length;
	const latencies = input.rows.map((row) => row.latencyMs).sort((left, right) => left - right);
	const usage = input.rows.reduce<SciFactModelUsage>((total, row) => ({
		input: total.input + row.usage.input, output: total.output + row.usage.output,
		cacheRead: total.cacheRead + row.usage.cacheRead, cacheWrite: total.cacheWrite + row.usage.cacheWrite,
		...(total.reasoning === undefined && row.usage.reasoning === undefined ? {} : { reasoning: (total.reasoning ?? 0) + (row.usage.reasoning ?? 0) }),
		cost: total.cost + row.usage.cost,
	}), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 });
	const falseAssertions = noEvidenceRows.filter((row) => row.judgment === "SUPPORT" || row.judgment === "CONTRADICT").length;
	const labels = (rows: readonly { readonly expectedJudgment: string; readonly judgment?: string }[], key: "expectedJudgment" | "judgment") => ({
		SUPPORT: rows.filter((row) => row[key] === "SUPPORT").length,
		CONTRADICT: rows.filter((row) => row[key] === "CONTRADICT").length,
		NOT_ENOUGH_EVIDENCE: rows.filter((row) => row[key] === "NOT_ENOUGH_EVIDENCE").length,
	});
	return {
		split: input.identity.split, sourceDigests: input.identity.sourceDigests, retrievalDigests: input.identity.retrievalDigests,
		indexFingerprint: input.identity.indexFingerprint, embedding: input.identity.embedding, conversationalModel: input.identity.conversationalModel,
		promptVersion: input.identity.promptVersion, versions: { archivist: input.archivistVersion },
		counts: { total: input.claims.length, evidence: evidenceClaims.size, noEvidence: input.claims.length - evidenceClaims.size, submitted: submitted.length, invalidModelOutput: input.rows.length - submitted.length, falseAssertions },
		labels: { expected: labels(input.rows, "expectedJudgment"), submitted: labels(submitted, "judgment") },
		rates: {
			threeWayAccuracy: rate(count(submitted, "decisionCorrect"), input.claims.length), evidenceAccuracy: rate(count(evidenceRows, "decisionCorrect"), evidenceClaims.size),
			correctAbstention: rate(noEvidenceRows.filter((row) => row.judgment === "NOT_ENOUGH_EVIDENCE").length, input.claims.length - evidenceClaims.size),
			falseAssertion: rate(falseAssertions, input.claims.length - evidenceClaims.size), validCitations: rate(count(evidenceRows, "citationsValid"), evidenceClaims.size),
			evidencePaperCitations: rate(count(evidenceRows, "citesOfficialEvidence"), evidenceClaims.size), completeRationaleCitations: rate(count(evidenceRows, "citesCompleteRationale"), evidenceClaims.size), jointAccuracy: rate(count(evidenceRows, "jointCorrect"), evidenceClaims.size),
		},
		latencyMs: { p50: nearestRank(latencies, 0.5), p95: nearestRank(latencies, 0.95), max: latencies.at(-1) ?? null }, usage,
	};
}

export async function runSciFactReasoning(input: {
	readonly corpus: SciFactCorpusSource;
	readonly split: SciFactSplitSource;
	readonly reasoning: SciFactReasoningSource;
	readonly retrieval: LoadedSciFactRetrievalRun;
	readonly app: Pick<ArchivistContainer, "layout" | "registry" | "denseRetrieval" | "check">;
	readonly judge: SciFactJudge;
	readonly outputDirectory: string;
	readonly confirmProviderCost: boolean;
	readonly archivistVersion: string;
	readonly now?: () => number;
	readonly loadPassages?: typeof loadSciFactReasoningPassages;
}): Promise<SciFactReasoningPreview | { readonly kind: "completed"; readonly total: number; readonly evidence: number; readonly noEvidence: number }> {
	assertSameFingerprint(await input.app.registry.readFingerprint(), input.app.denseRetrieval.fingerprint);
	const active = await input.app.registry.listManagedActiveVersions();
	const { sourceIdByVersionId } = matchSciFactCorpus(input.corpus, active, true);
	validateInputs(input);
	const runIdentity = identity(input);
	const claims = [...input.reasoning.claims].sort((left, right) => Number(left.claimId) - Number(right.claimId));
	const evidence = claims.filter((claim) => claim.evidence.length > 0).length;
	if (!input.confirmProviderCost) {
		try {
			const checkpoint = await openSciFactReasoningCheckpoint({ outputDirectory: input.outputDirectory, identity: runIdentity, create: false });
			validateCheckpoint({ claims, retrieval: input.retrieval, sourceIdByVersionId, checkpoint });
			const completed = checkpoint.resultRowsByClaimId.size;
			return { kind: "confirmation_required", total: claims.length, evidence, noEvidence: claims.length - evidence, completed, remaining: claims.length - completed, noEvidenceEmbeddingsRequired: claims.filter((claim) => claim.evidence.length === 0 && !checkpoint.noEvidenceDocumentsByClaimId.has(claim.claimId)).length, model: input.judge.identity };
		} catch (error) {
			if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
			return { kind: "confirmation_required", total: claims.length, evidence, noEvidence: claims.length - evidence, completed: 0, remaining: claims.length, noEvidenceEmbeddingsRequired: claims.length - evidence, model: input.judge.identity };
		}
	}
	const checkpoint = await openSciFactReasoningCheckpoint({ outputDirectory: input.outputDirectory, identity: runIdentity, create: true });
	validateCheckpoint({ claims, retrieval: input.retrieval, sourceIdByVersionId, checkpoint });
	const health = await input.app.check();
	if (health.embeddingCredential !== "ready" || health.conversationalCredential !== "ready") throw new Error("SciFact reasoning evaluation credentials are not ready.");
	const loadPassages = input.loadPassages ?? loadSciFactReasoningPassages;
	for (const claim of claims) {
		if (checkpoint.resultRowsByClaimId.has(claim.claimId)) continue;
		const documents = claim.evidence.length > 0 ? successfulRetrievalDocuments(input.retrieval, claim.claimId) : await retrieveOrResumeNoEvidenceDocuments({ claim, checkpoint, app: input.app, sourceIdByVersionId });
		const passages = await loadPassages({ lanceDbDirectory: input.app.layout.lanceDbDir, documents, sourceIdByVersionId, indexFingerprint: input.app.denseRetrieval.fingerprint.value });
		const attempt = await input.judge.judge({ claimId: claim.claimId, text: claim.text }, passages);
		await checkpoint.saveResult(resultRow(claim, documents, passages, attempt));
	}
	await checkpoint.publish(summary({ identity: runIdentity, archivistVersion: input.archivistVersion, claims, rows: [...checkpoint.resultRowsByClaimId.values()] }));
	return { kind: "completed", total: claims.length, evidence, noEvidence: claims.length - evidence };
}

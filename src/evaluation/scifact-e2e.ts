import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ArchivistContainer } from "../app/container.js";
import { assertSameFingerprint, createLayer2Fingerprint } from "../config/fingerprint.js";
import {
	openSciFactE2ECheckpoint,
	SCIFACT_E2E_EVALUATOR_VERSION,
	type SciFactE2ECheckpointIdentity,
	type SciFactE2ENaturalScore,
	type SciFactE2EResultRow,
} from "./scifact-e2e-checkpoint.js";
import type {
	SciFactE2EManifest,
	SciFactE2EVerificationQuestion,
} from "./scifact-e2e-manifest.js";
import {
	citationValid,
	scoreSciFactE2EQuestion,
	summarizeSciFactE2E,
	type SciFactE2EIssuedEvidence,
	type SciFactE2EScore,
} from "./scifact-e2e-score.js";
import type { SciFactE2ERunner } from "./scifact-e2e-session.js";
import type { SciFactReasoningSource } from "./scifact-reasoning-source.js";
import { canonicalNearestPath } from "./scifact-path.js";
import { assertDedicatedEvaluationHome, matchSciFactCorpus } from "./scifact-setup.js";
import type { SciFactCorpusSource, SciFactSplitSource } from "./scifact-source.js";

export interface SciFactE2EPreview {
	readonly kind: "confirmation_required";
	readonly total: number;
	readonly verification: number;
	readonly natural: number;
	readonly verificationExpectedLabels: { readonly SUPPORT: number; readonly CONTRADICT: number; readonly NOT_ENOUGH_EVIDENCE: number };
	readonly verificationSelectionGroups: { readonly random: number; readonly difficult: number };
	readonly maximumSearches: number;
	readonly completed: number;
	readonly remaining: number;
	readonly model: SciFactE2ERunner["identity"];
}

export interface SciFactE2ECompleted {
	readonly kind: "completed";
	readonly total: number;
	readonly verification: number;
	readonly natural: number;
}

function inside(root: string, candidate: string): boolean {
	const path = relative(root, candidate);
	return path === "" || (!path.startsWith(`..${sep}`) && path !== ".." && !isAbsolute(path));
}

function assertIsolatedPaths(outputDirectory: string, sourceRoot: string, home: string): { readonly source: string; readonly home: string } {
	const [output, source, evaluationHome] = [canonicalNearestPath(outputDirectory), canonicalNearestPath(sourceRoot), canonicalNearestPath(home)];
	if ([source, evaluationHome, output].some((left, index, paths) => paths.some((right, rightIndex) => index !== rightIndex && inside(left, right)))) {
		throw new Error("SciFact end-to-end source, home, and output paths must not overlap.");
	}
	return { source, home: evaluationHome };
}

function validateManifest(manifest: SciFactE2EManifest): void {
	const questions = manifest.questions;
	const verification = questions.filter((question): question is SciFactE2EVerificationQuestion => question.kind === "verification");
	if (questions.length !== 25 || verification.length !== 20 || questions.filter((question) => question.kind === "natural" && question.selectionGroup === "natural").length !== 5 ||
		new Set(questions.map((question) => question.id)).size !== questions.length ||
		questions.some((question) => !/^(?:0|[1-9]\d*)$/u.test(question.id) || !Number.isSafeInteger(Number(question.id))) ||
		verification.filter((question) => question.selectionGroup === "random").length !== 10 ||
		verification.filter((question) => question.selectionGroup === "difficult").length !== 10 ||
		verification.filter((question) => question.expectedJudgment === "SUPPORT").length !== 7 ||
		verification.filter((question) => question.expectedJudgment === "CONTRADICT").length !== 7 ||
		verification.filter((question) => question.expectedJudgment === "NOT_ENOUGH_EVIDENCE").length !== 6) {
		throw new Error("Invalid SciFact end-to-end manifest balance.");
	}
}

function identity(input: {
	readonly manifest: SciFactE2EManifest;
	readonly corpus: SciFactCorpusSource;
	readonly split: SciFactSplitSource;
	readonly reasoning: SciFactReasoningSource;
	readonly runner: SciFactE2ERunner;
	readonly bundledPolicySha256: string;
	readonly corpusFingerprint: string;
}): SciFactE2ECheckpointIdentity {
	return {
		manifestSha256: input.manifest.sha256,
		corpusManifestSha256: input.corpus.manifestSha256,
		queriesSha256: input.split.queriesSha256,
		qrelsSha256: input.split.qrelsSha256,
		verificationSha256: input.reasoning.verificationSha256,
		bundledPolicySha256: input.bundledPolicySha256,
		corpusFingerprint: input.corpusFingerprint,
		model: input.runner.identity,
		questions: input.manifest.questions.map((question) => ({ id: question.id, question: question.question })).toSorted((left, right) => Number(left.id) - Number(right.id)),
		evaluatorVersion: SCIFACT_E2E_EVALUATOR_VERSION,
	};
}

function issuedEvidence(row: SciFactE2EResultRow, sourceIds: ReadonlyMap<string, string>, evidence: Pick<ArchivistContainer["evidence"], "getIssued">): readonly SciFactE2EIssuedEvidence[] {
	return row.attempt.trace.searches.flatMap((search) => search.resultIds.flatMap((result) => {
		const issued = evidence.getIssued(search.queryRunId as never, result.evidenceId as never);
		if (issued === undefined) return [];
		const documentId = sourceIds.get(issued.displayName);
		return documentId === undefined ? [] : [{ evidenceId: result.evidenceId, documentId, text: issued.text }];
	}));
}

function naturalScore(row: SciFactE2EResultRow, question: Extract<SciFactE2EManifest["questions"][number], { readonly kind: "natural" }>, sourceIds: ReadonlyMap<string, string>, evidence: Pick<ArchivistContainer["evidence"], "getIssued">): SciFactE2ENaturalScore {
	const trace = normalizedTrace(row, sourceIds);
	return { publicationSucceeded: row.attempt.answer !== undefined, expectedDocumentRetrieved: trace.searches.some((search) => search.resultIds.some((result) => question.expectedDocumentIds.includes(result.documentId))), expectedDocumentRetrievedBySearch: trace.searches.map((search) => search.resultIds.some((result) => question.expectedDocumentIds.includes(result.documentId))), citationValid: citationValid(row.attempt.answer, issuedEvidence(row, sourceIds, evidence)), searchCount: trace.searches.length, evidenceReadAttempted: trace.evidenceReads.attempts.length > 0, evidenceReadSucceeded: trace.evidenceReads.successes.length > 0 };
}

function normalizedTrace(row: SciFactE2EResultRow, sourceIds: ReadonlyMap<string, string>) {
	return { ...row.attempt.trace, searches: row.attempt.trace.searches.map((search) => ({ ...search, resultIds: search.resultIds.map((result) => ({ ...result, documentId: sourceIds.get(result.documentId) ?? result.documentId })) })) };
}

function score(row: SciFactE2EResultRow, question: SciFactE2EVerificationQuestion, reasoning: SciFactReasoningSource, sourceIds: ReadonlyMap<string, string>, evidence: Pick<ArchivistContainer["evidence"], "getIssued">): SciFactE2EScore {
	const claim = reasoning.claims.find((item) => item.claimId === question.claimId);
	if (claim === undefined || claim.expectedJudgment !== question.expectedJudgment) {
		throw new Error(`SciFact end-to-end question source mismatch: ${question.id}.`);
	}
	return scoreSciFactE2EQuestion({
		question: { ...question, expectedRationales: claim.evidence.map(({ documentId, rationaleSets }) => ({ documentId, rationaleSets })) },
		trace: normalizedTrace(row, sourceIds),
		...(row.attempt.answer === undefined ? {} : { answer: row.attempt.answer }),
		issuedEvidence: issuedEvidence(row, sourceIds, evidence),
		latencyMs: row.attempt.latencyMs,
		usage: { inputTokens: row.attempt.usage.input, outputTokens: row.attempt.usage.output },
		cost: row.attempt.usage.cost,
	});
}

function metrics(input: {
	readonly checkpoint: ReadonlyMap<string, SciFactE2EResultRow>;
	readonly manifest: SciFactE2EManifest;
	readonly reasoning: SciFactReasoningSource;
	readonly runIdentity: SciFactE2ECheckpointIdentity;
	readonly archivistVersion: string;
	readonly sourceIds: ReadonlyMap<string, string>;
	readonly evidence: Pick<ArchivistContainer["evidence"], "getIssued">;
}) {
	const scored = [...input.checkpoint.values()].flatMap((row) => row.score === undefined ? [] : [row.score]);
	const natural = [...input.checkpoint.values()].filter((row): row is SciFactE2EResultRow & { readonly natural: SciFactE2ENaturalScore } => row.natural !== undefined);
	const naturalMetrics = {
		count: natural.length,
		publicationSuccessRate: natural.length === 0 ? null : natural.filter((row) => row.natural.publicationSucceeded).length / natural.length,
		expectedDocumentRetrievalRate: natural.length === 0 ? null : natural.filter((row) => row.natural.expectedDocumentRetrieved).length / natural.length,
		citationValidityRate: (() => { const applicable = natural.filter((row) => row.natural.citationValid !== null); return applicable.length === 0 ? null : applicable.filter((row) => row.natural.citationValid).length / applicable.length; })(),
		expectedDocumentRetrievalBySearchNumber: Object.fromEntries([0, 1, 2].map((index) => [index + 1, natural.length === 0 ? null : natural.filter((row) => row.natural.expectedDocumentRetrievedBySearch[index] === true).length / natural.length])) as Record<1 | 2 | 3, number | null>,
		searchCountDistribution: natural.reduce<Record<number, number>>((distribution, row) => ({ ...distribution, [row.natural.searchCount]: (distribution[row.natural.searchCount] ?? 0) + 1 }), {}),
		evidenceReadAttemptRate: natural.length === 0 ? null : natural.filter((row) => row.natural.evidenceReadAttempted).length / natural.length,
		evidenceReadSuccessRate: natural.length === 0 ? null : natural.filter((row) => row.natural.evidenceReadSucceeded).length / natural.length,
		totalLatencyMs: natural.reduce((total, row) => total + row.attempt.latencyMs, 0),
		totalUsage: natural.reduce((total, row) => ({ input: total.input + row.attempt.usage.input, output: total.output + row.attempt.usage.output, cost: total.cost + row.attempt.usage.cost }), { input: 0, output: 0, cost: 0 }),
	};
	return { identity: input.runIdentity, versions: { archivist: input.archivistVersion }, counts: { total: input.manifest.questions.length, verification: scored.length, natural: natural.length }, metrics: summarizeSciFactE2E(scored), naturalMetrics };
}

export async function runSciFactE2E(input: {
	readonly corpus: SciFactCorpusSource;
	readonly split: SciFactSplitSource;
	readonly reasoning: SciFactReasoningSource;
	readonly manifest: SciFactE2EManifest;
	readonly home: string;
	readonly app: Pick<ArchivistContainer, "layout" | "registry" | "check" | "evidence">;
	readonly runner: SciFactE2ERunner;
	readonly outputDirectory: string;
	readonly confirmProviderCost: boolean;
	readonly bundledPolicySha256: string;
	readonly archivistVersion: string;
}): Promise<SciFactE2EPreview | SciFactE2ECompleted> {
	if (input.split.split !== "train" || input.reasoning.split !== "train") throw new Error("SciFact end-to-end evaluation requires train sources.");
	const paths = assertIsolatedPaths(input.outputDirectory, input.corpus.root, input.home);
	const home = assertDedicatedEvaluationHome(paths.home);
	if (home !== canonicalNearestPath(input.app.layout.home)) throw new Error("SciFact end-to-end evaluation home does not match the active container.");
	validateManifest(input.manifest);
	const corpusFingerprint = createLayer2Fingerprint();
	assertSameFingerprint(await input.app.registry.readFingerprint(), corpusFingerprint);
	matchSciFactCorpus(input.corpus, await input.app.registry.listManagedActiveVersions(), true);
	const sourceIds = new Map(input.corpus.documents.map((document) => [document.normalizedName, document.sourceId]));
	const runIdentity = identity({ manifest: input.manifest, corpus: input.corpus, split: input.split, reasoning: input.reasoning, runner: input.runner, bundledPolicySha256: input.bundledPolicySha256, corpusFingerprint: corpusFingerprint.value });
	const questions = [...input.manifest.questions].toSorted((left, right) => Number(left.id) - Number(right.id));
	const verificationQuestions = questions.filter((question): question is SciFactE2EVerificationQuestion => question.kind === "verification");
	const verification = verificationQuestions.length;
	const previewCounts = {
		verificationExpectedLabels: { SUPPORT: verificationQuestions.filter((question) => question.expectedJudgment === "SUPPORT").length, CONTRADICT: verificationQuestions.filter((question) => question.expectedJudgment === "CONTRADICT").length, NOT_ENOUGH_EVIDENCE: verificationQuestions.filter((question) => question.expectedJudgment === "NOT_ENOUGH_EVIDENCE").length },
		verificationSelectionGroups: { random: verificationQuestions.filter((question) => question.selectionGroup === "random").length, difficult: verificationQuestions.filter((question) => question.selectionGroup === "difficult").length },
	};

	if (!input.confirmProviderCost) {
		try {
			const checkpoint = await openSciFactE2ECheckpoint({ outputDirectory: input.outputDirectory, identity: runIdentity, create: false });
			const completed = checkpoint.resultRowsByQuestionId.size;
			return { kind: "confirmation_required", total: questions.length, verification, natural: questions.length - verification, ...previewCounts, maximumSearches: questions.length * 3, completed, remaining: questions.length - completed, model: input.runner.identity };
		} catch (error) {
			if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
			return { kind: "confirmation_required", total: questions.length, verification, natural: questions.length - verification, ...previewCounts, maximumSearches: questions.length * 3, completed: 0, remaining: questions.length, model: input.runner.identity };
		}
	}

	const checkpoint = await openSciFactE2ECheckpoint({ outputDirectory: input.outputDirectory, identity: runIdentity, create: true });
	const health = await input.app.check();
	if (health.embeddingCredential !== "ready" || health.conversationalCredential !== "ready") {
		throw new Error("SciFact end-to-end evaluation credentials are not ready.");
	}
	for (const question of questions) {
		if (checkpoint.resultRowsByQuestionId.has(question.id)) continue;
		const attempt = await input.runner.run(question.question);
		const row: SciFactE2EResultRow = { questionId: question.id, question: question.question, kind: question.kind, selectionGroup: question.selectionGroup, attempt };
		if (question.kind === "verification") {
			await checkpoint.saveResult({ ...row, score: score(row, question, input.reasoning, sourceIds, input.app.evidence) });
		} else await checkpoint.saveResult({ ...row, natural: naturalScore(row, question, sourceIds, input.app.evidence) });
	}
	await checkpoint.publish(metrics({ checkpoint: checkpoint.resultRowsByQuestionId, manifest: input.manifest, reasoning: input.reasoning, runIdentity, archivistVersion: input.archivistVersion, sourceIds, evidence: input.app.evidence }));
	return { kind: "completed", total: questions.length, verification, natural: questions.length - verification };
}

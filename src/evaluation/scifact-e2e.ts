import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ArchivistContainer } from "../app/container.js";
import { assertSameFingerprint, createLayer2Fingerprint } from "../config/fingerprint.js";
import {
	openSciFactE2ECheckpoint,
	SCIFACT_E2E_EVALUATOR_VERSION,
	type SciFactE2ECheckpointIdentity,
	type SciFactE2EResultRow,
} from "./scifact-e2e-checkpoint.js";
import type {
	SciFactE2EManifest,
	SciFactE2EVerificationQuestion,
} from "./scifact-e2e-manifest.js";
import {
	scoreSciFactE2EQuestion,
	summarizeSciFactE2E,
	type SciFactE2EIssuedCitation,
	type SciFactE2EScore,
} from "./scifact-e2e-score.js";
import type { SciFactE2ERunner } from "./scifact-e2e-session.js";
import type { SciFactReasoningSource } from "./scifact-reasoning-source.js";
import { assertDedicatedEvaluationHome, matchSciFactCorpus } from "./scifact-setup.js";
import type { SciFactCorpusSource, SciFactSplitSource } from "./scifact-source.js";

export interface SciFactE2EPreview {
	readonly kind: "confirmation_required";
	readonly total: number;
	readonly verification: number;
	readonly natural: number;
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

async function nearestExistingAncestor(path: string): Promise<string> {
	let candidate = resolve(path);
	for (;;) {
		try {
			await lstat(candidate);
			return realpath(candidate);
		} catch (error) {
			if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
			const parent = resolve(candidate, "..");
			if (parent === candidate) throw error;
			candidate = parent;
		}
	}
}

async function assertSafeOutput(outputDirectory: string, sourceRoot: string, home: string): Promise<void> {
	const [output, source, evaluationHome] = await Promise.all([
		nearestExistingAncestor(outputDirectory), realpath(sourceRoot), realpath(home),
	]);
	if (inside(source, output) || inside(evaluationHome, output)) {
		throw new Error("SciFact end-to-end output must be outside the source and evaluation home.");
	}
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
	readonly runner: SciFactE2ERunner;
	readonly bundledPolicySha256: string;
	readonly corpusFingerprint: string;
}): SciFactE2ECheckpointIdentity {
	return {
		manifestSha256: input.manifest.sha256,
		bundledPolicySha256: input.bundledPolicySha256,
		corpusFingerprint: input.corpusFingerprint,
		model: input.runner.identity,
		questionIds: input.manifest.questions.map((question) => question.id).toSorted((left, right) => Number(left) - Number(right)),
		evaluatorVersion: SCIFACT_E2E_EVALUATOR_VERSION,
	};
}

function issuedCitations(row: SciFactE2EResultRow): readonly SciFactE2EIssuedCitation[] {
	const documentsByEvidenceId = new Map(row.attempt.trace.searches.flatMap((search) => search.resultIds.map((result) => [result.evidenceId, result.documentId] as const)));
	return row.attempt.answer?.sections.flatMap((section) => section.claims.flatMap((claim) => claim.citations.map((citation) => ({
		evidenceId: citation.evidenceId,
		documentId: documentsByEvidenceId.get(citation.evidenceId) ?? "unknown",
		quote: citation.quote,
	})))) ?? [];
}

function score(row: SciFactE2EResultRow, question: SciFactE2EVerificationQuestion, reasoning: SciFactReasoningSource): SciFactE2EScore {
	const claim = reasoning.claims.find((item) => item.claimId === question.claimId);
	if (claim === undefined || claim.expectedJudgment !== question.expectedJudgment) {
		throw new Error(`SciFact end-to-end question source mismatch: ${question.id}.`);
	}
	return scoreSciFactE2EQuestion({
		question: { ...question, expectedRationales: claim.evidence.map(({ documentId, rationaleSets }) => ({ documentId, rationaleSets })) },
		trace: row.attempt.trace,
		issuedCitations: issuedCitations(row),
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
}) {
	const questions = new Map(input.manifest.questions.map((question) => [question.id, question]));
	const scored = [...input.checkpoint.values()].flatMap((row) => {
		const question = questions.get(row.questionId);
		return question?.kind === "verification" ? [score(row, question, input.reasoning)] : [];
	});
	return {
		identity: input.runIdentity,
		versions: { archivist: input.archivistVersion },
		counts: { total: input.manifest.questions.length, verification: scored.length, natural: input.manifest.questions.length - scored.length },
		metrics: summarizeSciFactE2E(scored),
	};
}

export async function runSciFactE2E(input: {
	readonly corpus: SciFactCorpusSource;
	readonly split: SciFactSplitSource;
	readonly reasoning: SciFactReasoningSource;
	readonly manifest: SciFactE2EManifest;
	readonly home: string;
	readonly app: Pick<ArchivistContainer, "layout" | "registry" | "check">;
	readonly runner: SciFactE2ERunner;
	readonly outputDirectory: string;
	readonly confirmProviderCost: boolean;
	readonly bundledPolicySha256: string;
	readonly archivistVersion: string;
}): Promise<SciFactE2EPreview | SciFactE2ECompleted> {
	if (input.split.split !== "train" || input.reasoning.split !== "train") throw new Error("SciFact end-to-end evaluation requires train sources.");
	const home = assertDedicatedEvaluationHome(input.home);
	if (home !== resolve(input.app.layout.home)) throw new Error("SciFact end-to-end evaluation home does not match the active container.");
	validateManifest(input.manifest);
	await assertSafeOutput(input.outputDirectory, input.corpus.root, home);
	const corpusFingerprint = createLayer2Fingerprint();
	assertSameFingerprint(await input.app.registry.readFingerprint(), corpusFingerprint);
	matchSciFactCorpus(input.corpus, await input.app.registry.listManagedActiveVersions(), true);
	const runIdentity = identity({ manifest: input.manifest, runner: input.runner, bundledPolicySha256: input.bundledPolicySha256, corpusFingerprint: corpusFingerprint.value });
	const questions = [...input.manifest.questions].toSorted((left, right) => Number(left.id) - Number(right.id));
	const verification = questions.filter((question) => question.kind === "verification").length;

	if (!input.confirmProviderCost) {
		try {
			const checkpoint = await openSciFactE2ECheckpoint({ outputDirectory: input.outputDirectory, identity: runIdentity, create: false });
			const completed = checkpoint.resultRowsByQuestionId.size;
			return { kind: "confirmation_required", total: questions.length, verification, natural: questions.length - verification, maximumSearches: questions.length * 3, completed, remaining: questions.length - completed, model: input.runner.identity };
		} catch (error) {
			if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
			return { kind: "confirmation_required", total: questions.length, verification, natural: questions.length - verification, maximumSearches: questions.length * 3, completed: 0, remaining: questions.length, model: input.runner.identity };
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
		const row: SciFactE2EResultRow = { questionId: question.id, kind: question.kind, selectionGroup: question.selectionGroup, attempt };
		if (question.kind === "verification") {
			await checkpoint.saveResult({ ...row, score: score(row, question, input.reasoning) });
		} else await checkpoint.saveResult(row);
	}
	await checkpoint.publish(metrics({ checkpoint: checkpoint.resultRowsByQuestionId, manifest: input.manifest, reasoning: input.reasoning, runIdentity, archivistVersion: input.archivistVersion }));
	return { kind: "completed", total: questions.length, verification, natural: questions.length - verification };
}

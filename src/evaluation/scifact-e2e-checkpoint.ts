import { lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { validateGroundedAnswer, type GroundedAnswer } from "../domain/contracts.js";
import { isPublicToolCode } from "../pi/tools.js";
import { SUBMISSION_FAILURE_STAGES, type SubmissionFailureStage } from "../domain/submission-failure-stage.js";
import type { SciFactE2ESelectionGroup } from "./scifact-e2e-manifest.js";
import type { SciFactE2EAttempt, SciFactE2ERunnerIdentity } from "./scifact-e2e-session.js";
import type { SciFactE2EScore, SciFactE2EStance } from "./scifact-e2e-score.js";
import type { SciFactE2ESubmissionDiagnostic, SciFactE2ETrace } from "./scifact-e2e-trace.js";
import type { SciFactJudgment } from "./scifact-reasoning-source.js";

export const SCIFACT_E2E_CHECKPOINT_VERSION = "scifact-e2e-checkpoint-v7";
export const SCIFACT_E2E_EVALUATOR_VERSION = "scifact-e2e-v7";

export interface SciFactE2ECheckpointIdentity {
	readonly manifestSha256: string;
	readonly corpusManifestSha256: string;
	readonly queriesSha256: string;
	readonly qrelsSha256: string;
	readonly verificationSha256: string;
	readonly bundledPolicySha256: string;
	readonly corpusFingerprint: string;
	readonly model: SciFactE2ERunnerIdentity;
	readonly questions: readonly { readonly id: string; readonly question: string }[];
	readonly evaluatorVersion: typeof SCIFACT_E2E_EVALUATOR_VERSION;
}

export interface SciFactE2ENaturalScore {
	readonly publicationSucceeded: boolean;
	readonly expectedDocumentRetrieved: boolean;
	readonly expectedDocumentRetrievedBySearch: readonly boolean[];
	readonly citationValid: boolean | null;
	readonly searchCount: number;
	readonly evidenceReadAttempted: boolean;
	readonly evidenceReadSucceeded: boolean;
}

export type SciFactE2EResultRow = {
	readonly questionId: string;
	readonly question: string;
	readonly kind: "verification" | "natural";
	readonly selectionGroup: SciFactE2ESelectionGroup;
	readonly attempt: SciFactE2EAttempt;
	readonly score?: SciFactE2EScore;
	readonly natural?: SciFactE2ENaturalScore;
};

export interface SciFactE2ECheckpointStore {
	readonly resultRowsByQuestionId: ReadonlyMap<string, SciFactE2EResultRow>;
	saveResult(row: SciFactE2EResultRow): Promise<void>;
	publish(metrics: unknown): Promise<void>;
}

type Checkpoint = { readonly version: typeof SCIFACT_E2E_CHECKPOINT_VERSION; readonly identity: SciFactE2ECheckpointIdentity; readonly resultRows: readonly SciFactE2EResultRow[] };
const checkpointName = "checkpoint.json";
const recoveryNames = new Set([checkpointName, `${checkpointName}.tmp`, "run.jsonl", "run.jsonl.tmp", "metrics.json", "metrics.json.tmp"]);
const decimalId = /^(?:0|[1-9]\d*)$/u;
const judgments = new Set<SciFactJudgment>(["SUPPORT", "CONTRADICT", "NOT_ENOUGH_EVIDENCE"]);
const stances = new Set<SciFactE2EStance>(["SUPPORT", "CONTRADICT", "NOT_ENOUGH_EVIDENCE", "UNSCORABLE"]);

function exactObject(value: unknown, keys: readonly string[], label: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`Invalid SciFact E2E checkpoint ${label}.`);
	const object = value as Record<string, unknown>;
	if (Object.keys(object).length !== keys.length || keys.some((key) => !Object.hasOwn(object, key))) throw new Error(`Invalid SciFact E2E checkpoint ${label} keys.`);
	return object;
}
function string(value: unknown, label: string): string { if (typeof value !== "string" || value.length === 0) throw new Error(`Invalid SciFact E2E checkpoint ${label}.`); return value; }
function finite(value: unknown, label: string): number { if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`Invalid SciFact E2E checkpoint ${label}.`); return value; }
function nonnegative(value: unknown, label: string): number { const result = finite(value, label); if (result < 0) throw new Error(`Invalid SciFact E2E checkpoint ${label}.`); return result; }
function questionId(value: unknown): string { const id = string(value, "question ID"); if (!decimalId.test(id) || !Number.isSafeInteger(Number(id))) throw new Error("Invalid SciFact E2E checkpoint question ID."); return id; }
function boolean(value: unknown, label: string): boolean { if (typeof value !== "boolean") throw new Error(`Invalid SciFact E2E checkpoint ${label}.`); return value; }
function submissionStage(value: unknown): SubmissionFailureStage { if (typeof value !== "string" || !(SUBMISSION_FAILURE_STAGES as readonly string[]).includes(value)) throw new Error("Invalid SciFact E2E checkpoint submission stage."); return value as SubmissionFailureStage; }

function identity(value: unknown): SciFactE2ECheckpointIdentity {
	const row = exactObject(value, ["manifestSha256", "corpusManifestSha256", "queriesSha256", "qrelsSha256", "verificationSha256", "bundledPolicySha256", "corpusFingerprint", "model", "questions", "evaluatorVersion"], "identity");
	const model = exactObject(row.model, ["provider", "model", "thinkingLevel"], "model identity");
	if (!Array.isArray(row.questions) || row.questions.length === 0 || row.evaluatorVersion !== SCIFACT_E2E_EVALUATOR_VERSION) throw new Error("Invalid SciFact E2E checkpoint identity.");
	const questions = row.questions.map((value) => { const question = exactObject(value, ["id", "question"], "question identity"); return { id: questionId(question.id), question: string(question.question, "public question") }; });
	if (new Set(questions.map((question) => question.id)).size !== questions.length || questions.some((question, index) => index > 0 && Number(questions[index - 1]!.id) >= Number(question.id))) throw new Error("Invalid SciFact E2E checkpoint identity questions.");
	return { manifestSha256: string(row.manifestSha256, "manifest digest"), corpusManifestSha256: string(row.corpusManifestSha256, "corpus manifest digest"), queriesSha256: string(row.queriesSha256, "queries digest"), qrelsSha256: string(row.qrelsSha256, "qrels digest"), verificationSha256: string(row.verificationSha256, "verification digest"), bundledPolicySha256: string(row.bundledPolicySha256, "policy digest"), corpusFingerprint: string(row.corpusFingerprint, "corpus fingerprint"), model: { provider: string(model.provider, "model provider"), model: string(model.model, "model"), thinkingLevel: string(model.thinkingLevel, "thinking level") }, questions, evaluatorVersion: row.evaluatorVersion };
}

function answer(value: unknown): GroundedAnswer {
	const parsed = validateGroundedAnswer(value);
	if (!parsed.ok) throw new Error("Invalid SciFact E2E checkpoint answer.");
	return structuredClone(parsed.value);
}
function submission(value: unknown, allowOmitted = false): SciFactE2ESubmissionDiagnostic {
	const row = value as Record<string, unknown>;
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Invalid SciFact E2E checkpoint submission.");
	const started = boolean(row.started, "submission start");
	const ended = boolean(row.ended, "submission end");
	if (!ended) {
		exactObject(row, ["started", "ended"], "submission");
		if (!started && !allowOmitted) throw new Error("Invalid SciFact E2E checkpoint submission.");
		return { started, ended };
	}
	if (!Object.hasOwn(row, "outcome") || !["validated_final", "error", "cancelled", "runtime_error", "invalid_result"].includes(row.outcome as string)) throw new Error("Invalid SciFact E2E checkpoint submission.");
	if (row.outcome === "validated_final") {
		const statusMatched = Object.hasOwn(row, "statusMatched");
		exactObject(row, ["started", "ended", "outcome", "status", ...(statusMatched ? ["statusMatched"] : [])], "submission");
		if (!answerStatus(row.status) || (statusMatched && !started)) throw new Error("Invalid SciFact E2E checkpoint submission.");
		return { started, ended: true, outcome: "validated_final", status: row.status, ...(statusMatched ? { statusMatched: boolean(row.statusMatched, "submission status match") } : {}) };
	}
	if (row.outcome === "error") {
		exactObject(row, ["started", "ended", "outcome", "code", "stage"], "submission");
		const code = string(row.code, "submission code");
		if (!isPublicToolCode(code) || code === "ARCHIVIST_TOOL_CANCELLED") throw new Error("Invalid SciFact E2E checkpoint submission.");
		return { started, ended: true, outcome: "error", code, stage: submissionStage(row.stage) };
	}
	if (row.outcome === "cancelled") {
		exactObject(row, ["started", "ended", "outcome", "code"], "submission");
		if (row.code !== "ARCHIVIST_TOOL_CANCELLED") throw new Error("Invalid SciFact E2E checkpoint submission.");
		return { started, ended: true, outcome: "cancelled", code: row.code };
	}
	exactObject(row, ["started", "ended", "outcome"], "submission");
	return { started, ended: true, outcome: row.outcome as "runtime_error" | "invalid_result" };
}

function answerStatus(value: unknown): value is NonNullable<SciFactE2ETrace["publication"]>["status"] {
	return value === "grounded" || value === "partial" || value === "weak_evidence" || value === "no_evidence" || value === "retrieval_error";
}
function trace(value: unknown): SciFactE2ETrace {
	const row = exactObject(value, ["searches", "evidenceReads", "submissionAttempts", "submission", ...(Object.hasOwn(value as object, "publication") ? ["publication"] : []), "malformedEvents"], "trace");
	if (!Array.isArray(row.searches) || !Array.isArray(row.malformedEvents)) throw new Error("Invalid SciFact E2E checkpoint trace.");
	const searches = row.searches.map((value) => { const search = exactObject(value, ["query", "queryRunId", "resultIds", "latencyMs", "outcome"], "search"); if (!Array.isArray(search.resultIds) || (search.outcome !== "success" && search.outcome !== "retrieval_error")) throw new Error("Invalid SciFact E2E checkpoint search."); return { query: string(search.query, "search query"), queryRunId: string(search.queryRunId, "query run ID"), resultIds: search.resultIds.map((value) => { const result = exactObject(value, ["documentId", "chunkId", "evidenceId", "mnemonic"], "search result"); return { documentId: string(result.documentId, "document ID"), chunkId: string(result.chunkId, "chunk ID"), evidenceId: string(result.evidenceId, "evidence ID"), mnemonic: string(result.mnemonic, "mnemonic") }; }), latencyMs: nonnegative(search.latencyMs, "search latency"), outcome: search.outcome as "success" | "retrieval_error" }; });
	const reads = exactObject(row.evidenceReads, ["attempts", "successes"], "evidence reads");
	if (!Array.isArray(reads.attempts) || !Array.isArray(reads.successes)) throw new Error("Invalid SciFact E2E checkpoint evidence reads.");
	const read = (value: unknown) => { const read = exactObject(value, ["queryRunId", "evidenceId"], "evidence read"); return { queryRunId: string(read.queryRunId, "query run ID"), evidenceId: string(read.evidenceId, "evidence ID") }; };
	const successes = reads.successes.map((value) => { const success = exactObject(value, ["queryRunId", "evidenceId", "documentId", "mnemonic"], "evidence read success"); return { queryRunId: string(success.queryRunId, "query run ID"), evidenceId: string(success.evidenceId, "evidence ID"), documentId: string(success.documentId, "document ID"), mnemonic: string(success.mnemonic, "mnemonic") }; });
	const malformedEvents = row.malformedEvents.map((value) => string(value, "malformed event"));
	if (!Array.isArray(row.submissionAttempts) || row.submissionAttempts.length > 2) throw new Error("Invalid SciFact E2E checkpoint submission attempts.");
	const submissionAttempts = row.submissionAttempts.map((value) => submission(value));
	if (submissionAttempts.some((attempt, index) => !attempt.ended && index !== submissionAttempts.length - 1)) throw new Error("Invalid SciFact E2E checkpoint submission attempt order.");
	const parsedSubmission = submission(row.submission, true);
	const expectedSubmission = submissionAttempts.at(-1) ?? { started: false, ended: false };
	if (!isDeepStrictEqual(parsedSubmission, expectedSubmission)) throw new Error("Invalid SciFact E2E checkpoint final submission.");
	const finalValidated = parsedSubmission.ended && parsedSubmission.outcome === "validated_final" && parsedSubmission.statusMatched === true;
	if (!Object.hasOwn(row, "publication")) {
		if (finalValidated) throw new Error("Invalid SciFact E2E checkpoint publication consistency.");
		return { searches, evidenceReads: { attempts: reads.attempts.map(read), successes }, submissionAttempts, submission: parsedSubmission, malformedEvents };
	}
	const publication = exactObject(row.publication, ["answer", ...(Object.hasOwn(row.publication as object, "rendered") ? ["rendered"] : []), "status"], "publication");
	if (!["grounded", "partial", "weak_evidence", "no_evidence", "retrieval_error"].includes(string(publication.status, "publication status"))) throw new Error("Invalid SciFact E2E checkpoint publication.");
	const parsedAnswer = answer(publication.answer);
	if (!finalValidated || publication.status !== parsedSubmission.status || publication.status !== parsedAnswer.status) throw new Error("Invalid SciFact E2E checkpoint publication consistency.");
	return { searches, evidenceReads: { attempts: reads.attempts.map(read), successes }, submissionAttempts, submission: parsedSubmission, publication: { answer: parsedAnswer, ...(publication.rendered === undefined ? {} : { rendered: string(publication.rendered, "rendered answer") }), status: publication.status as NonNullable<SciFactE2ETrace["publication"]>["status"] }, malformedEvents };
}
function attempt(value: unknown): SciFactE2EAttempt {
	const row = value as Record<string, unknown>;
	if (typeof value !== "object" || value === null || Array.isArray(value) || !Object.hasOwn(row, "trace") || !Object.hasOwn(row, "latencyMs") || !Object.hasOwn(row, "usage") || Object.keys(row).some((key) => !["trace", "answer", "latencyMs", "usage", "failure"].includes(key))) throw new Error("Invalid SciFact E2E checkpoint attempt.");
	const usage = exactObject(row.usage, ["input", "output", "cacheRead", "cacheWrite", ...(Object.hasOwn(row.usage as object, "reasoning") ? ["reasoning"] : []), "cost"], "usage");
	if (row.failure !== undefined && !["missing_publication", "invalid_tool_output", "destructive_tool_attempt"].includes(row.failure as string)) throw new Error("Invalid SciFact E2E checkpoint failure.");
	const parsedTrace = trace(row.trace);
	const parsedAnswer = row.answer === undefined ? undefined : answer(row.answer);
	if ((parsedAnswer === undefined && row.failure === undefined) ||
		(row.failure === "missing_publication" && parsedAnswer !== undefined) ||
		(parsedAnswer !== undefined && (parsedTrace.publication === undefined || parsedTrace.publication.rendered === undefined ||
			!isDeepStrictEqual(parsedAnswer, parsedTrace.publication.answer)))) {
		throw new Error("Invalid SciFact E2E checkpoint attempt consistency.");
	}
	return { trace: parsedTrace, ...(parsedAnswer === undefined ? {} : { answer: parsedAnswer }), latencyMs: nonnegative(row.latencyMs, "latency"), usage: { input: nonnegative(usage.input, "usage input"), output: nonnegative(usage.output, "usage output"), cacheRead: nonnegative(usage.cacheRead, "usage cache read"), cacheWrite: nonnegative(usage.cacheWrite, "usage cache write"), ...(usage.reasoning === undefined ? {} : { reasoning: nonnegative(usage.reasoning, "usage reasoning") }), cost: nonnegative(usage.cost, "usage cost") }, ...(row.failure === undefined ? {} : { failure: row.failure as Exclude<SciFactE2EAttempt["failure"], undefined> }) };
}
function score(value: unknown): SciFactE2EScore {
	const row = value as Record<string, unknown>;
	const required = ["questionId", "selectionGroup", "expectedJudgment", "automaticStance", "stanceCorrect", "citationValid", "expectedDocumentRetrieved", "expectedDocumentRetrievedBySearch", "expectedRationaleAvailable", "correctStanceWithValidCitation", "searchCount", "documentOverlapBySearch", "chunkOverlapBySearch", "evidenceReadAttempted", "evidenceReadSucceeded", "publicationSucceeded", "latencyMs", "usage", "cost"];
	if (typeof value !== "object" || value === null || Array.isArray(value) || required.some((key) => !Object.hasOwn(row, key)) || Object.keys(row).some((key) => ![...required, "firstExpectedDocumentSearchIndex", "manualReview"].includes(key))) throw new Error("Invalid SciFact E2E checkpoint score.");
	if ((row.selectionGroup !== "random" && row.selectionGroup !== "difficult") || !judgments.has(row.expectedJudgment as SciFactJudgment) || !stances.has(row.automaticStance as SciFactE2EStance) || !Array.isArray(row.documentOverlapBySearch) || !Array.isArray(row.chunkOverlapBySearch) || !Array.isArray(row.expectedDocumentRetrievedBySearch) || (row.citationValid !== null && typeof row.citationValid !== "boolean") || (row.correctStanceWithValidCitation !== null && typeof row.correctStanceWithValidCitation !== "boolean")) throw new Error("Invalid SciFact E2E checkpoint score.");
	const usage = exactObject(row.usage, ["inputTokens", "outputTokens"], "score usage");
	const overlap = (value: unknown) => { const result = finite(value, "overlap"); if (result < 0 || result > 1) throw new Error("Invalid SciFact E2E checkpoint overlap."); return result; };
	const documentOverlapBySearch = row.documentOverlapBySearch.map(overlap); const chunkOverlapBySearch = row.chunkOverlapBySearch.map(overlap); const expectedDocumentRetrievedBySearch = row.expectedDocumentRetrievedBySearch.map((value) => boolean(value, "search retrieval"));
	if (documentOverlapBySearch.length !== row.searchCount || chunkOverlapBySearch.length !== row.searchCount || expectedDocumentRetrievedBySearch.length !== row.searchCount) throw new Error("Invalid SciFact E2E checkpoint search diagnostics.");
	return { questionId: questionId(row.questionId), selectionGroup: row.selectionGroup, expectedJudgment: row.expectedJudgment as SciFactJudgment, automaticStance: row.automaticStance as SciFactE2EStance, stanceCorrect: boolean(row.stanceCorrect, "stance correctness"), citationValid: row.citationValid as boolean | null, expectedDocumentRetrieved: boolean(row.expectedDocumentRetrieved, "retrieval"), expectedRationaleAvailable: boolean(row.expectedRationaleAvailable, "rationale"), correctStanceWithValidCitation: row.correctStanceWithValidCitation as boolean | null, searchCount: nonnegative(row.searchCount, "search count"), documentOverlapBySearch, chunkOverlapBySearch, expectedDocumentRetrievedBySearch, ...(row.firstExpectedDocumentSearchIndex === undefined ? {} : { firstExpectedDocumentSearchIndex: nonnegative(row.firstExpectedDocumentSearchIndex, "first search index") }), evidenceReadAttempted: boolean(row.evidenceReadAttempted, "evidence attempt"), evidenceReadSucceeded: boolean(row.evidenceReadSucceeded, "evidence success"), publicationSucceeded: boolean(row.publicationSucceeded, "publication success"), latencyMs: nonnegative(row.latencyMs, "score latency"), usage: { inputTokens: nonnegative(usage.inputTokens, "input tokens"), outputTokens: nonnegative(usage.outputTokens, "output tokens") }, cost: nonnegative(row.cost, "cost"), ...(row.manualReview === undefined ? {} : { manualReview: row.manualReview === "" ? "" : (() => { throw new Error("Invalid SciFact E2E checkpoint manual review."); })() }) };
}
function naturalScore(value: unknown): SciFactE2ENaturalScore {
	const row = exactObject(value, ["publicationSucceeded", "expectedDocumentRetrieved", "expectedDocumentRetrievedBySearch", "citationValid", "searchCount", "evidenceReadAttempted", "evidenceReadSucceeded"], "natural score");
	if (row.citationValid !== null && typeof row.citationValid !== "boolean" || !Array.isArray(row.expectedDocumentRetrievedBySearch)) throw new Error("Invalid SciFact E2E checkpoint natural score.");
	const expectedDocumentRetrievedBySearch = row.expectedDocumentRetrievedBySearch.map((value) => boolean(value, "natural search retrieval"));
	if (expectedDocumentRetrievedBySearch.length !== row.searchCount) throw new Error("Invalid SciFact E2E checkpoint natural search diagnostics.");
	return { publicationSucceeded: boolean(row.publicationSucceeded, "natural publication"), expectedDocumentRetrieved: boolean(row.expectedDocumentRetrieved, "natural retrieval"), expectedDocumentRetrievedBySearch, citationValid: row.citationValid as boolean | null, searchCount: nonnegative(row.searchCount, "natural search count"), evidenceReadAttempted: boolean(row.evidenceReadAttempted, "natural evidence attempt"), evidenceReadSucceeded: boolean(row.evidenceReadSucceeded, "natural evidence success") };
}
function resultRow(value: unknown, allowedQuestionIds?: ReadonlySet<string>): SciFactE2EResultRow {
	const row = value as Record<string, unknown>;
	if (typeof value !== "object" || value === null || Array.isArray(value) || !Object.hasOwn(row, "questionId") || !Object.hasOwn(row, "question") || !Object.hasOwn(row, "kind") || !Object.hasOwn(row, "selectionGroup") || !Object.hasOwn(row, "attempt") || Object.keys(row).some((key) => !["questionId", "question", "kind", "selectionGroup", "attempt", "score", "natural"].includes(key))) throw new Error("Invalid SciFact E2E checkpoint result row.");
	const id = questionId(row.questionId); const question = string(row.question, "public question");
	if ((row.kind !== "verification" && row.kind !== "natural") || (row.selectionGroup !== "random" && row.selectionGroup !== "difficult" && row.selectionGroup !== "natural") || (row.kind === "verification") !== (row.selectionGroup !== "natural") || !allowedQuestionIds?.has(id)) throw new Error("Invalid SciFact E2E checkpoint result row.");
	const parsedScore = row.score === undefined ? undefined : score(row.score);
	const parsedNatural = row.natural === undefined ? undefined : naturalScore(row.natural);
	if ((row.kind === "verification") !== (parsedScore !== undefined) || (row.kind === "natural") !== (parsedNatural !== undefined) || (parsedScore !== undefined && (parsedScore.questionId !== id || parsedScore.selectionGroup !== row.selectionGroup))) throw new Error("Invalid SciFact E2E checkpoint result score.");
	return { questionId: id, question, kind: row.kind, selectionGroup: row.selectionGroup, attempt: attempt(row.attempt), ...(parsedScore === undefined ? {} : { score: parsedScore }), ...(parsedNatural === undefined ? {} : { natural: parsedNatural }) };
}
function checkpoint(value: unknown): Checkpoint {
	const row = exactObject(value, ["version", "identity", "resultRows"], "file");
	if (row.version !== SCIFACT_E2E_CHECKPOINT_VERSION || !Array.isArray(row.resultRows)) throw new Error("Invalid SciFact E2E checkpoint file.");
	const parsedIdentity = identity(row.identity); const questions = new Map(parsedIdentity.questions.map((question) => [question.id, question.question])); const resultRows = row.resultRows.map((value) => resultRow(value, new Set(questions.keys())));
	if (resultRows.some((row) => questions.get(row.questionId) !== row.question)) throw new Error("Invalid SciFact E2E checkpoint result question.");
	if (resultRows.some((item, index) => index > 0 && Number(resultRows[index - 1]!.questionId) >= Number(item.questionId))) throw new Error("Invalid SciFact E2E checkpoint row order.");
	return { version: row.version, identity: parsedIdentity, resultRows };
}
function json(value: unknown, spacing?: number): string { const serialized = JSON.stringify(value, null, spacing); if (serialized === undefined) throw new Error("SciFact E2E checkpoint output must be JSON-serializable."); return `${serialized}\n`; }
async function writeAtomically(directory: string, name: string, contents: string): Promise<void> { const temporary = resolve(directory, `${name}.tmp`); try { await writeFile(temporary, contents); await rename(temporary, resolve(directory, name)); } catch (error) { await unlink(temporary).catch(() => {}); throw error; } }
function sorted(rows: Iterable<SciFactE2EResultRow>): SciFactE2EResultRow[] { return [...rows].sort((left, right) => Number(left.questionId) - Number(right.questionId)); }
function copyRows(rows: ReadonlyMap<string, SciFactE2EResultRow>): ReadonlyMap<string, SciFactE2EResultRow> {
	return new Map([...rows].map(([questionId, row]) => [questionId, structuredClone(row)]));
}

export async function openSciFactE2ECheckpoint(input: { readonly outputDirectory: string; readonly identity: SciFactE2ECheckpointIdentity; readonly create: boolean }): Promise<SciFactE2ECheckpointStore> {
	const directory = resolve(input.outputDirectory); const expectedIdentity = identity(input.identity);
	let names: string[];
	try { if (!(await lstat(directory)).isDirectory()) throw new Error("SciFact E2E output path must be a directory."); names = await readdir(directory); } catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT") || !input.create) throw error; await mkdir(directory, { recursive: true }); names = []; }
	if (names.some((name) => !recoveryNames.has(name))) throw new Error("SciFact E2E output directory is not an incomplete checkpoint.");
	const recoveryFiles = await Promise.all(names.map(async (name) => (await lstat(resolve(directory, name))).isFile()));
	if (recoveryFiles.some((isFile) => !isFile)) throw new Error("SciFact E2E checkpoint files must be regular files.");
	const hasCheckpoint = names.includes(checkpointName); const hasTemp = names.includes(`${checkpointName}.tmp`);
	if (names.length !== 0 && !hasCheckpoint && !hasTemp) throw new Error("SciFact E2E output directory is not an incomplete checkpoint.");
	let loaded: Checkpoint;
	if (names.length === 0) { if (!input.create) throw new Error("SciFact E2E checkpoint does not exist."); loaded = { version: SCIFACT_E2E_CHECKPOINT_VERSION, identity: expectedIdentity, resultRows: [] }; await writeAtomically(directory, checkpointName, json(loaded)); }
	else { const path = resolve(directory, hasCheckpoint ? checkpointName : `${checkpointName}.tmp`); if (!(await lstat(path)).isFile()) throw new Error("SciFact E2E checkpoint must be a regular file."); try { loaded = checkpoint(JSON.parse(await readFile(path, "utf8"))); } catch (error) { throw new Error("Invalid SciFact E2E checkpoint.", { cause: error }); } if (JSON.stringify(loaded.identity) !== JSON.stringify(expectedIdentity)) throw new Error("SciFact E2E checkpoint identity mismatch."); if (input.create) { if (!hasCheckpoint) await rename(path, resolve(directory, checkpointName)); await Promise.all(names.filter((name) => name !== checkpointName && (hasCheckpoint || name !== `${checkpointName}.tmp`)).map((name) => unlink(resolve(directory, name)))); } }
	const resultRows = new Map(loaded.resultRows.map((row) => [row.questionId, row])); let busy = false; let closed = false;
	const begin = (): void => { if (busy || closed) throw new Error("SciFact E2E checkpoint store is closed or busy."); busy = true; };
	return { get resultRowsByQuestionId() { return copyRows(resultRows); }, async saveResult(value) { begin(); try { const row = resultRow(value, new Set(expectedIdentity.questions.map(({ id }) => id))); if (expectedIdentity.questions.find(({ id }) => id === row.questionId)?.question !== row.question) throw new Error("SciFact E2E result question mismatch."); if (resultRows.has(row.questionId)) throw new Error(`SciFact E2E result already saved: ${row.questionId}.`); await writeAtomically(directory, checkpointName, json({ version: SCIFACT_E2E_CHECKPOINT_VERSION, identity: expectedIdentity, resultRows: sorted([...resultRows.values(), row]) })); resultRows.set(row.questionId, row); } finally { busy = false; } }, async publish(metrics) { begin(); let published = false; try { if (resultRows.size !== expectedIdentity.questions.length || expectedIdentity.questions.some(({ id }) => !resultRows.has(id))) throw new Error("SciFact E2E checkpoint is incomplete."); await writeAtomically(directory, "run.jsonl", `${sorted(resultRows.values()).map((row) => JSON.stringify(row)).join("\n")}\n`); await writeAtomically(directory, "metrics.json", json(metrics, 2)); await unlink(resolve(directory, checkpointName)); published = true; } catch (error) { await Promise.all(["run.jsonl", "metrics.json"].map((name) => unlink(resolve(directory, name)).catch(() => {}))); throw error; } finally { busy = false; if (published) closed = true; } } };
}

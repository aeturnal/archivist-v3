import { lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { RankedSciFactDocument } from "./scifact-ranking.js";
import type { SCIFACT_REASONING_PROMPT_VERSION, SciFactModelIdentity, SciFactModelUsage } from "./scifact-reasoning-model.js";
import type { SciFactJudgmentCitation, SciFactJudgmentScore } from "./scifact-reasoning-score.js";
import type { SciFactJudgment } from "./scifact-reasoning-source.js";
import type { SciFactSplit } from "./scifact-source.js";

export const SCIFACT_REASONING_CHECKPOINT_VERSION = "scifact-reasoning-checkpoint-v1";

export interface SciFactReasoningIdentity {
	readonly split: SciFactSplit;
	readonly sourceDigests: {
		readonly manifestSha256: string;
		readonly queriesSha256: string;
		readonly qrelsSha256: string;
		readonly verificationSha256: string;
	};
	readonly retrievalDigests: { readonly runSha256: string; readonly metricsSha256: string };
	readonly indexFingerprint: string;
	readonly embedding: { readonly provider: string; readonly model: string };
	readonly conversationalModel: SciFactModelIdentity;
	readonly promptVersion: typeof SCIFACT_REASONING_PROMPT_VERSION;
}

export type SciFactReasoningRunRow =
	| {
		readonly claimId: string;
		readonly outcome: "submitted";
		readonly expectedJudgment: SciFactJudgment;
		readonly judgment: SciFactJudgment;
		readonly explanation: string;
		readonly citations: readonly SciFactJudgmentCitation[];
		readonly documents: readonly RankedSciFactDocument[];
		readonly score: SciFactJudgmentScore;
		readonly latencyMs: number;
		readonly usage: SciFactModelUsage;
	}
	| {
		readonly claimId: string;
		readonly outcome: "invalid_model_output";
		readonly expectedJudgment: SciFactJudgment;
		readonly reason: "missing_submission" | "repeated_submission" | "malformed_submission";
		readonly documents: readonly RankedSciFactDocument[];
		readonly latencyMs: number;
		readonly usage: SciFactModelUsage;
	};

export interface SciFactReasoningCheckpointStore {
	readonly noEvidenceDocumentsByClaimId: ReadonlyMap<string, readonly RankedSciFactDocument[]>;
	readonly resultRowsByClaimId: ReadonlyMap<string, SciFactReasoningRunRow>;
	saveNoEvidenceDocuments(claimId: string, documents: readonly RankedSciFactDocument[]): Promise<void>;
	saveResult(row: SciFactReasoningRunRow): Promise<void>;
	publish(metrics: unknown): Promise<void>;
}

type Checkpoint = {
	readonly version: typeof SCIFACT_REASONING_CHECKPOINT_VERSION;
	readonly identity: SciFactReasoningIdentity;
	readonly noEvidenceRetrievalRows: readonly { readonly claimId: string; readonly documents: readonly RankedSciFactDocument[] }[];
	readonly resultRows: readonly SciFactReasoningRunRow[];
};

const checkpointName = "checkpoint.json";
const checkpointTempName = "checkpoint.json.tmp";
const promptVersion = "scifact-reasoning-v1";
const recoveryNames = new Set([checkpointName, checkpointTempName, "run.jsonl", "run.jsonl.tmp", "metrics.json", "metrics.json.tmp"]);
const judgments = new Set<SciFactJudgment>(["SUPPORT", "CONTRADICT", "NOT_ENOUGH_EVIDENCE"]);
const decimalIdPattern = /^(?:0|[1-9]\d*)$/u;

function exactObject(value: unknown, keys: readonly string[], label: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`Invalid SciFact checkpoint ${label}.`);
	const row = value as Record<string, unknown>;
	if (Object.keys(row).length !== keys.length || keys.some((key) => !Object.hasOwn(row, key))) {
		throw new Error(`Invalid SciFact checkpoint ${label} keys.`);
	}
	return row;
}

function string(value: unknown, label: string): string {
	if (typeof value !== "string" || value.length === 0) throw new Error(`Invalid SciFact checkpoint ${label}.`);
	return value;
}

function claimId(value: unknown): string {
	const id = string(value, "claim ID");
	if (!decimalIdPattern.test(id) || !Number.isSafeInteger(Number(id))) throw new Error("Invalid SciFact checkpoint claim ID.");
	return id;
}

function finite(value: unknown, label: string): number {
	if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`Invalid SciFact checkpoint ${label}.`);
	return value;
}

function judgment(value: unknown, label: string): SciFactJudgment {
	if (typeof value !== "string" || !judgments.has(value as SciFactJudgment)) throw new Error(`Invalid SciFact checkpoint ${label}.`);
	return value as SciFactJudgment;
}

function documents(value: unknown): readonly RankedSciFactDocument[] {
	if (!Array.isArray(value) || value.length !== 10) throw new Error("Invalid SciFact checkpoint documents.");
	const documentIds = new Set<string>();
	const chunkIds = new Set<string>();
	return value.map((value, index) => {
		const row = exactObject(value, ["documentId", "rank", "score", "bestChunkId"], "document");
		const documentId = string(row.documentId, "document ID");
		const bestChunkId = string(row.bestChunkId, "chunk ID");
		if (row.rank !== index + 1 || !Number.isSafeInteger(row.rank) || documentIds.has(documentId) || chunkIds.has(bestChunkId)) {
			throw new Error("Invalid SciFact checkpoint documents.");
		}
		documentIds.add(documentId);
		chunkIds.add(bestChunkId);
		return { documentId, rank: row.rank, score: finite(row.score, "document score"), bestChunkId };
	});
}

function identity(value: unknown): SciFactReasoningIdentity {
	const row = exactObject(value, ["split", "sourceDigests", "retrievalDigests", "indexFingerprint", "embedding", "conversationalModel", "promptVersion"], "identity");
	if (row.split !== "smoke" && row.split !== "train" && row.split !== "dev" || row.promptVersion !== promptVersion) throw new Error("Invalid SciFact checkpoint identity.");
	const source = exactObject(row.sourceDigests, ["manifestSha256", "queriesSha256", "qrelsSha256", "verificationSha256"], "source digests");
	const retrieval = exactObject(row.retrievalDigests, ["runSha256", "metricsSha256"], "retrieval digests");
	const embedding = exactObject(row.embedding, ["provider", "model"], "embedding identity");
	const model = exactObject(row.conversationalModel, ["provider", "model", "thinkingLevel"], "model identity");
	return {
		split: row.split,
		sourceDigests: {
			manifestSha256: string(source.manifestSha256, "manifest digest"), queriesSha256: string(source.queriesSha256, "queries digest"),
			qrelsSha256: string(source.qrelsSha256, "qrels digest"), verificationSha256: string(source.verificationSha256, "verification digest"),
		},
		retrievalDigests: { runSha256: string(retrieval.runSha256, "retrieval run digest"), metricsSha256: string(retrieval.metricsSha256, "retrieval metrics digest") },
		indexFingerprint: string(row.indexFingerprint, "index fingerprint"),
		embedding: { provider: string(embedding.provider, "embedding provider"), model: string(embedding.model, "embedding model") },
		conversationalModel: { provider: string(model.provider, "model provider"), model: string(model.model, "model"), thinkingLevel: string(model.thinkingLevel, "thinking level") },
		promptVersion: row.promptVersion,
	};
}

function citations(value: unknown): readonly SciFactJudgmentCitation[] {
	if (!Array.isArray(value) || value.length > 10) throw new Error("Invalid SciFact checkpoint citations.");
	return value.map((value) => {
		const row = exactObject(value, ["documentId", "chunkId", "quote"], "citation");
		return { documentId: string(row.documentId, "citation document ID"), chunkId: string(row.chunkId, "citation chunk ID"), quote: string(row.quote, "citation quote") };
	});
}

function score(value: unknown): SciFactJudgmentScore {
	const row = exactObject(value, ["decisionCorrect", "citationShapeValid", "citationsValid", "citesOfficialEvidence", "citesCompleteRationale", "jointCorrect"], "score");
	if (!Object.values(row).every((value) => typeof value === "boolean")) throw new Error("Invalid SciFact checkpoint score.");
	return {
		decisionCorrect: row.decisionCorrect as boolean,
		citationShapeValid: row.citationShapeValid as boolean,
		citationsValid: row.citationsValid as boolean,
		citesOfficialEvidence: row.citesOfficialEvidence as boolean,
		citesCompleteRationale: row.citesCompleteRationale as boolean,
		jointCorrect: row.jointCorrect as boolean,
	};
}

function usage(value: unknown): SciFactModelUsage {
	const row = value as Record<string, unknown>;
	if (typeof value !== "object" || value === null || Array.isArray(value) ||
		!Object.hasOwn(row, "input") || !Object.hasOwn(row, "output") || !Object.hasOwn(row, "cacheRead") || !Object.hasOwn(row, "cacheWrite") || !Object.hasOwn(row, "cost") ||
		Object.keys(row).some((key) => !["input", "output", "cacheRead", "cacheWrite", "reasoning", "cost"].includes(key))) throw new Error("Invalid SciFact checkpoint usage.");
	const result = {
		input: finite(row.input, "usage input"), output: finite(row.output, "usage output"), cacheRead: finite(row.cacheRead, "usage cache read"),
		cacheWrite: finite(row.cacheWrite, "usage cache write"), cost: finite(row.cost, "usage cost"),
		...(row.reasoning === undefined ? {} : { reasoning: finite(row.reasoning, "usage reasoning") }),
	};
	if (Object.values(result).some((value) => typeof value === "number" && value < 0)) throw new Error("Invalid SciFact checkpoint usage.");
	return result;
}

function resultRow(value: unknown): SciFactReasoningRunRow {
	const row = value as Record<string, unknown>;
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Invalid SciFact checkpoint result row.");
	const common = { claimId: claimId(row.claimId), expectedJudgment: judgment(row.expectedJudgment, "expected judgment"), documents: documents(row.documents), latencyMs: finite(row.latencyMs, "latency"), usage: usage(row.usage) };
	if (common.latencyMs < 0) throw new Error("Invalid SciFact checkpoint latency.");
	if (row.outcome === "submitted") {
		exactObject(row, ["claimId", "outcome", "expectedJudgment", "judgment", "explanation", "citations", "documents", "score", "latencyMs", "usage"], "submitted result row");
		const explanation = string(row.explanation, "explanation");
		if (explanation.length > 2_000) throw new Error("Invalid SciFact checkpoint explanation.");
		const rowCitations = citations(row.citations);
		if ((judgment(row.judgment, "judgment") === "NOT_ENOUGH_EVIDENCE" ? rowCitations.length !== 0 : rowCitations.length === 0)) throw new Error("Invalid SciFact checkpoint citations.");
		return { ...common, outcome: "submitted", judgment: judgment(row.judgment, "judgment"), explanation, citations: rowCitations, score: score(row.score) };
	}
	if (row.outcome === "invalid_model_output") {
		exactObject(row, ["claimId", "outcome", "expectedJudgment", "reason", "documents", "latencyMs", "usage"], "invalid result row");
		if (row.reason !== "missing_submission" && row.reason !== "repeated_submission" && row.reason !== "malformed_submission") throw new Error("Invalid SciFact checkpoint invalid result reason.");
		return { ...common, outcome: "invalid_model_output", reason: row.reason };
	}
	throw new Error("Invalid SciFact checkpoint result outcome.");
}

function checkpoint(value: unknown): Checkpoint {
	const row = exactObject(value, ["version", "identity", "noEvidenceRetrievalRows", "resultRows"], "file");
	if (row.version !== SCIFACT_REASONING_CHECKPOINT_VERSION || !Array.isArray(row.noEvidenceRetrievalRows) || !Array.isArray(row.resultRows)) throw new Error("Invalid SciFact checkpoint file.");
	const noEvidenceRetrievalRows = row.noEvidenceRetrievalRows.map((value) => {
		const row = exactObject(value, ["claimId", "documents"], "no-evidence retrieval row");
		return { claimId: claimId(row.claimId), documents: documents(row.documents) };
	});
	const resultRows = row.resultRows.map(resultRow);
	for (const rows of [noEvidenceRetrievalRows, resultRows]) {
		for (let index = 0; index < rows.length; index += 1) {
			if (index > 0 && Number(rows[index - 1]!.claimId) >= Number(rows[index]!.claimId)) throw new Error("Invalid SciFact checkpoint row order.");
		}
	}
	return { version: row.version, identity: identity(row.identity), noEvidenceRetrievalRows, resultRows };
}

function json(value: unknown, spacing?: number): string {
	const serialized = JSON.stringify(value, null, spacing);
	if (serialized === undefined) throw new Error("SciFact checkpoint output must be JSON-serializable.");
	return `${serialized}\n`;
}

async function writeAtomically(directory: string, name: string, contents: string): Promise<void> {
	const temporary = resolve(directory, `${name}.tmp`);
	try {
		await writeFile(temporary, contents);
		await rename(temporary, resolve(directory, name));
	} catch (error) {
		await unlink(temporary).catch(() => {});
		throw error;
	}
}

function sorted<T extends { readonly claimId: string }>(rows: Iterable<T>): T[] {
	return [...rows].sort((left, right) => Number(left.claimId) - Number(right.claimId));
}

export async function openSciFactReasoningCheckpoint(input: {
	readonly outputDirectory: string;
	readonly identity: SciFactReasoningIdentity;
	readonly create: boolean;
}): Promise<SciFactReasoningCheckpointStore> {
	const directory = resolve(input.outputDirectory);
	const expectedIdentity = identity(input.identity);
	let names: string[];
	try {
		if (!(await lstat(directory)).isDirectory()) throw new Error("SciFact reasoning output path must be a directory.");
		names = await readdir(directory);
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ENOENT") || !input.create) throw error;
		await mkdir(directory, { recursive: true });
		names = [];
	}
	if (names.some((name) => !recoveryNames.has(name))) throw new Error("SciFact reasoning output directory is not an incomplete checkpoint.");
	const hasCheckpoint = names.includes(checkpointName);
	const hasCheckpointTemp = names.includes(checkpointTempName);
	if (names.length !== 0 && !hasCheckpoint && !hasCheckpointTemp) throw new Error("SciFact reasoning output directory is not an incomplete checkpoint.");
	let loaded: Checkpoint;
	if (names.length === 0) {
		if (!input.create) throw new Error("SciFact reasoning checkpoint does not exist.");
		loaded = { version: SCIFACT_REASONING_CHECKPOINT_VERSION, identity: expectedIdentity, noEvidenceRetrievalRows: [], resultRows: [] };
		await writeAtomically(directory, checkpointName, json(loaded));
	} else {
		const checkpointPath = resolve(directory, hasCheckpoint ? checkpointName : checkpointTempName);
		const stat = await lstat(checkpointPath);
		if (!stat.isFile()) throw new Error("SciFact reasoning checkpoint must be a regular file.");
		try {
			loaded = checkpoint(JSON.parse(await readFile(checkpointPath, "utf8")));
		} catch (error) {
			throw new Error("Invalid SciFact reasoning checkpoint.", { cause: error });
		}
		if (JSON.stringify(loaded.identity) !== JSON.stringify(expectedIdentity)) throw new Error("SciFact reasoning checkpoint identity mismatch.");
		if (input.create) {
			if (!hasCheckpoint) await rename(checkpointPath, resolve(directory, checkpointName));
			await Promise.all(names.filter((name) => name !== checkpointName && (hasCheckpoint || name !== checkpointTempName)).map((name) => unlink(resolve(directory, name))));
		}
	}
	const noEvidenceDocumentsByClaimId = new Map(loaded.noEvidenceRetrievalRows.map((row) => [row.claimId, row.documents]));
	const resultRowsByClaimId = new Map(loaded.resultRows.map((row) => [row.claimId, row]));
	let busy = false;
	let closed = false;
	const begin = (): void => {
		if (busy || closed) throw new Error("SciFact reasoning checkpoint store is closed or busy.");
		busy = true;
	};
	return {
		noEvidenceDocumentsByClaimId,
		resultRowsByClaimId,
		async saveNoEvidenceDocuments(claimIdValue, documentsValue) {
			begin();
			try {
				const parsedClaimId = claimId(claimIdValue);
				const parsedDocuments = documents(documentsValue);
				if (noEvidenceDocumentsByClaimId.has(parsedClaimId)) throw new Error(`SciFact no-evidence documents already saved: ${parsedClaimId}.`);
				await writeAtomically(directory, checkpointName, json({
					version: SCIFACT_REASONING_CHECKPOINT_VERSION, identity: expectedIdentity,
					noEvidenceRetrievalRows: sorted([...noEvidenceDocumentsByClaimId, [parsedClaimId, parsedDocuments] as const].map(([claimId, documents]) => ({ claimId, documents }))),
					resultRows: sorted(resultRowsByClaimId.values()),
				}));
				noEvidenceDocumentsByClaimId.set(parsedClaimId, parsedDocuments);
			} finally {
				busy = false;
			}
		},
		async saveResult(row) {
			begin();
			try {
				const parsedRow = resultRow(row);
				if (resultRowsByClaimId.has(parsedRow.claimId)) throw new Error(`SciFact result already saved: ${parsedRow.claimId}.`);
				await writeAtomically(directory, checkpointName, json({
					version: SCIFACT_REASONING_CHECKPOINT_VERSION, identity: expectedIdentity,
					noEvidenceRetrievalRows: sorted([...noEvidenceDocumentsByClaimId].map(([claimId, documents]) => ({ claimId, documents }))),
					resultRows: sorted([...resultRowsByClaimId.values(), parsedRow]),
				}));
				resultRowsByClaimId.set(parsedRow.claimId, parsedRow);
			} finally {
				busy = false;
			}
		},
		async publish(metrics) {
			begin();
			let published = false;
			try {
				await writeAtomically(directory, "run.jsonl", `${sorted(resultRowsByClaimId.values()).map((row) => JSON.stringify(row)).join("\n")}\n`);
				await writeAtomically(directory, "metrics.json", json(metrics, 2));
				await unlink(resolve(directory, checkpointName));
				published = true;
			} catch (error) {
				await Promise.all(["run.jsonl", "metrics.json"].map((name) => unlink(resolve(directory, name)).catch(() => {})));
				throw error;
			} finally {
				busy = false;
				if (published) closed = true;
			}
		},
	};
}

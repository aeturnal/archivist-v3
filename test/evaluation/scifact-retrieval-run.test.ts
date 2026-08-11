import { createHash } from "node:crypto";
import { mkdir, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { loadSciFactRetrievalRun } from "../../src/evaluation/scifact-retrieval-run.js";
import type {
	SciFactCorpusSource,
	SciFactSplitSource,
} from "../../src/evaluation/scifact-source.js";
import { temporaryDirectory } from "../helpers.js";

const embedding = { provider: "fixture", model: "fixture-model" };

function digest(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

async function fixture(): Promise<{
	readonly directory: string;
	readonly corpus: SciFactCorpusSource;
	readonly split: SciFactSplitSource;
	readonly run: string;
	readonly metrics: string;
}> {
	const root = await temporaryDirectory("scifact-retrieval-run-");
	const directory = join(root, "retrieval");
	const documents = Array.from({ length: 10 }, (_, index) => ({
		sourceId: String(index + 1),
		normalizedName: `${index + 1}.md`,
		absolutePath: join(root, "corpus", `${index + 1}.md`),
		contentHash: `hash-${index + 1}`,
	}));
	const corpus: SciFactCorpusSource = {
		root,
		documents,
		batches: [documents.map((document) => document.absolutePath)],
		manifestSha256: "manifest-sha256",
	};
	const split: SciFactSplitSource = {
		split: "smoke",
		queries: [
			{ queryId: "1", text: "evidence", relevantDocumentIds: ["1"] },
			{ queryId: "2", text: "no evidence", relevantDocumentIds: [] },
		],
		queriesSha256: "queries-sha256",
		qrelsSha256: "qrels-sha256",
	};
	const run = `${JSON.stringify({
		claimId: "1", status: "success", latencyMs: 1,
		documents: documents.map((document, index) => ({
			documentId: document.sourceId, rank: index + 1, score: 10 - index, bestChunkId: `chunk-${index + 1}`,
		})),
	})}\n${JSON.stringify({ claimId: "2", status: "excluded_no_evidence", documents: [] })}\n`;
	const metrics = `${JSON.stringify({
		split: "smoke",
		sourceDigests: { manifestSha256: corpus.manifestSha256, queriesSha256: split.queriesSha256, qrelsSha256: split.qrelsSha256 },
		indexFingerprint: "index-fingerprint",
		embedding,
		depths: { candidate: 100, document: 10 },
		versions: { archivist: "1.0.0", irMeasures: "0.4.3" },
		counts: { total: 2, eligible: 1, excludedNoEvidence: 1 },
		metrics: { recallAt1: 0, recallAt5: 0, recallAt10: 0, mrrAt10: 0, ndcgAt10: 0 },
		latencyMs: { p50: 1, p95: 1, max: 1 },
	}, null, 2)}\n`;
	await mkdir(directory);
	await Promise.all([
		writeFile(join(directory, "run.jsonl"), run),
		writeFile(join(directory, "metrics.json"), metrics),
	]);
	return { directory, corpus, split, run, metrics };
}

function input(data: Awaited<ReturnType<typeof fixture>>) {
	return { directory: data.directory, corpus: data.corpus, split: data.split, indexFingerprint: "index-fingerprint", embedding };
}

function parsedRun(data: Awaited<ReturnType<typeof fixture>>): Record<string, unknown>[] {
	return data.run.trimEnd().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function writeRun(data: Awaited<ReturnType<typeof fixture>>, rows: readonly Record<string, unknown>[]): Promise<void> {
	await writeFile(join(data.directory, "run.jsonl"), `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
}

it("loads a complete matching two-claim retrieval run and its byte digests", async () => {
	const data = await fixture();
	const loaded = await loadSciFactRetrievalRun(input(data));

	expect(loaded).toMatchObject({
		directory: data.directory,
		runSha256: digest(data.run),
		metricsSha256: digest(data.metrics),
		embedding,
	});
	expect(loaded.rowsByClaimId).toEqual(new Map([
		["1", {
			claimId: "1", status: "success", latencyMs: 1,
			documents: Array.from({ length: 10 }, (_, index) => ({
				documentId: String(index + 1), rank: index + 1, score: 10 - index, bestChunkId: `chunk-${index + 1}`,
			})),
		}],
		["2", { claimId: "2", status: "excluded_no_evidence", documents: [] }],
	]));
});

it("rejects artifact files, identity mismatches, invalid coverage, and malformed rows", async () => {
	const cases: readonly [string, (data: Awaited<ReturnType<typeof fixture>>) => Promise<void>, string?][] = [
		["extra artifact", async (data) => { await writeFile(join(data.directory, "extra"), ""); }],
		["symlink artifact", async (data) => {
			await unlink(join(data.directory, "run.jsonl"));
			await symlink(join(data.directory, "metrics.json"), join(data.directory, "run.jsonl"));
		}],
		["non-file artifact", async (data) => {
			await unlink(join(data.directory, "metrics.json"));
			await mkdir(join(data.directory, "metrics.json"));
		}],
		["wrong split", async (data) => { await writeFile(join(data.directory, "metrics.json"), data.metrics.replace('"smoke"', '"dev"')); }],
		["wrong manifest digest", async (data) => { await writeFile(join(data.directory, "metrics.json"), data.metrics.replace("manifest-sha256", "wrong")); }],
		["wrong queries digest", async (data) => { await writeFile(join(data.directory, "metrics.json"), data.metrics.replace("queries-sha256", "wrong")); }],
		["wrong qrels digest", async (data) => { await writeFile(join(data.directory, "metrics.json"), data.metrics.replace("qrels-sha256", "wrong")); }],
		["wrong fingerprint", async (data) => { await writeFile(join(data.directory, "metrics.json"), data.metrics.replace("index-fingerprint", "wrong")); }],
		["wrong embedding", async (data) => { await writeFile(join(data.directory, "metrics.json"), data.metrics.replace('"fixture"', '"wrong"')); }],
		["wrong candidate depth", async (data) => { await writeFile(join(data.directory, "metrics.json"), data.metrics.replace('"candidate": 100', '"candidate": 99')); }],
		["wrong document depth", async (data) => { await writeFile(join(data.directory, "metrics.json"), data.metrics.replace('"document": 10', '"document": 9')); }],
		["missing row", async (data) => { await writeRun(data, parsedRun(data).slice(0, 1)); }],
		["duplicate row", async (data) => { const rows = parsedRun(data); await writeRun(data, [...rows, rows[0]!]); }],
		["unknown extra claim", async (data) => { const rows = parsedRun(data); await writeRun(data, [...rows, { claimId: "3", status: "excluded_no_evidence", documents: [] }]); }],
		["evidence claim excluded", async (data) => { const rows = parsedRun(data); await writeRun(data, [{ claimId: "1", status: "excluded_no_evidence", documents: [] }, rows[1]!]); }, "Invalid retrieval status for claim ID: 1."],
		["no-evidence claim successful", async (data) => { const rows = parsedRun(data); await writeRun(data, [rows[0]!, { ...rows[0]!, claimId: "2" }]); }, "Invalid retrieval status for claim ID: 2."],
		["fewer than ten documents", async (data) => { const rows = parsedRun(data); (rows[0]!.documents as unknown[]).pop(); await writeRun(data, rows); }],
		["more than ten documents", async (data) => { const rows = parsedRun(data); (rows[0]!.documents as unknown[]).push({ documentId: "1", rank: 11, score: 0, bestChunkId: "chunk-11" }); await writeRun(data, rows); }],
		["non-sequential ranks", async (data) => { const rows = parsedRun(data); (rows[0]!.documents as Record<string, unknown>[])[1]!.rank = 1; await writeRun(data, rows); }],
		["duplicate documents", async (data) => { const rows = parsedRun(data); const documents = rows[0]!.documents as Record<string, unknown>[]; documents[9]!.documentId = documents[0]!.documentId; await writeRun(data, rows); }],
		["duplicate chunks", async (data) => { const rows = parsedRun(data); const documents = rows[0]!.documents as Record<string, unknown>[]; documents[9]!.bestChunkId = documents[0]!.bestChunkId; await writeRun(data, rows); }],
		["unknown document", async (data) => { const rows = parsedRun(data); (rows[0]!.documents as Record<string, unknown>[])[0]!.documentId = "999"; await writeRun(data, rows); }],
		["empty chunk", async (data) => { const rows = parsedRun(data); (rows[0]!.documents as Record<string, unknown>[])[0]!.bestChunkId = ""; await writeRun(data, rows); }],
		["non-finite score", async (data) => { await writeFile(join(data.directory, "run.jsonl"), data.run.replace('"score":10', '"score":1e999')); }],
		["non-finite latency", async (data) => { await writeFile(join(data.directory, "run.jsonl"), data.run.replace('"latencyMs":1', '"latencyMs":1e999')); }],
		["extra row key", async (data) => { await writeFile(join(data.directory, "run.jsonl"), data.run.replace('"latencyMs":1', '"latencyMs":1,"extra":true')); }],
		["extra metrics key", async (data) => { await writeFile(join(data.directory, "metrics.json"), data.metrics.replace("\n}", ',\n  "extra": true\n}')); }],
	];

	for (const [_name, mutate, expectedError] of cases) {
		const data = await fixture();
		await mutate(data);
		if (expectedError) {
			await expect(loadSciFactRetrievalRun(input(data))).rejects.toThrow(expectedError);
		} else {
			await expect(loadSciFactRetrievalRun(input(data))).rejects.toThrow();
		}
	}
});

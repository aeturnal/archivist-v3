import { connect } from "@lancedb/lancedb";
import { expect, it } from "vitest";
import type { VersionId } from "../../src/domain/contracts.js";
import {
	formatSciFactReasoningPrompt,
	loadSciFactReasoningPassages,
} from "../../src/evaluation/scifact-reasoning-evidence.js";
import type { RankedSciFactDocument } from "../../src/evaluation/scifact-ranking.js";
import type { SciFactReasoningClaim } from "../../src/evaluation/scifact-reasoning-source.js";
import { indexedChunk, makeLanceFixture } from "../helpers.js";

async function fixture() {
	const app = await makeLanceFixture();
	const chunks = Array.from({ length: 10 }, (_, index) => indexedChunk(
		app.fingerprint,
		`version-${index + 1}` as VersionId,
		`${index + 1}`,
		{
			documentId: `ignored-${index + 1}`,
			text: `Canonical passage ${index + 1}.`,
			headingPath: ["Article", `Section ${index + 1}`],
		},
	));
	for (const chunk of chunks) await app.index.index([chunk]);
	const documents: readonly RankedSciFactDocument[] = chunks.map((chunk, index) => ({
		documentId: String(index + 101),
		rank: index + 1,
		score: 0.901 + index / 10_000,
		bestChunkId: chunk.chunkId,
	}));
	const sourceIdByVersionId = new Map<VersionId, string>(
		chunks.map((chunk, index) => [chunk.versionId, String(index + 101)]),
	);
	return { app, chunks, documents, sourceIdByVersionId };
}

function input(data: Awaited<ReturnType<typeof fixture>>) {
	return {
		lanceDbDirectory: data.app.layout.lanceDbDir,
		documents: data.documents,
		sourceIdByVersionId: data.sourceIdByVersionId,
		indexFingerprint: data.app.fingerprint.value,
	};
}

it("loads ten canonical passages in retrieval order and formats score-free evidence", async () => {
	const data = await fixture();

	const passages = await loadSciFactReasoningPassages(input(data));
	const claim: SciFactReasoningClaim = {
		claimId: "claim-1",
		text: "The claim under review.",
		expectedJudgment: "SUPPORT",
		evidence: [{ documentId: "101", label: "SUPPORT", rationaleSets: [["Private rationale."]] }],
	};
	const prompt = formatSciFactReasoningPrompt(claim, passages);

	expect(passages).toEqual(data.documents.map((document, index) => ({
		...document,
		headingPath: ["Article", `Section ${index + 1}`],
		text: `Canonical passage ${index + 1}.`,
	})));
	expect(prompt).toContain("The claim under review.");
	for (const [index, passage] of passages.entries()) {
		expect(prompt).toContain(`Rank: ${passage.rank}`);
		expect(prompt).toContain(`Document ID: ${passage.documentId}`);
		expect(prompt).toContain(`Chunk ID: ${passage.bestChunkId}`);
		expect(prompt).toContain(`Article > Section ${index + 1}`);
		expect(prompt).toContain(passage.text);
		expect(prompt).not.toContain(String(passage.score));
	}
	expect(prompt).not.toContain("SUPPORT");
	expect(prompt).not.toContain("Private rationale.");
	expect(prompt).not.toContain("evidence");
});

it.each([
	["duplicate requested chunks", (data: Awaited<ReturnType<typeof fixture>>) => ({
		...input(data), documents: data.documents.map((document, index) => index === 9
			? { ...document, bestChunkId: data.documents[0]!.bestChunkId } : document),
	})],
	["missing chunks", (data: Awaited<ReturnType<typeof fixture>>) => ({
		...input(data), documents: [{ ...data.documents[0]!, bestChunkId: "missing" }, ...data.documents.slice(1)],
	})],
	["wrong source-document mappings", (data: Awaited<ReturnType<typeof fixture>>) => ({
		...input(data), sourceIdByVersionId: new Map(data.sourceIdByVersionId).set(data.chunks[0]!.versionId, "wrong"),
	})],
	["wrong fingerprints", (data: Awaited<ReturnType<typeof fixture>>) => ({ ...input(data), indexFingerprint: "wrong" })],
	["empty stored text", (data: Awaited<ReturnType<typeof fixture>>) => ({
		...input(data), documents: [{ ...data.documents[0]!, bestChunkId: "empty-text" }, ...data.documents.slice(1)],
	})],
	["non-sequential ranks", (data: Awaited<ReturnType<typeof fixture>>) => ({
		...input(data), documents: data.documents.map((document, index) => index === 1 ? { ...document, rank: 1 } : document),
	})],
] as const)("rejects %s", async (_label, buildInput) => {
	const data = await fixture();
	if (_label === "empty stored text") {
		data.app.index.close();
		const connection = await connect(data.app.layout.lanceDbDir);
		try {
			const table = await connection.openTable("chunks");
			try {
				await table.add([{
					row_id: "version-empty_chunk-empty-text", document_id: "ignored", version_id: "version-empty",
					chunk_id: "empty-text", text: "", vector: Array.from(data.chunks[0]!.vector),
					heading_path_json: "[]", character_start: 0, character_end: 1, line_start: 1, line_end: 1,
					content_hash: "hash", chunking_version: data.app.fingerprint.chunkingVersion,
					index_fingerprint: data.app.fingerprint.value,
				}]);
			} finally { table.close(); }
		} finally { connection.close(); }
		data.sourceIdByVersionId.set("version-empty" as VersionId, data.documents[0]!.documentId);
	}
	await expect(loadSciFactReasoningPassages(buildInput(data))).rejects.toThrow();
});

it("rejects malformed stored heading JSON", async () => {
	const data = await fixture();
	data.app.index.close();
	const connection = await connect(data.app.layout.lanceDbDir);
	try {
		const table = await connection.openTable("chunks");
		try {
			await table.add([{
				row_id: "version-bad_chunk-bad-heading", document_id: "ignored", version_id: "version-bad",
				chunk_id: "bad-heading", text: "Canonical malformed heading passage.",
				vector: Array.from(data.chunks[0]!.vector), heading_path_json: "{bad",
				character_start: 0, character_end: 1, line_start: 1, line_end: 1,
				content_hash: "hash", chunking_version: data.app.fingerprint.chunkingVersion,
				index_fingerprint: data.app.fingerprint.value,
			}]);
		} finally {
			table.close();
		}
	} finally {
		connection.close();
	}
	const documents = data.documents.map((document, index) => index === 9
		? { ...document, bestChunkId: "bad-heading" } : document);
	data.sourceIdByVersionId.set("version-bad" as VersionId, documents[9]!.documentId);
	await expect(loadSciFactReasoningPassages({ ...input(data), documents })).rejects.toThrow();
});

import { connect } from "@lancedb/lancedb";
import { expect, it } from "vitest";
import {
	expectedIdentity,
	indexedChunk,
	makeCorruptLanceFixture,
	makeLanceFixture,
	tableNames,
} from "../helpers.js";
import {
	createLayer1Fingerprint,
	createLayer2Fingerprint,
} from "../../src/config/fingerprint.js";
import { LanceChunkIndex } from "../../src/storage/lance-index.js";

it("accepts current Docling rows during exact verification", async () => {
	const app = await makeLanceFixture(createLayer2Fingerprint());
	const chunk = indexedChunk(app.fingerprint, "ver_docling", "docling");
	await app.index.index([chunk]);

	await expect(
		app.index.verify(chunk.versionId, [expectedIdentity(chunk)], app.fingerprint),
	).resolves.toEqual({
		versionId: chunk.versionId,
		expectedChunkCount: 1,
		actualChunkCount: 1,
	});
});

it("rejects missing, duplicate, extra, or wrong row identities", async () => {
	const app = await makeLanceFixture(createLayer2Fingerprint());
	const chunk = indexedChunk(app.fingerprint, "ver_a", "a");
	await app.index.index([chunk]);
	for (const expected of [
		[],
		[{ ...expectedIdentity(chunk), rowId: "wrong_row" }],
		[
			expectedIdentity(chunk),
			{ ...expectedIdentity({
				...chunk,
				chunkId: "extra",
				rowId: "extra",
			}), },
		],
		[
			expectedIdentity(chunk),
			expectedIdentity(chunk),
		],
	] as const) {
		await expect(
			app.index.verify(chunk.versionId, expected, app.fingerprint),
		).rejects.toMatchObject({ code: "ARCHIVIST_INDEX_VERIFY_MISMATCH" });
	}
});

it.each([
	["text", { text: "corrupted text" }],
	["heading", { headingPath: ["Corrupted heading"] }],
	["content hash metadata", { contentHash: "corrupted-hash" }],
	["character coordinate", { characterStart: 1 }],
] as const)("rejects raw Lance %s corruption against the expected payload digest", async (_field, corruption) => {
	const app = await makeLanceFixture(createLayer2Fingerprint());
	const original = indexedChunk(app.fingerprint, "ver_payload", "payload");
	const corrupted = { ...original, ...corruption };
	app.index.close();
	const connection = await connect(app.layout.lanceDbDir);
	try {
		const table = await connection.openTable("chunks");
		try {
			await table.add([{
				row_id: corrupted.rowId,
				document_id: corrupted.documentId,
				version_id: corrupted.versionId,
				chunk_id: corrupted.chunkId,
				text: corrupted.text,
				vector: Array.from(corrupted.vector),
				heading_path_json: JSON.stringify(corrupted.headingPath),
				character_start: corrupted.characterStart,
				character_end: corrupted.characterEnd,
				line_start: corrupted.lineStart,
				line_end: corrupted.lineEnd,
				content_hash: corrupted.contentHash,
				chunking_version: "docling-hybrid-v1",
				index_fingerprint: corrupted.indexFingerprint,
			}]);
		} finally {
			table.close();
		}
	} finally {
		connection.close();
	}
	const index = await LanceChunkIndex.open(app.layout.lanceDbDir);
	try {
		await expect(index.verify(original.versionId, [expectedIdentity(original)], app.fingerprint))
			.rejects.toMatchObject({ code: "ARCHIVIST_INDEX_VERIFY_MISMATCH" });
	} finally {
		index.close();
	}
});

it.each(["wrong_dimensions", "nan"] as const)("rejects %s vectors at the LanceDB write boundary", async (corruption) => {
	await expect(makeCorruptLanceFixture(corruption)).rejects.toThrow(/Vector column contains NaN or null values/i);
});

it.each([
	"infinite",
	"zero",
	"not_normalized",
] as const)("rejects %s vectors during exact verification", async (corruption) => {
	const app = await makeCorruptLanceFixture(corruption);
	await expect(
		app.index.verify("ver_bad", app.expected, createLayer2Fingerprint()),
	).rejects.toMatchObject({ code: "ARCHIVIST_INDEX_VECTOR_INVALID" });
});

it("opens unanimous valid v1 metadata without rewriting it", async () => {
	const app = await makeLanceFixture(createLayer1Fingerprint());
	app.index.close();
	const reopened = await LanceChunkIndex.open(
		app.layout.lanceDbDir,
		createLayer2Fingerprint(),
	);
	await expect(reopened.readFingerprint()).resolves.toEqual(
		createLayer1Fingerprint(),
	);
	reopened.close();
});

it("changes metadata only through confirmed rebuild reset and leaves one chunks table", async () => {
	const app = await makeLanceFixture(createLayer1Fingerprint());
	await app.index.resetForConfirmedRebuild(createLayer2Fingerprint());
	await expect(app.index.readFingerprint()).resolves.toEqual(
		createLayer2Fingerprint(),
	);
	expect(await tableNames(app.layout.lanceDbDir)).toEqual(["chunks"]);
});

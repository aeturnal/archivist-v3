import { expect, it } from "vitest";
import {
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

it("rejects missing, duplicate, extra, or wrong row identities", async () => {
	const app = await makeLanceFixture(createLayer2Fingerprint());
	const chunk = indexedChunk(app.fingerprint, "ver_a", "a");
	await app.index.index([chunk]);
	for (const expected of [
		[],
		[{ chunkId: chunk.chunkId, rowId: "wrong_row" }],
		[
			{ chunkId: chunk.chunkId, rowId: chunk.rowId },
			{ chunkId: "extra", rowId: "extra" },
		],
		[
			{ chunkId: chunk.chunkId, rowId: chunk.rowId },
			{ chunkId: chunk.chunkId, rowId: chunk.rowId },
		],
	] as const) {
		await expect(
			app.index.verify(chunk.versionId, expected, app.fingerprint),
		).rejects.toMatchObject({ code: "ARCHIVIST_INDEX_VERIFY_MISMATCH" });
	}
});

it.each([
	"wrong_dimensions",
	"nan",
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

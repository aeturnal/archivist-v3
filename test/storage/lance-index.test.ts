import { connect } from "@lancedb/lancedb";
import {
	Field,
	FixedSizeList,
	Float32,
	Int32,
	Schema,
	Utf8,
} from "apache-arrow";
import { expect, it } from "vitest";
import { createLayer2Fingerprint } from "../../src/config/fingerprint.js";
import type {
	IndexedChunk,
	IndexFingerprint,
	VectorHit,
	VersionId,
} from "../../src/domain/contracts.js";
import { LanceChunkIndex } from "../../src/storage/lance-index.js";
import { nonVectorChunkPayloadDigest } from "../../src/storage/chunk-payload.js";
import { temporaryLayout } from "../helpers.js";

async function captureRejection(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (error) {
		return error;
	}
	throw new Error("Expected the operation to reject.");
}

function vector(...entries: readonly [number, number][]): Float32Array {
	const value = new Float32Array(1536);
	for (const [index, component] of entries) value[index] = component;
	return value;
}

function asInvalidFingerprint(input: unknown): IndexFingerprint {
	return input as IndexFingerprint;
}

function indexedChunk(
	fingerprint: string,
	versionId: VersionId,
	suffix: string,
	overrides: Partial<IndexedChunk> = {},
): IndexedChunk {
	return {
		rowId: `${versionId}_chunk_${suffix}`,
		documentId: `doc_${suffix}`,
		versionId,
		chunkId: `chunk_${suffix}`,
		text: `text ${suffix}`,
		vector: vector([0, 1]),
		headingPath: ["Guide", suffix],
		characterStart: 11,
		characterEnd: 27,
		lineStart: 2,
		lineEnd: 4,
		contentHash: `hash_${suffix}`,
		chunkingVersion: "heading-v1",
		indexFingerprint: fingerprint,
		...overrides,
	};
}

function chunkSchemaWithVectorSize(
	fingerprint: object,
	vectorSize: number,
): Schema {
	return new Schema(
		[
			new Field("row_id", new Utf8(), false),
			new Field("document_id", new Utf8(), false),
			new Field(
				"version_id",
				new Utf8(),
				false,
				new Map([["lance-schema:unenforced-primary-key:position", "1"]]),
			),
			new Field("chunk_id", new Utf8(), false),
			new Field("text", new Utf8(), false),
			new Field(
				"vector",
				new FixedSizeList(vectorSize, new Field("item", new Float32(), false)),
				false,
			),
			new Field("heading_path_json", new Utf8(), false),
			new Field("character_start", new Int32(), false),
			new Field("character_end", new Int32(), false),
			new Field("line_start", new Int32(), false),
			new Field("line_end", new Int32(), false),
			new Field("content_hash", new Utf8(), false),
			new Field("chunking_version", new Utf8(), false),
			new Field("index_fingerprint", new Utf8(), false),
		],
		new Map([["archivist.index-fingerprint", JSON.stringify(fingerprint)]]),
	);
}

it("blocks mismatched fingerprints before indexing or search", async () => {
	const layout = await temporaryLayout();
	const index = await LanceChunkIndex.open(
		layout.lanceDbDir,
		layout.fingerprint,
	);
	await expect(
		index.assertFingerprint(asInvalidFingerprint({
			...layout.fingerprint,
			value: "different",
		})),
	).rejects.toMatchObject({ code: "ARCHIVIST_FINGERPRINT_MISMATCH" });
});

it("allows two real connections to concurrently create and open the first chunks table", async () => {
	const layout = await temporaryLayout();
	const results = await Promise.allSettled([
		LanceChunkIndex.open(layout.lanceDbDir, layout.fingerprint),
		LanceChunkIndex.open(layout.lanceDbDir, layout.fingerprint),
	]);
	try {
		expect(results.map((result) => result.status)).toEqual([
			"fulfilled",
			"fulfilled",
		]);
	} finally {
		for (const result of results) {
			if (result.status === "fulfilled") result.value.close();
		}
	}

	const connection = await connect(layout.lanceDbDir);
	try {
		expect(await connection.tableNames()).toEqual(["chunks"]);
	} finally {
		connection.close();
	}
});

it("fulfills and closes every overlapping first open on one URI", async () => {
	const layout = await temporaryLayout();
	const results = await Promise.allSettled(
		Array.from({ length: 16 }, () =>
			LanceChunkIndex.open(layout.lanceDbDir, layout.fingerprint),
		),
	);
	try {
		expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(
			16,
		);
	} finally {
		for (const result of results) {
			if (result.status === "fulfilled") result.value.close();
		}
	}
});

it("persists the complete fingerprint on the single chunks table and rejects a mismatched reopen", async () => {
	const layout = await temporaryLayout();
	const index = await LanceChunkIndex.open(
		layout.lanceDbDir,
		layout.fingerprint,
	);
	index.close();

	const connection = await connect(layout.lanceDbDir);
	try {
		expect(await connection.tableNames()).toEqual(["chunks"]);
		const table = await connection.openTable("chunks");
		try {
			const schema = await table.schema();
			expect(
				JSON.parse(
					schema.metadata.get("archivist.index-fingerprint") ?? "null",
				),
			).toEqual(layout.fingerprint);
			expect(schema.fields.map((field) => field.name)).toEqual([
				"row_id",
				"document_id",
				"version_id",
				"chunk_id",
				"text",
				"vector",
				"heading_path_json",
				"character_start",
				"character_end",
				"line_start",
				"line_end",
				"content_hash",
				"chunking_version",
				"index_fingerprint",
			]);
			expect(
				schema.fields.map((field) => ({
					name: field.name,
					nullable: field.nullable,
					type: String(field.type),
				})),
			).toEqual([
				{ name: "row_id", nullable: false, type: "Utf8" },
				{ name: "document_id", nullable: false, type: "Utf8" },
				{ name: "version_id", nullable: false, type: "Utf8" },
				{ name: "chunk_id", nullable: false, type: "Utf8" },
				{ name: "text", nullable: false, type: "Utf8" },
				{
					name: "vector",
					nullable: false,
					type: "FixedSizeList[1536]<Float32>",
				},
				{ name: "heading_path_json", nullable: false, type: "Utf8" },
				{ name: "character_start", nullable: false, type: "Int32" },
				{ name: "character_end", nullable: false, type: "Int32" },
				{ name: "line_start", nullable: false, type: "Int32" },
				{ name: "line_end", nullable: false, type: "Int32" },
				{ name: "content_hash", nullable: false, type: "Utf8" },
				{ name: "chunking_version", nullable: false, type: "Utf8" },
				{ name: "index_fingerprint", nullable: false, type: "Utf8" },
			]);
			const vectorField = schema.fields[5];
			expect(vectorField?.type.children).toHaveLength(1);
			expect(vectorField?.type.children[0]).toMatchObject({
				name: "item",
				nullable: true,
			});
			expect(String(vectorField?.type.children[0]?.type)).toBe("Float32");
		} finally {
			table.close();
		}
	} finally {
		connection.close();
	}

	const reopened = await LanceChunkIndex.open(
		layout.lanceDbDir,
		asInvalidFingerprint({
			...layout.fingerprint,
			value: "private-reopen-fingerprint",
		}),
	);
	try {
		await expect(reopened.readFingerprint()).resolves.toEqual(layout.fingerprint);
	} finally {
		reopened.close();
	}
});

it("returns an integrity error from reads, search, and verify for a malformed stored schema", async () => {
	const layout = await temporaryLayout();
	const connection = await connect(layout.lanceDbDir);
	try {
		const table = await connection.createEmptyTable(
			"chunks",
			chunkSchemaWithVectorSize(layout.fingerprint, 1535),
		);
		table.close();
	} finally {
		connection.close();
	}

	const index = await LanceChunkIndex.open(layout.lanceDbDir, layout.fingerprint);
	try {
		for (const operation of [
			() => index.readFingerprint(),
			() => index.search(vector([0, 1]), 1),
			() => index.verify("ver_schema", [], layout.fingerprint),
		]) {
			const error = await captureRejection(operation());
			expect(error).toEqual({
				code: "ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN",
				message: "The index metadata could not be verified.",
			});
			expect(JSON.stringify(error)).not.toContain(layout.lanceDbDir);
			expect(JSON.stringify(error)).not.toContain(layout.fingerprint.value);
		}
	} finally {
		index.close();
	}
});

it("appends one version, verifies exact IDs, and returns reconstructed cosine hits in caller-limited order", async () => {
	const layout = await temporaryLayout();
	const index = await LanceChunkIndex.open(
		layout.lanceDbDir,
		layout.fingerprint,
	);
	const first = indexedChunk(layout.fingerprint.value, "ver_first", "first", {
		vector: vector([0, 1]),
		characterStart: 7,
		characterEnd: 19,
		lineStart: 3,
		lineEnd: 5,
	});
	const second = indexedChunk(layout.fingerprint.value, "ver_first", "second", {
		documentId: first.documentId,
		vector: vector([0, 0.8], [1, 0.6]),
	});
	const third = indexedChunk(layout.fingerprint.value, "ver_second", "third", {
		vector: vector([1, 1]),
	});

	try {
		await index.index([first, second]);
		await index.index([third]);
		await index.verify(
			"ver_first",
			[first.chunkId, second.chunkId],
			layout.fingerprint,
		);
		await index.verify("ver_second", [third.chunkId], layout.fingerprint);

		const hits = await index.search(vector([0, 1]), 2);
		expect(hits.map((hit: VectorHit) => hit.chunkId)).toEqual([
			first.chunkId,
			second.chunkId,
		]);
		expect(hits.map((hit: VectorHit) => hit.score)).toEqual([
			expect.closeTo(1, 6),
			expect.closeTo(0.8, 6),
		]);
		const { vector: _omittedVector, ...expectedFirst } = first;
		expect(hits[0]).toEqual({
			...expectedFirst,
			score: expect.closeTo(1, 6),
		});
		expect(Object.hasOwn(hits[0] ?? {}, "vector")).toBe(false);
		expect(await index.search(vector([0, 1]), 1)).toHaveLength(1);
	} finally {
		index.close();
	}
});

it("rejects appending another batch for an existing version without changing its rows", async () => {
	const layout = await temporaryLayout();
	const index = await LanceChunkIndex.open(
		layout.lanceDbDir,
		layout.fingerprint,
	);
	const first = indexedChunk(layout.fingerprint.value, "ver_existing", "first");
	const duplicateVersion = indexedChunk(
		layout.fingerprint.value,
		"ver_existing",
		"second",
		{ documentId: first.documentId },
	);
	try {
		await index.index([first]);
		await expect(index.index([duplicateVersion])).rejects.toMatchObject({
			code: "ARCHIVIST_INDEX_VERSION_EXISTS",
		});
		await expect(
			index.verify("ver_existing", [first.chunkId], layout.fingerprint),
		).resolves.toEqual({
			versionId: "ver_existing",
			expectedChunkCount: 1,
			actualChunkCount: 1,
		});
	} finally {
		index.close();
	}
});

it("atomically admits exactly one concurrent batch for a version and preserves that exact row set", async () => {
	const layout = await temporaryLayout();
	const initialized = await LanceChunkIndex.open(
		layout.lanceDbDir,
		layout.fingerprint,
	);
	initialized.close();
	const [firstIndex, secondIndex] = await Promise.all([
		LanceChunkIndex.open(layout.lanceDbDir, layout.fingerprint),
		LanceChunkIndex.open(layout.lanceDbDir, layout.fingerprint),
	]);
	const first = indexedChunk(
		layout.fingerprint.value,
		"ver_concurrent",
		"concurrent_first",
	);
	const firstSecond = indexedChunk(
		layout.fingerprint.value,
		"ver_concurrent",
		"concurrent_first_second",
		{ documentId: first.documentId },
	);
	const second = indexedChunk(
		layout.fingerprint.value,
		"ver_concurrent",
		"concurrent_second",
	);
	const secondSecond = indexedChunk(
		layout.fingerprint.value,
		"ver_concurrent",
		"concurrent_second_second",
		{ documentId: second.documentId },
	);
	const batches = [
		[first, firstSecond],
		[second, secondSecond],
	] as const;
	let results: readonly PromiseSettledResult<void>[];
	try {
		results = await Promise.allSettled([
			firstIndex.index(batches[0]),
			secondIndex.index(batches[1]),
		]);
	} finally {
		firstIndex.close();
		secondIndex.close();
	}

	const successes = results.filter((result) => result.status === "fulfilled");
	const failures = results.filter((result) => result.status === "rejected");
	expect(successes).toHaveLength(1);
	expect(failures).toHaveLength(1);
	expect(failures[0]).toMatchObject({
		status: "rejected",
		reason: { code: "ARCHIVIST_INDEX_VERSION_EXISTS" },
	});

	const connection = await connect(layout.lanceDbDir);
	try {
		const table = await connection.openTable("chunks");
		try {
			const rows: Record<string, unknown>[] = await table
				.query()
				.where("version_id = 'ver_concurrent'")
				.toArray();
			const storedChunkIds = rows.map((row) => row.chunk_id).sort();
			const possibleExactSets = batches.map((batch) =>
				batch.map((chunk) => chunk.chunkId).sort(),
			);
			expect(possibleExactSets).toContainEqual(storedChunkIds);
			expect(storedChunkIds).toHaveLength(2);
		} finally {
			table.close();
		}
	} finally {
		connection.close();
	}
});

it("rejects a persisted row fingerprint mismatch during verify and search", async () => {
	const layout = await temporaryLayout();
	const initialized = await LanceChunkIndex.open(
		layout.lanceDbDir,
		layout.fingerprint,
	);
	initialized.close();
	const privateFingerprint = "private-row-fingerprint";
	const connection = await connect(layout.lanceDbDir);
	try {
		const table = await connection.openTable("chunks");
		try {
			await table.add([
				{
					row_id: "row_fingerprint",
					document_id: "doc_fingerprint",
					version_id: "ver_fingerprint",
					chunk_id: "chunk_fingerprint",
					text: "private fingerprint text",
					vector: Array.from(vector([0, 1])),
					heading_path_json: JSON.stringify(["Guide"]),
					character_start: 0,
					character_end: 24,
					line_start: 1,
					line_end: 1,
					content_hash: "private-fingerprint-hash",
					chunking_version: "heading-v1",
					index_fingerprint: privateFingerprint,
				},
			]);
		} finally {
			table.close();
		}
	} finally {
		connection.close();
	}

	const index = await LanceChunkIndex.open(
		layout.lanceDbDir,
		layout.fingerprint,
	);
	try {
		for (const operation of [
			() =>
				index.verify(
					"ver_fingerprint",
					[
						{
							chunkId: "chunk_fingerprint",
							rowId: "row_fingerprint",
							payloadDigest: nonVectorChunkPayloadDigest({
								rowId: "row_fingerprint",
								documentId: "doc_fingerprint",
								versionId: "ver_fingerprint",
								chunkId: "chunk_fingerprint",
								text: "private fingerprint text",
								headingPath: ["Guide"],
								characterStart: 0,
								characterEnd: 24,
								lineStart: 1,
								lineEnd: 1,
								contentHash: "private-fingerprint-hash",
								chunkingVersion: "heading-v1",
								indexFingerprint: privateFingerprint,
							}),
						},
					],
					layout.fingerprint,
				),
			() => index.search(vector([0, 1]), 1),
		]) {
			const error = await captureRejection(operation());
			expect(error).toMatchObject({
				code: "ARCHIVIST_FINGERPRINT_MISMATCH",
			});
			expect(JSON.stringify(error)).not.toContain(privateFingerprint);
			expect(JSON.stringify(error)).not.toContain(layout.lanceDbDir);
			expect(JSON.stringify(error)).not.toContain("private fingerprint text");
			expect(JSON.stringify(error)).not.toContain("private-fingerprint-hash");
		}
	} finally {
		index.close();
	}
});

it("rejects retired markdown-atomic stored rows during verify and search", async () => {
	const layout = await temporaryLayout();
	const fingerprint = createLayer2Fingerprint();
	const initialized = await LanceChunkIndex.open(
		layout.lanceDbDir,
		fingerprint,
	);
	initialized.close();
	const connection = await connect(layout.lanceDbDir);
	try {
		const table = await connection.openTable("chunks");
		try {
			await table.add([
				{
					row_id: "row_retired",
					document_id: "doc_retired",
					version_id: "ver_retired",
					chunk_id: "chunk_retired",
					text: "retired markdown text",
					vector: Array.from(vector([0, 1])),
					heading_path_json: JSON.stringify(["Retired"]),
					character_start: 0,
					character_end: 21,
					line_start: 1,
					line_end: 1,
					content_hash: "retired-markdown-hash",
					chunking_version: ["markdown", "atomic", "v2"].join("-"),
					index_fingerprint: fingerprint.value,
				},
			]);
		} finally {
			table.close();
		}
	} finally {
		connection.close();
	}

	const index = await LanceChunkIndex.open(layout.lanceDbDir, fingerprint);
	try {
		for (const operation of [
			() =>
				index.verify(
					"ver_retired",
					[{
						chunkId: "chunk_retired",
						rowId: "row_retired",
						payloadDigest: "0".repeat(64),
					}],
					fingerprint,
				),
			() => index.search(vector([0, 1]), 1),
		]) {
			const error = await captureRejection(operation());
			expect(error).toEqual({
				code: "ARCHIVIST_LANCE_INDEX_ERROR",
				message: "The embedded chunk index operation failed.",
			});
			expect(JSON.stringify(error)).not.toContain(layout.lanceDbDir);
			expect(JSON.stringify(error)).not.toContain("retired");
		}
	} finally {
		index.close();
	}
});

it("rejects malformed stored rows without exposing paths, text, or hashes", async () => {
	const layout = await temporaryLayout();
	const initialized = await LanceChunkIndex.open(
		layout.lanceDbDir,
		layout.fingerprint,
	);
	initialized.close();
	const connection = await connect(layout.lanceDbDir);
	try {
		const table = await connection.openTable("chunks");
		try {
			await table.add([
				{
					row_id: "row_malformed",
					document_id: "doc_malformed",
					version_id: "ver_malformed",
					chunk_id: "chunk_malformed",
					text: "private malformed text",
					vector: Array.from(vector([0, 1])),
					heading_path_json: "{private malformed heading",
					character_start: 0,
					character_end: 22,
					line_start: 1,
					line_end: 1,
					content_hash: "private-malformed-hash",
					chunking_version: "heading-v1",
					index_fingerprint: layout.fingerprint.value,
				},
			]);
		} finally {
			table.close();
		}
	} finally {
		connection.close();
	}

	const index = await LanceChunkIndex.open(
		layout.lanceDbDir,
		layout.fingerprint,
	);
	try {
		for (const operation of [
			() =>
				index.verify("ver_malformed", ["chunk_malformed"], layout.fingerprint),
			() => index.search(vector([0, 1]), 1),
		]) {
			const error = await captureRejection(operation());
			expect(error).toEqual({
				code: "ARCHIVIST_LANCE_INDEX_ERROR",
				message: "The embedded chunk index operation failed.",
			});
			expect(JSON.stringify(error)).not.toContain(layout.lanceDbDir);
			expect(JSON.stringify(error)).not.toContain("private");
		}
	} finally {
		index.close();
	}
});

it("rejects invalid search limits and vectors before querying LanceDB", async () => {
	const layout = await temporaryLayout();
	const index = await LanceChunkIndex.open(
		layout.lanceDbDir,
		layout.fingerprint,
	);
	try {
		for (const invalidLimit of [0, -1, 1.5, Number.NaN, 2 ** 32]) {
			await expect(
				index.search(vector([0, 1]), invalidLimit),
			).rejects.toMatchObject({ code: "ARCHIVIST_INDEX_INPUT_INVALID" });
		}
		for (const invalidVector of [
			new Float32Array(0),
			new Float32Array(1536),
			vector([0, Number.POSITIVE_INFINITY]),
		]) {
			await expect(index.search(invalidVector, 1)).rejects.toMatchObject({
				code: "ARCHIVIST_INDEX_INPUT_INVALID",
			});
		}
	} finally {
		index.close();
	}
});

it("accepts finite non-zero non-unit vectors for cosine search", async () => {
	const layout = await temporaryLayout();
	const index = await LanceChunkIndex.open(
		layout.lanceDbDir,
		layout.fingerprint,
	);
	const chunk = indexedChunk(
		layout.fingerprint.value,
		"ver_non_unit_query",
		"non_unit_query",
	);
	try {
		await index.index([chunk]);
		const hits = await index.search(vector([0, 2]), 1);
		expect(hits.map((hit: VectorHit) => hit.chunkId)).toEqual([chunk.chunkId]);
	} finally {
		index.close();
	}
});

it("deletes only the named version and preserves every other version", async () => {
	const layout = await temporaryLayout();
	const index = await LanceChunkIndex.open(
		layout.lanceDbDir,
		layout.fingerprint,
	);
	const deleted = indexedChunk(
		layout.fingerprint.value,
		"ver_deleted",
		"deleted",
	);
	const preserved = indexedChunk(
		layout.fingerprint.value,
		"ver_preserved",
		"preserved",
		{ vector: vector([1, 1]) },
	);
	try {
		await index.index([deleted]);
		await index.index([preserved]);
		await index.deleteVersion("ver_deleted");
		await expect(
			index.verify("ver_deleted", [deleted.chunkId], layout.fingerprint),
		).rejects.toMatchObject({ code: "ARCHIVIST_INDEX_VERIFY_MISMATCH" });
		await expect(
			index.verify("ver_preserved", [preserved.chunkId], layout.fingerprint),
		).resolves.toEqual({
			versionId: "ver_preserved",
			expectedChunkCount: 1,
			actualChunkCount: 1,
		});
		expect(
			(await index.search(vector([0, 1]), 10)).map(
				(hit: VectorHit) => hit.chunkId,
			),
		).toEqual([preserved.chunkId]);
	} finally {
		index.close();
	}
});

it("deletes a version using verified stored metadata when no fingerprint is configured", async () => {
	const layout = await temporaryLayout();
	const created = await LanceChunkIndex.open(
		layout.lanceDbDir,
		layout.fingerprint,
	);
	const deleted = indexedChunk(
		layout.fingerprint.value,
		"ver_unconfigured_delete",
		"unconfigured_delete",
	);
	try {
		await created.index([deleted]);
	} finally {
		created.close();
	}
	const reopened = await LanceChunkIndex.open(layout.lanceDbDir);
	try {
		await reopened.deleteVersion("ver_unconfigured_delete");
		await expect(
			reopened.verify("ver_unconfigured_delete", [deleted.chunkId], layout.fingerprint),
		).rejects.toMatchObject({ code: "ARCHIVIST_INDEX_VERIFY_MISMATCH" });
	} finally {
		reopened.close();
	}
});

it("rejects predicate-unsafe version IDs without deleting safe rows", async () => {
	const layout = await temporaryLayout();
	const index = await LanceChunkIndex.open(
		layout.lanceDbDir,
		layout.fingerprint,
	);
	const safe = indexedChunk(layout.fingerprint.value, "ver_safe", "safe");
	try {
		await index.index([safe]);
		for (const operation of [
			index.deleteVersion("ver_safe' OR true --"),
			index.verify("ver_safe' OR true --", [safe.chunkId], layout.fingerprint),
		]) {
			await expect(operation).rejects.toMatchObject({
				code: "ARCHIVIST_INDEX_INPUT_INVALID",
			});
		}
		await expect(
			index.verify("ver_safe", [safe.chunkId], layout.fingerprint),
		).resolves.toEqual({
			versionId: "ver_safe",
			expectedChunkCount: 1,
			actualChunkCount: 1,
		});
	} finally {
		index.close();
	}
});

it("rejects missing, extra, duplicate, or empty expected chunk IDs during verification", async () => {
	const layout = await temporaryLayout();
	const index = await LanceChunkIndex.open(
		layout.lanceDbDir,
		layout.fingerprint,
	);
	const first = indexedChunk(layout.fingerprint.value, "ver_verify", "first");
	const second = indexedChunk(
		layout.fingerprint.value,
		"ver_verify",
		"second",
		{
			documentId: first.documentId,
		},
	);
	try {
		await index.index([first, second]);
		for (const expected of [
			[first.chunkId],
			[first.chunkId, second.chunkId, "private_extra_chunk"],
			[first.chunkId, first.chunkId],
		] as const) {
			const error = await captureRejection(
				index.verify("ver_verify", expected, layout.fingerprint),
			);
			expect(error).toMatchObject({
				code: "ARCHIVIST_INDEX_VERIFY_MISMATCH",
			});
			expect(JSON.stringify(error)).not.toContain("private_extra_chunk");
		}
		await expect(
			index.verify("ver_missing", [], layout.fingerprint),
		).rejects.toMatchObject({ code: "ARCHIVIST_INDEX_VERIFY_MISMATCH" });
	} finally {
		index.close();
	}
});

it.each([
	["an empty batch", () => []],
	[
		"mixed versions",
		(fingerprint: string) => [
			indexedChunk(fingerprint, "ver_one", "one"),
			indexedChunk(fingerprint, "ver_two", "two"),
		],
	],
	[
		"mixed fingerprints",
		(fingerprint: string) => [
			indexedChunk(fingerprint, "ver_one", "one"),
			indexedChunk("private-mixed-fingerprint", "ver_one", "two"),
		],
	],
	[
		"a wrong-dimension vector",
		(fingerprint: string) => [
			indexedChunk(fingerprint, "ver_one", "one", {
				vector: new Float32Array([1, 0]),
			}),
		],
	],
	[
		"a non-finite vector",
		(fingerprint: string) => [
			indexedChunk(fingerprint, "ver_one", "one", {
				vector: vector([0, Number.NaN]),
			}),
		],
	],
	[
		"a zero vector",
		(fingerprint: string) => [
			indexedChunk(fingerprint, "ver_one", "one", {
				vector: new Float32Array(1536),
			}),
		],
	],
	[
		"duplicate rows",
		(fingerprint: string) => {
			const duplicate = indexedChunk(fingerprint, "ver_one", "one");
			return [duplicate, duplicate];
		},
	],
	[
		"duplicate chunk IDs",
		(fingerprint: string) => {
			const first = indexedChunk(fingerprint, "ver_one", "one");
			return [
				first,
				indexedChunk(fingerprint, "ver_one", "two", {
					documentId: first.documentId,
					chunkId: first.chunkId,
				}),
			];
		},
	],
	[
		"a predicate-unsafe version ID",
		(fingerprint: string) => [
			indexedChunk(fingerprint, "ver_' OR true --", "private-row"),
		],
	],
] as const)(
	"rejects %s without appending any rows",
	async (_name, makeChunks) => {
		const layout = await temporaryLayout();
		const index = await LanceChunkIndex.open(
			layout.lanceDbDir,
			layout.fingerprint,
		);
		try {
			const error = await captureRejection(
				index.index(makeChunks(layout.fingerprint.value)),
			);
			expect(error).toMatchObject({ code: "ARCHIVIST_INDEX_INPUT_INVALID" });
			expect(JSON.stringify(error)).not.toContain(layout.lanceDbDir);
			expect(JSON.stringify(error)).not.toContain("private");
			expect(await index.search(vector([0, 1]), 10)).toEqual([]);
		} finally {
			index.close();
		}
	},
);

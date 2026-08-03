import { connect } from "@lancedb/lancedb";
import type { Connection, Table } from "@lancedb/lancedb";
import {
	Field,
	FixedSizeList,
	Float32,
	Int32,
	Schema,
	Utf8,
} from "apache-arrow";
import { Value } from "typebox/value";
import { assertSameFingerprint } from "../config/fingerprint.js";
import {
	IndexFingerprintSchema,
	type ChunkId,
	type IndexedChunk,
	type IndexFingerprint,
	type StableError,
	type VectorHit,
	type VectorIndex,
	type VersionId,
} from "../domain/contracts.js";
import { EMBEDDING_DIMENSIONS } from "../embeddings/provider.js";

const TABLE_NAME = "chunks";
const FINGERPRINT_METADATA_KEY = "archivist.index-fingerprint";
const PRIMARY_KEY_METADATA_KEY = "lance-schema:unenforced-primary-key:position";
const MAX_SEARCH_LIMIT = 0xffff_ffff;

function indexError(): StableError {
	return {
		code: "ARCHIVIST_LANCE_INDEX_ERROR",
		message: "The embedded chunk index operation failed.",
	};
}

function isStableError(error: unknown): error is StableError {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		typeof error.code === "string" &&
		error.code.startsWith("ARCHIVIST_") &&
		"message" in error &&
		typeof error.message === "string"
	);
}

function publicError(error: unknown): StableError {
	return isStableError(error) ? error : indexError();
}

function createChunkSchema(fingerprint: IndexFingerprint): Schema {
	return new Schema(
		[
			new Field("row_id", new Utf8(), false),
			new Field("document_id", new Utf8(), false),
			new Field(
				"version_id",
				new Utf8(),
				false,
				new Map([[PRIMARY_KEY_METADATA_KEY, "1"]]),
			),
			new Field("chunk_id", new Utf8(), false),
			new Field("text", new Utf8(), false),
			new Field(
				"vector",
				new FixedSizeList(
					EMBEDDING_DIMENSIONS,
					new Field("item", new Float32(), true),
				),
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
		new Map([[FINGERPRINT_METADATA_KEY, JSON.stringify(fingerprint)]]),
	);
}

function hasExpectedMetadata(
	actual: ReadonlyMap<string, string>,
	expected: ReadonlyMap<string, string>,
): boolean {
	return (
		actual.size === expected.size &&
		[...expected].every(([key, value]) => actual.get(key) === value)
	);
}

function hasExpectedField(actual: Field | undefined, expected: Field): boolean {
	if (actual === undefined) return false;
	const actualChildren = Array.isArray(actual.type.children)
		? actual.type.children
		: [];
	const expectedChildren = Array.isArray(expected.type.children)
		? expected.type.children
		: [];
	return (
		actual.name === expected.name &&
		actual.nullable === expected.nullable &&
		hasExpectedMetadata(actual.metadata, expected.metadata) &&
		actual.type.typeId === expected.type.typeId &&
		String(actual.type) === String(expected.type) &&
		actualChildren.length === expectedChildren.length &&
		expectedChildren.every((child: Field, index: number) =>
			hasExpectedField(actualChildren[index], child),
		)
	);
}

function assertChunkSchema(
	tableSchema: Schema,
	fingerprint: IndexFingerprint,
): void {
	const expectedSchema = createChunkSchema(fingerprint);
	if (
		tableSchema.fields.length !== expectedSchema.fields.length ||
		!expectedSchema.fields.every((field, index) =>
			hasExpectedField(tableSchema.fields[index], field),
		) ||
		String(tableSchema.fields[5]?.type) !==
			`FixedSizeList[${EMBEDDING_DIMENSIONS}]<Float32>`
	) {
		throw indexError();
	}
}

function readFingerprint(tableSchema: Schema): IndexFingerprint {
	const serialized = tableSchema.metadata.get(FINGERPRINT_METADATA_KEY);
	if (serialized === undefined) {
		throw indexError();
	}

	let value: unknown;
	try {
		value = JSON.parse(serialized);
	} catch {
		throw indexError();
	}
	if (!Value.Check(IndexFingerprintSchema, value)) {
		throw indexError();
	}
	return value;
}

function inputError(): StableError {
	return {
		code: "ARCHIVIST_INDEX_INPUT_INVALID",
		message: "The chunk index input is invalid.",
	};
}

function verificationError(): StableError {
	return {
		code: "ARCHIVIST_INDEX_VERIFY_MISMATCH",
		message: "The stored chunk IDs do not match the expected version.",
	};
}

function versionExistsError(): StableError {
	return {
		code: "ARCHIVIST_INDEX_VERSION_EXISTS",
		message: "The document version already has indexed chunks.",
	};
}

function versionPredicate(versionId: VersionId): string {
	if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(versionId)) {
		throw inputError();
	}
	return `version_id = '${versionId}'`;
}

interface NumericVectorLike extends Iterable<unknown> {
	readonly length: number;
}

function hasValidVectorValues(value: NumericVectorLike): boolean {
	if (value.length !== EMBEDDING_DIMENSIONS) return false;
	let squaredNorm = 0;
	let count = 0;
	for (const component of value) {
		if (typeof component !== "number" || !Number.isFinite(component)) {
			return false;
		}
		squaredNorm += component * component;
		count += 1;
	}
	return (
		count === EMBEDDING_DIMENSIONS &&
		Number.isFinite(squaredNorm) &&
		squaredNorm > 0
	);
}

function isNumericVectorLike(value: unknown): value is NumericVectorLike {
	return (
		typeof value === "object" &&
		value !== null &&
		"length" in value &&
		typeof value.length === "number" &&
		Symbol.iterator in value &&
		typeof value[Symbol.iterator] === "function"
	);
}

function isStoredVector(value: unknown): value is NumericVectorLike {
	return isNumericVectorLike(value) && hasValidVectorValues(value);
}

function assertVector(vector: Float32Array): void {
	if (!(vector instanceof Float32Array) || !hasValidVectorValues(vector)) {
		throw inputError();
	}
}

function assertInputString(value: unknown): asserts value is string {
	if (typeof value !== "string" || value.length === 0) throw inputError();
}

function assertInputInteger(
	value: unknown,
	minimum: number,
): asserts value is number {
	if (
		typeof value !== "number" ||
		!Number.isSafeInteger(value) ||
		value < minimum ||
		value > 2_147_483_647
	) {
		throw inputError();
	}
}

function validateBatch(
	chunks: readonly IndexedChunk[],
	fingerprint: IndexFingerprint,
): VersionId {
	const first = chunks[0];
	if (first === undefined) throw inputError();
	versionPredicate(first.versionId);
	const rowIds = new Set<string>();
	const chunkIds = new Set<string>();

	for (const chunk of chunks) {
		assertInputString(chunk.rowId);
		assertInputString(chunk.documentId);
		assertInputString(chunk.versionId);
		assertInputString(chunk.chunkId);
		assertInputString(chunk.text);
		assertInputString(chunk.contentHash);
		assertInputString(chunk.indexFingerprint);
		versionPredicate(chunk.versionId);
		assertVector(chunk.vector);
		if (
			chunk.versionId !== first.versionId ||
			chunk.documentId !== first.documentId ||
			chunk.indexFingerprint !== fingerprint.value ||
			chunk.chunkingVersion !== "heading-v1" ||
			!Array.isArray(chunk.headingPath) ||
			chunk.headingPath.some((part) => typeof part !== "string") ||
			rowIds.has(chunk.rowId) ||
			chunkIds.has(chunk.chunkId)
		) {
			throw inputError();
		}
		assertInputInteger(chunk.characterStart, 0);
		assertInputInteger(chunk.characterEnd, chunk.characterStart);
		assertInputInteger(chunk.lineStart, 1);
		assertInputInteger(chunk.lineEnd, chunk.lineStart);
		rowIds.add(chunk.rowId);
		chunkIds.add(chunk.chunkId);
	}
	return first.versionId;
}

function storedRow(chunk: IndexedChunk): Record<string, unknown> {
	return {
		row_id: chunk.rowId,
		document_id: chunk.documentId,
		version_id: chunk.versionId,
		chunk_id: chunk.chunkId,
		text: chunk.text,
		vector: Array.from(chunk.vector),
		heading_path_json: JSON.stringify(chunk.headingPath),
		character_start: chunk.characterStart,
		character_end: chunk.characterEnd,
		line_start: chunk.lineStart,
		line_end: chunk.lineEnd,
		content_hash: chunk.contentHash,
		chunking_version: chunk.chunkingVersion,
		index_fingerprint: chunk.indexFingerprint,
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredString(row: Record<string, unknown>, field: string): string {
	const value = row[field];
	if (typeof value !== "string" || value.length === 0) throw indexError();
	return value;
}

function requiredInteger(row: Record<string, unknown>, field: string): number {
	const value = row[field];
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
		throw indexError();
	}
	return value;
}

function headingPath(row: Record<string, unknown>): readonly string[] {
	let value: unknown;
	try {
		value = JSON.parse(requiredString(row, "heading_path_json"));
	} catch {
		throw indexError();
	}
	if (!Array.isArray(value) || value.some((part) => typeof part !== "string")) {
		throw indexError();
	}
	return value;
}

type StoredChunk = Omit<IndexedChunk, "vector">;

function readStoredChunk(value: unknown): StoredChunk {
	if (!isRecord(value) || !isStoredVector(value.vector)) throw indexError();
	const chunkingVersion = requiredString(value, "chunking_version");
	if (chunkingVersion !== "heading-v1") throw indexError();
	const characterStart = requiredInteger(value, "character_start");
	const characterEnd = requiredInteger(value, "character_end");
	const lineStart = requiredInteger(value, "line_start");
	const lineEnd = requiredInteger(value, "line_end");
	if (characterEnd < characterStart || lineStart < 1 || lineEnd < lineStart) {
		throw indexError();
	}
	return {
		rowId: requiredString(value, "row_id"),
		documentId: requiredString(value, "document_id"),
		versionId: requiredString(value, "version_id"),
		chunkId: requiredString(value, "chunk_id"),
		text: requiredString(value, "text"),
		headingPath: headingPath(value),
		characterStart,
		characterEnd,
		lineStart,
		lineEnd,
		contentHash: requiredString(value, "content_hash"),
		chunkingVersion,
		indexFingerprint: requiredString(value, "index_fingerprint"),
	};
}

function assertRowFingerprint(
	value: string,
	fingerprint: IndexFingerprint,
): void {
	assertSameFingerprint({ ...fingerprint, value }, fingerprint);
}

function readHit(value: unknown, fingerprint: IndexFingerprint): VectorHit {
	if (!isRecord(value)) throw indexError();
	const distance = value._distance;
	if (typeof distance !== "number" || !Number.isFinite(distance)) {
		throw indexError();
	}
	const chunk = readStoredChunk(value);
	assertRowFingerprint(chunk.indexFingerprint, fingerprint);
	return { ...chunk, score: 1 - distance };
}

export class LanceChunkIndex implements VectorIndex {
	private constructor(
		private readonly connection: Connection,
		private readonly table: Table,
		private readonly fingerprint: IndexFingerprint,
	) {}

	static async open(
		uri: string,
		fingerprint: IndexFingerprint,
	): Promise<LanceChunkIndex> {
		const connection = await connect(uri);
		try {
			let table: Table;
			try {
				table = await connection.createEmptyTable(
					TABLE_NAME,
					createChunkSchema(fingerprint),
					{ mode: "create", existOk: true },
				);
			} catch {
				table = await connection.openTable(TABLE_NAME);
			}
			const index = new LanceChunkIndex(connection, table, fingerprint);
			await index.assertFingerprint(fingerprint);
			return index;
		} catch (error) {
			connection.close();
			throw publicError(error);
		}
	}

	async assertFingerprint(fingerprint: IndexFingerprint): Promise<void> {
		try {
			const tableSchema = await this.table.schema();
			assertChunkSchema(tableSchema, fingerprint);
			assertSameFingerprint(readFingerprint(tableSchema), fingerprint);
		} catch (error) {
			throw publicError(error);
		}
	}

	async index(chunks: readonly IndexedChunk[]): Promise<void> {
		try {
			await this.assertFingerprint(this.fingerprint);
			validateBatch(chunks, this.fingerprint);
			const rows = chunks.map(storedRow);
			const result = await this.table
				.mergeInsert("version_id")
				.whenNotMatchedInsertAll()
				.execute(rows);
			if (result.numInsertedRows === 0) throw versionExistsError();
			if (result.numInsertedRows !== rows.length) throw indexError();
		} catch (error) {
			throw publicError(error);
		}
	}

	async verify(
		versionId: VersionId,
		expectedChunkIds: readonly ChunkId[],
		fingerprint: IndexFingerprint,
	): Promise<void> {
		try {
			await this.assertFingerprint(fingerprint);
			if (expectedChunkIds.length === 0) throw verificationError();
			const rows: unknown[] = await this.table
				.query()
				.where(versionPredicate(versionId))
				.toArray();
			const actualIds = rows.map((row) => {
				const chunk = readStoredChunk(row);
				assertRowFingerprint(chunk.indexFingerprint, fingerprint);
				return chunk.chunkId;
			});
			if (
				actualIds.length !== expectedChunkIds.length ||
				new Set(actualIds).size !== actualIds.length ||
				new Set(expectedChunkIds).size !== expectedChunkIds.length ||
				expectedChunkIds.some((chunkId) => !actualIds.includes(chunkId))
			) {
				throw verificationError();
			}
		} catch (error) {
			throw publicError(error);
		}
	}

	async deleteVersion(versionId: VersionId): Promise<void> {
		try {
			await this.assertFingerprint(this.fingerprint);
			await this.table.delete(versionPredicate(versionId));
		} catch (error) {
			throw publicError(error);
		}
	}

	async search(
		vector: Float32Array,
		limit: number,
	): Promise<readonly VectorHit[]> {
		try {
			assertVector(vector);
			if (
				!Number.isSafeInteger(limit) ||
				limit < 1 ||
				limit > MAX_SEARCH_LIMIT
			) {
				throw inputError();
			}
			await this.assertFingerprint(this.fingerprint);
			const rows: unknown[] = await this.table
				.vectorSearch(vector)
				.distanceType("cosine")
				.limit(limit)
				.toArray();
			return rows.map((row) => readHit(row, this.fingerprint));
		} catch (error) {
			throw publicError(error);
		}
	}

	close(): void {
		this.table.close();
		this.connection.close();
	}
}

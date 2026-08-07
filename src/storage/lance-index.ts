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
	IndexFingerprintV2Schema,
	type ExpectedChunkIdentity,
	type IndexedChunk,
	type IndexFingerprint,
	type IndexFingerprintV2,
	type StableError,
	type VectorHit,
	type VectorIndex,
	type VersionId,
	type VersionVerification,
} from "../domain/contracts.js";
import { EMBEDDING_DIMENSIONS } from "../embeddings/provider.js";
import { nonVectorChunkPayloadDigest } from "./chunk-payload.js";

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

function integrityError(): StableError {
	return {
		code: "ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN",
		message: "The index metadata could not be verified.",
	};
}

function vectorError(): StableError {
	return {
		code: "ARCHIVIST_INDEX_VECTOR_INVALID",
		message: "A stored index vector is invalid.",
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

function readStoredFingerprint(tableSchema: Schema): IndexFingerprint {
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

function hasFiniteNonZeroVector(
	value: NumericVectorLike,
	dimensions = EMBEDDING_DIMENSIONS,
): boolean {
	if (value.length !== dimensions) return false;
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
		count === dimensions &&
		Number.isFinite(squaredNorm) &&
		squaredNorm > 0
	);
}

function hasExactUnitVector(
	value: NumericVectorLike,
	dimensions = EMBEDDING_DIMENSIONS,
	tolerance = 1e-6,
): boolean {
	if (!hasFiniteNonZeroVector(value, dimensions)) return false;
	let squaredNorm = 0;
	for (const component of value) {
		squaredNorm += (component as number) * (component as number);
	}
	return Math.abs(Math.sqrt(squaredNorm) - 1) <= tolerance;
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

function assertExactUnitVector(value: unknown): void {
	if (!isNumericVectorLike(value) || !hasExactUnitVector(value)) {
		throw vectorError();
	}
}

function assertVector(vector: Float32Array): void {
	if (!(vector instanceof Float32Array) || !hasExactUnitVector(vector)) {
		throw inputError();
	}
}

function assertSearchVector(vector: Float32Array): void {
	if (!(vector instanceof Float32Array) || !hasFiniteNonZeroVector(vector)) {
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
			chunk.chunkingVersion !== fingerprint.chunkingVersion ||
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
	if (!isRecord(value)) throw indexError();
	const chunkingVersion = requiredString(value, "chunking_version");
	if (
		chunkingVersion !== "heading-v1" &&
		chunkingVersion !== "markdown-atomic-v2"
	) {
		throw indexError();
	}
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
	chunk: StoredChunk,
	fingerprint: IndexFingerprint,
): void {
	if (chunk.chunkingVersion !== fingerprint.chunkingVersion) {
		assertSameFingerprint({ ...fingerprint, value: "" }, fingerprint);
	}
	assertSameFingerprint(
		{ ...fingerprint, value: chunk.indexFingerprint },
		fingerprint,
	);
}

function readHit(value: unknown, fingerprint: IndexFingerprint): VectorHit {
	if (!isRecord(value)) throw indexError();
	const distance = value._distance;
	if (typeof distance !== "number" || !Number.isFinite(distance)) {
		throw indexError();
	}
	const chunk = readStoredChunk(value);
	assertRowFingerprint(chunk, fingerprint);
	assertExactUnitVector(value.vector);
	return { ...chunk, score: 1 - distance };
}

export class LanceChunkIndex implements VectorIndex {
	private static readonly openQueues = new Map<string, Promise<void>>();

	private constructor(
		private readonly connection: Connection,
		private table: Table,
		private fingerprint: IndexFingerprint | undefined,
	) {}

	private static async serializeOpen<T>(
		uri: string,
		operation: () => Promise<T>,
	): Promise<T> {
		const previous = this.openQueues.get(uri);
		let release!: () => void;
		const current = new Promise<void>((resolve) => {
			release = resolve;
		});
		this.openQueues.set(uri, current);
		await previous;
		try {
			return await operation();
		} finally {
			release();
			if (this.openQueues.get(uri) === current) {
				this.openQueues.delete(uri);
			}
		}
	}

	static async open(
		uri: string,
		initialFingerprint?: IndexFingerprint,
	): Promise<LanceChunkIndex> {
		return this.serializeOpen(uri, async () => {
			const connection = await connect(uri);
			try {
				const names = await connection.tableNames();
				let table: Table;
				if (names.includes(TABLE_NAME)) {
					table = await connection.openTable(TABLE_NAME);
				} else {
					if (names.length !== 0 || initialFingerprint === undefined) {
						throw integrityError();
					}
					table = await connection.createEmptyTable(
						TABLE_NAME,
						createChunkSchema(initialFingerprint),
						{ mode: "create", existOk: true },
					);
				}
				return new LanceChunkIndex(connection, table, initialFingerprint);
			} catch (error) {
				connection.close();
				throw publicError(error);
			}
		});
	}

	private async storedFingerprint(): Promise<IndexFingerprint> {
		try {
			const tableSchema = await this.table.schema();
			const fingerprint = readStoredFingerprint(tableSchema);
			assertChunkSchema(tableSchema, fingerprint);
			return fingerprint;
		} catch {
			throw integrityError();
		}
	}

	async readFingerprint(): Promise<IndexFingerprint> {
		try {
			return await this.storedFingerprint();
		} catch (error) {
			throw publicError(error);
		}
	}

	async assertFingerprint(fingerprint: IndexFingerprint): Promise<void> {
		try {
			assertSameFingerprint(await this.storedFingerprint(), fingerprint);
		} catch (error) {
			throw publicError(error);
		}
	}

	private configuredFingerprint(): IndexFingerprint {
		if (this.fingerprint === undefined) throw integrityError();
		return this.fingerprint;
	}

	async index(chunks: readonly IndexedChunk[]): Promise<void> {
		try {
			const fingerprint = this.configuredFingerprint();
			await this.assertFingerprint(fingerprint);
			validateBatch(chunks, fingerprint);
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
		expected: readonly (ExpectedChunkIdentity | string)[],
		fingerprint: IndexFingerprint,
	): Promise<VersionVerification> {
		try {
			await this.table.checkoutLatest();
			await this.assertFingerprint(fingerprint);
			const normalizedExpected = expected.map((item) =>
				typeof item === "string"
					? { chunkId: item, rowId: `${versionId}_${item}` }
					: item,
			);
			const rows: unknown[] = await this.table
				.query()
				.where(versionPredicate(versionId))
				.toArray();
			if (
				rows.length !== normalizedExpected.length ||
				normalizedExpected.length === 0
			) {
				throw verificationError();
			}
			const expectedByChunk = new Map(
				normalizedExpected.map((item) => [item.chunkId, item]),
			);
			if (expectedByChunk.size !== normalizedExpected.length) {
				throw verificationError();
			}
			const actualChunks = new Set<string>();
			const actualRows = new Set<string>();
			for (const row of rows) {
				const chunk = readStoredChunk(row);
				if (actualChunks.has(chunk.chunkId) || actualRows.has(chunk.rowId)) {
					throw verificationError();
				}
				const identity = expectedByChunk.get(chunk.chunkId);
				if (
					identity === undefined ||
					identity.rowId !== chunk.rowId ||
					("payloadDigest" in identity &&
						nonVectorChunkPayloadDigest(chunk) !== identity.payloadDigest)
				) {
					throw verificationError();
				}
				actualChunks.add(chunk.chunkId);
				actualRows.add(chunk.rowId);
				assertRowFingerprint(chunk, fingerprint);
				assertExactUnitVector(isRecord(row) ? row.vector : undefined);
			}
			return {
				versionId,
				expectedChunkCount: normalizedExpected.length,
				actualChunkCount: rows.length,
			};
		} catch (error) {
			throw publicError(error);
		}
	}

	async deleteVersion(versionId: VersionId): Promise<void> {
		try {
			const predicate = versionPredicate(versionId);
			await this.storedFingerprint();
			await this.table.delete(predicate);
			const rows = await this.table.query().where(predicate).toArray();
			if (rows.length !== 0) throw indexError();
		} catch (error) {
			throw publicError(error);
		}
	}

	async resetForConfirmedRebuild(
		fingerprint: IndexFingerprintV2,
	): Promise<void> {
		try {
			if (!Value.Check(IndexFingerprintV2Schema, fingerprint)) {
				throw integrityError();
			}
			this.table.close();
			await this.connection.dropTable(TABLE_NAME);
			this.table = await this.connection.createEmptyTable(
				TABLE_NAME,
				createChunkSchema(fingerprint),
				{ mode: "create" },
			);
			this.fingerprint = fingerprint;
		} catch (error) {
			throw publicError(error);
		}
	}

	async search(
		vector: Float32Array,
		limit: number,
	): Promise<readonly VectorHit[]> {
		try {
			assertSearchVector(vector);
			if (
				!Number.isSafeInteger(limit) ||
				limit < 1 ||
				limit > MAX_SEARCH_LIMIT
			) {
				throw inputError();
			}
			const fingerprint = this.configuredFingerprint();
			await this.assertFingerprint(fingerprint);
			const rows: unknown[] = await this.table
				.vectorSearch(vector)
				.distanceType("cosine")
				.limit(limit)
				.toArray();
			return rows.map((row) => readHit(row, fingerprint));
		} catch (error) {
			throw publicError(error);
		}
	}

	close(): void {
		this.table.close();
		this.connection.close();
	}
}

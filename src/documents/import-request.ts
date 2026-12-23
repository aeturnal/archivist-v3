import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, readdir, type FileHandle } from "node:fs/promises";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
import { Value } from "typebox/value";
import type { SourceFileIdentity } from "./managed-source.js";
import {
	ImportRequestSchema,
	type ImportRequest,
} from "../domain/contracts.js";

export interface SelectedImportFile {
	readonly originalPath: string;
	readonly displayName: string;
	readonly normalizedName: string;
	readonly mediaType: "text/markdown" | "text/plain";
	readonly byteLength: number;
	readonly contentHash: string;
	readonly sourceIdentity: SourceFileIdentity;
}

type SupportedExtension = ".md" | ".markdown" | ".txt";
type SupportedMediaType = SelectedImportFile["mediaType"];

interface HashedFile {
	readonly byteLength: number;
	readonly contentHash: string;
	readonly sourceIdentity: SourceFileIdentity;
}

const maximumSelectedFiles = 250;
const batchConfirmationThreshold = 10;
const maximumSelectedBytes = 100 * 1024 * 1024;
const readBufferBytes = 64 * 1024;
const mediaTypes: Readonly<Record<SupportedExtension, SupportedMediaType>> = {
	".md": "text/markdown",
	".markdown": "text/markdown",
	".txt": "text/plain",
};

class ImportRequestError extends Error {
	public constructor(
		public readonly code: string,
		message: string,
		public readonly selectionMismatch = false,
	) {
		super(message);
		this.name = "ImportRequestError";
	}
}

function fail(code: string, message: string, selectionMismatch = false): never {
	throw new ImportRequestError(code, message, selectionMismatch);
}

export function isImportSelectionMismatch(error: unknown): boolean {
	return isImportRequestError(error) && error.selectionMismatch;
}

function failPathLimit(): never {
	fail(
		"ARCHIVIST_IMPORT_PATH_LIMIT",
		"An import cannot select more than 250 files.",
	);
}

function failInvalidSource(selectionMismatch = true): never {
	fail(
		"ARCHIVIST_IMPORT_SOURCE_INVALID",
		"An import source must be a supported regular file or directory.",
		selectionMismatch,
	);
}

function isImportRequestError(error: unknown): error is ImportRequestError {
	return error instanceof ImportRequestError;
}

function mediaTypeFor(path: string): SupportedMediaType | undefined {
	const extension = extname(path).toLowerCase();
	return mediaTypes[extension as SupportedExtension];
}

function compareCodeUnits(left: string, right: string): number {
	if (left < right) return -1;
	if (left > right) return 1;
	return 0;
}

function compareSelectedPaths(left: string, right: string): number {
	const byName = compareCodeUnits(
		normalizeReplacementName(left),
		normalizeReplacementName(right),
	);
	return byName === 0 ? compareCodeUnits(left, right) : byName;
}

function assertSameIdentity(expected: BigIntStats, actual: BigIntStats): void {
	if (
		!actual.isFile() ||
		expected.dev !== actual.dev ||
		expected.ino !== actual.ino
	) {
		failInvalidSource();
	}
}

async function addDirectoryFiles(
	directory: string,
	selectedPaths: Set<string>,
): Promise<void> {
	const entries = await readdir(directory, { withFileTypes: true });
	entries.sort((left, right) => compareCodeUnits(left.name, right.name));

	for (const entry of entries) {
		if (entry.isSymbolicLink()) continue;
		const path = join(directory, entry.name);
		const details = await lstat(path);
		if (details.isSymbolicLink()) continue;
		if (details.isDirectory()) {
			await addDirectoryFiles(path, selectedPaths);
			continue;
		}
		if (!details.isFile() || mediaTypeFor(path) === undefined) continue;

		selectedPaths.add(resolve(path));
		if (selectedPaths.size > maximumSelectedFiles) failPathLimit();
	}
}

async function expandSelectedPaths(
	paths: readonly string[],
): Promise<readonly string[]> {
	const selectedPaths = new Set<string>();

	try {
		for (const suppliedPath of paths) {
			const path = resolve(suppliedPath);
			const details = await lstat(path);
			if (details.isSymbolicLink()) failInvalidSource();
			if (details.isDirectory()) {
				await addDirectoryFiles(path, selectedPaths);
				continue;
			}
			if (!details.isFile() || mediaTypeFor(path) === undefined) {
				failInvalidSource();
			}

			selectedPaths.add(path);
			if (selectedPaths.size > maximumSelectedFiles) failPathLimit();
		}
	} catch (error) {
		if (isImportRequestError(error)) throw error;
		failInvalidSource();
	}

	return [...selectedPaths].sort(compareSelectedPaths);
}

async function close(handle: FileHandle | undefined): Promise<void> {
	await handle?.close();
}

async function hashFile(
	path: string,
	selectedByteLength: number,
): Promise<HashedFile> {
	let handle: FileHandle | undefined;
	try {
		const pathDetails = await lstat(path, { bigint: true });
		if (
			pathDetails.isSymbolicLink() ||
			!pathDetails.isFile() ||
			mediaTypeFor(path) === undefined
		) {
			failInvalidSource();
		}

		handle = await open(
			path,
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
		const openedDetails = await handle.stat({ bigint: true });
		assertSameIdentity(pathDetails, openedDetails);

		const hash = createHash("sha256");
		const buffer = Buffer.allocUnsafe(readBufferBytes);
		let byteLength = 0;
		while (true) {
			const { bytesRead } = await handle.read(
				buffer,
				0,
				buffer.byteLength,
				null,
			);
			if (bytesRead === 0) break;
			byteLength += bytesRead;
			if (selectedByteLength + byteLength > maximumSelectedBytes) {
				fail("ARCHIVIST_IMPORT_SIZE_LIMIT", "An import cannot exceed 100 MiB.", true);
			}
			hash.update(buffer.subarray(0, bytesRead));
		}

		const finalOpenedDetails = await handle.stat({ bigint: true });
		assertSameIdentity(pathDetails, finalOpenedDetails);
		if (finalOpenedDetails.size !== BigInt(byteLength)) failInvalidSource();
		const finalPathDetails = await lstat(path, { bigint: true });
		if (finalPathDetails.isSymbolicLink()) failInvalidSource();
		assertSameIdentity(pathDetails, finalPathDetails);

		return { byteLength, contentHash: hash.digest("hex"), sourceIdentity: { dev: openedDetails.dev, ino: openedDetails.ino } };
	} catch (error) {
		if (isImportRequestError(error)) throw error;
		// Missing or replaced paths invalidate a preview; unrelated I/O errors do not become stale.
		const code = (error as NodeJS.ErrnoException | null)?.code;
		failInvalidSource(code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP" || code === "EISDIR");
	} finally {
		await close(handle);
	}
}

export function normalizeReplacementName(path: string): string {
	return basename(path).normalize("NFC").toLowerCase();
}

export function hasValidImportRequestShape(request: unknown): request is ImportRequest {
	// Keep Unicode validation local; Codex rejects the surrogate pattern in the tool schema.
	return Value.Check(ImportRequestSchema, request) && request.batchLabel?.isWellFormed() !== false;
}

export function validateImportRequest(request: unknown): asserts request is ImportRequest {
	if (!hasValidImportRequestShape(request)) {
		if (
			typeof request === "object" &&
			request !== null &&
			"paths" in request &&
			Array.isArray(request.paths) &&
			request.paths.length > maximumSelectedFiles
		) {
			failPathLimit();
		}
		fail(
			"ARCHIVIST_IMPORT_REQUEST_INVALID",
			"The import request does not match the required shape.",
		);
	}

	if (request.replacement !== undefined && request.paths.length !== 1) {
		fail("ARCHIVIST_IMPORT_REQUEST_INVALID", "A replacement requires exactly one explicit file path.");
	}
	if (!request.paths.every((path) => isAbsolute(path))) {
		fail(
			"ARCHIVIST_IMPORT_PATH_INVALID",
			"Every import path must be absolute.",
		);
	}
}

export async function selectImportFiles(request: unknown): Promise<readonly SelectedImportFile[]> {
	validateImportRequest(request);
	return selectValidatedImportFiles(Value.Clone(request));
}

export async function selectValidatedImportFiles(validatedRequest: ImportRequest): Promise<readonly SelectedImportFile[]> {
	// hashFile validates the explicit regular file without expanding a directory.
	const selectedPaths = validatedRequest.replacement === undefined
		? await expandSelectedPaths(validatedRequest.paths)
		: validatedRequest.paths.map((path) => resolve(path));
	if (
		selectedPaths.length > batchConfirmationThreshold &&
		validatedRequest.confirmBatch !== true
	) {
		fail(
			"ARCHIVIST_BATCH_CONFIRMATION_REQUIRED",
			"Batch confirmation is required for more than 10 files.",
		);
	}

	const selectedFiles: SelectedImportFile[] = [];
	let selectedByteLength = 0;
	for (const originalPath of selectedPaths) {
		const mediaType = mediaTypeFor(originalPath);
		if (mediaType === undefined) failInvalidSource();
		const hashed = await hashFile(originalPath, selectedByteLength);
		selectedByteLength += hashed.byteLength;
		selectedFiles.push({
			originalPath,
			displayName: basename(originalPath),
			normalizedName: normalizeReplacementName(originalPath),
			mediaType,
			byteLength: hashed.byteLength,
			contentHash: hashed.contentHash,
			sourceIdentity: hashed.sourceIdentity,
		});
	}
	return selectedFiles;
}

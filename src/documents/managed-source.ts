import { createHash, randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import {
	link,
	lstat,
	mkdir,
	open,
	rmdir,
	unlink,
	type FileHandle,
} from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { MANAGED_SOURCE_DESTINATION_OCCUPIED, type DocumentId, type VersionId } from "../domain/contracts.js";

export interface ManagedCopy {
	readonly documentId: DocumentId;
	readonly versionId: VersionId;
	readonly mediaType: "text/markdown" | "text/plain";
	readonly byteLength: number;
	readonly contentHash: string;
}

export interface SourceFileIdentity {
	readonly dev: bigint;
	readonly ino: bigint;
}

export interface StageManagedSourceInput {
	readonly originalPath: string;
	readonly documentId: DocumentId;
	readonly versionId: VersionId;
	readonly mediaType: ManagedCopy["mediaType"];
	readonly expectedSourceIdentity?: SourceFileIdentity;
}

type SupportedExtension = ".md" | ".markdown" | ".txt";
type ManagedEntryState = "staged" | "final";

interface ManagedEntry {
	readonly path: string;
	readonly extension: SupportedExtension;
	readonly details: BigIntStats;
}

const supportedMediaTypes: Readonly<
	Record<SupportedExtension, ManagedCopy["mediaType"]>
> = {
	".md": "text/markdown",
	".markdown": "text/markdown",
	".txt": "text/plain",
};
const supportedExtensions = Object.keys(
	supportedMediaTypes,
) as SupportedExtension[];
const opaqueIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export function newManagedVersionId(displayName: string): VersionId {
	const name = basename(displayName);
	const stem = name.slice(0, name.length - extname(name).length).normalize("NFC")
		.replace(/[^A-Za-z0-9_-]+/g, "_")
		.replace(/^[_-]+|[_-]+$/g, "")
		.slice(0, 48)
		.replace(/^[_-]+|[_-]+$/g, "");
	return `${stem || "document"}--${randomUUID()}`;
}

class ManagedSourceError extends Error {}

export class ManagedSourceAbsentError extends ManagedSourceError {}

export class ManagedSourceDestinationOccupiedError extends ManagedSourceError {
	readonly code = MANAGED_SOURCE_DESTINATION_OCCUPIED;
}

export function isManagedSourceAbsentError(
	error: unknown,
): error is ManagedSourceAbsentError {
	return error instanceof ManagedSourceAbsentError;
}

export interface ManagedSourceDurabilityOptions {
	readonly syncDirectory?: (path: string) => Promise<void>;
}

function assertOpaqueId(id: string): void {
	if (!opaqueIdPattern.test(id)) {
		throw new ManagedSourceError("Managed source ID is invalid.");
	}
}

function isFileSystemError(error: unknown, code: string): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		error.code === code
	);
}

function failPublicly(error: unknown, message: string): never {
	if (error instanceof ManagedSourceError) throw error;
	throw new ManagedSourceError(message);
}

function assertSameEntry(pathDetails: BigIntStats, openedDetails: BigIntStats): void {
	if (
		pathDetails.dev !== openedDetails.dev ||
		pathDetails.ino !== openedDetails.ino
	) {
		throw new ManagedSourceError("Managed source entry is unsafe.");
	}
}

async function close(handle: FileHandle | undefined): Promise<void> {
	await handle?.close();
}

async function secureDirectory(
	directory: string,
	create: boolean,
): Promise<boolean> {
	if (create) {
		try {
			await mkdir(directory, { mode: 0o700 });
		} catch (error) {
			if (!isFileSystemError(error, "EEXIST")) throw error;
		}
	}

	let pathDetails: BigIntStats;
	try {
		pathDetails = await lstat(directory, { bigint: true });
	} catch (error) {
		if (isFileSystemError(error, "ENOENT")) return false;
		throw error;
	}
	if (
		pathDetails.isSymbolicLink() ||
		!pathDetails.isDirectory() ||
		(process.platform !== "win32" && (pathDetails.mode & 0o777n) !== 0o700n)
	) {
		throw new ManagedSourceError("Managed source entry is unsafe.");
	}

	const handle = await open(
		directory,
		constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
	);
	try {
		const openedDetails = await handle.stat({ bigint: true });
		if (!openedDetails.isDirectory()) {
			throw new ManagedSourceError("Managed source entry is unsafe.");
		}
		assertSameEntry(pathDetails, openedDetails);
		if (process.platform !== "win32") await handle.chmod(0o700);
	} finally {
		await handle.close();
	}
	return true;
}

function managedName(
	versionId: VersionId,
	extension: SupportedExtension,
	state: ManagedEntryState,
): string {
	const suffix = state === "staged" ? ".staged" : "";
	return `${versionId}${extension}${suffix}`;
}

async function findManagedEntry(
	documentDir: string,
	versionId: VersionId,
	state: ManagedEntryState,
): Promise<ManagedEntry | undefined> {
	const entries: ManagedEntry[] = [];
	for (const extension of supportedExtensions) {
		const path = join(documentDir, managedName(versionId, extension, state));
		try {
			const details = await lstat(path, { bigint: true });
			if (
				details.isSymbolicLink() ||
				!details.isFile() ||
				(process.platform !== "win32" && (details.mode & 0o777n) !== 0o600n)
			) {
				throw new ManagedSourceError("Managed source entry is unsafe.");
			}
			entries.push({ path, extension, details });
		} catch (error) {
			if (!isFileSystemError(error, "ENOENT")) throw error;
		}
	}

	if (entries.length > 1) {
		throw new ManagedSourceError("Managed source entry is unsafe.");
	}
	return entries[0];
}

async function findFinalDestination(documentDir: string, versionId: VersionId): Promise<ManagedEntry | undefined> {
	try {
		return await findManagedEntry(documentDir, versionId, "final");
	} catch (error) {
		if (error instanceof ManagedSourceError) throw new ManagedSourceDestinationOccupiedError(error.message);
		throw error;
	}
}

async function openVerifiedRegularFile(
	entry: ManagedEntry,
): Promise<FileHandle> {
	const handle = await open(
		entry.path,
		constants.O_RDONLY | constants.O_NOFOLLOW,
	);
	try {
		const openedDetails = await handle.stat({ bigint: true });
		if (
			!openedDetails.isFile() ||
			(process.platform !== "win32" && (openedDetails.mode & 0o777n) !== 0o600n)
		) {
			throw new ManagedSourceError("Managed source entry is unsafe.");
		}
		assertSameEntry(entry.details, openedDetails);
		return handle;
	} catch (error) {
		await handle.close();
		throw error;
	}
}

async function withVerifiedRegularFile(entry: ManagedEntry, use: (handle: FileHandle) => Promise<void>): Promise<void> {
	const handle = await openVerifiedRegularFile(entry);
	try {
		await use(handle);
	} catch (error) {
		// A close failure must not hide the collision that decides what cleanup can remove.
		await handle.close().catch(() => {});
		throw error;
	}
	await handle.close();
}

function isUnsupportedDirectorySync(error: unknown): boolean {
	return (
		isFileSystemError(error, "EINVAL") ||
		isFileSystemError(error, "ENOTSUP") ||
		isFileSystemError(error, "EOPNOTSUPP")
	);
}

async function syncSecureDirectory(path: string): Promise<void> {
	const pathDetails = await lstat(path, { bigint: true });
	if (
		pathDetails.isSymbolicLink() ||
		!pathDetails.isDirectory() ||
		(process.platform !== "win32" && (pathDetails.mode & 0o777n) !== 0o700n)
	) {
		throw new ManagedSourceError("Managed source entry is unsafe.");
	}
	const handle = await open(
		path,
		constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
	);
	try {
		const openedDetails = await handle.stat({ bigint: true });
		if (
			!openedDetails.isDirectory() ||
			(process.platform !== "win32" && (openedDetails.mode & 0o777n) !== 0o700n)
		) {
			throw new ManagedSourceError("Managed source entry is unsafe.");
		}
		assertSameEntry(pathDetails, openedDetails);
		// Windows supports flushing the regular file, but not this directory handle.
		// Directory-entry persistence after power loss is not guaranteed on Windows.
		if (process.platform !== "win32") {
			try {
				await handle.sync();
			} catch (error) {
				if (!isUnsupportedDirectorySync(error)) throw error;
			}
		}
	} finally {
		await handle.close();
	}
}

export class ManagedSourceStore {
	private readonly syncDirectory: (path: string) => Promise<void>;

	public constructor(
		private readonly sourcesDir: string,
		options: ManagedSourceDurabilityOptions = {},
	) {
		this.syncDirectory = options.syncDirectory ?? syncSecureDirectory;
	}

	public async stageFromOriginal(
		input: StageManagedSourceInput,
	): Promise<ManagedCopy> {
		assertOpaqueId(input.documentId);
		assertOpaqueId(input.versionId);

		try {
			const extension = extname(input.originalPath).toLowerCase() as SupportedExtension;
			if (
				!supportedExtensions.includes(extension) ||
				supportedMediaTypes[extension] !== input.mediaType
			) {
				throw new ManagedSourceError(
					"Original source must be a supported regular file.",
				);
			}

			const originalDetails = await lstat(input.originalPath, { bigint: true });
			if (originalDetails.isSymbolicLink() || !originalDetails.isFile()) {
				throw new ManagedSourceError(
					"Original source must be a supported regular file.",
				);
			}

			if (!(await secureDirectory(this.sourcesDir, false))) {
				throw new ManagedSourceError("Managed source entry is unsafe.");
			}
			const documentDir = join(this.sourcesDir, input.documentId);
			await secureDirectory(documentDir, false);
			if (!(await secureDirectory(documentDir, true))) {
				throw new ManagedSourceError("Managed source entry is unsafe.");
			}
			await this.syncDirectory(this.sourcesDir);

			let originalHandle: FileHandle | undefined;
			let stagedHandle: FileHandle | undefined;
			let stagedFileCreated = false;
			const stagedPath = join(
				documentDir,
				managedName(input.versionId, extension, "staged"),
			);
			try {
				originalHandle = await open(
					input.originalPath,
					constants.O_RDONLY | constants.O_NOFOLLOW,
				);
				const openedDetails = await originalHandle.stat({ bigint: true });
				if (!openedDetails.isFile()) {
					throw new ManagedSourceError(
						"Original source must be a supported regular file.",
					);
				}
				if (
					openedDetails.dev !== originalDetails.dev ||
					openedDetails.ino !== originalDetails.ino ||
					(input.expectedSourceIdentity !== undefined &&
						(openedDetails.dev !== input.expectedSourceIdentity.dev ||
							openedDetails.ino !== input.expectedSourceIdentity.ino))
				) {
					throw new ManagedSourceError(
						"Original source must be a supported regular file.",
					);
				}

				const bytes = await originalHandle.readFile();
				stagedHandle = await open(
					stagedPath,
					constants.O_WRONLY |
						constants.O_CREAT |
						constants.O_EXCL |
						constants.O_NOFOLLOW,
					0o600,
				);
				stagedFileCreated = true;
				await stagedHandle.writeFile(bytes);
				await stagedHandle.chmod(0o600);
				await stagedHandle.sync();
				await this.syncDirectory(documentDir);

				return {
					documentId: input.documentId,
					versionId: input.versionId,
					mediaType: input.mediaType,
					byteLength: bytes.byteLength,
					contentHash: createHash("sha256").update(bytes).digest("hex"),
				};
			} catch (error) {
				if (stagedHandle !== undefined) {
					await stagedHandle.close().catch(() => {});
					stagedHandle = undefined;
				}
				if (stagedFileCreated) {
					await unlink(stagedPath).catch(() => {});
					await this.syncDirectory(documentDir).catch(() => {});
				}
				throw error;
			} finally {
				await close(stagedHandle);
				await close(originalHandle);
			}
		} catch (error) {
			failPublicly(error, "Managed source could not be staged.");
		}
	}

	public async finalize(
		documentId: DocumentId,
		versionId: VersionId,
	): Promise<void> {
		assertOpaqueId(documentId);
		assertOpaqueId(versionId);

		try {
			if (!(await secureDirectory(this.sourcesDir, false))) {
				throw new ManagedSourceError("Managed source entry is unsafe.");
			}
			const documentDir = join(this.sourcesDir, documentId);
			if (!(await secureDirectory(documentDir, false))) {
				throw new ManagedSourceError("Managed source does not exist.");
			}
			const staged = await findManagedEntry(documentDir, versionId, "staged");
			if (staged === undefined) {
				throw new ManagedSourceError("Managed source does not exist.");
			}

			await withVerifiedRegularFile(staged, async (stagedHandle) => {
				let final = await findFinalDestination(documentDir, versionId);
				if (final === undefined) {
					const finalPath = join(
						documentDir,
						managedName(versionId, staged.extension, "final"),
					);
					try {
						await link(staged.path, finalPath);
						await this.syncDirectory(documentDir);
					} catch (error) {
						if (!isFileSystemError(error, "EEXIST")) throw error;
					}
					final = await findFinalDestination(documentDir, versionId);
				}
				if (final === undefined || final.extension !== staged.extension) {
					throw new ManagedSourceDestinationOccupiedError("Managed source already exists.");
				}
				await withVerifiedRegularFile(final, async (finalHandle) => {
					const stagedDetails = await stagedHandle.stat({ bigint: true });
					const finalDetails = await finalHandle.stat({ bigint: true });
					if (
						stagedDetails.dev !== finalDetails.dev ||
						stagedDetails.ino !== finalDetails.ino
					) {
						throw new ManagedSourceDestinationOccupiedError("Managed source already exists.");
					}
				});
				await stagedHandle.chmod(0o600);
				try {
					await unlink(staged.path);
				} catch (error) {
					if (!isFileSystemError(error, "ENOENT")) throw error;
				}
				await this.syncDirectory(documentDir);
			});
		} catch (error) {
			failPublicly(error, "Managed source could not be finalized.");
		}
	}

	public async discardStaged(
		documentId: DocumentId,
		versionId: VersionId,
	): Promise<void> {
		await this.discardEntries(documentId, versionId, ["staged"]);
	}

	public async discard(
		documentId: DocumentId,
		versionId: VersionId,
	): Promise<void> {
		await this.discardEntries(documentId, versionId, ["staged", "final"]);
	}

	private async discardEntries(
		documentId: DocumentId,
		versionId: VersionId,
		states: readonly ManagedEntryState[],
	): Promise<void> {
		assertOpaqueId(documentId);
		assertOpaqueId(versionId);

		try {
			if (!(await secureDirectory(this.sourcesDir, false))) return;
			const documentDir = join(this.sourcesDir, documentId);
			if (!(await secureDirectory(documentDir, false))) return;

			const entries: { path: string; state: ManagedEntryState; details: BigIntStats }[] = [];
			for (const extension of supportedExtensions) {
				for (const state of states) {
					const path = join(documentDir, managedName(versionId, extension, state));
					try {
						const details = await lstat(path, { bigint: true });
						if (details.isDirectory()) throw new ManagedSourceError("Managed source entry is unsafe.");
						entries.push({ path, state, details });
					} catch (error) {
						if (!isFileSystemError(error, "ENOENT")) throw error;
					}
				}
			}
			const staged = entries.find((entry) => entry.state === "staged");
			const final = entries.find((entry) => entry.state === "final");
			// Keep the staged name on collision so durable cleanup retries cannot mistake the final for ours.
			if (staged !== undefined && final !== undefined) {
				if (entries.length !== 2 || !staged.details.isFile() || !final.details.isFile()) {
					throw new ManagedSourceError("Managed source entry is unsafe.");
				}
				assertSameEntry(staged.details, final.details);
			}
			for (const { path, details } of entries) {
				try {
					assertSameEntry(details, await lstat(path, { bigint: true }));
					await unlink(path);
				} catch (error) {
					if (!isFileSystemError(error, "ENOENT")) throw error;
					continue;
				}
				await this.syncDirectory(documentDir);
			}
			if (states.length === 2) {
				try {
					await rmdir(documentDir);
					await this.syncDirectory(this.sourcesDir);
				} catch (error) {
					if (
						!isFileSystemError(error, "ENOENT") &&
						!isFileSystemError(error, "ENOTEMPTY")
					) {
						throw error;
					}
				}
			}
		} catch (error) {
			failPublicly(error, "Managed source could not be discarded.");
		}
	}

	public async read(
		documentId: DocumentId,
		versionId: VersionId,
	): Promise<Uint8Array> {
		return this.readEntry(documentId, versionId, ["staged", "final"]);
	}

	public async readStaged(
		documentId: DocumentId,
		versionId: VersionId,
	): Promise<Uint8Array> {
		return this.readEntry(documentId, versionId, ["staged"]);
	}

	public async readFinal(
		documentId: DocumentId,
		versionId: VersionId,
	): Promise<Uint8Array> {
		return this.readEntry(documentId, versionId, ["final"]);
	}

	private async readEntry(
		documentId: DocumentId,
		versionId: VersionId,
		states: readonly ManagedEntryState[],
	): Promise<Uint8Array> {
		assertOpaqueId(documentId);
		assertOpaqueId(versionId);

		try {
			if (!(await secureDirectory(this.sourcesDir, false))) {
				throw new ManagedSourceError("Managed source does not exist.");
			}
			const documentDir = join(this.sourcesDir, documentId);
			if (!(await secureDirectory(documentDir, false))) {
				throw new ManagedSourceError("Managed source does not exist.");
			}
			let entry: ManagedEntry | undefined;
			for (const state of states) {
				entry = await findManagedEntry(documentDir, versionId, state);
				if (entry !== undefined) break;
			}
			if (entry === undefined) {
				if (states.length === 1 && states[0] === "staged") {
					throw new ManagedSourceAbsentError("Managed source does not exist.");
				}
				throw new ManagedSourceError("Managed source does not exist.");
			}

			const handle = await openVerifiedRegularFile(entry);
			try {
				return await handle.readFile();
			} finally {
				await handle.close();
			}
		} catch (error) {
			failPublicly(error, "Managed source could not be read.");
		}
	}

	public async exists(
		documentId: DocumentId,
		versionId: VersionId,
	): Promise<boolean> {
		assertOpaqueId(documentId);
		assertOpaqueId(versionId);

		try {
			if (!(await secureDirectory(this.sourcesDir, false))) return false;
			const documentDir = join(this.sourcesDir, documentId);
			if (!(await secureDirectory(documentDir, false))) return false;
			return (
				(await findManagedEntry(documentDir, versionId, "final")) !== undefined
			);
		} catch (error) {
			failPublicly(error, "Managed source existence check failed.");
		}
	}
}

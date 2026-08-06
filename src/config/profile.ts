import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
	type FileHandle,
	link,
	lstat,
	open,
	readdir,
	unlink,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { Value } from "typebox/value";
import {
	IndexFingerprintSchema,
	IndexFingerprintV2Schema,
	type IndexFingerprint,
	type IndexFingerprintV2,
	type StableError,
} from "../domain/contracts.js";
import {
	assertSameFingerprint,
	isCanonicalFingerprint,
} from "./fingerprint.js";
import { assertContained, type ArchivistLayout } from "./layout.js";

const MAX_PROFILE_BYTES = 16 * 1024;
const NO_FOLLOW = process.platform === "win32" ? 0 : constants.O_NOFOLLOW;

export type ConfirmedRebuildProfileToken =
	| { readonly state: "missing" }
	| {
			readonly state: "present";
			readonly device: number;
			readonly inode: number;
			readonly size: number;
			readonly modifiedMs: number;
			readonly digest: string;
	  };

function integrityError(): StableError {
	return {
		code: "ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN",
		message: "The corpus profile could not be verified.",
	};
}

function securityError(): StableError {
	return {
		code: "ARCHIVIST_PROFILE_SECURITY_ERROR",
		message: "The corpus profile could not be securely accessed.",
	};
}

function hasCode(error: unknown, code: string): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		error.code === code
	);
}

function isProfileError(error: unknown): error is StableError {
	return (
		hasCode(error, "ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN") ||
		hasCode(error, "ARCHIVIST_PROFILE_SECURITY_ERROR")
	);
}

async function verifyProfileHandle(
	layout: ArchivistLayout,
	path: string,
	handle: FileHandle,
): Promise<void> {
	const [openedDetails, pathDetails] = await Promise.all([
		handle.stat(),
		lstat(path),
	]);
	assertContained(layout, path);
	if (
		!openedDetails.isFile() ||
		!pathDetails.isFile() ||
		pathDetails.isSymbolicLink() ||
		openedDetails.dev !== pathDetails.dev ||
		openedDetails.ino !== pathDetails.ino ||
		(process.platform !== "win32" && (openedDetails.mode & 0o777) !== 0o600)
	) {
		throw securityError();
	}
}

async function readBoundedUtf8(handle: FileHandle): Promise<string> {
	const buffer = Buffer.alloc(MAX_PROFILE_BYTES + 1);
	let offset = 0;
	while (offset < buffer.length) {
		const { bytesRead } = await handle.read(
			buffer,
			offset,
			buffer.length - offset,
			offset,
		);
		if (bytesRead === 0) break;
		offset += bytesRead;
	}
	if (offset > MAX_PROFILE_BYTES) throw integrityError();
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(
			buffer.subarray(0, offset),
		);
	} catch {
		throw integrityError();
	}
}

export async function readCorpusProfile(
	layout: ArchivistLayout,
): Promise<IndexFingerprint> {
	let path: string;
	try {
		path = assertContained(layout, layout.profilePath);
	} catch {
		throw securityError();
	}

	let handle: FileHandle;
	try {
		handle = await open(path, constants.O_RDONLY | NO_FOLLOW);
	} catch (error) {
		if (hasCode(error, "ENOENT")) throw error;
		throw securityError();
	}

	let source: string;
	try {
		try {
			await verifyProfileHandle(layout, path, handle);
			source = await readBoundedUtf8(handle);
			await verifyProfileHandle(layout, path, handle);
		} finally {
			await handle.close();
		}
	} catch (error) {
		if (isProfileError(error)) throw error;
		throw securityError();
	}

	try {
		const value: unknown = JSON.parse(source);
		if (
			!Value.Check(IndexFingerprintSchema, value) ||
			!isCanonicalFingerprint(value)
		) {
			throw integrityError();
		}
		return value;
	} catch (error) {
		if (isProfileError(error)) throw error;
		throw integrityError();
	}
}

async function pathIsAbsent(layout: ArchivistLayout, path: string): Promise<boolean> {
	assertContained(layout, path);
	try {
		await lstat(path);
		return false;
	} catch (error) {
		if (hasCode(error, "ENOENT")) return true;
		throw error;
	}
}

async function corpusIsFresh(layout: ArchivistLayout): Promise<boolean> {
	for (const registryArtifact of [
		layout.registryPath,
		`${layout.registryPath}-wal`,
		`${layout.registryPath}-shm`,
		`${layout.registryPath}-journal`,
	]) {
		if (!(await pathIsAbsent(layout, registryArtifact))) return false;
	}

	assertContained(layout, layout.sourcesDir);
	if ((await readdir(layout.sourcesDir)).length > 0) return false;

	assertContained(layout, layout.lanceDbDir);
	return (await readdir(layout.lanceDbDir)).length === 0;
}

async function writeTemporaryProfile(
	layout: ArchivistLayout,
	fingerprint: IndexFingerprint,
): Promise<string> {
	const temporaryPath = assertContained(
		layout,
		join(dirname(layout.profilePath), `.profile.${process.pid}.${randomUUID()}.tmp`),
	);
	const handle = await open(
		temporaryPath,
		constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW,
		0o600,
	);
	let failed = false;
	let failure: unknown;
	try {
		if (process.platform !== "win32") await handle.chmod(0o600);
		await verifyProfileHandle(layout, temporaryPath, handle);
		await handle.writeFile(`${JSON.stringify(fingerprint, null, 2)}\n`, "utf8");
		await handle.sync();
		await verifyProfileHandle(layout, temporaryPath, handle);
	} catch (error) {
		failed = true;
		failure = error;
	}
	try {
		await handle.close();
	} catch (error) {
		if (!failed) {
			failed = true;
			failure = error;
		}
	}
	if (failed) {
		try {
			await unlink(temporaryPath);
		} catch {
			// Preserve the failure that made the temporary file unsafe to retain.
		}
		throw failure;
	}
	return temporaryPath;
}

async function createProfileWithoutReplacement(
	layout: ArchivistLayout,
	fingerprint: IndexFingerprint,
): Promise<void> {
	let temporaryPath: string | undefined;
	try {
		temporaryPath = await writeTemporaryProfile(layout, fingerprint);
		try {
			await link(temporaryPath, assertContained(layout, layout.profilePath));
		} catch (error) {
			if (!hasCode(error, "EEXIST")) throw error;
		}
	} finally {
		if (temporaryPath !== undefined) {
			try {
				await unlink(temporaryPath);
			} catch (error) {
				if (!hasCode(error, "ENOENT")) throw error;
			}
		}
	}
}

async function rawProfileToken(
	layout: ArchivistLayout,
	profilePath = layout.profilePath,
): Promise<ConfirmedRebuildProfileToken> {
	const path = assertContained(layout, profilePath);
	let handle: FileHandle;
	try {
		handle = await open(path, constants.O_RDONLY | NO_FOLLOW);
	} catch (error) {
		if (hasCode(error, "ENOENT")) return { state: "missing" };
		throw securityError();
	}
	try {
		await verifyProfileHandle(layout, path, handle);
		const before = await handle.stat();
		if (before.size > MAX_PROFILE_BYTES) throw integrityError();
		const hash = createHash("sha256");
		const buffer = Buffer.alloc(MAX_PROFILE_BYTES + 1);
		let position = 0;
		for (;;) {
			const { bytesRead } = await handle.read(
				buffer,
				0,
				MAX_PROFILE_BYTES + 1 - position,
				position,
			);
			if (bytesRead === 0) break;
			if (bytesRead > MAX_PROFILE_BYTES - position) throw integrityError();
			hash.update(buffer.subarray(0, bytesRead));
			position += bytesRead;
		}
		await verifyProfileHandle(layout, path, handle);
		const after = await handle.stat();
		if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
			throw integrityError();
		}
		return {
			state: "present",
			device: after.dev,
			inode: after.ino,
			size: after.size,
			modifiedMs: after.mtimeMs,
			digest: hash.digest("hex"),
		};
	} finally {
		await handle.close();
	}
}

function sameRawProfileToken(
	actual: ConfirmedRebuildProfileToken,
	expected: ConfirmedRebuildProfileToken,
): boolean {
	return actual.state === "missing"
		? expected.state === "missing"
		: expected.state === "present" &&
			actual.device === expected.device &&
			actual.inode === expected.inode &&
			actual.size === expected.size &&
			actual.modifiedMs === expected.modifiedMs &&
			actual.digest === expected.digest;
}

export async function prepareCorpusProfileReplacementForConfirmedRebuild(
	layout: ArchivistLayout,
): Promise<ConfirmedRebuildProfileToken> {
	try {
		return await rawProfileToken(layout);
	} catch (error) {
		if (isProfileError(error)) throw error;
		throw securityError();
	}
}

async function syncParentDirectory(
	layout: ArchivistLayout,
	path: string,
): Promise<void> {
	const parent = assertContained(layout, dirname(path));
	const handle = await open(
		parent,
		constants.O_RDONLY | constants.O_DIRECTORY | NO_FOLLOW,
	);
	try {
		await handle.sync();
	} finally {
		await handle.close();
	}
}

export async function ensureCorpusProfile(
	layout: ArchivistLayout,
	fresh: IndexFingerprint,
): Promise<IndexFingerprint> {
	try {
		return await readCorpusProfile(layout);
	} catch (error) {
		if (!hasCode(error, "ENOENT")) throw error;
	}

	try {
		if (
			!Value.Check(IndexFingerprintSchema, fresh) ||
			!isCanonicalFingerprint(fresh)
		) {
			throw integrityError();
		}
		if (!(await corpusIsFresh(layout))) throw integrityError();
		await createProfileWithoutReplacement(layout, fresh);
		return await readCorpusProfile(layout);
	} catch (error) {
		if (isProfileError(error)) throw error;
		throw securityError();
	}
}

export async function replaceCorpusProfileForConfirmedRebuild(
	layout: ArchivistLayout,
	expected: IndexFingerprint | ConfirmedRebuildProfileToken,
	replacement: IndexFingerprintV2,
): Promise<void> {
	try {
		let token: ConfirmedRebuildProfileToken;
		if ("state" in expected) {
			token = expected;
		} else {
			const current = await readCorpusProfile(layout);
			try {
				assertSameFingerprint(current, expected);
			} catch {
				throw integrityError();
			}
			token = await rawProfileToken(layout);
		}
		if (
			!Value.Check(IndexFingerprintV2Schema, replacement) ||
			!isCanonicalFingerprint(replacement)
		) {
			throw integrityError();
		}

		const destination = assertContained(layout, layout.profilePath);
		const temporaryPath = await writeTemporaryProfile(layout, replacement);
		let backupPath: string | undefined;
		let claimed = false;
		let validatedBackup = false;
		let destinationRemoved = false;
		let published = false;
		let directoryChanged = false;
		let failure: unknown;
		try {
			if (token.state === "present") {
				backupPath = assertContained(
					layout,
					join(dirname(destination), `.profile.${process.pid}.${randomUUID()}.bak`),
				);
				try {
					await link(destination, backupPath);
				} catch (error) {
					if (hasCode(error, "ENOENT")) throw integrityError();
					throw error;
				}
				claimed = true;
				directoryChanged = true;
				const claimedDetails = await lstat(backupPath);
				if (!claimedDetails.isFile() || claimedDetails.isSymbolicLink()) {
					throw securityError();
				}
				if (
					!sameRawProfileToken(await rawProfileToken(layout, backupPath), token) ||
					!sameRawProfileToken(await rawProfileToken(layout), token)
				) {
					throw integrityError();
				}
				validatedBackup = true;
				await unlink(destination);
				destinationRemoved = true;
				directoryChanged = true;
			}
			try {
				await link(temporaryPath, destination);
			} catch (error) {
				if (hasCode(error, "EEXIST")) throw integrityError();
				throw error;
			}
			published = true;
			directoryChanged = true;
		} catch (error) {
			failure = error;
		}

		let removeBackup = claimed && (!validatedBackup || published);
		if (
			failure !== undefined &&
			validatedBackup &&
			!published &&
			backupPath !== undefined
		) {
			try {
				await link(backupPath, destination);
				directoryChanged = true;
				removeBackup = true;
			} catch (error) {
				if (hasCode(error, "EEXIST")) {
					removeBackup = true;
				} else {
					failure = error;
				}
			}
		}
		if (removeBackup && backupPath !== undefined) {
			try {
				await unlink(backupPath);
				directoryChanged = true;
			} catch (error) {
				if (failure === undefined && !hasCode(error, "ENOENT")) failure = error;
			}
		}
		try {
			await unlink(temporaryPath);
			directoryChanged = true;
		} catch (error) {
			if (failure === undefined && !hasCode(error, "ENOENT")) failure = error;
		}
		if (directoryChanged) {
			try {
				await syncParentDirectory(layout, destination);
			} catch (error) {
				if (failure === undefined) failure = error;
			}
		}
		if (failure !== undefined) throw failure;

		const replaced = await readCorpusProfile(layout);
		try {
			assertSameFingerprint(replaced, replacement);
		} catch {
			throw integrityError();
		}
	} catch (error) {
		if (isProfileError(error)) throw error;
		throw securityError();
	}
}

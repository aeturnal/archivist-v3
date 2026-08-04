import { randomUUID } from "node:crypto";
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
	type IndexFingerprint,
	type StableError,
} from "../domain/contracts.js";
import { assertSameFingerprint } from "./fingerprint.js";
import { assertContained, type ArchivistLayout } from "./layout.js";

const MAX_PROFILE_BYTES = 16 * 1024;
const NO_FOLLOW = process.platform === "win32" ? 0 : constants.O_NOFOLLOW;

function fingerprintMismatch(): StableError {
	return {
		code: "ARCHIVIST_FINGERPRINT_MISMATCH",
		message: "The index fingerprint does not match the required values.",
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
		throw fingerprintMismatch();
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
	if (offset > MAX_PROFILE_BYTES) throw fingerprintMismatch();
	return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, offset));
}

async function readProfile(
	layout: ArchivistLayout,
	expected: IndexFingerprint,
): Promise<void> {
	const path = assertContained(layout, layout.profilePath);
	const handle = await open(path, constants.O_RDONLY | NO_FOLLOW);
	try {
		await verifyProfileHandle(layout, path, handle);
		const source = await readBoundedUtf8(handle);
		await verifyProfileHandle(layout, path, handle);
		const value: unknown = JSON.parse(source);
		if (!Value.Check(IndexFingerprintSchema, value)) {
			throw fingerprintMismatch();
		}
		assertSameFingerprint(value, expected);
	} finally {
		await handle.close();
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

async function createProfile(
	layout: ArchivistLayout,
	fingerprint: IndexFingerprint,
): Promise<void> {
	const temporaryPath = assertContained(
		layout,
		join(dirname(layout.profilePath), `.profile.${process.pid}.${randomUUID()}.tmp`),
	);
	let created = false;
	try {
		const handle = await open(
			temporaryPath,
			constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW,
			0o600,
		);
		created = true;
		try {
			if (process.platform !== "win32") await handle.chmod(0o600);
			await verifyProfileHandle(layout, temporaryPath, handle);
			await handle.writeFile(`${JSON.stringify(fingerprint, null, 2)}\n`, "utf8");
			await handle.sync();
			await verifyProfileHandle(layout, temporaryPath, handle);
		} finally {
			await handle.close();
		}

		try {
			await link(temporaryPath, layout.profilePath);
		} catch (error) {
			if (!hasCode(error, "EEXIST")) throw error;
		}
	} finally {
		if (created) {
			try {
				await unlink(temporaryPath);
			} catch (error) {
				if (!hasCode(error, "ENOENT")) throw error;
			}
		}
	}
}

export async function ensureCorpusProfile(
	layout: ArchivistLayout,
	fingerprint: IndexFingerprint,
): Promise<void> {
	try {
		await readProfile(layout, fingerprint);
		return;
	} catch (error) {
		if (!hasCode(error, "ENOENT")) throw fingerprintMismatch();
	}

	try {
		if (!(await corpusIsFresh(layout))) throw fingerprintMismatch();
		await createProfile(layout, fingerprint);
		await readProfile(layout, fingerprint);
	} catch {
		throw fingerprintMismatch();
	}
}

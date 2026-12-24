import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export interface PrivateJsonFile {
	readonly directory: string;
	readonly path: string;
	readonly maxBytes: number;
	readonly invalidCode: string;
}

const NO_FOLLOW = process.platform === "win32" ? 0 : fs.constants.O_NOFOLLOW;
const DIRECTORY = process.platform === "win32" ? 0 : fs.constants.O_DIRECTORY;
const NONBLOCK = process.platform === "win32" ? 0 : fs.constants.O_NONBLOCK;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasCode(error: unknown, code: string): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

function invalid(file: PrivateJsonFile): never {
	throw Object.assign(new Error("Private JSON is invalid."), { code: file.invalidCode });
}

function closeOrInvalidate(descriptor: number, file: PrivateJsonFile): void {
	try {
		fs.closeSync(descriptor);
	} catch {
		invalid(file);
	}
}

function isCurrentUser(stat: fs.Stats): boolean {
	return typeof process.getuid !== "function" || stat.uid === process.getuid();
}

function verifyNamedDirectory(descriptor: number, file: PrivateJsonFile): void {
	const opened = fs.fstatSync(descriptor);
	const named = fs.lstatSync(file.directory);
	if (
		!opened.isDirectory() ||
		!named.isDirectory() ||
		named.isSymbolicLink() ||
		opened.dev !== named.dev ||
		opened.ino !== named.ino ||
		(process.platform !== "win32" &&
			((opened.mode & 0o777) !== 0o700 || !isCurrentUser(opened)))
	) {
		invalid(file);
	}
}

function openVerifiedDirectory(file: PrivateJsonFile): number {
	if (resolve(dirname(file.path)) !== resolve(file.directory)) invalid(file);

	let descriptor: number;
	try {
		descriptor = fs.openSync(
			file.directory,
			fs.constants.O_RDONLY | DIRECTORY | NO_FOLLOW,
		);
	} catch {
		invalid(file);
	}

	try {
		verifyNamedDirectory(descriptor, file);
		return descriptor;
	} catch {
		closeOrInvalidate(descriptor, file);
		invalid(file);
	}
}

export function replacePrivateJsonObject(
	file: PrivateJsonFile,
	value: Record<string, unknown>,
): void {
	const directoryDescriptor = openVerifiedDirectory(file);
	let temporaryPath: string | undefined;
	let temporaryCreated = false;
	let descriptor: number | undefined;

	try {
		const json = JSON.stringify(value);
		if (typeof json !== "string" || Buffer.byteLength(json) > file.maxBytes) {
			invalid(file);
		}

		verifyNamedDirectory(directoryDescriptor, file);
		temporaryPath = join(
			file.directory,
			`.${basename(file.path)}.${randomBytes(16).toString("hex")}.tmp`,
		);
		descriptor = fs.openSync(
			temporaryPath,
			fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NO_FOLLOW,
			0o600,
		);
		temporaryCreated = true;
		const contents = Buffer.from(json);
		let offset = 0;
		while (offset < contents.length) {
			offset += fs.writeSync(descriptor, contents, offset, contents.length - offset);
		}
		fs.fchmodSync(descriptor, 0o600);
		fs.fsyncSync(descriptor);
		fs.closeSync(descriptor);
		descriptor = undefined;

		verifyNamedDirectory(directoryDescriptor, file);
		fs.renameSync(temporaryPath, file.path);
		temporaryPath = undefined;
	} catch {
		if (descriptor !== undefined) {
			try {
				fs.closeSync(descriptor);
			} catch {
				// The stable validation error below intentionally hides cleanup details.
			}
		}
		if (temporaryCreated && temporaryPath !== undefined) {
			try {
				fs.unlinkSync(temporaryPath);
			} catch {
				// The stable validation error below intentionally hides cleanup details.
			}
		}
		invalid(file);
	} finally {
		closeOrInvalidate(directoryDescriptor, file);
	}
}

const LOCK_TIMEOUT_MS = 30_000;
const LOCK_RETRY_MS = 10;
const lockWaitBuffer = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));

function privateLockPath(file: PrivateJsonFile): string {
	return `${file.path}.lock`;
}

function verifyPrivateLock(
	descriptor: number,
	path: string,
	file: PrivateJsonFile,
): void {
	const opened = fs.fstatSync(descriptor);
	const named = fs.lstatSync(path);
	if (
		!opened.isDirectory() ||
		!named.isDirectory() ||
		named.isSymbolicLink() ||
		opened.dev !== named.dev ||
		opened.ino !== named.ino ||
		(process.platform !== "win32" &&
			((opened.mode & 0o777) !== 0o700 || !isCurrentUser(opened)))
	) {
		invalid(file);
	}
}

function createPrivateLock(path: string): void {
	const previousUmask = process.umask(0);
	try {
		fs.mkdirSync(path, 0o700);
	} finally {
		process.umask(previousUmask);
	}
}

function tryAcquirePrivateLock(file: PrivateJsonFile): boolean {
	const directoryDescriptor = openVerifiedDirectory(file);
	const path = privateLockPath(file);
	let acquired = false;
	let lockDescriptor: number | undefined;
	try {
		verifyNamedDirectory(directoryDescriptor, file);
		createPrivateLock(path);
		acquired = true;
		lockDescriptor = fs.openSync(
			path,
			fs.constants.O_RDONLY | DIRECTORY | NO_FOLLOW,
		);
		// Windows inherits directory ACLs and rejects fchmod on directory handles.
		if (process.platform !== "win32") fs.fchmodSync(lockDescriptor, 0o700);
		verifyPrivateLock(lockDescriptor, path, file);
		verifyNamedDirectory(directoryDescriptor, file);
		fs.closeSync(lockDescriptor);
		lockDescriptor = undefined;
		return true;
	} catch (error) {
		if (lockDescriptor !== undefined) {
			try {
				fs.closeSync(lockDescriptor);
			} catch {
				// The stable validation error below intentionally hides cleanup details.
			}
		}
		if (acquired) {
			try {
				fs.rmdirSync(path);
			} catch {
				// The stable validation error below intentionally hides cleanup details.
			}
		}
		if (hasCode(error, "EEXIST")) return false;
		invalid(file);
	} finally {
		closeOrInvalidate(directoryDescriptor, file);
	}
}

function releasePrivateLock(file: PrivateJsonFile): void {
	const directoryDescriptor = openVerifiedDirectory(file);
	try {
		verifyNamedDirectory(directoryDescriptor, file);
		fs.rmdirSync(privateLockPath(file));
	} catch {
		invalid(file);
	} finally {
		closeOrInvalidate(directoryDescriptor, file);
	}
}

function acquirePrivateLockSync(file: PrivateJsonFile): void {
	const deadline = Date.now() + LOCK_TIMEOUT_MS;
	do {
		if (tryAcquirePrivateLock(file)) return;
		if (Date.now() >= deadline) break;
		Atomics.wait(lockWaitBuffer, 0, 0, LOCK_RETRY_MS);
	} while (true);
	invalid(file);
}

async function acquirePrivateLock(file: PrivateJsonFile): Promise<void> {
	const deadline = Date.now() + LOCK_TIMEOUT_MS;
	do {
		if (tryAcquirePrivateLock(file)) return;
		if (Date.now() >= deadline) break;
		await new Promise<void>((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
	} while (true);
	invalid(file);
}

export async function withPrivateLock<T>(
	file: PrivateJsonFile,
	fn: () => Promise<T>,
): Promise<T> {
	await acquirePrivateLock(file);
	try {
		return await fn();
	} finally {
		releasePrivateLock(file);
	}
}

export function withPrivateLockSync<T>(
	file: PrivateJsonFile,
	fn: () => T,
): T {
	acquirePrivateLockSync(file);
	try {
		return fn();
	} finally {
		releasePrivateLock(file);
	}
}

export function readPrivateJsonObject(
	file: PrivateJsonFile,
): Record<string, unknown> | undefined {
	const directoryDescriptor = openVerifiedDirectory(file);
	try {
		let descriptor: number;
		try {
			descriptor = fs.openSync(
				file.path,
				fs.constants.O_RDONLY | NO_FOLLOW | NONBLOCK,
			);
		} catch (error) {
			if (hasCode(error, "ENOENT")) return undefined;
			return invalid(file);
		}

		try {
			verifyNamedDirectory(directoryDescriptor, file);
			const opened = fs.fstatSync(descriptor);
			const named = fs.lstatSync(file.path);
			if (
				!opened.isFile() ||
				!named.isFile() ||
				named.isSymbolicLink() ||
				opened.dev !== named.dev ||
				opened.ino !== named.ino ||
				opened.size > file.maxBytes ||
				(process.platform !== "win32" &&
					((opened.mode & 0o777) !== 0o600 || !isCurrentUser(opened)))
			) {
				invalid(file);
			}

			const buffer = Buffer.allocUnsafe(file.maxBytes + 1);
			let offset = 0;
			while (offset < buffer.length) {
				const bytesRead = fs.readSync(
					descriptor,
					buffer,
					offset,
					buffer.length - offset,
					null,
				);
				if (bytesRead === 0) break;
				offset += bytesRead;
			}
			if (offset > file.maxBytes) invalid(file);

			const parsed: unknown = JSON.parse(
				new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, offset)),
			);
			if (!isRecord(parsed)) invalid(file);
			return parsed;
		} catch {
			invalid(file);
		} finally {
			closeOrInvalidate(descriptor, file);
		}
	} finally {
		closeOrInvalidate(directoryDescriptor, file);
	}
}

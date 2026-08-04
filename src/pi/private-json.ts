import * as fs from "node:fs";
import { dirname, resolve } from "node:path";

export interface PrivateJsonFile {
	readonly directory: string;
	readonly path: string;
	readonly maxBytes: number;
	readonly invalidCode: string;
}

const NO_FOLLOW = process.platform === "win32" ? 0 : fs.constants.O_NOFOLLOW;
const DIRECTORY = process.platform === "win32" ? 0 : fs.constants.O_DIRECTORY;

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

export function readPrivateJsonObject(
	file: PrivateJsonFile,
): Record<string, unknown> | undefined {
	const directoryDescriptor = openVerifiedDirectory(file);
	try {
		let descriptor: number;
		try {
			descriptor = fs.openSync(
				file.path,
				fs.constants.O_RDONLY | NO_FOLLOW,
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

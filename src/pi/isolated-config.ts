import { constants } from "node:fs";
import { type FileHandle, lstat, open } from "node:fs/promises";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { assertContained, type ArchivistLayout } from "../config/layout.js";
import type { StableError } from "../domain/contracts.js";

const MAX_SETTINGS_BYTES = 1024 * 1024;
const NO_FOLLOW = process.platform === "win32" ? 0 : constants.O_NOFOLLOW;
const NON_BLOCK = process.platform === "win32" ? 0 : constants.O_NONBLOCK;

type PiSettings = Exclude<Parameters<typeof SettingsManager.inMemory>[0], undefined>;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasCode(error: unknown, code: string): boolean {
	return isRecord(error) && error.code === code;
}

function invalidSettings(): StableError {
	return {
		code: "ARCHIVIST_PI_SETTINGS_INVALID",
		message: "The isolated Pi settings are invalid.",
	};
}

async function readBounded(handle: FileHandle): Promise<Uint8Array> {
	const buffer = Buffer.allocUnsafe(MAX_SETTINGS_BYTES + 1);
	let offset = 0;
	while (offset < buffer.length) {
		const { bytesRead } = await handle.read(
			buffer,
			offset,
			buffer.length - offset,
			null,
		);
		if (bytesRead === 0) break;
		offset += bytesRead;
	}
	if (offset > MAX_SETTINGS_BYTES) throw invalidSettings();
	return buffer.subarray(0, offset);
}

async function readVerifiedSettings(
	layout: ArchivistLayout,
): Promise<Record<string, unknown> | undefined> {
	const settingsPath = assertContained(layout, layout.piSettings);
	let handle: FileHandle;
	try {
		handle = await open(
			settingsPath,
			constants.O_RDONLY | NO_FOLLOW | NON_BLOCK,
		);
	} catch (error) {
		if (hasCode(error, "ENOENT")) return undefined;
		throw invalidSettings();
	}

	try {
		const [openedDetails, pathDetails] = await Promise.all([
			handle.stat(),
			lstat(settingsPath),
		]);
		assertContained(layout, settingsPath);
		if (
			!openedDetails.isFile() ||
			!pathDetails.isFile() ||
			pathDetails.isSymbolicLink() ||
			openedDetails.dev !== pathDetails.dev ||
			openedDetails.ino !== pathDetails.ino ||
			openedDetails.size > MAX_SETTINGS_BYTES
		) {
			throw invalidSettings();
		}
		if (
			process.platform !== "win32" &&
			((openedDetails.mode & 0o777) !== 0o600 ||
				(typeof process.getuid === "function" &&
					openedDetails.uid !== process.getuid()))
		) {
			throw invalidSettings();
		}

		const source = new TextDecoder("utf-8", { fatal: true }).decode(
			await readBounded(handle),
		);
		const parsed: unknown = JSON.parse(source);
		if (!isRecord(parsed)) throw invalidSettings();
		return parsed;
	} catch {
		throw invalidSettings();
	} finally {
		await handle.close();
	}
}

export async function createIsolatedPiSettingsManager(
	layout: ArchivistLayout,
): Promise<SettingsManager> {
	try {
		const settings = await readVerifiedSettings(layout);
		return SettingsManager.inMemory((settings ?? {}) as PiSettings, {
			projectTrusted: false,
		});
	} catch {
		throw invalidSettings();
	}
}

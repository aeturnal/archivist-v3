import { dirname } from "node:path";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import type { ArchivistLayout } from "../config/layout.js";
import type { StableError } from "../domain/contracts.js";
import {
	readPrivateJsonObject,
	replacePrivateJsonObject,
	withPrivateLockSync,
	type PrivateJsonFile,
} from "./private-json.js";

const MAX_SETTINGS_BYTES = 1024 * 1024;

type SettingsScope = "global" | "project";

interface SettingsStorage {
	withLock(scope: SettingsScope, fn: (current: string | undefined) => string | undefined): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidSettings(): StableError {
	return {
		code: "ARCHIVIST_PI_SETTINGS_INVALID",
		message: "The isolated Pi settings are invalid.",
	};
}

function invalidSettingsError(): Error & StableError {
	return Object.assign(new Error("The isolated Pi settings are invalid."), invalidSettings());
}

function privateSettings(layout: ArchivistLayout): PrivateJsonFile {
	return {
		directory: dirname(layout.piSettings),
		path: layout.piSettings,
		maxBytes: MAX_SETTINGS_BYTES,
		invalidCode: "ARCHIVIST_PI_SETTINGS_INVALID",
	};
}

export interface IsolatedPiSettingsSelection {
	readonly provider: string;
	readonly model: string;
}

/** Reads the saved selection without taking the settings write lock. */
export function readIsolatedPiSettingsSelection(
	layout: ArchivistLayout,
): IsolatedPiSettingsSelection | undefined {
	const settings = readPrivateJsonObject(privateSettings(layout));
	const provider = settings?.defaultProvider;
	const model = settings?.defaultModel;
	if (typeof provider !== "string" || typeof model !== "string") return undefined;
	return { provider, model };
}

class IsolatedSettingsStorage implements SettingsStorage {
	constructor(private readonly settingsFile: PrivateJsonFile) {}

	withLock(
		scope: SettingsScope,
		fn: (current: string | undefined) => string | undefined,
	): void {
		if (scope === "project") {
			fn(undefined);
			return;
		}

		try {
			withPrivateLockSync(this.settingsFile, () => {
				const current = readPrivateJsonObject(this.settingsFile);
				const next = fn(current === undefined ? undefined : JSON.stringify(current));
				if (next === undefined) return;
				const parsed: unknown = JSON.parse(next);
				if (!isRecord(parsed)) throw invalidSettings();
				replacePrivateJsonObject(this.settingsFile, parsed);
			});
		} catch {
			throw invalidSettingsError();
		}
	}
}

export async function createIsolatedPiSettingsManager(
	layout: ArchivistLayout,
): Promise<SettingsManager> {
	const manager = SettingsManager.fromStorage(
		new IsolatedSettingsStorage(privateSettings(layout)),
		{ projectTrusted: false },
	);
	if (manager.drainErrors().length > 0) throw invalidSettings();
	return manager;
}

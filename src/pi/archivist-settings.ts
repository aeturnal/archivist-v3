import { dirname, join } from "node:path";
import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import type { ArchivistLayout } from "../config/layout.js";
import {
	readPrivateJsonObject,
	replacePrivateJsonObject,
	withPrivateLock,
	type PrivateJsonFile,
} from "./private-json.js";

function readPreference(file: PrivateJsonFile): boolean {
	const value = readPrivateJsonObject(file);
	if (value === undefined) return true;
	if (Object.keys(value).length !== 1 || typeof value.deduplicateRetrievedPassages !== "boolean") {
		throw new Error("Invalid Archivist settings.");
	}
	return value.deduplicateRetrievedPassages;
}

export function createArchivistSettings(layout: ArchivistLayout): {
	readonly extension: InlineExtension;
	readonly isDeduplicationEnabled: () => boolean;
} {
	const directory = dirname(layout.piSettings);
	const file: PrivateJsonFile = {
		directory,
		path: join(directory, "archivist-settings.json"),
		maxBytes: 64 * 1024,
		invalidCode: "ARCHIVIST_SETTINGS_INVALID",
	};
	let enabled = true;
	let readFailed = false;
	try {
		enabled = readPreference(file);
	} catch {
		readFailed = true;
	}

	return {
		isDeduplicationEnabled: () => enabled,
		extension: {
			name: "archivist-settings",
			factory(pi) {
				pi.registerCommand("archivist-settings", {
					description: "Configure Archivist preferences",
					async handler(_args, ctx) {
						if (!ctx.hasUI) return;
						if (readFailed) ctx.ui.notify("Could not read Archivist settings; using the default.", "warning");
						const choice = await ctx.ui.select(
							`Deduplicate retrieved passages (current: ${enabled ? "On" : "Off"})`,
							["On", "Off"],
						);
						if (choice !== "On" && choice !== "Off") return;
						const next = choice === "On";
						try {
							await withPrivateLock(file, async () => {
								readPreference(file);
								replacePrivateJsonObject(file, { deduplicateRetrievedPassages: next });
							});
							enabled = next;
							readFailed = false;
						} catch {
							ctx.ui.notify("Could not save Archivist settings.", "error");
						}
					},
				});
			},
		},
	};
}

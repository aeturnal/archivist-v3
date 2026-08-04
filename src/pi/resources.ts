import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
	createExtensionRuntime,
	type ResourceLoader,
} from "@earendil-works/pi-coding-agent";

const POLICY_LOAD_ERROR = "Archivist policy could not be loaded.";
const BUNDLED_POLICY_PATH = fileURLToPath(
	new URL("../../resources/main-agent/AGENTS.md", import.meta.url),
);

export async function createArchivistResourceLoader(
	policyPath: string,
): Promise<ResourceLoader> {
	let policy: string;
	try {
		if (policyPath !== BUNDLED_POLICY_PATH) {
			throw new Error("policy path is not bundled");
		}

		const handle = await open(
			BUNDLED_POLICY_PATH,
			constants.O_RDONLY | constants.O_NOFOLLOW,
		);
		try {
			if (!(await handle.stat()).isFile()) {
				throw new Error("policy is not a regular file");
			}
			policy = await handle.readFile({ encoding: "utf8" });
		} finally {
			await handle.close();
		}
	} catch {
		throw new Error(POLICY_LOAD_ERROR);
	}

	const runtime = createExtensionRuntime();
	return {
		getExtensions: () => ({
			extensions: [],
			errors: [],
			runtime,
		}),
		getSkills: () => ({ skills: [], diagnostics: [] }),
		getPrompts: () => ({ prompts: [], diagnostics: [] }),
		getThemes: () => ({ themes: [], diagnostics: [] }),
		getAgentsFiles: () => ({
			agentsFiles: [{ path: policyPath, content: policy }],
		}),
		getSystemPrompt: () => undefined,
		getSystemPromptSource: () => undefined,
		getAppendSystemPrompt: () => [],
		getAppendSystemPromptSources: () => [],
		extendResources: () => {},
		reload: async () => {},
	};
}

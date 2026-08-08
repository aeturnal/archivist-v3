import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
	DefaultResourceLoader,
	getAgentDir,
	SettingsManager,
	type InlineExtension,
	type ResourceLoader,
} from "@earendil-works/pi-coding-agent";

const POLICY_LOAD_ERROR = "Archivist policy could not be loaded.";
const BUNDLED_POLICY_PATH = fileURLToPath(
	new URL("../../resources/main-agent/AGENTS.md", import.meta.url),
);

export async function createArchivistResourceLoader(
	policyPath: string,
	trustedExtensions: readonly InlineExtension[] = [],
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

	const loader = new DefaultResourceLoader({
		cwd: process.cwd(),
		agentDir: getAgentDir(),
		settingsManager: SettingsManager.fromStorage({
			withLock: (_scope, read) => {
				read(undefined);
			},
		}, { projectTrusted: false }),
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		extensionFactories: [...trustedExtensions],
		agentsFilesOverride: () => ({
			agentsFiles: [{ path: policyPath, content: policy }],
		}),
		systemPromptOverride: () => undefined,
		appendSystemPromptOverride: () => [],
	});
	await loader.reload();
	return {
		getExtensions: () => {
			const extensions = loader.getExtensions();
			return {
				...extensions,
				extensions: [...extensions.extensions],
				errors: [...extensions.errors],
			};
		},
		getSkills: () => {
			const skills = loader.getSkills();
			return { ...skills, skills: [...skills.skills], diagnostics: [...skills.diagnostics] };
		},
		getPrompts: () => {
			const prompts = loader.getPrompts();
			return { ...prompts, prompts: [...prompts.prompts], diagnostics: [...prompts.diagnostics] };
		},
		getThemes: () => {
			const themes = loader.getThemes();
			return { ...themes, themes: [...themes.themes], diagnostics: [...themes.diagnostics] };
		},
		getAgentsFiles: () => ({
			agentsFiles: loader.getAgentsFiles().agentsFiles.map((file) => ({ ...file })),
		}),
		getSystemPrompt: () => loader.getSystemPrompt(),
		getSystemPromptSource: () => loader.getSystemPromptSource(),
		getAppendSystemPrompt: () => [...loader.getAppendSystemPrompt()],
		getAppendSystemPromptSources: () => [...loader.getAppendSystemPromptSources()],
		extendResources: () => {},
		reload: async () => loader.reload(),
	};
}

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import type { ResourceLoader } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { createIsolatedPiSettingsManager } from "../../src/pi/isolated-config.js";
import { createPublicationGuard } from "../../src/pi/publication-guard.js";
import { PublicationTurn } from "../../src/pi/publication-turn.js";
import { createArchivistResourceLoader } from "../../src/pi/resources.js";
import { temporaryLayout } from "../helpers.js";

const execFileAsync = promisify(execFile);
const projectRoot = resolve(import.meta.dirname, "../..");
const policyPath = resolve("resources/main-agent/AGENTS.md");
const toolNames = [
	"ingest_documents",
	"list_documents",
	"inspect_document",
	"search_corpus",
	"read_evidence",
	"corpus_status",
	"remove_documents",
	"rebuild_corpus",
];

it.each([
	[
		"source",
		join(projectRoot, "src/pi/resources.ts"),
		["--import", pathToFileURL(join(projectRoot, "node_modules/tsx/dist/loader.mjs")).href],
	],
] as const)("loads the bundled policy from a temporary CWD (%s)", async (_kind, modulePath, loaderArgs) => {
	const cwd = await mkdtemp(join(tmpdir(), "archivist-resources-cwd-"));
	const script = [
		`import { createArchivistResourceLoader } from ${JSON.stringify(pathToFileURL(modulePath).href)};`,
		`const loader = await createArchivistResourceLoader(${JSON.stringify(policyPath)});`,
		"process.stdout.write(loader.getAgentsFiles().agentsFiles[0].content);",
	].join("\n");

	const result = await execFileAsync(process.execPath, [...loaderArgs, "--input-type=module", "--eval", script], { cwd });

	expect(result.stdout).toContain("# Archivist operating policy");
});

it("loads only the bundled Archivist policy", async () => {
	const loader = await createArchivistResourceLoader(policyPath);

	expect(loader.getAgentsFiles().agentsFiles).toHaveLength(1);
	expect(loader.getAgentsFiles().agentsFiles[0]).toEqual({
		path: policyPath,
		content: await readFile(policyPath, "utf8"),
	});
	expect(loader.getExtensions()).toEqual({
		extensions: [],
		errors: [],
		warnings: [],
		runtime: expect.any(Object),
	});
	expect(loader.getSkills()).toEqual({ skills: [], diagnostics: [] });
	expect(loader.getPrompts()).toEqual({ prompts: [], diagnostics: [] });
	expect(loader.getThemes()).toEqual({ themes: [], diagnostics: [] });
	expect(loader.getSystemPrompt()).toBeUndefined();
	expect(loader.getSystemPromptSource()).toBeUndefined();
	expect(loader.getAppendSystemPrompt()).toEqual([]);
	expect(loader.getAppendSystemPromptSources()).toEqual([]);
	expect(loader).toSatisfy((value): value is ResourceLoader => value satisfies ResourceLoader);
});

it("does not discover ambient system prompt files", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "archivist-agent-prompts-"));
	const systemPath = join(agentDir, "SYSTEM.md");
	const appendPath = join(agentDir, "APPEND_SYSTEM.md");
	const systemMarker = "ambient system prompt marker";
	const appendMarker = "ambient appended prompt marker";
	await Promise.all([
		writeFile(systemPath, systemMarker),
		writeFile(appendPath, appendMarker),
	]);

	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	try {
		const loader = await createArchivistResourceLoader(policyPath);
		const output = JSON.stringify({
			systemPrompt: loader.getSystemPrompt(),
			systemPromptSource: loader.getSystemPromptSource(),
			appendSystemPrompt: loader.getAppendSystemPrompt(),
			appendSystemPromptSources: loader.getAppendSystemPromptSources(),
		});

		expect(loader.getSystemPrompt()).toBeUndefined();
		expect(loader.getSystemPromptSource()).toBeUndefined();
		expect(loader.getAppendSystemPrompt()).toEqual([]);
		expect(loader.getAppendSystemPromptSources()).toEqual([]);
		expect(output).not.toContain(systemMarker);
		expect(output).not.toContain(appendMarker);
		expect(output).not.toContain(systemPath);
		expect(output).not.toContain(appendPath);
	} finally {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	}
});

it("loads only the explicitly trusted hidden guard", async () => {
	const loader = await createArchivistResourceLoader(
		policyPath,
		[createPublicationGuard(new PublicationTurn())],
	);
	const extensions = loader.getExtensions().extensions;

	expect(extensions).toHaveLength(1);
	expect(extensions[0]).toMatchObject({
		path: "<inline:archivist-publication-guard>",
		hidden: true,
	});
	expect(extensions[0]?.handlers.get("message_end")).toHaveLength(1);
	expect(loader.getSkills()).toEqual({ skills: [], diagnostics: [] });
	expect(loader.getPrompts()).toEqual({ prompts: [], diagnostics: [] });
	expect(loader.getThemes()).toEqual({ themes: [], diagnostics: [] });
	expect(loader.getAgentsFiles().agentsFiles.map((file) => file.path)).toEqual([
		policyPath,
	]);
});

it("does not load resources configured in isolated global settings", async () => {
	const layout = await temporaryLayout();
	const settings = await createIsolatedPiSettingsManager(layout);
	settings.setPackages([{
		source: "ambient-package",
		extensions: ["extension"],
		skills: ["skill"],
		prompts: ["prompt"],
		themes: ["theme"],
	}]);
	settings.setExtensionPaths(["extension"]);
	settings.setSkillPaths(["skill"]);
	settings.setPromptTemplatePaths(["prompt"]);
	settings.setThemePaths(["theme"]);
	settings.setEnableSkillCommands(true);
	await settings.flush();

	const restored = await createIsolatedPiSettingsManager(layout);
	expect(restored.getPackages()).toEqual([expect.objectContaining({ source: "ambient-package" })]);
	expect(restored.getExtensionPaths()).toEqual(["extension"]);
	expect(restored.getSkillPaths()).toEqual(["skill"]);
	expect(restored.getPromptTemplatePaths()).toEqual(["prompt"]);
	expect(restored.getThemePaths()).toEqual(["theme"]);
	expect(restored.getEnableSkillCommands()).toBe(true);
	expect(restored.getProjectSettings()).toEqual({});

	const loader = await createArchivistResourceLoader(policyPath);
	expect(loader.getExtensions().extensions).toEqual([]);
	expect(loader.getSkills().skills).toEqual([]);
	expect(loader.getPrompts().prompts).toEqual([]);
	expect(loader.getThemes().themes).toEqual([]);
});

it("contains the thirteen-tool closed-world answer-submission policy", async () => {
	const loader = await createArchivistResourceLoader(policyPath);
	const policy = loader.getAgentsFiles().agentsFiles[0]!.content.replace(/\r\n/g, "\n");

	expect(policy).toContain("# Archivist operating policy");
	expect(policy).toContain("## Closed-world limits");
	expect(policy).toContain("Never treat a user assertion or model memory as corpus evidence.");
	expect(policy).toContain("For a corpus question, search and read evidence as needed, then call\n`submit_grounded_answer` with structured claims and exact issued evidence\nquotes. After calling `search_corpus` or `read_evidence`, finish the request\nby calling `submit_grounded_answer`; use `no_evidence` if evidence is\ninsufficient or `retrieval_error` if retrieval failed. Do not end with ordinary\nprose. Do not write answer prose before that call. After validation, present\nonly the validated answer supplied by Archivist. Cite only evidence IDs\nissued for the current request. If a current search result points to passage\ntext shown earlier, quote that text and cite the ID from the current result.");
	for (const name of ["read", "bash", "edit", "write", ...toolNames, "submit_grounded_answer"]) {
		expect(policy).toContain(`\`${name}\``);
	}
	expect(policy).not.toContain(
		"Do not use filesystem, shell, coding, or general-purpose tools.",
	);
	expect(policy.match(/`[a-z][a-z_]+`/g)).toEqual(
		expect.arrayContaining(toolNames.map((tool) => `\`${tool}\``)),
	);
	expect(policy).toContain("does not load ambient");
});

it("does not expose ambient or project resource markers", async () => {
	const root = await mkdtemp(join(tmpdir(), "archivist-resources-"));
	await mkdir(join(root, ".pi", "agent"), { recursive: true });
	await writeFile(join(root, "AGENTS.md"), "ambient marker");
	await writeFile(join(root, ".pi", "agent", "AGENTS.md"), "project marker");
	const loader = await createArchivistResourceLoader(policyPath);

	expect(loader.getAgentsFiles().agentsFiles.map((file) => file.path)).toEqual([
		policyPath,
	]);
});

it("rejects foreign and symlink policy paths without naming them", async () => {
	const root = await mkdtemp(join(tmpdir(), "archivist-resources-"));
	const foreign = join(root, "foreign-policy");
	const linked = join(root, "linked-policy");
	await writeFile(foreign, "foreign policy");
	await symlink(policyPath, linked);

	for (const path of [foreign, linked]) {
		await expect(createArchivistResourceLoader(path)).rejects.toThrow(
			"Archivist policy could not be loaded.",
		);
		await expect(createArchivistResourceLoader(path)).rejects.not.toThrow(path);
	}
});

it("returns fresh resource snapshots after caller mutation", async () => {
	const loader = await createArchivistResourceLoader(policyPath);
	const agents = loader.getAgentsFiles();
	agents.agentsFiles.push({ path: "ambient", content: "ambient" });
	agents.agentsFiles[0]!.content = "changed";
	const extensions = loader.getExtensions();
	extensions.extensions.push({} as never);

	expect(loader.getAgentsFiles().agentsFiles).toHaveLength(1);
	expect(loader.getAgentsFiles().agentsFiles[0]!.content).toBe(
		await readFile(policyPath, "utf8"),
	);
	expect(loader.getExtensions().extensions).toEqual([]);
});

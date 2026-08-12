import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join, resolve } from "node:path";
import {
	createArchivistContainer,
	type ArchivistContainer,
} from "../src/app/container.js";
import {
	runSciFactE2E,
} from "../src/evaluation/scifact-e2e.js";
import {
	loadSciFactE2EManifest,
	type SciFactE2EManifest,
} from "../src/evaluation/scifact-e2e-manifest.js";
import {
	createSciFactE2ERunner,
	type SciFactE2ERunner,
} from "../src/evaluation/scifact-e2e-session.js";
import {
	loadSciFactReasoningSource,
	type SciFactReasoningSource,
} from "../src/evaluation/scifact-reasoning-source.js";
import {
	assertDedicatedEvaluationHome,
} from "../src/evaluation/scifact-setup.js";
import {
	loadSciFactCorpus,
	loadSciFactSplit,
	type SciFactCorpusSource,
	type SciFactSplitSource,
} from "../src/evaluation/scifact-source.js";
import {
	createArchivistRuntime,
	type ArchivistRuntime,
	type RuntimeSelection,
} from "../src/pi/runtime.js";

type E2ECliContainer = Pick<ArchivistContainer, "layout" | "registry" | "check" | "evidence"> & { dispose(): Promise<void> };
type E2ECliRuntime = Pick<ArchivistRuntime, "session" | "services"> & { dispose(): Promise<void> };

export interface E2ECliDependencies {
	assertSourceCheckout(): Promise<void>;
	readonly loadCorpus: (root: string) => Promise<SciFactCorpusSource>;
	readonly loadSplit: (corpus: SciFactCorpusSource, split: "train") => Promise<SciFactSplitSource>;
	readonly loadReasoning: (corpus: SciFactCorpusSource, split: SciFactSplitSource) => Promise<SciFactReasoningSource>;
	readonly loadManifest: (path: string, split: SciFactSplitSource, reasoning: SciFactReasoningSource) => Promise<SciFactE2EManifest>;
	readonly assertDedicatedEvaluationHome: (home: string, env: NodeJS.ProcessEnv) => string;
	readonly createContainer: (options: { readonly home: string }) => Promise<E2ECliContainer>;
	readonly createRuntime: (container: E2ECliContainer, cwd: string) => Promise<E2ECliRuntime>;
	readonly createRunner: (input: { readonly container: E2ECliContainer; readonly launchCwd: string; readonly selection: RuntimeSelection }) => SciFactE2ERunner;
	readonly runSciFactE2E: typeof runSciFactE2E;
	readonly readBundledPolicySha256: () => Promise<string>;
	readonly readArchivistVersion: () => Promise<string>;
	write(line: string): unknown;
}

interface E2EArguments {
	readonly source: string;
	readonly home: string;
	readonly split: "train";
	readonly output: string;
	readonly confirmProviderCost: boolean;
}

const sourceCheckoutError = "SciFact end-to-end evaluation requires a source checkout.";
const thinkingLevels = new Set<RuntimeSelection["thinking"]>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

function requiredValue(arguments_: readonly string[], index: number, name: string): string {
	const value = arguments_[index + 1];
	if (value === undefined || value.length === 0 || value.startsWith("--")) throw new Error(`Missing required ${name} argument.`);
	return value;
}

export function parseE2EArguments(arguments_: readonly string[]): E2EArguments {
	let source: string | undefined;
	let home: string | undefined;
	let split: "train" | undefined;
	let output: string | undefined;
	let confirmProviderCost = false;
	for (let index = 0; index < arguments_.length; index += 1) {
		switch (arguments_[index]) {
			case "--source": if (source !== undefined) throw new Error("Duplicate argument: --source."); source = requiredValue(arguments_, index++, "--source"); break;
			case "--home": if (home !== undefined) throw new Error("Duplicate argument: --home."); home = requiredValue(arguments_, index++, "--home"); break;
			case "--split": {
				if (split !== undefined) throw new Error("Duplicate argument: --split.");
				if (requiredValue(arguments_, index++, "--split") !== "train") throw new Error("SciFact end-to-end evaluation requires --split train.");
				split = "train";
				break;
			}
			case "--output": if (output !== undefined) throw new Error("Duplicate argument: --output."); output = requiredValue(arguments_, index++, "--output"); break;
			case "--confirm-provider-cost": if (confirmProviderCost) throw new Error("Duplicate argument: --confirm-provider-cost."); confirmProviderCost = true; break;
			default: throw new Error(`Unknown argument: ${arguments_[index]}.`);
		}
	}
	if (source === undefined) throw new Error("Missing required --source argument.");
	if (home === undefined) throw new Error("Missing required --home argument.");
	if (split === undefined) throw new Error("Missing required --split argument.");
	if (output === undefined) throw new Error("Missing required --output argument.");
	return { source, home, split, output, confirmProviderCost };
}

async function assertSourceCheckout(): Promise<void> {
	const root = dirname(dirname(fileURLToPath(import.meta.url)));
	try {
		const paths = [join(root, "src", "evaluation", "scifact-e2e.ts"), join(root, "evaluation", "scifact-e2e-train.json")];
		for (const path of paths) if (!(await lstat(path)).isFile()) throw new Error();
	} catch { throw new Error(sourceCheckoutError); }
}

async function sha256(path: URL): Promise<string> {
	return createHash("sha256").update(await readFile(path)).digest("hex");
}

async function readArchivistVersion(): Promise<string> {
	const value: unknown = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
	if (!value || typeof value !== "object" || !("version" in value) || typeof value.version !== "string") throw new Error("Invalid Archivist package version.");
	return value.version;
}

function selectedModel(runtime: E2ECliRuntime): RuntimeSelection {
	const model = runtime.session.model;
	const thinking = runtime.services.settingsManager.getDefaultThinkingLevel();
	if (model === undefined || !thinkingLevels.has(thinking as RuntimeSelection["thinking"])) throw new Error("SciFact end-to-end evaluation requires a selected model.");
	return { provider: model.provider, modelId: model.id, thinking: thinking as RuntimeSelection["thinking"] };
}

const productionDependencies: E2ECliDependencies = {
	assertSourceCheckout,
	loadCorpus: loadSciFactCorpus,
	loadSplit: loadSciFactSplit,
	loadReasoning: loadSciFactReasoningSource,
	loadManifest: loadSciFactE2EManifest,
	assertDedicatedEvaluationHome,
	createContainer: createArchivistContainer,
	createRuntime: async (container, cwd) => createArchivistRuntime(container as ArchivistContainer, cwd),
	createRunner: ({ container, launchCwd, selection }) => createSciFactE2ERunner({ container: container as ArchivistContainer, launchCwd, selection }),
	runSciFactE2E,
	readBundledPolicySha256: () => sha256(new URL("../resources/main-agent/AGENTS.md", import.meta.url)),
	readArchivistVersion,
	write: (line) => process.stdout.write(`${line}\n`),
};

export async function main(argv: readonly string[] = process.argv.slice(2), dependencies: E2ECliDependencies = productionDependencies): Promise<void> {
	await dependencies.assertSourceCheckout();
	const arguments_ = parseE2EArguments(argv);
	const source = resolve(arguments_.source);
	const home = resolve(arguments_.home);
	const outputDirectory = resolve(arguments_.output);
	const corpus = await dependencies.loadCorpus(source);
	const split = await dependencies.loadSplit(corpus, arguments_.split);
	const reasoning = await dependencies.loadReasoning(corpus, split);
	const manifest = await dependencies.loadManifest(join(dirname(dirname(fileURLToPath(import.meta.url))), "evaluation", "scifact-e2e-train.json"), split, reasoning);
	const dedicatedHome = dependencies.assertDedicatedEvaluationHome(home, process.env);
	const container = await dependencies.createContainer({ home: dedicatedHome });
	try {
		const runtime = await dependencies.createRuntime(container, process.cwd());
		let runner: SciFactE2ERunner;
		try { runner = dependencies.createRunner({ container, launchCwd: process.cwd(), selection: selectedModel(runtime) }); }
		finally { await runtime.dispose(); }
		const result = await dependencies.runSciFactE2E({ corpus, split, reasoning, manifest, home: dedicatedHome, app: container, runner, outputDirectory, confirmProviderCost: arguments_.confirmProviderCost, bundledPolicySha256: await dependencies.readBundledPolicySha256(), archivistVersion: await dependencies.readArchivistVersion() });
		dependencies.write(JSON.stringify(result.kind === "completed" ? { total: result.total, verification: result.verification, natural: result.natural } : { total: result.total, verification: result.verification, natural: result.natural, verificationExpectedLabels: result.verificationExpectedLabels, verificationSelectionGroups: result.verificationSelectionGroups, maximumSearches: result.maximumSearches, completed: result.completed, remaining: result.remaining, model: result.model }));
	} finally { await container.dispose(); }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
	void main().catch((error: unknown) => {
		process.stderr.write(`${error instanceof Error ? error.message : "SciFact end-to-end evaluation failed."}\n`);
		process.exitCode = 1;
	});
}

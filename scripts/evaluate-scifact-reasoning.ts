import { readFile, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import {
	createArchivistContainer,
	type ArchivistContainer,
} from "../src/app/container.js";
import {
	createSciFactJudge,
	type SciFactJudge,
} from "../src/evaluation/scifact-reasoning-model.js";
import {
	runSciFactReasoning,
} from "../src/evaluation/scifact-reasoning.js";
import {
	loadSciFactReasoningSource,
	type SciFactReasoningSource,
} from "../src/evaluation/scifact-reasoning-source.js";
import {
	loadSciFactRetrievalRun,
	type LoadedSciFactRetrievalRun,
} from "../src/evaluation/scifact-retrieval-run.js";
import {
	assertDedicatedEvaluationHome,
} from "../src/evaluation/scifact-setup.js";
import {
	loadSciFactCorpus,
	loadSciFactSplit,
	parseSciFactSplit,
	type SciFactCorpusSource,
	type SciFactSplit,
	type SciFactSplitSource,
} from "../src/evaluation/scifact-source.js";
import {
	createArchivistRuntime,
	type ArchivistRuntime,
} from "../src/pi/runtime.js";

interface ReasoningCliContainer extends Pick<ArchivistContainer, "layout" | "registry" | "denseRetrieval" | "check"> {
	dispose(): Promise<void>;
}

interface ReasoningCliRuntime {
	readonly session: { readonly model: { readonly provider: string; readonly id: string } | undefined };
	readonly services: { readonly agentDir: string };
	dispose(): Promise<void>;
}

export interface ReasoningCliDependencies {
	readonly loadCorpus: (root: string) => Promise<SciFactCorpusSource>;
	readonly loadSplit: (corpus: SciFactCorpusSource, split: SciFactSplit) => Promise<SciFactSplitSource>;
	readonly loadReasoning: (corpus: SciFactCorpusSource, split: SciFactSplitSource) => Promise<SciFactReasoningSource>;
	readonly assertDedicatedEvaluationHome: (home: string, env: NodeJS.ProcessEnv) => string;
	readonly createContainer: (options: { readonly home: string }) => Promise<ReasoningCliContainer>;
	readonly createRuntime: (container: ReasoningCliContainer, cwd: string) => Promise<ReasoningCliRuntime>;
	readonly createJudge: (input: { readonly runtime: ReasoningCliRuntime; readonly cwd: string; readonly agentDir: string }) => SciFactJudge;
	readonly loadRetrieval: (input: {
		readonly directory: string;
		readonly corpus: SciFactCorpusSource;
		readonly split: SciFactSplitSource;
		readonly indexFingerprint: string;
		readonly embedding: { readonly provider: string; readonly model: string };
	}) => Promise<LoadedSciFactRetrievalRun>;
	readonly runSciFactReasoning: typeof runSciFactReasoning;
	readonly readArchivistVersion: () => Promise<string>;
	write(line: string): unknown;
}

interface ReasoningArguments {
	readonly source: string;
	readonly home: string;
	readonly retrieval: string;
	readonly split: SciFactSplit;
	readonly output: string;
	readonly confirmProviderCost: boolean;
}

function requiredValue(arguments_: readonly string[], index: number, name: string): string {
	const value = arguments_[index + 1];
	if (value === undefined || value.length === 0 || value.startsWith("--")) {
		throw new Error(`Missing required ${name} argument.`);
	}
	return value;
}

export function parseReasoningArguments(arguments_: readonly string[]): ReasoningArguments {
	let source: string | undefined;
	let home: string | undefined;
	let retrieval: string | undefined;
	let split: SciFactSplit | undefined;
	let output: string | undefined;
	let confirmProviderCost = false;

	for (let index = 0; index < arguments_.length; index += 1) {
		const argument = arguments_[index];
		switch (argument) {
			case "--source":
				if (source !== undefined) throw new Error("Duplicate argument: --source.");
				source = requiredValue(arguments_, index, "--source");
				index += 1;
				break;
			case "--home":
				if (home !== undefined) throw new Error("Duplicate argument: --home.");
				home = requiredValue(arguments_, index, "--home");
				index += 1;
				break;
			case "--retrieval":
				if (retrieval !== undefined) throw new Error("Duplicate argument: --retrieval.");
				retrieval = requiredValue(arguments_, index, "--retrieval");
				index += 1;
				break;
			case "--split":
				if (split !== undefined) throw new Error("Duplicate argument: --split.");
				split = parseSciFactSplit(requiredValue(arguments_, index, "--split"));
				index += 1;
				break;
			case "--output":
				if (output !== undefined) throw new Error("Duplicate argument: --output.");
				output = requiredValue(arguments_, index, "--output");
				index += 1;
				break;
			case "--confirm-provider-cost":
				if (confirmProviderCost) throw new Error("Duplicate argument: --confirm-provider-cost.");
				confirmProviderCost = true;
				break;
			default:
				throw new Error(`Unknown argument: ${argument}.`);
		}
	}

	if (source === undefined) throw new Error("Missing required --source argument.");
	if (home === undefined) throw new Error("Missing required --home argument.");
	if (retrieval === undefined) throw new Error("Missing required --retrieval argument.");
	if (split === undefined) throw new Error("Missing required --split argument.");
	if (output === undefined) throw new Error("Missing required --output argument.");
	return { source, home, retrieval, split, output, confirmProviderCost };
}

async function canonicalizeOutputDirectory(outputDirectory: string): Promise<string> {
	const missingPathComponents: string[] = [];
	let existingAncestor = outputDirectory;
	while (true) {
		try {
			return join(await realpath(existingAncestor), ...missingPathComponents);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			const parent = dirname(existingAncestor);
			if (parent === existingAncestor) throw error;
			missingPathComponents.unshift(basename(existingAncestor));
			existingAncestor = parent;
		}
	}
}

function assertOutputOutside(canonicalOutputDirectory: string, canonicalBaseDirectory: string, baseName: string): void {
	const outputRelativeToBase = relative(canonicalBaseDirectory, canonicalOutputDirectory);
	if (
		outputRelativeToBase === ""
		|| outputRelativeToBase === ".."
		|| (!outputRelativeToBase.startsWith(`..${sep}`) && !isAbsolute(outputRelativeToBase))
	) {
		throw new Error(`SciFact reasoning output must not be equal to or inside ${baseName}: ${canonicalOutputDirectory}`);
	}
}

async function readArchivistVersion(): Promise<string> {
	const packageFile = await readFile(new URL("../package.json", import.meta.url), "utf8");
	const parsed: unknown = JSON.parse(packageFile);
	if (typeof parsed !== "object" || parsed === null || !("version" in parsed) || typeof parsed.version !== "string") {
		throw new Error("Invalid Archivist package version.");
	}
	return parsed.version;
}

const productionDependencies: ReasoningCliDependencies = {
	loadCorpus: loadSciFactCorpus,
	loadSplit: loadSciFactSplit,
	loadReasoning: loadSciFactReasoningSource,
	assertDedicatedEvaluationHome,
	createContainer: createArchivistContainer,
	createRuntime: async (container, cwd) => createArchivistRuntime(container as ArchivistContainer, cwd),
	createJudge: ({ runtime, cwd, agentDir }) => createSciFactJudge({ runtime: runtime as ArchivistRuntime, cwd, agentDir }),
	loadRetrieval: loadSciFactRetrievalRun,
	runSciFactReasoning,
	readArchivistVersion,
	write(line) {
		process.stdout.write(`${line}\n`);
	},
};

export async function main(
	argv: readonly string[] = process.argv.slice(2),
	dependencies: ReasoningCliDependencies = productionDependencies,
): Promise<void> {
	const arguments_ = parseReasoningArguments(argv);
	const source = resolve(arguments_.source);
	const homeDirectory = resolve(arguments_.home);
	const retrievalDirectory = resolve(arguments_.retrieval);
	const outputDirectory = resolve(arguments_.output);
	const canonicalOutputDirectory = await canonicalizeOutputDirectory(outputDirectory);
	assertOutputOutside(canonicalOutputDirectory, await realpath(source), "--source");
	assertOutputOutside(canonicalOutputDirectory, await realpath(retrievalDirectory), "--retrieval");
	assertOutputOutside(canonicalOutputDirectory, await realpath(homeDirectory), "--home");
	const corpus = await dependencies.loadCorpus(source);
	const split = await dependencies.loadSplit(corpus, arguments_.split);
	const reasoning = await dependencies.loadReasoning(corpus, split);
	const home = dependencies.assertDedicatedEvaluationHome(homeDirectory, process.env);
	const container = await dependencies.createContainer({ home });
	let runtime: ReasoningCliRuntime | undefined;
	try {
		runtime = await dependencies.createRuntime(container, process.cwd());
		if (runtime.session.model === undefined) throw new Error("SciFact judgment requires a selected model.");
		const judge = dependencies.createJudge({ runtime, cwd: process.cwd(), agentDir: runtime.services.agentDir });
		const retrieval = await dependencies.loadRetrieval({
			directory: retrievalDirectory,
			corpus,
			split,
			indexFingerprint: container.denseRetrieval.fingerprint.value,
			embedding: { provider: container.denseRetrieval.provider, model: container.denseRetrieval.model },
		});
		const result = await dependencies.runSciFactReasoning({
			corpus,
			split,
			reasoning,
			retrieval,
			app: container,
			judge,
			outputDirectory,
			confirmProviderCost: arguments_.confirmProviderCost,
			archivistVersion: await dependencies.readArchivistVersion(),
		});
		dependencies.write(JSON.stringify(result.kind === "completed"
			? { total: result.total, evidence: result.evidence, noEvidence: result.noEvidence }
			: {
				total: result.total, evidence: result.evidence, noEvidence: result.noEvidence,
				completed: result.completed, remaining: result.remaining,
				noEvidenceEmbeddingsRequired: result.noEvidenceEmbeddingsRequired, model: result.model,
			}));
	} finally {
		try {
			if (runtime !== undefined) await runtime.dispose();
		} finally {
			await container.dispose();
		}
	}
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
	void main().catch((error: unknown) => {
		const message = error instanceof Error ? error.message : "SciFact reasoning evaluation failed.";
		process.stderr.write(`${message}\n`);
		process.exitCode = 1;
	});
}

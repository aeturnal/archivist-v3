import { lstat, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
	createArchivistContainer,
	type ArchivistContainer,
} from "../src/app/container.js";
import {
	runSciFactRetrieval,
} from "../src/evaluation/scifact-retrieval.js";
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

interface RetrievalCliContainer extends Pick<ArchivistContainer, "registry" | "denseRetrieval"> {
	dispose(): Promise<void>;
}

export interface RetrievalCliDependencies {
	readonly loadCorpus: (root: string) => Promise<SciFactCorpusSource>;
	readonly loadSplit: (
		corpus: SciFactCorpusSource,
		split: SciFactSplit,
	) => Promise<SciFactSplitSource>;
	readonly assertDedicatedEvaluationHome: (home: string, env: NodeJS.ProcessEnv) => string;
	readonly createContainer: (options: { readonly home: string }) => Promise<RetrievalCliContainer>;
	readonly runSciFactRetrieval: typeof runSciFactRetrieval;
	readonly readArchivistVersion: () => Promise<string>;
	write(line: string): unknown;
}

interface RetrievalArguments {
	readonly source: string;
	readonly home: string;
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

export function parseRetrievalArguments(arguments_: readonly string[]): RetrievalArguments {
	let source: string | undefined;
	let home: string | undefined;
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
	if (split === undefined) throw new Error("Missing required --split argument.");
	if (output === undefined) throw new Error("Missing required --output argument.");
	return { source, home, split, output, confirmProviderCost };
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
	return error instanceof Error && "code" in error;
}

async function assertOutputDoesNotExist(outputDirectory: string): Promise<void> {
	try {
		await lstat(outputDirectory);
	} catch (error) {
		if (isNodeError(error) && error.code === "ENOENT") return;
		throw error;
	}
	throw new Error(`SciFact retrieval output already exists: ${outputDirectory}`);
}

async function readArchivistVersion(): Promise<string> {
	const packageFile = await readFile(new URL("../package.json", import.meta.url), "utf8");
	const parsed: unknown = JSON.parse(packageFile);
	if (
		typeof parsed !== "object"
		|| parsed === null
		|| !("version" in parsed)
		|| typeof parsed.version !== "string"
	) {
		throw new Error("Invalid Archivist package version.");
	}
	return parsed.version;
}

const productionDependencies: RetrievalCliDependencies = {
	loadCorpus: loadSciFactCorpus,
	loadSplit: loadSciFactSplit,
	assertDedicatedEvaluationHome,
	createContainer: createArchivistContainer,
	runSciFactRetrieval,
	readArchivistVersion,
	write(line) {
		process.stdout.write(`${line}\n`);
	},
};

export async function main(
	argv: readonly string[] = process.argv.slice(2),
	dependencies: RetrievalCliDependencies = productionDependencies,
): Promise<void> {
	const arguments_ = parseRetrievalArguments(argv);
	const corpus = await dependencies.loadCorpus(arguments_.source);
	const split = await dependencies.loadSplit(corpus, arguments_.split);
	const home = dependencies.assertDedicatedEvaluationHome(arguments_.home, process.env);
	const outputDirectory = resolve(arguments_.output);
	await assertOutputDoesNotExist(outputDirectory);
	const container = await dependencies.createContainer({ home });
	try {
		const result = await dependencies.runSciFactRetrieval({
			corpus,
			split,
			app: container,
			outputDirectory,
			confirmProviderCost: arguments_.confirmProviderCost,
			archivistVersion: await dependencies.readArchivistVersion(),
		});
		dependencies.write(JSON.stringify({ eligible: result.eligible, excluded: result.excluded }));
	} finally {
		await container.dispose();
	}
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
	void main().catch((error: unknown) => {
		const message = error instanceof Error ? error.message : "SciFact retrieval evaluation failed.";
		process.stderr.write(`${message}\n`);
		process.exitCode = 1;
	});
}

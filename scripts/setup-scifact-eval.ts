import { pathToFileURL } from "node:url";
import {
	createArchivistContainer,
	type ArchivistContainer,
} from "../src/app/container.js";
import {
	assertDedicatedEvaluationHome,
	setupSciFactCorpus,
} from "../src/evaluation/scifact-setup.js";
import {
	loadSciFactCorpus,
	type SciFactCorpusSource,
} from "../src/evaluation/scifact-source.js";

interface SetupCliContainer extends Pick<ArchivistContainer, "registry" | "imports"> {
	dispose(): Promise<void>;
}

export interface SetupCliDependencies {
	readonly loadSource: (root: string) => Promise<SciFactCorpusSource>;
	readonly assertDedicatedEvaluationHome: (home: string, env: NodeJS.ProcessEnv) => string;
	readonly createContainer: (options: { readonly home: string }) => Promise<SetupCliContainer>;
	readonly setupSciFactCorpus: typeof setupSciFactCorpus;
	write(line: string): unknown;
}

interface SetupArguments {
	readonly source: string;
	readonly home: string;
	readonly confirmProviderCost: boolean;
}

function requiredValue(arguments_: readonly string[], index: number, name: string): string {
	const value = arguments_[index + 1];
	if (value === undefined || value.length === 0 || value.startsWith("--")) {
		throw new Error(`Missing required ${name} argument.`);
	}
	return value;
}

export function parseSetupArguments(arguments_: readonly string[]): SetupArguments {
	let source: string | undefined;
	let home: string | undefined;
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
	return { source, home, confirmProviderCost };
}

const productionDependencies: SetupCliDependencies = {
	loadSource: loadSciFactCorpus,
	assertDedicatedEvaluationHome,
	createContainer: createArchivistContainer,
	setupSciFactCorpus,
	write(line) {
		process.stdout.write(`${line}\n`);
	},
};

export async function main(
	argv: readonly string[] = process.argv.slice(2),
	dependencies: SetupCliDependencies = productionDependencies,
): Promise<void> {
	const arguments_ = parseSetupArguments(argv);
	const source = await dependencies.loadSource(arguments_.source);
	const home = dependencies.assertDedicatedEvaluationHome(arguments_.home, process.env);
	const container = await dependencies.createContainer({ home });
	try {
		const result = await dependencies.setupSciFactCorpus({
			source,
			app: container,
			home,
			env: process.env,
			confirmProviderCost: arguments_.confirmProviderCost,
		});
		dependencies.write(JSON.stringify(result));
	} finally {
		await container.dispose();
	}
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
	void main().catch((error: unknown) => {
		const message = error instanceof Error ? error.message : "SciFact setup failed.";
		process.stderr.write(`${message}\n`);
		process.exitCode = 1;
	});
}

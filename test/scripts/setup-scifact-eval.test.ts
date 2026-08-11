import { expect, it } from "vitest";
import type { SciFactCorpusSource } from "../../src/evaluation/scifact-source.js";
import {
	main,
	type SetupCliDependencies,
} from "../../scripts/setup-scifact-eval.ts";

const sourceRoot = "/fixtures/scifact";
const evaluationHome = "/tmp/scifact-evaluation";
const source = {
	root: sourceRoot,
	documents: [],
	batches: [],
	manifestSha256: "manifest",
} satisfies SciFactCorpusSource;

function fakeContainer(): Awaited<ReturnType<SetupCliDependencies["createContainer"]>> {
	return {
		registry: {},
		imports: {},
		dispose: async () => undefined,
	} as Awaited<ReturnType<SetupCliDependencies["createContainer"]>>;
}

function dependencies(overrides: {
	readonly setup?: SetupCliDependencies["setupSciFactCorpus"];
	readonly assertHome?: SetupCliDependencies["assertDedicatedEvaluationHome"];
	readonly createContainer?: SetupCliDependencies["createContainer"];
	readonly write?: (line: string) => void;
} = {}) {
	const setupInputs: Parameters<SetupCliDependencies["setupSciFactCorpus"]>[0][] = [];
	const events: string[] = [];
	const assertedEnvironments: NodeJS.ProcessEnv[] = [];
	const output: string[] = [];
	return {
		setupInputs,
		events,
		assertedEnvironments,
		output,
		dependencies: {
			loadSource: async (root: string) => {
				events.push(`load:${root}`);
				return source;
			},
			assertDedicatedEvaluationHome: overrides.assertHome ?? ((home, env) => {
				assertedEnvironments.push(env);
				events.push(`assert:${home}`);
				return "/resolved/evaluation-home";
			}),
			createContainer: overrides.createContainer ?? (async (options) => {
				events.push(`create:${options.home}`);
				return fakeContainer();
			}),
			setupSciFactCorpus: overrides.setup ?? (async (input) => {
				setupInputs.push(input);
				events.push("setup");
				return { missingBefore: 2, activeAfter: 1 };
			}),
			write: overrides.write ?? ((line: string) => output.push(line)),
		},
	};
}

it("requires --source and --home", async () => {
	const deps = dependencies();
	await expect(main([], deps.dependencies)).rejects.toThrow("Missing required --source argument.");
	await expect(main(["--source", sourceRoot], deps.dependencies)).rejects.toThrow(
		"Missing required --home argument.",
	);
});

it("rejects unknown arguments", async () => {
	await expect(main([
		"--source", sourceRoot,
		"--home", evaluationHome,
		"--unknown",
	], dependencies().dependencies)).rejects.toThrow("Unknown argument: --unknown");
});

it("validates the home before creating the container and passes the resolved home through", async () => {
	const deps = dependencies();
	await main([
		"--source", sourceRoot,
		"--home", evaluationHome,
		"--confirm-provider-cost",
	], deps.dependencies);

	expect(deps.events).toEqual([
		`load:${sourceRoot}`,
		`assert:${evaluationHome}`,
		"create:/resolved/evaluation-home",
		"setup",
	]);
	expect(deps.assertedEnvironments[0]).toBe(process.env);
	expect(deps.setupInputs[0]).toMatchObject({
		source,
		home: "/resolved/evaluation-home",
		confirmProviderCost: true,
	});
	expect(deps.setupInputs[0]?.env).toBe(process.env);
	expect(deps.output).toEqual(['{"missingBefore":2,"activeAfter":1}']);
});

it("passes false without provider-cost confirmation and disposes the container", async () => {
	let disposed = 0;
	const deps = dependencies({
		createContainer: async () => ({
			...fakeContainer(),
			dispose: async () => { disposed += 1; },
		}),
	});

	await main(["--source", sourceRoot, "--home", evaluationHome], deps.dependencies);

	expect(deps.setupInputs[0]).toMatchObject({ confirmProviderCost: false });
	expect(disposed).toBe(1);
});

it("disposes the container when setup fails", async () => {
	let disposed = 0;
	const deps = dependencies({
		createContainer: async () => ({
			...fakeContainer(),
			dispose: async () => { disposed += 1; },
		}),
		setup: async () => { throw new Error("setup failed"); },
	});

	await expect(main([
		"--source", sourceRoot,
		"--home", evaluationHome,
	], deps.dependencies)).rejects.toThrow("setup failed");
	expect(disposed).toBe(1);
});

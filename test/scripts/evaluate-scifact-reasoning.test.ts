import { lstat, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { SciFactJudge } from "../../src/evaluation/scifact-reasoning-model.js";
import type { SciFactReasoningSource } from "../../src/evaluation/scifact-reasoning-source.js";
import type { LoadedSciFactRetrievalRun } from "../../src/evaluation/scifact-retrieval-run.js";
import type { SciFactCorpusSource, SciFactSplitSource } from "../../src/evaluation/scifact-source.js";
import {
	main,
	parseReasoningArguments,
	type ReasoningCliDependencies,
} from "../../scripts/evaluate-scifact-reasoning.ts";

let temporaryRoot: string;
let sourceRoot: string;
let evaluationHome: string;
let retrieval: string;
let output: string;
let corpus: SciFactCorpusSource;
let split: SciFactSplitSource;
let reasoning: SciFactReasoningSource;
let retrievalRun: LoadedSciFactRetrievalRun;

beforeEach(async () => {
	temporaryRoot = await mkdtemp(join(tmpdir(), "archivist-scifact-reasoning-cli-"));
	sourceRoot = join(temporaryRoot, "source");
	evaluationHome = join(temporaryRoot, "evaluation-home");
	retrieval = join(temporaryRoot, "retrieval");
	output = join(temporaryRoot, "output");
	corpus = { root: resolve(sourceRoot), documents: [], batches: [], manifestSha256: "manifest" };
	split = { split: "smoke", queries: [], queriesSha256: "queries", qrelsSha256: "qrels" };
	reasoning = { split: "smoke", claims: [], verificationSha256: "verification" };
	await Promise.all([mkdir(sourceRoot), mkdir(evaluationHome), mkdir(retrieval)]);
	retrievalRun = {
		directory: resolve(retrieval), runSha256: "run", metricsSha256: "metrics", rowsByClaimId: new Map(),
		embedding: { provider: "openai", model: "text-embedding-3-small" },
	};
});

afterEach(async () => {
	await rm(temporaryRoot, { recursive: true, force: true });
});

function fakeContainer(): Awaited<ReturnType<ReasoningCliDependencies["createContainer"]>> {
	return {
		layout: {}, registry: {}, denseRetrieval: { fingerprint: { value: "index" }, provider: "openai", model: "text-embedding-3-small" }, check: async () => ({}),
		dispose: async () => undefined,
	} as unknown as Awaited<ReturnType<ReasoningCliDependencies["createContainer"]>>;
}

function fakeRuntime(selected = true): Awaited<ReturnType<ReasoningCliDependencies["createRuntime"]>> {
	return {
		session: { model: selected ? { provider: "openai", id: "gpt-5" } : undefined },
		services: { agentDir: "/isolated/pi" },
		dispose: async () => undefined,
	} as Awaited<ReturnType<ReasoningCliDependencies["createRuntime"]>>;
}

function dependencies(overrides: {
	readonly createContainer?: ReasoningCliDependencies["createContainer"];
	readonly createRuntime?: ReasoningCliDependencies["createRuntime"];
	readonly createJudge?: ReasoningCliDependencies["createJudge"];
	readonly loadRetrieval?: ReasoningCliDependencies["loadRetrieval"];
	readonly run?: ReasoningCliDependencies["runSciFactReasoning"];
} = {}) {
	const events: string[] = [];
	const outputLines: string[] = [];
	let providerCalls = 0;
	const cliDependencies: ReasoningCliDependencies = {
		loadCorpus: async (root) => { events.push(`corpus:${root}`); return corpus; },
		loadSplit: async (loadedCorpus, selectedSplit) => { events.push(`split:${loadedCorpus.root}:${selectedSplit}`); return split; },
		loadReasoning: async (loadedCorpus, loadedSplit) => { events.push(`reasoning:${loadedCorpus.root}:${loadedSplit.split}`); return reasoning; },
		assertDedicatedEvaluationHome: (home, env) => { expect(env).toBe(process.env); events.push(`home:${home}`); return home; },
		createContainer: overrides.createContainer ?? (async ({ home }) => { events.push(`container:${home}`); return fakeContainer(); }),
		createRuntime: overrides.createRuntime ?? (async (_container, cwd) => { events.push(`runtime:${cwd}`); return fakeRuntime(); }),
		createJudge: overrides.createJudge ?? ((input) => { events.push(`judge:${input.runtime.session.model?.id}`); return { identity: { provider: "openai", model: "gpt-5", thinkingLevel: "medium" } } as SciFactJudge; }),
		loadRetrieval: overrides.loadRetrieval ?? (async (input) => { events.push(`retrieval:${input.directory}:${input.embedding.provider}:${input.embedding.model}`); return retrievalRun; }),
		runSciFactReasoning: overrides.run ?? (async (input) => {
			events.push(`run:${input.confirmProviderCost}`);
			if (input.confirmProviderCost) providerCalls += 1;
			return input.confirmProviderCost
				? { kind: "completed" as const, total: 50, evidence: 35, noEvidence: 15 }
				: { kind: "confirmation_required" as const, total: 50, evidence: 35, noEvidence: 15, completed: 2, remaining: 48, noEvidenceEmbeddingsRequired: 13, model: { provider: "openai", model: "gpt-5", thinkingLevel: "medium" } };
		}),
		readArchivistVersion: async () => "0.1.0",
		write: (line) => outputLines.push(line),
	};
	return { events, outputLines, get providerCalls() { return providerCalls; }, dependencies: cliDependencies };
}

function arguments_(extra: readonly string[] = []) {
	return ["--source", sourceRoot, "--home", evaluationHome, "--retrieval", retrieval, "--split", "smoke", "--output", output, ...extra];
}

it("requires each path and split, rejects duplicate flags, and does not default the split", () => {
	for (const flag of ["--source", "--home", "--retrieval", "--split", "--output"]) {
		const argv = arguments_();
		const index = argv.indexOf(flag);
		argv.splice(index, 2);
		expect(() => parseReasoningArguments(argv)).toThrow(`Missing required ${flag} argument.`);
	}
	for (const flag of ["--source", "--home", "--retrieval", "--split", "--output"]) {
		const argv = arguments_();
		argv.push(flag, flag === "--split" ? "smoke" : "duplicate");
		expect(() => parseReasoningArguments(argv)).toThrow(`Duplicate argument: ${flag}.`);
	}
	expect(() => parseReasoningArguments(arguments_(["--confirm-provider-cost", "--confirm-provider-cost"]))).toThrow("Duplicate argument: --confirm-provider-cost.");
	expect(() => parseReasoningArguments(arguments_(["--model", "gpt-5"]))).toThrow("Unknown argument: --model.");
	const unsupported = arguments_();
	unsupported[unsupported.indexOf("smoke")] = "test";
	expect(() => parseReasoningArguments(unsupported)).toThrow("Unsupported SciFact split: test.");
});

it.each([
	["source", () => sourceRoot, false],
	["source nested", () => join(sourceRoot, "output"), true],
	["retrieval", () => retrieval, false],
	["retrieval nested", () => join(retrieval, "output"), true],
	["home", () => evaluationHome, false],
	["home nested", () => join(evaluationHome, "output"), true],
])("rejects output equal to or inside %s before any activity", async (_base, outputPath, outputMustNotExist) => {
	output = outputPath();
	const deps = dependencies();

	await expect(main(arguments_(), deps.dependencies)).rejects.toThrow("SciFact reasoning output must not be equal to or inside");

	expect(deps.events).toEqual([]);
	expect(deps.providerCalls).toBe(0);
	if (outputMustNotExist) await expect(lstat(output)).rejects.toMatchObject({ code: "ENOENT" });
});

it.each([
	["source", () => sourceRoot],
	["retrieval", () => retrieval],
	["home", () => evaluationHome],
])("rejects a not-yet-created output beneath a symlinked existing ancestor into %s before any activity", async (base, target) => {
	const alias = join(temporaryRoot, `${base}-alias`);
	await symlink(target(), alias);
	output = join(alias, "new", "output");
	const deps = dependencies();

	await expect(main(arguments_(), deps.dependencies)).rejects.toThrow("SciFact reasoning output must not be equal to or inside");

	expect(deps.events).toEqual([]);
	expect(deps.providerCalls).toBe(0);
	await expect(lstat(output)).rejects.toMatchObject({ code: "ENOENT" });
});

it("allows an output sibling that shares the source path prefix", async () => {
	output = join(temporaryRoot, "source-output");
	const deps = dependencies();

	await main(arguments_(), deps.dependencies);

	expect(deps.events).toContain(`container:${resolve(evaluationHome)}`);
});

it("previews with resolved paths, configured model, and no provider call", async () => {
	const deps = dependencies();
	const relativePath = (path: string) => relative(process.cwd(), path);

	await main([
		"--source", relativePath(sourceRoot), "--home", relativePath(evaluationHome), "--retrieval", relativePath(retrieval),
		"--split", "smoke", "--output", relativePath(output),
	], deps.dependencies);

	expect(deps.events).toEqual([
		`corpus:${resolve(sourceRoot)}`, `split:${corpus.root}:smoke`, `reasoning:${corpus.root}:smoke`, `home:${resolve(evaluationHome)}`,
		`container:${resolve(evaluationHome)}`, `runtime:${process.cwd()}`, "judge:gpt-5",
		`retrieval:${resolve(retrieval)}:openai:text-embedding-3-small`, "run:false",
	]);
	expect(deps.providerCalls).toBe(0);
	expect(deps.outputLines).toEqual(['{"total":50,"evidence":35,"noEvidence":15,"completed":2,"remaining":48,"noEvidenceEmbeddingsRequired":13,"model":{"provider":"openai","model":"gpt-5","thinkingLevel":"medium"}}']);
});

it("passes only the confirmation gate and prints bounded completion counts", async () => {
	const deps = dependencies();

	await main(arguments_(["--confirm-provider-cost"]), deps.dependencies);

	expect(deps.providerCalls).toBe(1);
	expect(deps.outputLines).toEqual(['{"total":50,"evidence":35,"noEvidence":15}']);
});

it("disposes runtime and container after startup, model, configuration, and evaluation failures", async () => {
	for (const failure of ["runtime", "model", "config", "run"] as const) {
		const disposed: string[] = [];
		const deps = dependencies({
			createContainer: async () => ({ ...fakeContainer(), dispose: async () => { disposed.push("container"); } }),
			createRuntime: async () => {
				if (failure === "runtime") throw new Error("runtime failed");
				return { ...fakeRuntime(failure !== "model"), dispose: async () => { disposed.push("runtime"); } };
			},
			loadRetrieval: async () => {
				if (failure === "config") throw new Error("config failed");
				return retrievalRun;
			},
			run: async () => { throw new Error("run failed"); },
		});

		await expect(main(arguments_(), deps.dependencies)).rejects.toThrow(failure === "model" ? "SciFact judgment requires a selected model." : `${failure} failed`);
		expect(disposed).toEqual(failure === "runtime" ? ["container"] : ["runtime", "container"]);
	}
});

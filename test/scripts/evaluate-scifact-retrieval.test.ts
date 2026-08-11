import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type {
	SciFactCorpusSource,
	SciFactSplitSource,
} from "../../src/evaluation/scifact-source.js";
import {
	main,
	type RetrievalCliDependencies,
} from "../../scripts/evaluate-scifact-retrieval.ts";

let temporaryRoot: string;
let sourceRoot: string;
let evaluationHome: string;
let output: string;

let corpus: SciFactCorpusSource;
let split: SciFactSplitSource;

beforeEach(async () => {
	temporaryRoot = await mkdtemp(join(tmpdir(), "archivist-scifact-retrieval-cli-"));
	sourceRoot = join(temporaryRoot, "source");
	evaluationHome = join(temporaryRoot, "evaluation-home");
	output = join(temporaryRoot, "output");
	corpus = {
		root: resolve(sourceRoot),
		documents: [],
		batches: [],
		manifestSha256: "manifest",
	};
	split = {
		split: "smoke",
		queries: [],
		queriesSha256: "queries",
		qrelsSha256: "qrels",
	};
});

afterEach(async () => {
	await rm(temporaryRoot, { recursive: true, force: true });
});

function fakeContainer(): Awaited<ReturnType<RetrievalCliDependencies["createContainer"]>> {
	return {
		registry: {},
		denseRetrieval: {},
		dispose: async () => undefined,
	} as Awaited<ReturnType<RetrievalCliDependencies["createContainer"]>>;
}

function dependencies(overrides: {
	readonly createContainer?: RetrievalCliDependencies["createContainer"];
	readonly run?: RetrievalCliDependencies["runSciFactRetrieval"];
	readonly write?: (line: string) => void;
} = {}) {
	const events: string[] = [];
	const runInputs: Parameters<RetrievalCliDependencies["runSciFactRetrieval"]>[0][] = [];
	const outputLines: string[] = [];
	const cliDependencies: RetrievalCliDependencies = {
		loadCorpus: async (root: string) => {
			events.push(`corpus:${root}`);
			return corpus;
		},
		loadSplit: async (loadedCorpus, selectedSplit) => {
			events.push(`split:${loadedCorpus.root}:${selectedSplit}`);
			return split;
		},
		assertDedicatedEvaluationHome: (home, env) => {
			expect(env).toBe(process.env);
			events.push(`home:${home}`);
			return resolve(home);
		},
		createContainer: overrides.createContainer ?? (async ({ home }) => {
			events.push(`container:${home}`);
			return fakeContainer();
		}),
		runSciFactRetrieval: overrides.run ?? (async (input) => {
			runInputs.push(input);
			events.push("run");
			return input.confirmProviderCost
				? { kind: "completed" as const, eligible: 3, excluded: 1 }
				: { kind: "confirmation_required" as const, eligible: 3, excluded: 1 };
		}),
		readArchivistVersion: async () => "0.1.0",
		write: overrides.write ?? ((line: string) => outputLines.push(line)),
	};
	return {
		events,
		runInputs,
		outputLines,
		dependencies: cliDependencies,
	};
}

it("requires a SciFact split", async () => {
	const deps = dependencies();

	await expect(main([
		"--source", sourceRoot,
		"--home", evaluationHome,
		"--output", output,
	], deps.dependencies)).rejects.toThrow("Missing required --split argument.");

	expect(deps.events).toEqual([]);
});

it("rejects an unsupported SciFact split", async () => {
	const deps = dependencies();

	await expect(main([
		"--source", sourceRoot,
		"--home", evaluationHome,
		"--split", "test",
		"--output", output,
	], deps.dependencies)).rejects.toThrow("Unsupported SciFact split: test.");

	expect(deps.events).toEqual([]);
});

it("rejects an existing output before container creation", async () => {
	await mkdir(output);
	const deps = dependencies();

	await expect(main([
		"--source", sourceRoot,
		"--home", evaluationHome,
		"--split", "smoke",
		"--output", output,
	], deps.dependencies)).rejects.toThrow(`SciFact retrieval output already exists: ${resolve(output)}`);

	expect(deps.events).toEqual([
		`corpus:${sourceRoot}`,
		`split:${corpus.root}:smoke`,
		`home:${evaluationHome}`,
	]);
	expect(deps.runInputs).toEqual([]);
});

it("prints only counts for an unconfirmed run", async () => {
	const deps = dependencies();

	await main([
		"--source", sourceRoot,
		"--home", evaluationHome,
		"--split", "smoke",
		"--output", output,
	], deps.dependencies);

	expect(deps.runInputs).toHaveLength(1);
	expect(deps.runInputs[0]).toMatchObject({ confirmProviderCost: false });
	expect(deps.outputLines).toEqual(['{"eligible":3,"excluded":1}']);
});

it("passes the split and resolved paths to a confirmed retrieval run", async () => {
	const deps = dependencies();
	const outputWithSegments = join(temporaryRoot, "nested", "..", "output");

	await main([
		"--source", sourceRoot,
		"--home", evaluationHome,
		"--split", "smoke",
		"--output", outputWithSegments,
		"--confirm-provider-cost",
	], deps.dependencies);

	expect(deps.runInputs[0]).toMatchObject({
		corpus,
		split,
		outputDirectory: resolve(outputWithSegments),
		confirmProviderCost: true,
		archivistVersion: "0.1.0",
	});
});

it("disposes the container exactly once when retrieval fails", async () => {
	let disposed = 0;
	const deps = dependencies({
		createContainer: async () => ({
			...fakeContainer(),
			dispose: async () => { disposed += 1; },
		}),
		run: async () => { throw new Error("retrieval failed"); },
	});

	await expect(main([
		"--source", sourceRoot,
		"--home", evaluationHome,
		"--split", "smoke",
		"--output", output,
	], deps.dependencies)).rejects.toThrow("retrieval failed");

	expect(disposed).toBe(1);
});

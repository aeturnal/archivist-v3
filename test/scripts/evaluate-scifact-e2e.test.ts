import { lstat, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { ArchivistContainer } from "../../src/app/container.js";
import type { SciFactE2EManifest } from "../../src/evaluation/scifact-e2e-manifest.js";
import type { SciFactE2ERunner } from "../../src/evaluation/scifact-e2e-session.js";
import type { SciFactReasoningSource } from "../../src/evaluation/scifact-reasoning-source.js";
import type { SciFactCorpusSource, SciFactSplitSource } from "../../src/evaluation/scifact-source.js";
import {
	main,
	parseE2EArguments,
	type E2ECliDependencies,
} from "../../scripts/evaluate-scifact-e2e.ts";

let root: string;
let source: string;
let home: string;
let output: string;
const corpus = { root: "", documents: [], batches: [], manifestSha256: "corpus" } satisfies SciFactCorpusSource;
const split = { split: "train", queries: [], queriesSha256: "queries", qrelsSha256: "qrels" } satisfies SciFactSplitSource;
const reasoning = { split: "train", claims: [], verificationSha256: "reasoning" } satisfies SciFactReasoningSource;
const manifest = { sha256: "manifest", questions: [] } satisfies SciFactE2EManifest;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "archivist-scifact-e2e-cli-"));
	source = join(root, "source");
	home = join(root, "home");
	output = join(root, "output");
	corpus.root = resolve(source);
});

afterEach(async () => { await rm(root, { recursive: true, force: true }); });

function argv(extra: readonly string[] = []): string[] {
	return ["--source", source, "--home", home, "--split", "train", "--output", output, ...extra];
}

function dependencies(overrides: { readonly sourceCheckout?: E2ECliDependencies["assertSourceCheckout"] } = {}) {
	const events: string[] = [];
	const outputLines: string[] = [];
	let providerCalls = 0;
	const dependencies: E2ECliDependencies = {
		assertSourceCheckout: overrides.sourceCheckout ?? (async () => { events.push("checkout"); }),
		loadCorpus: async (path) => { events.push(`corpus:${path}`); return corpus; },
		loadSplit: async (_corpus, selected) => { events.push(`split:${selected}`); return split; },
		loadReasoning: async () => { events.push("reasoning"); return reasoning; },
		loadManifest: async () => { events.push("manifest"); return manifest; },
		assertDedicatedEvaluationHome: (path, env) => { expect(env).toBe(process.env); events.push(`home:${path}`); return resolve(path); },
		createContainer: async ({ home: path }) => {
			events.push(`container:${path}`);
			return { layout: { home: path }, registry: {}, check: async () => ({}), evidence: {}, dispose: async () => { events.push("container.dispose"); } } as unknown as Pick<ArchivistContainer, "layout" | "registry" | "check" | "evidence"> & { dispose(): Promise<void> };
		},
		createRuntime: async () => ({
			session: { model: { provider: "openai", id: "gpt-5" } },
			services: { settingsManager: { getDefaultThinkingLevel: () => "medium" } },
			dispose: async () => { events.push("runtime.dispose"); },
		}),
		createRunner: ({ selection }) => {
			expect(selection).toEqual({ provider: "openai", modelId: "gpt-5", thinking: "medium" });
			events.push("runner");
			return { identity: { provider: "openai", model: "gpt-5", thinkingLevel: "medium" }, run: async () => { providerCalls += 1; throw new Error("provider call"); } } satisfies SciFactE2ERunner;
		},
		runSciFactE2E: async (input) => {
			events.push(`run:${input.confirmProviderCost}`);
			if (input.confirmProviderCost) providerCalls += 1;
			return input.confirmProviderCost
				? { kind: "completed" as const, total: 25, verification: 20, natural: 5 }
				: { kind: "confirmation_required" as const, total: 25, verification: 20, natural: 5, verificationExpectedLabels: { SUPPORT: 7, CONTRADICT: 7, NOT_ENOUGH_EVIDENCE: 6 }, verificationSelectionGroups: { random: 10, difficult: 10 }, maximumSearches: 75, completed: 0, remaining: 25, model: { provider: "openai", model: "gpt-5", thinkingLevel: "medium" } };
		},
		readBundledPolicySha256: async () => "policy",
		readArchivistVersion: async () => "0.1.0",
		write: (line) => outputLines.push(line),
	};
	return { dependencies, events, outputLines, get providerCalls() { return providerCalls; } };
}

it("requires explicit unique paths and train, rejects unknown flags, and keeps confirmation boolean", () => {
	for (const flag of ["--source", "--home", "--split", "--output"]) {
		const values = argv(); const index = values.indexOf(flag); values.splice(index, 2);
		expect(() => parseE2EArguments(values)).toThrow(`Missing required ${flag} argument.`);
	}
	for (const flag of ["--source", "--home", "--split", "--output"]) {
		const values = argv(); values.push(flag, flag === "--split" ? "train" : "duplicate");
		expect(() => parseE2EArguments(values)).toThrow(`Duplicate argument: ${flag}.`);
	}
	expect(() => parseE2EArguments(argv(["--split", "smoke"]))).toThrow("Duplicate argument: --split.");
	expect(() => parseE2EArguments(argv(["--model", "gpt-5"]))).toThrow("Unknown argument: --model.");
	expect(() => parseE2EArguments(argv(["--confirm-provider-cost", "--confirm-provider-cost"]))).toThrow("Duplicate argument: --confirm-provider-cost.");
	expect(parseE2EArguments(argv())).toMatchObject({ split: "train", confirmProviderCost: false });
	expect(parseE2EArguments(argv(["--confirm-provider-cost"]))).toMatchObject({ confirmProviderCost: true });
});

it("previews one bounded JSON object without output, provider, or embedding work", async () => {
	const deps = dependencies();
	await main(argv(), deps.dependencies);
	expect(deps.events).toEqual([
		"checkout", `corpus:${resolve(source)}`, "split:train", "reasoning", "manifest", `home:${resolve(home)}`,
		`container:${resolve(home)}`, "runner", "runtime.dispose", "run:false", "container.dispose",
	]);
	expect(deps.providerCalls).toBe(0);
	expect(deps.outputLines).toEqual(['{"total":25,"verification":20,"natural":5,"verificationExpectedLabels":{"SUPPORT":7,"CONTRADICT":7,"NOT_ENOUGH_EVIDENCE":6},"verificationSelectionGroups":{"random":10,"difficult":10},"maximumSearches":75,"completed":0,"remaining":25,"model":{"provider":"openai","model":"gpt-5","thinkingLevel":"medium"}}']);
	await expect(lstat(output)).rejects.toMatchObject({ code: "ENOENT" });
});

it("passes only explicit cost confirmation and prints bounded completion counts", async () => {
	const deps = dependencies();
	await main(argv(["--confirm-provider-cost"]), deps.dependencies);
	expect(deps.providerCalls).toBe(1);
	expect(deps.outputLines).toEqual(['{"total":25,"verification":20,"natural":5}']);
});

it("rejects packed installations with a stable source-checkout error before all work", async () => {
	const deps = dependencies({ sourceCheckout: async () => { throw new Error("SciFact end-to-end evaluation requires a source checkout."); } });
	await expect(main(argv(), deps.dependencies)).rejects.toThrow("SciFact end-to-end evaluation requires a source checkout.");
	expect(deps.events).toEqual([]);
});

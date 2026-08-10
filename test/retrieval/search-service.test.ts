import { expect, it, vi } from "vitest";
import {
	QUERY_LIMITS,
	type EmbeddingProvider,
	type IndexedChunk,
	type VectorHit,
} from "../../src/domain/contracts.js";
import {
	SearchService,
	type SearchServiceDependencies,
} from "../../src/retrieval/search-service.js";
import {
	importGuide,
	makeOfflineSearchService,
	writeFixture,
} from "../helpers.js";

type SearchApp = Awaited<ReturnType<typeof makeOfflineSearchService>>;
type FailureBoundary = "embed" | "verify" | "search" | "registry" | "trace";
type MutableSearchServiceDependencies = {
	-readonly [Dependency in keyof SearchServiceDependencies]?: SearchServiceDependencies[Dependency];
};

function retrievalFailure() {
	return {
		code: "ARCHIVIST_RETRIEVAL_FAILED",
		message: "The corpus retrieval could not be completed.",
	};
}

function serviceWith(
	app: SearchApp,
	overrides: MutableSearchServiceDependencies = {},
): SearchService {
	return new SearchService({
		registry: app.registry,
		embeddings: app.embeddings,
		index: app.index,
		health: app.health,
		evidence: app.evidence,
		traces: app.traces,
		fingerprint: app.layout.fingerprint,
		...overrides,
	});
}

function failAt<Target extends object>(
	target: Target,
	operation: PropertyKey,
): Target {
	return new Proxy(target, {
		get(source, property, receiver) {
			const value = Reflect.get(source, property, receiver);
			if (property !== operation || typeof value !== "function") return value;
			return () => Promise.reject(new Error("private injected failure"));
		},
	});
}

function unsafe<T>(value: unknown): T {
	return value as T;
}

function issueCounter(evidence: SearchApp["evidence"]): {
	readonly evidence: SearchServiceDependencies["evidence"];
	readonly count: () => number;
} {
	let issued = 0;
	return {
		evidence: {
			begin: evidence.begin.bind(evidence),
			issue(queryRunId, hit, displayName, mnemonic) {
				issued += 1;
				return evidence.issue(queryRunId, hit, displayName, mnemonic);
			},
		},
		count: () => issued,
	};
}

async function importNamedGuide(
	app: SearchApp,
	name: string,
	text: string,
): Promise<void> {
	const path = await writeFixture(app.layout.home, name, text);
	await app.imports.import({ paths: [path], confirmReplacement: false });
}

async function indexInactiveHit(app: SearchApp): Promise<void> {
	const [vector] = await app.embeddings.embed(["inactive source sentence"]);
	if (vector === undefined) throw new Error("The fake provider returned no vector.");
	const chunk: IndexedChunk = {
		rowId: "row_inactive",
		documentId: "doc_inactive",
		versionId: "ver_inactive",
		chunkId: "chunk_inactive",
		text: "inactive source sentence",
		vector,
		headingPath: ["Inactive"],
		characterStart: 0,
		characterEnd: 24,
		lineStart: 1,
		lineEnd: 1,
		contentHash: "inactive-hash",
		chunkingVersion: app.layout.fingerprint.chunkingVersion,
		indexFingerprint: app.layout.fingerprint.value,
	};
	await app.index.index([chunk]);
}

function successful(response: Awaited<ReturnType<SearchService["search"]>>) {
	if (response.kind !== "success") throw new Error("Expected successful retrieval.");
	return response;
}

function copiedHit(base: VectorHit, index: number, versionId = base.versionId): VectorHit {
	return {
		...base,
		rowId: `row_runtime_${index}`,
		versionId,
		chunkId: `chunk_runtime_${index}`,
		text: `complete evidence ${index}`,
	};
}

async function indexedHit(app: SearchApp): Promise<VectorHit> {
	await importGuide(app, "# Guide\nSource sentence.");
	const [vector] = await app.embeddings.embed(["source sentence"]);
	if (vector === undefined) throw new Error("Expected a query vector.");
	const [hit] = await app.index.search(vector, QUERY_LIMITS.candidates);
	if (hit === undefined) throw new Error("Expected an indexed hit.");
	return hit;
}

function indexReturning(
	app: SearchApp,
	value: unknown,
): SearchServiceDependencies["index"] {
	return {
		verify: app.index.verify.bind(app.index),
		search: async () => unsafe<readonly VectorHit[]>(value),
	};
}

it("carries the active mnemonic into public and private search evidence", async () => {
	const app = await makeOfflineSearchService();
	await importGuide(app, "# Guide\nExact source sentence.");
	const [active] = await app.registry.listActive();
	if (active === undefined) throw new Error("Expected an active document.");

	const found = successful(await app.search.search("source sentence"));
	const result = found.results[0];
	if (result === undefined) throw new Error("Expected a search result.");

	expect(result).toMatchObject({ mnemonic: active.mnemonic });
	expect(app.evidence.getIssued(found.queryRunId, result.evidenceId)).toMatchObject({
		mnemonic: active.mnemonic,
	});
});

it("issues only active-ready evidence and distinguishes an empty search from failure", async () => {
	const populated = await makeOfflineSearchService();
	await importGuide(populated, "# Guide\nExact source sentence.");
	const found = await populated.search.search("source sentence");
	expect(found.results[0]?.evidenceId).toMatch(/^ev_/);

	const emptyCorpus = await makeOfflineSearchService();
	const empty = await emptyCorpus.search.search("unrelated words");
	expect(empty).toMatchObject({ kind: "success", results: [] });
});

it("filters inactive indexed hits before issuing evidence and preserves raw active order", async () => {
	const app = await makeOfflineSearchService();
	await importNamedGuide(
		app,
		"alpha.md",
		`# Alpha\n${"Active alpha sentence. ".repeat(30)}`,
	);
	await importNamedGuide(app, "beta.md", "# Beta\nActive beta sentence.");
	await indexInactiveHit(app);
	const question = "active source sentence";
	const [vector] = await app.embeddings.embed([question]);
	if (vector === undefined) throw new Error("The fake provider returned no query vector.");
	const [rawHits, activeSummaries] = await Promise.all([
		app.index.search(vector, QUERY_LIMITS.candidates),
		app.registry.listActive(),
	]);
	const active = new Set(activeSummaries.map((summary) => summary.activeVersionId));
	const expectedTexts = rawHits
		.filter((hit) => active.has(hit.versionId))
		.map((hit) => hit.text);

	const found = successful(await app.search.search(question));
	expect(rawHits.some((hit) => hit.versionId === "ver_inactive")).toBe(true);
	expect(found.results.map((result) => result.text)).toEqual(expectedTexts);
	expect(found.results.some((result) => result.text.length > 500)).toBe(true);
	expect(found.results.map((result) => result.displayName)).toEqual([
		"alpha.md",
		"beta.md",
	]);
	expect(found.results).toHaveLength(2);
	expect(JSON.stringify(found)).not.toContain("ver_inactive");
});

it("accepts current Docling hits without changing the public result", async () => {
	const app = await makeOfflineSearchService();
	const hit = await indexedHit(app);

	const response = successful(
		await serviceWith(app, {
			index: indexReturning(app, [{ ...hit, chunkingVersion: "docling-hybrid-v1" }]),
		}).search("source sentence"),
	);

	expect(response.results).toEqual([
		expect.objectContaining({
			text: hit.text,
			displayName: "guide.md",
		}),
	]);
});

it("rejects retired markdown-atomic hits before issuing evidence", async () => {
	const app = await makeOfflineSearchService();
	const hit = await indexedHit(app);
	const issues = issueCounter(app.evidence);
	const retiredChunkingVersion = ["markdown", "atomic", "v2"].join("-");

	const response = await serviceWith(app, {
		index: indexReturning(app, [{
			...hit,
			chunkingVersion: unsafe<VectorHit["chunkingVersion"]>(retiredChunkingVersion),
		}]),
		evidence: issues.evidence,
	}).search("source sentence");

	expect(response).toMatchObject({
		kind: "retrieval_error",
		results: [],
		error: retrievalFailure(),
	});
	expect(issues.count()).toBe(0);
});

it("returns complete exact text with safe public evidence metadata", async () => {
	const app = await makeOfflineSearchService();
	await importGuide(app, "# Private heading\nSecret source sentence.");
	const found = successful(await app.search.search("source sentence"));
	const result = found.results[0];
	if (result === undefined) throw new Error("Expected a search result.");

	expect(Object.keys(found).sort()).toEqual(["kind", "queryRunId", "results"]);
	expect(Object.keys(result).sort()).toEqual([
		"displayName",
		"evidenceId",
		"heading",
		"mnemonic",
		"text",
	]);
	for (const internalField of [
		"score",
		"path",
		"hash",
		"rowId",
		"versionId",
		"documentId",
		"chunkId",
		"vector",
	]) {
		expect(result).not.toHaveProperty(internalField);
	}
});

it.each(["embed", "verify", "search", "registry", "trace"] as const)(
	"returns a redacted retrieval error and no evidence when %s fails",
	async (boundary: FailureBoundary) => {
		const app = await makeOfflineSearchService();
		await importGuide(app, "# Guide\nSource sentence.");
		const issues = issueCounter(app.evidence);
		const dependencies: MutableSearchServiceDependencies = {
			evidence: issues.evidence,
		};
		switch (boundary) {
			case "embed":
				dependencies.embeddings = failAt(app.embeddings, "embed");
				break;
			case "verify":
				dependencies.index = failAt(app.index, "verify");
				break;
			case "search":
				dependencies.index = failAt(app.index, "search");
				break;
			case "registry":
				dependencies.registry = failAt(app.registry, "getActiveByVersionIds");
				break;
			case "trace": {
				let failed = false;
				dependencies.traces = {
					start: app.traces.start.bind(app.traces),
					append: (
						queryRunId: Parameters<
							SearchServiceDependencies["traces"]["append"]
					>[0],
						input: Parameters<SearchServiceDependencies["traces"]["append"]>[1],
					): void => {
						if (!failed) {
							failed = true;
							throw new Error("private injected trace failure");
						}
						app.traces.append(queryRunId, input);
					},
				};
				break;
			}
		}

		const response = await serviceWith(app, dependencies).search("question-secret");
		expect(response).toMatchObject({
			kind: "retrieval_error",
			results: [],
			error: retrievalFailure(),
		});
		expect(issues.count()).toBe(0);
		expect(JSON.stringify(response)).not.toContain("private injected failure");
		expect(JSON.stringify(response)).not.toContain("question-secret");
		const trace = app.traces.get(response.queryRunId);
		expect(trace?.events).toHaveLength(1);
		expect(trace).not.toHaveProperty("status");
		expect(trace?.events[0]).toMatchObject({
			type: "search_failed",
			code: "ARCHIVIST_RETRIEVAL_FAILED",
			details: {},
		});
		expect(app.traces.render(response.queryRunId)).not.toContain("question-secret");
		expect(app.traces.render(response.queryRunId)).not.toContain(
			"private injected failure",
		);
	},
);

it.each([
	[
		"ARCHIVIST_REBUILD_REQUIRED",
		"The corpus must be rebuilt before importing documents.",
	],
	[
		"ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN",
		"The corpus integrity could not be verified.",
	],
	["ARCHIVIST_REBUILD_IN_PROGRESS", "A corpus rebuild is in progress."],
	["ARCHIVIST_REBUILD_INTERRUPTED", "The corpus rebuild was interrupted."],
	["ARCHIVIST_REBUILD_FAILED", "The corpus rebuild failed."],
] as const)(
	"reconstructs the canonical health failure when embeddings throw %s with private details",
	async (code, message) => {
		const app = await makeOfflineSearchService();
		const privateDetails = "credential=private-token path=/private/corpus";
		const embeddings: EmbeddingProvider = {
			...app.embeddings,
			embed: async () => {
				throw { code, message: privateDetails };
			},
		};

		const response = await serviceWith(app, { embeddings }).search("question-secret");

		expect(response).toMatchObject({
			kind: "retrieval_error",
			results: [],
			error: { code, message },
		});
		expect(JSON.stringify(response)).not.toContain(privateDetails);
	},
);

it.each(["constructor", "__proto__"] as const)(
	"fails closed when embeddings throw the inherited health lookup key %s",
	async (code) => {
		const app = await makeOfflineSearchService();
		const privateDetails = "credential=private-token path=/private/corpus";
		const embeddings: EmbeddingProvider = {
			...app.embeddings,
			embed: async () => {
				throw { code, message: privateDetails };
			},
		};

		const responsePromise = serviceWith(app, { embeddings }).search("question-secret");
		await expect(responsePromise).resolves.toMatchObject({
			kind: "retrieval_error",
			results: [],
			error: retrievalFailure(),
		});
		const response = await responsePromise;

		expect(JSON.stringify(response)).not.toContain(privateDetails);
		expect(app.traces.get(response.queryRunId)?.events).toEqual([
			expect.objectContaining({
				type: "search_failed",
				code: "ARCHIVIST_RETRIEVAL_FAILED",
				details: {},
			}),
		]);
		expect(app.traces.render(response.queryRunId)).not.toContain(privateDetails);
	},
);

it.each([
	{ name: "an empty embedding response", vectors: [] },
	{
		name: "more than one query vector",
		vectors: [new Float32Array(1_536), new Float32Array(1_536)],
	},
	{ name: "a wrong-dimensional query vector", vectors: [new Float32Array(1)] },
	{
		name: "a non-finite query vector",
		vectors: [Float32Array.from({ length: 1_536 }, () => Number.NaN)],
	},
	{ name: "a non-Float32 query vector", vectors: [Array(1_536).fill(1)] },
	{ name: "an all-zero query vector", vectors: [new Float32Array(1_536)] },
] as const)("returns retrieval_error without evidence for $name", async ({ vectors }) => {
	const app = await makeOfflineSearchService();
	const issues = issueCounter(app.evidence);
	const embeddings: EmbeddingProvider = {
		provider: "fake",
		model: "malformed-test-provider",
		dimensions: 1536,
		embed: async () => unsafe<Float32Array[]>(vectors),
	};

	const response = await serviceWith(app, { embeddings, evidence: issues.evidence }).search(
		"question-secret",
	);
	expect(response).toMatchObject({
		kind: "retrieval_error",
		results: [],
		error: retrievalFailure(),
	});
	expect(issues.count()).toBe(0);
	expect(app.traces.get(response.queryRunId)?.events).toEqual([
		expect.objectContaining({
			type: "search_failed",
			code: "ARCHIVIST_RETRIEVAL_FAILED",
			details: {},
		}),
	]);
});

it("rejects malformed search hits and active summaries before issuing any evidence", async () => {
	const app = await makeOfflineSearchService();
	const baseHit = await indexedHit(app);
	const [activeSummary] = await app.registry.listActive();
	if (activeSummary === undefined) throw new Error("Expected an active document summary.");
	const registryReturning = (value: unknown): SearchServiceDependencies["registry"] => ({
		getActiveByVersionIds: async () => unsafe<readonly typeof activeSummary[]>(value),
		expectedChunks: app.registry.expectedChunks.bind(app.registry),
	});
	const cases: readonly {
		readonly name: string;
		readonly overrides: Partial<SearchServiceDependencies>;
	}[] = [
		{ name: "non-array hits", overrides: { index: indexReturning(app, {}) } },
		{
			name: "malformed hit after the capped prefix",
			overrides: {
				index: indexReturning(app, [
					...Array.from({ length: QUERY_LIMITS.candidates }, (_, index) =>
						copiedHit(baseHit, index),
					),
					{ ...baseHit, headingPath: ["Guide", 1] },
				]),
			},
		},
		{ name: "non-array active summaries", overrides: { registry: registryReturning({}) } },
		{
			name: "malformed active summary",
			overrides: { registry: registryReturning([{ ...activeSummary, displayName: "" }]) },
		},
		{
			name: "malformed active mnemonic",
			overrides: {
				registry: registryReturning([{ ...activeSummary, mnemonic: "malformed" }]),
			},
		},
	];

	for (const testCase of cases) {
		const issues = issueCounter(app.evidence);
		const response = await serviceWith(app, {
			...testCase.overrides,
			evidence: issues.evidence,
		}).search("question-secret");
		expect(response, testCase.name).toMatchObject({
			kind: "retrieval_error",
			results: [],
			error: retrievalFailure(),
		});
		expect(issues.count(), testCase.name).toBe(0);
	}
});

it.each([
	{
		name: "caps the returned prefix before active filtering and preserves order",
		active: 7,
		inactive: 5,
		lateActive: 1,
		expected: 7,
	},
	{
		name: "issues at most eight complete chunks in preserved order",
		active: QUERY_LIMITS.candidates,
		inactive: 0,
		lateActive: 0,
		expected: QUERY_LIMITS.evidenceReads,
	},
] as const)("$name", async ({ active, inactive, lateActive, expected }) => {
	const app = await makeOfflineSearchService();
	const baseHit = await indexedHit(app);
	const hits = [
		...Array.from({ length: active }, (_, index) => copiedHit(baseHit, index)),
		...Array.from({ length: inactive }, (_, index) =>
			copiedHit(baseHit, active + index, "ver_inactive"),
		),
		...Array.from({ length: lateActive }, (_, index) =>
			copiedHit(baseHit, active + inactive + index),
		),
	];
	const issues = issueCounter(app.evidence);
	const found = successful(
		await serviceWith(app, {
			index: indexReturning(app, hits),
			evidence: issues.evidence,
		}).search("source sentence"),
	);

	expect(found.results.map((result) => result.text)).toEqual(
		Array.from({ length: expected }, (_, index) => `complete evidence ${index}`),
	);
	expect(issues.count()).toBe(expected);
});

it("leaves a successful search trace unfinished and appendable", async () => {
	const app = await makeOfflineSearchService();
	await importGuide(app, "# Guide\nSource sentence.");
	const response = successful(await app.search.search("source sentence"));

	const trace = app.traces.get(response.queryRunId);
	expect(trace).not.toHaveProperty("status");
	expect(trace?.events).toEqual([
		expect.objectContaining({ type: "search_completed" }),
	]);
	app.traces.append(response.queryRunId, {
		type: "answer_submitted",
		elapsedMs: 1,
		details: { accepted: true },
	});
	expect(app.traces.get(response.queryRunId)?.events).toHaveLength(2);
});

it("checks the deadline immediately before the first evidence issue", async () => {
	const app = await makeOfflineSearchService();
	await importGuide(app, "# Guide\nSource sentence.");
	const issues = issueCounter(app.evidence);
	const times = [0, 0, 0, 0, QUERY_LIMITS.deadlineMs + 1];
	const now = vi.spyOn(Date, "now").mockImplementation(() => times.shift() ?? 0);
	try {
		const response = await serviceWith(app, { evidence: issues.evidence }).search(
			"question-secret",
		);
		expect(response).toMatchObject({
			kind: "retrieval_error",
			results: [],
			error: {
				code: "ARCHIVIST_QUERY_DEADLINE_EXCEEDED",
				message: "The query deadline has been exceeded.",
			},
		});
		expect(times).toEqual([]);
		expect(issues.count()).toBe(0);
		expect(app.traces.get(response.queryRunId)?.events).toEqual([
			expect.objectContaining({
				type: "search_failed",
				code: "ARCHIVIST_QUERY_DEADLINE_EXCEEDED",
				details: {},
			}),
		]);
	} finally {
		now.mockRestore();
	}
});

it("searches 12 candidates and verifies only returned active candidate versions", async () => {
	const app = await makeOfflineSearchService();
	await importGuide(app, "# Guide\nSource sentence.");
	const [active] = await app.registry.listActive();
	if (active === undefined) throw new Error("Expected an active version.");
	const calls = {
		embeddings: [] as string[][],
		searches: [] as number[],
		registries: [] as string[][],
		expected: [] as string[],
		verified: [] as string[],
	};
	const embeddings: EmbeddingProvider = {
		...app.embeddings,
		embed: async (texts) => {
			calls.embeddings.push([...texts]);
			return app.embeddings.embed(texts);
		},
	};
	const index: SearchServiceDependencies["index"] = {
		verify: async (versionId, expected, fingerprint) => {
			calls.verified.push(versionId);
			return app.index.verify(versionId, expected, fingerprint);
		},
		search: async (vector, limit) => {
			calls.searches.push(limit);
			return app.index.search(vector, limit);
		},
	};
	const registry: SearchServiceDependencies["registry"] = {
		getActiveByVersionIds: async (versionIds) => {
			calls.registries.push([...versionIds]);
			return app.registry.getActiveByVersionIds(versionIds);
		},
		expectedChunks: async (versionId) => {
			calls.expected.push(versionId);
			return app.registry.expectedChunks(versionId);
		},
	};

	const response = successful(
		await serviceWith(app, { embeddings, index, registry }).search("one question"),
	);
	expect(response.results).toHaveLength(1);
	expect(calls).toEqual({
		embeddings: [["one question"]],
		searches: [QUERY_LIMITS.candidates],
		registries: [[active.activeVersionId]],
		expected: [active.activeVersionId],
		verified: [active.activeVersionId],
	});
});

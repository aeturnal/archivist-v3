import { expect, it, vi } from "vitest";
import { DeterministicFakeEmbeddingProvider } from "../../src/embeddings/fake.js";
import { SearchTurnGate } from "../../src/pi/search-turn-gate.js";
import { createArchivistTools } from "../../src/pi/tools.js";
import type { HealthReport } from "../../src/app/container.js";
import type { TrustedIssuedEvidence } from "../../src/evidence/run-store.js";
import type { PublishedAnswer } from "../../src/evidence/publication.js";
import type { SearchResponse } from "../../src/retrieval/search-service.js";
import {
	executeTool,
	makeOfflineContainer,
	validSubmissionFixture,
	writeFixture,
} from "../helpers.js";

function createDeferred<T>() {
	let resolve: (value: T) => void;
	let reject: (cause: unknown) => void;
	const promise = new Promise<T>((valueResolver, causeReject) => {
		resolve = valueResolver;
		reject = causeReject;
	});
	return { promise, resolve: resolve!, reject: reject! };
}

class DeferredFakeEmbeddingProvider extends DeterministicFakeEmbeddingProvider {
	readonly entered = createDeferred<void>();
	readonly release = createDeferred<void>();

	override async embed(texts: readonly string[]): Promise<Float32Array[]> {
		this.entered.resolve();
		await this.release.promise;
		return super.embed(texts);
	}
}

it("exposes exactly seven archivist tools and only validates final submissions", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const tools = createArchivistTools(app);
	expect(tools.map((tool) => tool.name)).toEqual([
		"ingest_documents",
		"list_documents",
		"inspect_document",
		"search_corpus",
		"read_evidence",
		"corpus_status",
		"submit_grounded_answer",
	]);
	expect(tools.every((tool) => !("isTerminal" in tool))).toBe(true);

	const result = await executeTool(
		tools,
		"submit_grounded_answer",
		await validSubmissionFixture(app),
	);
	expect(result).toMatchObject({
		details: { kind: "validated_final", queryRunId: expect.any(String) },
		terminate: true,
	});
});

it.each([
	["grounded", "This answer is limited to claims supported by the cited corpus evidence."],
	["partial", "Some parts of the question were not supported by the available corpus evidence."],
	["weak_evidence", "The available corpus evidence is weak; treat this answer with caution."],
] as const)("publishes %s through the terminal tool without submitted headings or limitations", async (status, limitation) => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const tools = createArchivistTools(app);
	const fixture = await validSubmissionFixture(app);
	const submitted = await executeTool(tools, "submit_grounded_answer", {
		...fixture,
		answer: {
			...fixture.answer,
			status,
			sections: fixture.answer.sections.map((section) => ({
				...section,
				heading: `SMUGGLED_${status}_HEADING says the moon is inhabited.`,
			})),
			limitations: [`SMUGGLED_${status}_LIMITATION says the moon is inhabited.`],
		},
	});

	expect(submitted).toMatchObject({
		content: [{
			type: "text",
			text: `Answer\nExact fixture evidence.\nSource: submission-fixture.md, lines 2-2\n\nLimitations:\n- ${limitation}`,
		}],
		details: { kind: "validated_final", queryRunId: fixture.queryRunId },
		terminate: true,
	});
	expect(JSON.stringify(submitted)).not.toMatch(/SMUGGLED|moon is inhabited/);
	expect(app.traces.get(fixture.queryRunId)?.status).toBe(status);
});

it.each([
	["no_evidence", "No evidence was found in the corpus."],
	["retrieval_error", "The corpus retrieval could not be completed."],
] as const)("publishes claim-free %s terminal output without submitted limitations", async (status, expected) => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const tools = createArchivistTools(app);
	const queryRunId = status === "no_evidence"
		? (await app.search.search("unrelated words")).queryRunId
		: app.evidence.begin("question", Date.now()).queryRunId;
	if (status === "retrieval_error") {
		app.traces.start(queryRunId, "question");
		app.traces.append(queryRunId, {
			type: "search_failed",
			elapsedMs: 1,
			code: "ARCHIVIST_RETRIEVAL_FAILED",
			details: {},
		});
	}
	const submitted = await executeTool(tools, "submit_grounded_answer", {
		queryRunId,
		answer: {
			status,
			sections: [],
			limitations: [`SMUGGLED_${status}_LIMITATION says the moon is inhabited.`],
		},
	});

	expect(submitted).toMatchObject({
		content: [{ type: "text", text: expected }],
		details: { kind: "validated_final", queryRunId },
		terminate: true,
	});
	expect(JSON.stringify(submitted)).not.toMatch(/SMUGGLED|moon is inhabited/);
	expect(app.traces.get(queryRunId)?.status).toBe(status);
});

it("validates every schema before calling a service", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const tools = createArchivistTools(app);
	const calls = { imports: 0, list: 0, inspect: 0, search: 0, read: 0, check: 0, submit: 0 };
	app.imports.import = async () => (calls.imports += 1, { items: [] });
	app.registry.listActive = async () => (calls.list += 1, []);
	app.registry.inspect = async () => (calls.inspect += 1, undefined);
	app.search.search = async () => (calls.search += 1, { kind: "success", queryRunId: "run_test", results: [] });
	app.evidence.read = async () => (calls.read += 1, {} as never);
	app.check = async () => (calls.check += 1, {} as never);
	app.answers.submit = async () => (calls.submit += 1, {} as never);

	for (const [name, input] of [
		["ingest_documents", { paths: [], confirmReplacement: false }],
		["list_documents", { extra: true }],
		["inspect_document", { documentId: "", extra: true }],
		["search_corpus", { question: "", extra: true }],
		["read_evidence", { queryRunId: "", evidenceId: "x", extra: true }],
		["corpus_status", { extra: true }],
		["submit_grounded_answer", { queryRunId: "", answer: {}, extra: true }],
	] as const) {
		const result = await executeTool(tools, name, input);
		expect(result.details).toEqual({ kind: "error", code: "ARCHIVIST_TOOL_INPUT_INVALID" });
	}
	expect(calls).toEqual({ imports: 0, list: 0, inspect: 0, search: 0, read: 0, check: 0, submit: 0 });
});

it("returns only logical metadata, complete issued evidence, and redacted errors", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const tools = createArchivistTools(app, new SearchTurnGate());
	const originalPath = await writeFixture(
		app.layout.home,
		"private/source.md",
		"# Heading\nExact complete evidence text.",
	);
	const ingested = await executeTool(tools, "ingest_documents", {
		paths: [originalPath],
		confirmReplacement: false,
	});
	expect(JSON.stringify(ingested)).not.toContain(originalPath);
	expect(JSON.stringify(ingested)).not.toContain("hash");

	const listed = await executeTool(tools, "list_documents", {});
	expect(listed.details).toEqual({
		kind: "documents",
		documents: [expect.objectContaining({ displayName: "source.md" })],
	});
	const documentId = (listed.details as { documents: Array<{ documentId: string }> }).documents[0]!.documentId;
	const inspected = await executeTool(tools, "inspect_document", { documentId });
	expect(inspected.details).toMatchObject({ kind: "document", document: { documentId, displayName: "source.md" } });

	const searched = await executeTool(tools, "search_corpus", { question: "complete evidence" });
	expect(searched.details).toMatchObject({
		kind: "search",
		outcome: "success",
		queryRunId: expect.any(String),
	});
	const search = searched.details as { queryRunId: string; evidence: Array<{ evidenceId: string; displayName: string; heading: string; text: string }> };
	expect(search.evidence).toHaveLength(1);
	expect(search.evidence[0]).toEqual({
		evidenceId: expect.any(String),
		displayName: "source.md",
		heading: "Heading",
		text: "# Heading\nExact complete evidence text.",
	});
	expect(searched.content).toEqual([{
		type: "text",
		text: expect.stringMatching(
			new RegExp(
				`^Search 1 of 3\\nQuery Run ID: ${search.queryRunId}\\n\\nEvidence ID: ${search.evidence[0]!.evidenceId}`,
			),
		),
	}]);
	expect(JSON.stringify(searched)).not.toMatch(/score|vector|rowId|chunkId|documentId|versionId|hash|path/i);

	const read = await executeTool(tools, "read_evidence", {
		queryRunId: search.queryRunId,
		evidenceId: search.evidence[0]!.evidenceId,
	});
	expect(read.content).toEqual([{
		type: "text",
		text: expect.stringContaining(`Evidence ID: ${search.evidence[0]!.evidenceId}`),
	}]);
	expect(read.details).toMatchObject({ kind: "evidence", evidence: search.evidence[0] });

	const status = await executeTool(tools, "corpus_status", {});
	expect(status.details).toMatchObject({
		kind: "status",
		registry: "ready",
		index: "ready",
	});
	expect(JSON.stringify(status)).not.toContain(app.layout.home);
	expect(JSON.stringify(status)).not.toContain("fingerprint");

	const missing = await executeTool(tools, "read_evidence", { queryRunId: "run_missing", evidenceId: "ev_missing" });
	expect(missing.details).toEqual({ kind: "error", code: "ARCHIVIST_QUERY_RUN_UNKNOWN" });
	expect(JSON.stringify(missing)).not.toContain("run_missing");
});

it("returns retrieval failures as redacted non-error search results with a usable run ID", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const tools = createArchivistTools(app);
	app.search.search = async () => ({
		kind: "retrieval_error",
		queryRunId: "run_failed",
		results: [],
		error: {
			code: "ARCHIVIST_RETRIEVAL_FAILED",
			message: "private path /secret and private cause",
		},
	});

	const failed = await executeTool(tools, "search_corpus", {
		question: "private question",
	});

	expect(failed.details).toEqual({
		kind: "search",
		outcome: "retrieval_error",
		queryRunId: "run_failed",
		searchCount: 1,
		searchLimit: 3,
		evidence: [],
		code: "ARCHIVIST_RETRIEVAL_FAILED",
	});
	expect(failed.content).toEqual([{
		type: "text",
		text: "Search 1 of 3\nQuery Run ID: run_failed\nCorpus retrieval failed: ARCHIVIST_RETRIEVAL_FAILED.",
	}]);
	expect(failed).not.toHaveProperty("terminate");
	expect(JSON.stringify(failed)).not.toMatch(/private path|secret|private cause|private question/);
});

it("preserves evidence read count and deadline errors", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const tools = createArchivistTools(app);
	const path = await writeFixture(app.layout.home, "limits.md", "# Limits\nExact limit evidence.");
	await executeTool(tools, "ingest_documents", { paths: [path], confirmReplacement: false });
	const search = await executeTool(tools, "search_corpus", { question: "limit evidence" });
	const details = search.details as { queryRunId: string; evidence: Array<{ evidenceId: string }> };
	const evidenceId = details.evidence[0]!.evidenceId;
	for (let read = 0; read < 8; read += 1) {
		await executeTool(tools, "read_evidence", { queryRunId: details.queryRunId, evidenceId });
	}
	expect((await executeTool(tools, "read_evidence", { queryRunId: details.queryRunId, evidenceId })).details).toEqual({
		kind: "error",
		code: "ARCHIVIST_EVIDENCE_READ_LIMIT",
	});

	const deadlineSearch = await executeTool(tools, "search_corpus", { question: "limit evidence" });
	const deadline = deadlineSearch.details as { queryRunId: string; evidence: Array<{ evidenceId: string }> };
	vi.spyOn(Date, "now").mockReturnValue(Date.now() + 120_001);
	try {
		expect((await executeTool(tools, "read_evidence", {
			queryRunId: deadline.queryRunId,
			evidenceId: deadline.evidence[0]!.evidenceId,
		})).details).toEqual({ kind: "error", code: "ARCHIVIST_QUERY_DEADLINE_EXCEEDED" });
	} finally {
		vi.restoreAllMocks();
	}
});

it("only exposes approved validation codes for invalid final submissions", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const tools = createArchivistTools(app);
	const fixture = await validSubmissionFixture(app);
	app.answers.submit = async () => {
		throw { code: "ARCHIVIST_DEPENDENCY_SECRET" };
	};

	expect((await executeTool(tools, "submit_grounded_answer", fixture)).details).toEqual({
		kind: "error",
		code: "ARCHIVIST_TOOL_FAILED",
	});

	app.answers.submit = async () => {
		throw { code: "ARCHIVIST_QUERY_DEADLINE_EXCEEDED" };
	};
	const expired = await executeTool(tools, "submit_grounded_answer", fixture);
	expect(expired.details).toEqual({
		kind: "error",
		code: "ARCHIVIST_QUERY_DEADLINE_EXCEEDED",
	});
	expect(expired).not.toHaveProperty("terminate");

	app.registry.listActive = async () => {
		throw { code: "ARCHIVIST_DEPENDENCY_SECRET" };
	};
	expect((await executeTool(tools, "list_documents", {})).details).toEqual({
		kind: "error",
		code: "ARCHIVIST_TOOL_FAILED",
	});
});

it("redacts unknown ingest item failure codes to ARCHIVIST_TOOL_FAILED", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const tools = createArchivistTools(app);
	app.imports.import = async () => ({
		items: [{
			normalizedName: "private.md",
			outcome: "failed",
			error: { code: "ARCHIVIST_PRIVATE_FAILURE", message: "private failure" },
		}],
	});

	const report = await executeTool(tools, "ingest_documents", {
		paths: ["private.md"],
		confirmReplacement: false,
	});
	expect(report.details).toEqual({
		kind: "ingest",
		items: [{
			normalizedName: "private.md",
			outcome: "failed",
			code: "ARCHIVIST_TOOL_FAILED",
		}],
	});
});

it("redacts mixed ingest results and terminates with counts and public failure codes", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const tools = createArchivistTools(app);
	app.imports.import = async () => ({
		items: [
			{
				normalizedName: "imported.md",
				outcome: "imported",
			},
			{
				normalizedName: "skipped.md",
				outcome: "skipped",
			},
			{
				normalizedName: "failed.md",
				outcome: "failed",
				error: { code: "ARCHIVIST_EMBEDDING_AUTH_REQUIRED", message: "private message" },
			},
		],
	});

	const report = await executeTool(tools, "ingest_documents", {
		paths: ["private.md"],
		confirmReplacement: false,
	});
	expect(report).toMatchObject({
		content: [{
			type: "text",
			text: "Document ingestion completed: 1 imported, 1 skipped, 1 failed (ARCHIVIST_EMBEDDING_AUTH_REQUIRED).",
		}],
		details: {
			kind: "ingest",
			items: [
				{ normalizedName: "imported.md", outcome: "imported" },
				{ normalizedName: "skipped.md", outcome: "skipped" },
				{
					normalizedName: "failed.md",
					outcome: "failed",
					code: "ARCHIVIST_EMBEDDING_AUTH_REQUIRED",
				},
			],
		},
		terminate: true,
	});
	expect(JSON.stringify(report)).not.toMatch(/private failure|private\.md/);
});

it("summarizes all-imported batches as terminal redacted results", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const tools = createArchivistTools(app);
	app.imports.import = async () => ({
		items: [
			{ normalizedName: "first.md", outcome: "imported" },
			{ normalizedName: "second.md", outcome: "imported" },
		],
	});

	const report = await executeTool(tools, "ingest_documents", {
		paths: ["private.md"],
		confirmReplacement: false,
	});

	expect(report).toMatchObject({
		content: [{
			type: "text",
			text: "Document ingestion completed: 2 imported, 0 skipped, 0 failed.",
		}],
		details: {
			kind: "ingest",
			items: [
				{ normalizedName: "first.md", outcome: "imported" },
				{ normalizedName: "second.md", outcome: "imported" },
			],
		},
		terminate: true,
	});
	expect(JSON.stringify(report)).not.toContain("private.md");
});

it("summarizes all-failed batches with only public codes and terminates", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const tools = createArchivistTools(app);
	app.imports.import = async () => ({
		items: [
			{
				normalizedName: "first.md",
				outcome: "failed",
				error: { code: "ARCHIVIST_EMBEDDING_AUTH_REQUIRED", message: "private failure" },
			},
			{
				normalizedName: "second.md",
				outcome: "failed",
				error: { code: "ARCHIVIST_PRIVATE_FAILURE", message: "private failure" },
			},
		],
	});

	const report = await executeTool(tools, "ingest_documents", {
		paths: ["private.md"],
		confirmReplacement: false,
	});

	expect(report).toMatchObject({
		content: [{
			type: "text",
			text: "Document ingestion completed: 0 imported, 0 skipped, 2 failed (ARCHIVIST_EMBEDDING_AUTH_REQUIRED, ARCHIVIST_TOOL_FAILED).",
		}],
		details: {
			kind: "ingest",
			items: [
				{
					normalizedName: "first.md",
					outcome: "failed",
					code: "ARCHIVIST_EMBEDDING_AUTH_REQUIRED",
				},
				{
					normalizedName: "second.md",
					outcome: "failed",
					code: "ARCHIVIST_TOOL_FAILED",
				},
			],
		},
		terminate: true,
	});
	expect(JSON.stringify(report)).not.toMatch(/private failure|private\.md|ARCHIVIST_PRIVATE_FAILURE/);
});

it("terminates with redacted failure message when import fails", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const tools = createArchivistTools(app);
	app.imports.import = async () => {
		throw { code: "ARCHIVIST_EMBEDDING_AUTH_REQUIRED", message: "private message" };
	};

	const report = await executeTool(tools, "ingest_documents", {
		paths: ["private.md"],
		confirmReplacement: false,
	});

	expect(report).toMatchObject({
		content: [{
			type: "text",
			text: "Document ingestion failed: ARCHIVIST_EMBEDDING_AUTH_REQUIRED.",
		}],
		details: {
			kind: "error",
			code: "ARCHIVIST_EMBEDDING_AUTH_REQUIRED",
		},
		terminate: true,
	});
	expect(JSON.stringify(report)).not.toMatch(/private message|private\.md/);
});

it("atomically permits three parallel searches and visibly rejects the fourth", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const tools = createArchivistTools(app, new SearchTurnGate());
	let serviceCalls = 0;
	app.search.search = async () => {
		serviceCalls += 1;
		return { kind: "success", queryRunId: `run_${serviceCalls}`, results: [] };
	};

	const results = await Promise.all(
		["one", "two", "three", "four"].map((question) =>
			executeTool(tools, "search_corpus", { question }),
		),
	);

	expect(serviceCalls).toBe(3);
	expect(results.slice(0, 3).map((value) => value.content[0])).toEqual([
		{ type: "text", text: expect.stringContaining("Search 1 of 3") },
		{ type: "text", text: expect.stringContaining("Search 2 of 3") },
		{ type: "text", text: expect.stringContaining("Search 3 of 3") },
	]);
	expect(results[3]).toMatchObject({
		content: [{
			type: "text",
			text: "Search budget exhausted: 3 searches used for this request (ARCHIVIST_SEARCH_LIMIT).",
		}],
		details: {
			kind: "error",
			code: "ARCHIVIST_SEARCH_LIMIT",
			searchCount: 3,
			searchLimit: 3,
		},
	});
});

it("does not spend search budget on invalid input", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const consume = vi.fn(() => ({ allowed: true, used: 1, limit: 3 }));
	const tools = createArchivistTools(app, { consume, reset: vi.fn() });

	const invalid = await executeTool(tools, "search_corpus", {
		question: "",
		extra: true,
	});

	expect(invalid.details).toEqual({
		kind: "error",
		code: "ARCHIVIST_TOOL_INPUT_INVALID",
	});
	expect(consume).not.toHaveBeenCalled();
});

it("returns canceled nonterminal when awaited work resolves after abort for representative tools", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const tools = createArchivistTools(app);

	const ingestCalled = createDeferred<void>();
	const searchCalled = createDeferred<void>();
	const submitCalled = createDeferred<void>();
	const ingestResult = createDeferred<{ readonly items: readonly [] }>();
	const searchResult = createDeferred<{ readonly kind: "success"; readonly queryRunId: "run_fixture"; readonly results: readonly [] }>();
	const submitResult = createDeferred<{ readonly status: "grounded"; readonly rendered: string }>();
	const ingestSettled = { value: false };
	const searchSettled = { value: false };
	const submitSettled = { value: false };

	app.imports.import = async () => {
		ingestCalled.resolve();
		const result = await ingestResult.promise;
		ingestSettled.value = true;
		return result;
	};
	app.search.search = async () => {
		searchCalled.resolve();
		const result = await searchResult.promise;
		searchSettled.value = true;
		return result;
	};
	app.answers.submit = async () => {
		submitCalled.resolve();
		const result = await submitResult.promise;
		submitSettled.value = true;
		return result;
	};

	const scenarios = [
		{
			name: "ingest_documents",
			input: { paths: ["fixture.md"], confirmReplacement: false } as const,
			entered: ingestCalled.promise,
			settled: ingestSettled,
			resolve: () => ingestResult.resolve({ items: [] }),
		},
		{
			name: "search_corpus",
			input: { question: "fixture" },
			entered: searchCalled.promise,
			settled: searchSettled,
			resolve: () => searchResult.resolve({ kind: "success", queryRunId: "run_fixture", results: [] }),
		},
		{
			name: "submit_grounded_answer",
			input: {
				queryRunId: "run_fixture",
				answer: { status: "no_evidence", sections: [], limitations: ["No evidence."] },
			},
			entered: submitCalled.promise,
			settled: submitSettled,
			resolve: () => submitResult.resolve({ status: "grounded", rendered: "Finalized answer." }),
		},
	] as const;

	for (const scenario of scenarios) {
		const controller = new AbortController();
		const run = executeTool(tools, scenario.name, scenario.input, controller.signal);
		await scenario.entered;
		expect(scenario.settled.value).toBe(false);
		controller.abort();
		scenario.resolve();
		const cancelled = await run;
		expect(cancelled).toMatchObject({
			details: { kind: "error", code: "ARCHIVIST_TOOL_CANCELLED" },
		});
		expect(cancelled).not.toHaveProperty("terminate");
	}
});

it("preserves cancellation when an in-flight import rejects after abort", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const tools = createArchivistTools(app);
	const entered = createDeferred<void>();
	const rejected = createDeferred<never>();
	app.imports.import = async () => {
		entered.resolve();
		return rejected.promise;
	};
	const controller = new AbortController();
	const pending = executeTool(tools, "ingest_documents", {
		paths: ["private.md"],
		confirmReplacement: false,
	}, controller.signal);

	await entered.promise;
	controller.abort();
	rejected.reject({ code: "ARCHIVIST_EMBEDDING_AUTH_REQUIRED", message: "private failure" });
	const cancelled = await pending;

	expect(cancelled).toMatchObject({
		details: { kind: "error", code: "ARCHIVIST_TOOL_CANCELLED" },
	});
	expect(cancelled).not.toHaveProperty("terminate");
	expect(JSON.stringify(cancelled)).not.toMatch(/private failure|private\.md|ARCHIVIST_EMBEDDING_AUTH_REQUIRED/);
});

it("closes exactly one real search trace when its completed run is cancelled before the tool returns", async () => {
	const embeddings = new DeferredFakeEmbeddingProvider();
	const app = await makeOfflineContainer({ embeddings });
	const begin = vi.spyOn(app.evidence, "begin");
	const finish = vi.spyOn(app.traces, "finish");
	const search = app.search.search.bind(app.search);
	const controller = new AbortController();
	app.search.search = async (question) => {
		const searched = await search(question);
		controller.abort();
		return searched;
	};

	const pending = executeTool(
		createArchivistTools(app),
		"search_corpus",
		{ question: "private cancelled question" },
		controller.signal,
	);
	await embeddings.entered.promise;
	const run = begin.mock.results[0]?.value;
	if (run === undefined) throw new Error("Expected the real search to begin a run.");
	embeddings.release.resolve();
	const cancelled = await pending;

	expect(cancelled.details).toEqual({
		kind: "error",
		code: "ARCHIVIST_TOOL_CANCELLED",
	});
	expect(cancelled).not.toHaveProperty("terminate");
	expect(JSON.stringify(cancelled)).not.toContain(run.queryRunId);
	expect(JSON.stringify(cancelled)).not.toContain("private cancelled question");
	expect(finish).toHaveBeenCalledTimes(1);
	expect(finish).toHaveBeenCalledWith(run.queryRunId, "weak_evidence", expect.objectContaining({
		type: "query_failed",
		code: "ARCHIVIST_TOOL_CANCELLED",
		details: {},
	}));
	const terminal = app.traces.get(run.queryRunId);
	expect(terminal?.status).toBe("weak_evidence");
	expect(terminal?.events.at(-1)).toMatchObject({
		type: "query_failed",
		code: "ARCHIVIST_TOOL_CANCELLED",
		details: {},
	});
	await new Promise<void>((resolve) => setImmediate(resolve));
	expect(app.traces.get(run.queryRunId)).toEqual(terminal);
});

it("leaves an already-terminal real-search trace unchanged on post-search cancellation", async () => {
	const embeddings = new DeferredFakeEmbeddingProvider();
	const app = await makeOfflineContainer({ embeddings });
	const begin = vi.spyOn(app.evidence, "begin");
	const finish = vi.spyOn(app.traces, "finish");
	const search = app.search.search.bind(app.search);
	const controller = new AbortController();
	app.search.search = async (question) => {
		const searched = await search(question);
		app.traces.finish(searched.queryRunId, "no_evidence", {
			type: "final_status",
			elapsedMs: 1,
			details: { status: "no_evidence" },
		});
		controller.abort();
		return searched;
	};

	const pending = executeTool(
		createArchivistTools(app),
		"search_corpus",
		{ question: "private terminal question" },
		controller.signal,
	);
	await embeddings.entered.promise;
	const run = begin.mock.results[0]?.value;
	if (run === undefined) throw new Error("Expected the real search to begin a run.");
	embeddings.release.resolve();
	const cancelled = await pending;

	expect(cancelled.details).toEqual({
		kind: "error",
		code: "ARCHIVIST_TOOL_CANCELLED",
	});
	expect(JSON.stringify(cancelled)).not.toContain(run.queryRunId);
	const terminal = app.traces.get(run.queryRunId);
	expect(terminal?.status).toBe("no_evidence");
	expect(finish).toHaveBeenCalledTimes(1);
	await new Promise<void>((resolve) => setImmediate(resolve));
	expect(app.traces.get(run.queryRunId)).toEqual(terminal);
});

it("does not create a real search run for a pre-aborted search call", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const begin = vi.spyOn(app.evidence, "begin");
	const controller = new AbortController();
	controller.abort();

	const cancelled = await executeTool(
		createArchivistTools(app),
		"search_corpus",
		{ question: "private pre-aborted question" },
		controller.signal,
	);

	expect(cancelled.details).toEqual({
		kind: "error",
		code: "ARCHIVIST_TOOL_CANCELLED",
	});
	expect(JSON.stringify(cancelled)).not.toContain("private pre-aborted question");
	expect(begin).not.toHaveBeenCalled();
});

it("rejects pre-aborted calls for all tools without service access", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const tools = createArchivistTools(app);
	const calls = { imports: 0, list: 0, inspect: 0, search: 0, read: 0, check: 0, submit: 0 };
	app.imports.import = vi.fn(async () => (calls.imports += 1, { items: [] }));
	app.registry.listActive = vi.fn(async () => (calls.list += 1, []));
	app.registry.inspect = vi.fn(async () => (calls.inspect += 1, undefined));
	const searchResponse = {
		kind: "success",
		queryRunId: "run_test",
		results: [],
	} satisfies SearchResponse;
	const trustedIssuedEvidence = {
		evidenceId: "ev",
		documentId: "doc_fixture",
		versionId: "ver_fixture",
		chunkId: "chunk_fixture",
		text: "fixture",
		displayName: "fixture",
		headingPath: [],
		characterStart: 0,
		characterEnd: 0,
		lineStart: 1,
		lineEnd: 1,
	} satisfies TrustedIssuedEvidence;
	const healthReport = {
		home: "archivist-home",
		embeddingProvider: "fake",
		embeddingModel: "archivist-fake-v1",
		registry: "ready",
		index: "ready",
		fingerprint: "fingerprint",
		credential: "not_required",
		embeddingCredential: "ready",
		conversationalSelection: "ready",
		conversationalCredential: "ready",
	} satisfies HealthReport;
	const publishedAnswer = {
		status: "grounded",
		rendered: "",
	} satisfies PublishedAnswer;
	app.search.search = vi.fn(async () => (calls.search += 1, searchResponse));
	app.evidence.read = vi.fn(async () => (calls.read += 1, trustedIssuedEvidence));
	app.check = vi.fn(async () => (calls.check += 1, healthReport));
	app.answers.submit = vi.fn(async () => (calls.submit += 1, publishedAnswer));

	const controller = new AbortController();
	controller.abort();

	for (const [name, input] of [
		["ingest_documents", { paths: ["fixture.md"], confirmReplacement: false }],
		["list_documents", {}],
		["inspect_document", { documentId: "doc_fixture" }],
		["search_corpus", { question: "fixture" }],
		["read_evidence", { queryRunId: "run_fixture", evidenceId: "ev_fixture" }],
		["corpus_status", {}],
		["submit_grounded_answer", {
			queryRunId: "run_fixture",
			answer: { status: "no_evidence", sections: [], limitations: ["No evidence."] },
		}],
	] as const) {
		const cancelled = await executeTool(tools, name, input, controller.signal);
		expect(cancelled).toMatchObject({
			details: { kind: "error", code: "ARCHIVIST_TOOL_CANCELLED" },
		});
		expect(cancelled).not.toHaveProperty("terminate");
	}
	expect(calls).toEqual({ imports: 0, list: 0, inspect: 0, search: 0, read: 0, check: 0, submit: 0 });
});

it("returns invalid-final correction details without unvalidated prose and does not mutate after cancellation", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const tools = createArchivistTools(app);
	const fixture = await validSubmissionFixture(app);
	const invalid = await executeTool(tools, "submit_grounded_answer", {
		...fixture,
		answer: {
			...fixture.answer,
			sections: [{
				heading: "Answer",
				claims: [{
					text: "Exact fixture evidence.",
					citations: [{ evidenceId: "ev_unknown", quote: "not issued" }],
				}],
			}],
		},
	});
	expect(invalid.details).toEqual({ kind: "invalid_final", code: "ARCHIVIST_CITATION_EVIDENCE_INVALID" });
	expect(JSON.stringify(invalid)).not.toContain("unvalidated");

	const controller = new AbortController();
	controller.abort();
	const before = app.traces.get(fixture.queryRunId)?.events.length;
	const cancelled = await executeTool(tools, "submit_grounded_answer", fixture, controller.signal);
	expect(cancelled.details).toEqual({ kind: "error", code: "ARCHIVIST_TOOL_CANCELLED" });
	expect(app.traces.get(fixture.queryRunId)?.events).toHaveLength(before ?? 0);
});

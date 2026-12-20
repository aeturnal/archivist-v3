import { readdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { MessageEndEvent } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { finalizePublicationMessage } from "../../src/pi/publication-guard.js";
import { PublicationTurn } from "../../src/pi/publication-turn.js";
import { SearchTurnGate } from "../../src/pi/search-turn-gate.js";
import { createArchivistTools } from "../../src/pi/tools.js";
import { executeTool, makeOfflineContainer, writeFixture } from "../helpers.js";

const usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

type FinalizedAssistantMessage = Extract<MessageEndEvent["message"], { role: "assistant" }>;

function assistant(content: FinalizedAssistantMessage["content"]): FinalizedAssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "openai",
		model: "gpt-5",
		usage,
		stopReason: "stop",
		timestamp: 0,
	};
}

it.each(["missing", "changed"])("does not issue stale evidence when the active managed source is %s", async (condition) => {
	const app = await makeOfflineContainer();
	const source = await writeFixture(app.layout.home, "input/handbook.md", "# Handbook\nArchivist requires exact evidence.");
	const imported = await app.imports.import({ paths: [source], confirmReplacement: false });
	expect(imported.items[0]?.outcome).toBe("imported");
	const [active] = await app.registry.listActive();
	if (active === undefined) throw new Error("Expected an active document.");
	const directory = join(app.layout.sourcesDir, active.documentId);
	const [filename] = await readdir(directory);
	if (filename === undefined) throw new Error("Expected a managed file.");
	const path = join(directory, filename);
	if (condition === "missing") await unlink(path);
	else await writeFile(path, "Different text.");

	expect(await app.search.search("What does Archivist require?")).toMatchObject({
		kind: "retrieval_error",
		results: [],
	});
});

it("imports, searches, rereads, and publishes a grounded answer offline", async () => {
	const app = await makeOfflineContainer();
	const source = await writeFixture(
		app.layout.home,
		"input/handbook.md",
		"# Handbook\nArchivist requires exact evidence.",
	);

	const imported = await app.imports.import({
		paths: [source],
		confirmReplacement: false,
	});
	expect(imported.items).toHaveLength(1);
	expect(imported.items[0]?.outcome).toBe("imported");
	expect(await app.registry.listActive()).toMatchObject([
		{ displayName: "handbook.md", chunkCount: 1 },
	]);

	const search = await app.search.search("What does Archivist require?");
	expect(search.kind).toBe("success");
	if (search.kind !== "success") throw new Error("Expected successful offline search.");
	expect(search.results).toHaveLength(1);
	const result = search.results[0];
	if (result === undefined) throw new Error("Expected issued evidence.");
	const evidence = await app.evidence.read(search.queryRunId, result.evidenceId);
	expect(evidence.text).toContain("Archivist requires exact evidence.");

	const published = await app.answers.submit({
		searches: [search],
		answer: {
			status: "grounded",
			limitations: [],
			sections: [{
				heading: "Answer",
				claims: [{
					text: "Archivist requires exact evidence.",
					citations: [{
						evidenceId: evidence.evidenceId,
						quote: "# Handbook\nArchivist requires exact evidence.",
					}],
				}],
			}],
		},
	});

	expect(published.status).toBe("grounded");
	expect(published.rendered).toContain(`[${result.mnemonic}]`);
	expect(published.rendered).not.toContain("Source:");
	const trace = app.traces.get(search.queryRunId);
	expect(trace?.status).toBeUndefined();
	expect(trace?.events.map((event) => event.type)).toEqual(["search_completed"]);
});

it("removes a confirmed terminal rebuild before Pi selection after a corpus search", async () => {
	const app = await makeOfflineContainer();
	const publicationTurn = new PublicationTurn();
	const tools = createArchivistTools(app, new SearchTurnGate(), publicationTurn);
	await executeTool(tools, "search_corpus", { question: "What does the corpus say?" });
	let rebuildCalls = 0;
	app.corpus.rebuild = async () => {
		rebuildCalls += 1;
		return {
			outcome: "rebuilt" as const,
			documentCount: 0,
			errors: [],
			legacyIncompleteCount: 0,
		};
	};
	const requested = assistant([{
		type: "toolCall",
		id: "rebuild-1",
		name: "rebuild_corpus",
		arguments: { confirmed: true },
	}]);

	const finalized = finalizePublicationMessage(publicationTurn, requested);
	if (finalized.role !== "assistant") throw new Error("Expected a finalized assistant message.");
	const piSelectedCalls = finalized.content.filter((block) => block.type === "toolCall");
	for (const call of piSelectedCalls) {
		await executeTool(tools, call.name, call.arguments);
	}

	expect(finalized).toEqual({
		...requested,
		stopReason: "stop",
		content: [{ type: "text", text: "Archivist could not publish a validated answer." }],
	});
	expect(piSelectedCalls).toEqual([]);
	expect(rebuildCalls).toBe(0);
});

it("publishes one validated assistant answer from two current-request searches", async () => {
	const app = await makeOfflineContainer();
	const firstPath = await writeFixture(
		app.layout.home,
		"input/first.md",
		"# First finding\nAlpha records require exact retention.",
	);
	const secondPath = await writeFixture(
		app.layout.home,
		"input/second.md",
		"# Second finding\nBeta records require bounded review.",
	);
	await app.imports.import({
		paths: [firstPath, secondPath],
		confirmReplacement: false,
	});

	const publicationTurn = new PublicationTurn();
	const tools = createArchivistTools(app, new SearchTurnGate(), publicationTurn);
	const firstSearch = await executeTool(tools, "search_corpus", {
		question: "What do alpha records require?",
	});
	const secondSearch = await executeTool(tools, "search_corpus", {
		question: "What do beta records require?",
	});
	type ToolEvidence = { readonly evidenceId: string; readonly mnemonic: string; readonly text: string };
	const firstEvidence = (firstSearch.details as { readonly evidence: readonly ToolEvidence[] }).evidence
		.find((evidence) => evidence.text.includes("Alpha records require exact retention."));
	const secondEvidence = (secondSearch.details as { readonly evidence: readonly ToolEvidence[] }).evidence
		.find((evidence) => evidence.text.includes("Beta records require bounded review."));
	if (firstEvidence === undefined || secondEvidence === undefined) {
		throw new Error("Expected evidence from both current-request searches.");
	}

	const finalizedSubmission = finalizePublicationMessage(
		publicationTurn,
		assistant([
			{ type: "text", text: "Draft prose must not be published." },
			{
				type: "toolCall",
				id: "submit-1",
				name: "submit_grounded_answer",
				arguments: {},
			},
		]),
	);
	if (finalizedSubmission.role !== "assistant" || !("content" in finalizedSubmission)) {
		throw new Error("Expected a finalized assistant submission.");
	}
	const toolResult = await executeTool(tools, "submit_grounded_answer", {
		status: "grounded",
		sections: [{
			heading: "Answer",
			claims: [
				{
					text: "Alpha records require exact retention.",
					citations: [{
						evidenceId: firstEvidence.evidenceId,
						quote: "Alpha records require exact retention.",
					}],
				},
				{
					text: "Beta records require bounded review.",
					citations: [{
						evidenceId: secondEvidence.evidenceId,
						quote: "Beta records require bounded review.",
					}],
				},
			],
		}],
		limitations: [],
	});
	const finalAssistant = finalizePublicationMessage(
		publicationTurn,
		assistant([{ type: "text", text: "Model-authored follow-up must be replaced." }]),
	);
	if (finalAssistant.role !== "assistant") throw new Error("Expected a final assistant message.");
	const finalText = finalAssistant.content
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("");
	const visibleAssistantAnswers = [finalizedSubmission, finalAssistant].filter(
		(message) => message.role === "assistant" && "content" in message &&
			message.content.some((block) => block.type === "text" && block.text.length > 0),
	);

	expect(publicationTurn.searches()).toHaveLength(2);
	expect(finalizedSubmission.content).toEqual([expect.objectContaining({
		type: "toolCall",
		name: "submit_grounded_answer",
	})]);
	expect(toolResult.content).toEqual([
		{ type: "text", text: "Answer validated. Present the validated answer now." },
	]);
	expect(JSON.stringify(toolResult)).not.toContain("Alpha records require exact retention.");
	expect(finalAssistant.role).toBe("assistant");
	expect(finalText).toContain(`[${firstEvidence.mnemonic}]`);
	expect(finalText).toContain(`[${secondEvidence.mnemonic}]`);
	expect(finalText).not.toMatch(/ev_|run_|doc_|ver_|Source:/);
	expect(visibleAssistantAnswers).toHaveLength(1);
});

import { writeFile } from "node:fs/promises";
import { expect, it } from "vitest";
import {
	createFauxCore,
	fauxAssistantMessage,
	fauxToolCall,
	type FauxResponseFactory,
} from "@earendil-works/pi-ai/providers/faux";
import { DeterministicFakeEmbeddingProvider } from "../../src/embeddings/fake.js";
import {
	createArchivistRuntime,
	type ArchivistRuntime,
	type RuntimeSelection,
} from "../../src/pi/runtime.js";
import { makeOfflineContainer, writeFixture } from "../helpers.js";

const selection = {
	provider: "openai",
	modelId: "gpt-5.2",
	thinking: "off",
} satisfies RuntimeSelection;

async function scriptedRuntime(responses: Parameters<ReturnType<typeof createFauxCore>["setResponses"]>[0]): Promise<{
	readonly runtime: ArchivistRuntime;
	readonly faux: ReturnType<typeof createFauxCore>;
}> {
	const app = await makeOfflineContainer({ embeddings: new DeterministicFakeEmbeddingProvider() });
	await writeFile(app.layout.piAuth, JSON.stringify({ openai: { type: "api_key", key: "sk-offline-test" } }), { mode: 0o600 });
	const runtime = await createArchivistRuntime(app, app.layout.home, selection, { inMemory: true });
	const faux = createFauxCore({ provider: "test" });
	faux.setResponses(responses);
	runtime.session.agent.streamFunction = faux.streamSimple;
	return { runtime, faux };
}

function assistantTexts(runtime: ArchivistRuntime): string[] {
	return runtime.session.messages
		.filter((message) => message.role === "assistant")
		.flatMap((message) => message.content)
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map((block) => block.text);
}

function reminderCount(runtime: ArchivistRuntime): number {
	return runtime.session.messages.filter(
		(message) => message.role === "custom" && message.customType === "archivist-publication-reminder",
	).length;
}

it("deduplicates follow-up search context while accepting only the current evidence ID", async () => {
	const passage = "The launch date is April 17.";
	const app = await makeOfflineContainer({ embeddings: new DeterministicFakeEmbeddingProvider() });
	const source = await writeFixture(app.layout.home, "launch.md", `# Launch\n${passage}`);
	await app.imports.import({ paths: [source] });
	await writeFile(app.layout.piAuth, JSON.stringify({ openai: { type: "api_key", key: "sk-offline-test" } }), { mode: 0o600 });
	const runtime = await createArchivistRuntime(app, app.layout.home, selection, { inMemory: true });
	const faux = createFauxCore({ provider: "test" });
	runtime.session.agent.streamFunction = faux.streamSimple;
	let firstId = "";
	let currentId = "";
	let wireSearches: string[] = [];
	const search = () => fauxAssistantMessage(fauxToolCall("search_corpus", { question: "launch date" }));
	const submit = (evidenceId: string) => fauxAssistantMessage(fauxToolCall("submit_grounded_answer", {
		status: "grounded",
		sections: [{ heading: "Answer", claims: [{ text: passage, citations: [{ evidenceId, quote: passage }] }] }],
		limitations: [],
	}));
	faux.setResponses([
		search(),
		(context) => {
			const result = context.messages.filter((message) => message.role === "toolResult" && message.toolName === "search_corpus").at(-1);
			firstId = result?.content.filter((block) => block.type === "text").map((block) => block.text).join("\n").match(/Evidence ID: ([^\n]+)/)?.[1] ?? "";
			return submit(firstId);
		},
		fauxAssistantMessage("Untrusted prose."),
		search(),
		(context) => {
			wireSearches = context.messages.filter((message) => message.role === "toolResult" && message.toolName === "search_corpus")
				.map((message) => message.content.filter((block) => block.type === "text").map((block) => block.text).join("\n"));
			currentId = wireSearches.at(-1)?.match(/Evidence ID: ([^\n]+)/)?.[1] ?? "";
			return submit(firstId);
		},
		() => submit(currentId),
		fauxAssistantMessage("Untrusted prose."),
	]);
	try {
		await runtime.session.prompt("When is launch?");
		await runtime.session.prompt("And the launch date again?");
		expect(firstId).not.toBe("");
		expect(currentId).not.toBe("");
		expect(currentId).not.toBe(firstId);
		expect(wireSearches).toHaveLength(2);
		expect(wireSearches[0]).toContain(passage);
		expect(wireSearches[1]).not.toContain(passage);
		expect(wireSearches[1]).toContain(firstId);
		expect(wireSearches[1]).toContain(currentId);
		const results = runtime.session.messages.filter((message) => message.role === "toolResult");
		const savedSearches = results.filter((message) => message.toolName === "search_corpus");
		expect(savedSearches).toHaveLength(2);
		for (const result of savedSearches) expect(JSON.stringify(result.content)).toContain(passage);
		expect(results.filter((message) => message.toolName === "submit_grounded_answer").map((message) => message.details)).toEqual([
			expect.objectContaining({ kind: "validated_final" }),
			expect.objectContaining({ kind: "error", code: "ARCHIVIST_CITATION_EVIDENCE_INVALID" }),
			expect.objectContaining({ kind: "validated_final" }),
		]);
		expect(assistantTexts(runtime).at(-1)).toMatch(/The launch date is April 17\\\. \[[^\]]+\]/);
		expect(faux.getPendingResponseCount()).toBe(0);
	} finally {
		await runtime.dispose();
	}
});

it("applies Off from the registered settings command to the next model request without restarting", async () => {
	const passage = "The launch date is April 17.";
	const app = await makeOfflineContainer({ embeddings: new DeterministicFakeEmbeddingProvider() });
	const source = await writeFixture(app.layout.home, "launch.md", `# Launch\n${passage}`);
	await app.imports.import({ paths: [source] });
	await writeFile(app.layout.piAuth, JSON.stringify({ openai: { type: "api_key", key: "sk-offline-test" } }), { mode: 0o600 });
	const runtime = await createArchivistRuntime(app, app.layout.home, selection, { inMemory: true });
	const faux = createFauxCore({ provider: "test" });
	runtime.session.agent.streamFunction = faux.streamSimple;
	const search = () => fauxAssistantMessage(fauxToolCall("search_corpus", { question: "launch date" }));
	let beforeOff: string[] = [];
	let afterOff: string[] = [];
	const searches = (messages: Parameters<FauxResponseFactory>[0]["messages"]) => messages
		.filter((message) => message.role === "toolResult" && message.toolName === "search_corpus")
		.map((message) => message.content.filter((block) => block.type === "text").map((block) => block.text).join("\n"));
	const submit = (evidenceId: string) => fauxAssistantMessage(fauxToolCall("submit_grounded_answer", {
		status: "grounded",
		sections: [{ heading: "Answer", claims: [{ text: passage, citations: [{ evidenceId, quote: passage }] }] }],
		limitations: [],
	}));
	faux.setResponses([
		search(),
		(context) => submit(searches(context.messages).at(-1)?.match(/Evidence ID: ([^\n]+)/)?.[1] ?? ""),
		fauxAssistantMessage("Untrusted prose."),
		search(),
		(context) => {
			beforeOff = searches(context.messages);
			return submit(beforeOff.at(-1)?.match(/Evidence ID: ([^\n]+)/)?.[1] ?? "");
		},
		fauxAssistantMessage("Untrusted prose."),
		(context) => {
			afterOff = searches(context.messages);
			return search();
		},
		(context) => submit(searches(context.messages).at(-1)?.match(/Evidence ID: ([^\n]+)/)?.[1] ?? ""),
		fauxAssistantMessage("Untrusted prose."),
	]);
	try {
		await runtime.session.prompt("When is launch?");
		await runtime.session.prompt("And the launch date again?");
		expect(beforeOff).toHaveLength(2);
		expect(beforeOff[0]).toContain(passage);
		expect(beforeOff[1]).not.toContain(passage);
		const runner = runtime.session.extensionRunner;
		let selected = false;
		runner.setUIContext({
			...runner.getUIContext(),
			async select(title, options) {
				expect(title).toMatch(/Deduplicate retrieved passages.*On/);
				expect(options).toContain("Off");
				selected = true;
				return "Off";
			},
		});
		await runtime.session.prompt("/archivist-settings");
		expect(selected).toBe(true);
		await runtime.session.prompt("When is launch now?");
		expect(afterOff).toHaveLength(2);
		expect(afterOff[0]).toContain(passage);
		expect(afterOff[1]).toContain(passage);
		expect(faux.getPendingResponseCount()).toBe(0);
	} finally {
		await runtime.dispose();
	}
});

it("uses the production Pi continuation for search, reminder, submission, and trusted rendering", async () => {
	const { runtime, faux } = await scriptedRuntime([
		fauxAssistantMessage(fauxToolCall("search_corpus", { question: "What evidence exists?" })),
		fauxAssistantMessage("Ordinary untrusted prose."),
		fauxAssistantMessage(fauxToolCall("submit_grounded_answer", {
			status: "no_evidence",
			sections: [],
			limitations: [],
		})),
		fauxAssistantMessage("Untrusted post-submission prose."),
	]);
	try {
		await runtime.session.prompt("Question");
		expect(assistantTexts(runtime)).toEqual(["No evidence was found in the corpus."]);
		expect(reminderCount(runtime)).toBe(1);
		expect(faux.getPendingResponseCount()).toBe(0);
	} finally {
		await runtime.dispose();
	}
});

it("safe-fails when the production reminder is ignored", async () => {
	const { runtime } = await scriptedRuntime([
		fauxAssistantMessage(fauxToolCall("search_corpus", { question: "What evidence exists?" })),
		fauxAssistantMessage("Ordinary untrusted prose."),
		fauxAssistantMessage("Reminder ignored."),
	]);
	try {
		await runtime.session.prompt("Question");
		expect(assistantTexts(runtime)).toEqual(["Archivist could not publish a validated answer."]);
		expect(reminderCount(runtime)).toBe(1);
	} finally {
		await runtime.dispose();
	}
});

it("keeps one correctable submission correction after the production reminder", async () => {
	const { runtime } = await scriptedRuntime([
		fauxAssistantMessage(fauxToolCall("search_corpus", { question: "What evidence exists?" })),
		fauxAssistantMessage("Ordinary untrusted prose."),
		fauxAssistantMessage(fauxToolCall("submit_grounded_answer", { status: "no_evidence" })),
		fauxAssistantMessage(fauxToolCall("submit_grounded_answer", {
			status: "no_evidence",
			sections: [],
			limitations: [],
		})),
		fauxAssistantMessage("Untrusted post-submission prose."),
	]);
	try {
		await runtime.session.prompt("Question");
		expect(assistantTexts(runtime)).toEqual(["No evidence was found in the corpus."]);
		expect(reminderCount(runtime)).toBe(1);
	} finally {
		await runtime.dispose();
	}
});

it("safe-fails instead of injecting a reminder across a prequeued user steer", async () => {
	let runtime: ArchivistRuntime | undefined;
	const { runtime: created, faux } = await scriptedRuntime([
		fauxAssistantMessage(fauxToolCall("search_corpus", { question: "What evidence exists?" })),
		async () => {
			await runtime?.session.steer("Next request.");
			return fauxAssistantMessage("Ordinary untrusted prose.");
		},
		fauxAssistantMessage("Unrelated next response."),
	]);
	runtime = created;
	try {
		await runtime.session.prompt("Question");
		expect(assistantTexts(runtime)).toEqual([
			"Archivist could not publish a validated answer.",
			"Unrelated next response.",
		]);
		expect(reminderCount(runtime)).toBe(0);
		expect(faux.getPendingResponseCount()).toBe(0);
	} finally {
		await runtime.dispose();
	}
});

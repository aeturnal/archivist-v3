import { writeFile } from "node:fs/promises";
import { expect, it } from "vitest";
import {
	createFauxCore,
	fauxAssistantMessage,
	fauxToolCall,
} from "../../node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/providers/faux.js";
import { DeterministicFakeEmbeddingProvider } from "../../src/embeddings/fake.js";
import {
	createArchivistRuntime,
	type ArchivistRuntime,
	type RuntimeSelection,
} from "../../src/pi/runtime.js";
import { makeOfflineContainer } from "../helpers.js";

const selection = {
	provider: "openai",
	modelId: "gpt-5",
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

import { expect, it } from "vitest";
import { Agent } from "../../node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-agent-core/dist/index.js";
import {
	createFauxCore,
	fauxAssistantMessage,
	fauxToolCall,
} from "../../node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/providers/faux.js";
import { DeterministicFakeEmbeddingProvider } from "../../src/embeddings/fake.js";
import { finalizePublicationMessage } from "../../src/pi/publication-guard.js";
import { PublicationTurn } from "../../src/pi/publication-turn.js";
import { SearchTurnGate } from "../../src/pi/search-turn-gate.js";
import { createArchivistTools } from "../../src/pi/tools.js";
import { makeOfflineContainer } from "../helpers.js";

const REMINDER = "call `submit_grounded_answer` now; use `no_evidence` if corpus evidence is insufficient or `retrieval_error` if retrieval failed.";

it("runs the Pi agent loop from search through one reminder to trusted no-evidence rendering", async () => {
	const app = await makeOfflineContainer({ embeddings: new DeterministicFakeEmbeddingProvider() });
	const turn = new PublicationTurn();
	const faux = createFauxCore({ provider: "test" });
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("search_corpus", { question: "What evidence exists?" })),
		fauxAssistantMessage("Ordinary untrusted prose."),
		fauxAssistantMessage(fauxToolCall("submit_grounded_answer", {
			status: "no_evidence",
			sections: [],
			limitations: [],
		})),
		fauxAssistantMessage("Untrusted post-submission prose."),
	]);
	const agent = new Agent({
		initialState: {
			model: faux.getModel(),
			systemPrompt: "",
			thinkingLevel: "off",
			tools: [...createArchivistTools(app, new SearchTurnGate(), turn)],
		},
		streamFn: faux.streamSimple,
	});
	const finalized: string[] = [];
	agent.subscribe(async (event) => {
		if (event.type !== "message_end" || event.message.role !== "assistant") return;
		const result = finalizePublicationMessage(turn, event.message);
		Object.assign(event.message, result);
		const text = event.message.content.find((block) => block.type === "text");
		if (text?.type === "text") finalized.push(text.text);
		if (turn.awaitingReminder()) {
			agent.steer({ role: "user", content: [{ type: "text", text: REMINDER }], timestamp: 0 });
		}
	});

	await agent.prompt("Question");

	expect(finalized).toEqual(["No evidence was found in the corpus."]);
	expect(faux.getPendingResponseCount()).toBe(0);
});

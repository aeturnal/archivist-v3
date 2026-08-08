import { expect, it } from "vitest";
import type { AssistantMessage, UserMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { SearchResponse } from "../../src/retrieval/search-service.js";
import {
	createPublicationGuard,
	finalizePublicationMessage,
} from "../../src/pi/publication-guard.js";
import { PublicationTurn } from "../../src/pi/publication-turn.js";

const usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistant(content: AssistantMessage["content"]): AssistantMessage {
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

function user(): UserMessage {
	return { role: "user", content: [{ type: "text", text: "Question" }], timestamp: 0 };
}

function recordSearch(turn: PublicationTurn): void {
	turn.recordSearch({
		kind: "success",
		queryRunId: "query-run" as SearchResponse["queryRunId"],
		results: [],
	});
}

it("removes draft prose from a grounded-answer submission but keeps its tool call", () => {
	const turn = new PublicationTurn();
	const submission = { type: "toolCall" as const, id: "submit-1", name: "submit_grounded_answer", arguments: {} };
	const message = assistant([
		{ type: "thinking", thinking: "Unvalidated private reasoning." },
		{ type: "text", text: "Draft answer that must not be published." },
		submission,
	]);

	expect(finalizePublicationMessage(turn, message)).toEqual({
		...message,
		content: [submission],
	});
});

it("removes non-submission tool calls from a grounded-answer submission", () => {
	const turn = new PublicationTurn();
	const submission = { type: "toolCall" as const, id: "submit-1", name: "submit_grounded_answer", arguments: {} };
	const message = assistant([
		submission,
		{ type: "toolCall", id: "search-1", name: "search_corpus", arguments: { question: "Question" } },
		{ type: "toolCall", id: "admin-1", name: "corpus_status", arguments: {} },
	]);

	expect(finalizePublicationMessage(turn, message)).toEqual({
		...message,
		content: [submission],
	});
});

it("replaces the next assistant response with the pending validated rendering", () => {
	const turn = new PublicationTurn();
	turn.accept("Canonical answer. [senso-udell-coarb-3389]");
	const message = assistant([{ type: "text", text: "Arbitrary assistant text." }]);

	expect(finalizePublicationMessage(turn, message)).toEqual({
		...message,
		content: [{ type: "text", text: "Canonical answer. [senso-udell-coarb-3389]" }],
	});
	expect(turn.pendingRendering()).toBeUndefined();
});

it("replaces unsubmitted prose after a search with the safe failure", () => {
	const turn = new PublicationTurn();
	recordSearch(turn);
	const message = assistant([{ type: "text", text: "Ungrounded answer." }]);

	expect(finalizePublicationMessage(turn, message)).toEqual({
		...message,
		content: [{ type: "text", text: "Archivist could not publish a validated answer." }],
	});
});

it("leaves assistant messages with ordinary tool calls unchanged", () => {
	const turn = new PublicationTurn();
	const message = assistant([
		{ type: "text", text: "Searching now." },
		{ type: "toolCall", id: "search-1", name: "search_corpus", arguments: { question: "Question" } },
	]);

	expect(finalizePublicationMessage(turn, message)).toBe(message);
});

it("resets publication state for session starts and user messages through the inline guard", async () => {
	const turn = new PublicationTurn();
	const handlers = new Map<string, Array<(event: never, context: never) => unknown>>();
	const guard = createPublicationGuard(turn);
	const pi = {
		on(event: string, handler: (event: never, context: never) => unknown) {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		},
	} as unknown as ExtensionAPI;
	guard.factory(pi);
	const sessionStart = handlers.get("session_start")?.[0];
	const messageStart = handlers.get("message_start")?.[0];
	if (sessionStart === undefined || messageStart === undefined) {
		throw new Error("Expected publication-guard lifecycle handlers.");
	}

	recordSearch(turn);
	turn.accept("Validated answer.");
	await sessionStart({ type: "session_start", reason: "startup" } as never, undefined as never);
	await sessionStart({ type: "session_start", reason: "startup" } as never, undefined as never);
	expect(turn.hasSearches()).toBe(false);
	expect(turn.pendingRendering()).toBeUndefined();

	recordSearch(turn);
	turn.accept("Validated answer.");
	await messageStart({ type: "message_start", message: user() } as never, undefined as never);
	await messageStart({ type: "message_start", message: user() } as never, undefined as never);
	expect(turn.hasSearches()).toBe(false);
	expect(turn.pendingRendering()).toBeUndefined();
});

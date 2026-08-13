import { expect, it } from "vitest";
import type {
	ExtensionAPI,
	MarkdownTransformContext,
	MarkdownTransformer,
	MessageEndEvent,
} from "@earendil-works/pi-coding-agent";
import type { SearchResponse } from "../../src/retrieval/search-service.js";
import {
	createPublicationGuard,
	finalizePublicationMessage,
	transformPublicationMarkdown,
} from "../../src/pi/publication-guard.js";
import { PublicationTurn } from "../../src/pi/publication-turn.js";

type FinalizedMessage = MessageEndEvent["message"];
type AssistantMessage = Extract<FinalizedMessage, { role: "assistant" }>;
type UserMessage = Extract<FinalizedMessage, { role: "user" }>;

const usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistant(
	content: AssistantMessage["content"],
	overrides: Partial<Pick<AssistantMessage, "stopReason" | "errorMessage">> = {},
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "openai",
		model: "gpt-5",
		usage,
		stopReason: "stop",
		timestamp: 0,
		...overrides,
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
	], { stopReason: "toolUse" });

	expect(finalizePublicationMessage(turn, message)).toEqual({
		...message,
		content: [submission],
	});
});

it.each(["error", "aborted", "length"] as const)(
	"replaces a failed first submission without executing its tool call (%s)", (stopReason) => {
		const turn = new PublicationTurn();
		const submission = {
			type: "toolCall" as const,
			id: "submit-1",
			name: "submit_grounded_answer",
			arguments: {},
		};
		const message = assistant([
			{ type: "text", text: "Draft answer that must not be published." },
			submission,
		], {
			stopReason,
			errorMessage: "The provider did not finish this tool call.",
		});

		const result = finalizePublicationMessage(turn, message);
		const { errorMessage: _errorMessage, ...messageWithoutError } = message;
		expect(result).toEqual({
			...messageWithoutError,
			stopReason: "stop",
			content: [{ type: "text", text: "Archivist could not publish a validated answer." }],
		});
		expect(result).not.toHaveProperty("errorMessage");
		expect(turn.isComplete()).toBe(true);
	},
);

it("keeps only the first submission call from the first mixed submission message", () => {
	const turn = new PublicationTurn();
	const submission = { type: "toolCall" as const, id: "submit-1", name: "submit_grounded_answer", arguments: {} };
	const message = assistant([
		submission,
		{ type: "toolCall", id: "submit-2", name: "submit_grounded_answer", arguments: {} },
		{ type: "toolCall", id: "search-1", name: "search_corpus", arguments: { question: "Question" } },
		{ type: "toolCall", id: "admin-1", name: "corpus_status", arguments: {} },
	]);

	expect(finalizePublicationMessage(turn, message)).toEqual({
		...message,
		content: [submission],
	});
});

it("replaces the next assistant response with the pending validated rendering once", () => {
	const turn = new PublicationTurn();
	turn.finalizeSubmission();
	turn.beginSubmission();
	turn.accept("Canonical answer. [senso-udell-coarb-3389]");
	const message = assistant([
		{ type: "text", text: "Arbitrary assistant text." },
		{ type: "toolCall", id: "admin-1", name: "rebuild_corpus", arguments: { confirmed: true } },
	]);

	expect(finalizePublicationMessage(turn, message)).toEqual({
		...message,
		content: [{ type: "text", text: "Canonical answer. [senso-udell-coarb-3389]" }],
	});
	expect(turn.pendingRendering()).toBeUndefined();
	expect(turn.isComplete()).toBe(true);

	const laterSubmission = assistant([{
		type: "toolCall",
		id: "submit-late",
		name: "submit_grounded_answer",
		arguments: {},
	}]);
	expect(finalizePublicationMessage(turn, laterSubmission)).toEqual({
		...laterSubmission,
		content: [],
	});
});

it.each(["error", "aborted", "length"] as const)(
	"normalizes metadata for trusted validated rendering when guarded replacement runs (%s)", (stopReason) => {
		const turn = new PublicationTurn();
		turn.finalizeSubmission();
		turn.beginSubmission();
		const canonical = "Canonical answer. [senso-udell-coarb-3389]";
		turn.accept(canonical);
		const message = assistant(
			[{ type: "text", text: "Arbitrary untrusted assistant prose." }],
			{
				stopReason,
				errorMessage: "Provider returned error details.",
			},
		);

		const result = finalizePublicationMessage(turn, message);
		const { errorMessage: _errorMessage, ...messageWithoutError } = message;
		expect(result).toEqual({
			...messageWithoutError,
			stopReason: "stop",
			content: [{ type: "text", text: canonical }],
		});
		expect(result).not.toHaveProperty("errorMessage");
	},
);

it("strips displayable error metadata from a safe-failure replacement", () => {
	const turn = new PublicationTurn();
	recordSearch(turn);
	const message = assistant(
		[{ type: "text", text: "Untrusted draft response." }],
		{ stopReason: "length", errorMessage: "Request exceeded provider truncation limit." },
	);

	const result = finalizePublicationMessage(turn, message);
	const { errorMessage: _errorMessage, ...messageWithoutError } = message;
	expect(result).toEqual({
		...messageWithoutError,
		stopReason: "stop",
		content: [{ type: "text", text: "Archivist could not publish a validated answer." }],
	});
	expect(result).not.toHaveProperty("errorMessage");
});

it.each(["error", "aborted", "length"] as const)(
	"normalizes repeated submissions on completed turns as empty output (%s)",
	(stopReason) => {
		const turn = new PublicationTurn();
		turn.finalizeSubmission();
		turn.complete();
		const message = assistant(
			[{ type: "toolCall", id: "submit-late", name: "submit_grounded_answer", arguments: {} }],
			{ stopReason, errorMessage: "Provider aborted while saving tool call." },
		);

		const result = finalizePublicationMessage(turn, message);
		const { errorMessage: _errorMessage, ...messageWithoutError } = message;
		expect(result).toEqual({
			...messageWithoutError,
			stopReason: "stop",
			content: [],
		});
		expect(result).not.toHaveProperty("errorMessage");
		if (result.role !== "assistant") {
			throw new Error("Expected an assistant message.");
		}
		expect(result.content).toHaveLength(0);
		expect(turn.isComplete()).toBe(true);
	},
);

it("keeps one reminder turn open after unsubmitted prose following a search", () => {
	const turn = new PublicationTurn();
	recordSearch(turn);
	const message = assistant([{ type: "text", text: "Ungrounded answer." }]);

	expect(finalizePublicationMessage(turn, message)).toEqual({
		...message,
		content: [],
	});
});

it("safe-fails when the one reminder turn ends without a submission", () => {
	const turn = new PublicationTurn();
	recordSearch(turn);
	finalizePublicationMessage(turn, assistant([{ type: "text", text: "Ungrounded answer." }]));
	const reminderIgnored = assistant([{ type: "text", text: "Still ungrounded." }]);

	expect(finalizePublicationMessage(turn, reminderIgnored)).toEqual({
		...reminderIgnored,
		content: [{ type: "text", text: "Archivist could not publish a validated answer." }],
	});
});

it.each(["error", "aborted", "length"] as const)(
	"does not open a reminder after a stopped corpus turn (%s)",
	(stopReason) => {
		const turn = new PublicationTurn();
		recordSearch(turn);
		const message = assistant([{ type: "text", text: "Ungrounded answer." }], { stopReason });

		expect(finalizePublicationMessage(turn, message)).toEqual({
			...message,
			stopReason: "stop",
			content: [{ type: "text", text: "Archivist could not publish a validated answer." }],
		});
	},
);

it("enforces safe failure after a no-search submission that cannot render", () => {
	const turn = new PublicationTurn();
	const submission = assistant([{
		type: "toolCall",
		id: "submit-invalid",
		name: "submit_grounded_answer",
		arguments: {},
	}]);

	expect(finalizePublicationMessage(turn, submission)).toEqual(submission);
	expect(turn.requiresEnforcement()).toBe(true);

	const streamingAssistant = {
		messageType: "assistant" as const,
		isStreaming: true,
		availableWidth: 80,
	};
	expect(transformPublicationMarkdown("Uncited draft.", streamingAssistant)).toBe("");
	expect(transformPublicationMarkdown("Private reasoning.", {
		...streamingAssistant,
		messageType: "assistant-thinking",
	})).toBe("");

	const followUp = assistant([{ type: "text", text: "Uncited follow-up." }]);
	expect(finalizePublicationMessage(turn, followUp)).toEqual({
		...followUp,
		content: [{ type: "text", text: "Archivist could not publish a validated answer." }],
	});
	expect(turn.isComplete()).toBe(true);
});

it.each([
	{
		name: "corpus status",
		call: { type: "toolCall" as const, id: "status-1", name: "corpus_status", arguments: {} },
	},
	{
		name: "evidence read",
		call: {
			type: "toolCall" as const,
			id: "read-1",
			name: "read_evidence",
			arguments: { queryRunId: "query-run", evidenceId: "evidence-1" },
		},
	},
])("safe-fails immediately instead of executing $name after a failed submission", ({ call }) => {
	const turn = new PublicationTurn();
	turn.finalizeSubmission();
	const message = assistant([
		{ type: "thinking", thinking: "Unvalidated private reasoning." },
		{ type: "text", text: "Draft follow-up should not be published." },
		call,
	], { stopReason: "toolUse" });

	const result = finalizePublicationMessage(turn, message);
	expect(result).toEqual({
		...message,
		stopReason: "stop",
		content: [{ type: "text", text: "Archivist could not publish a validated answer." }],
	});
	if (result.role !== "assistant") throw new Error("Expected an assistant message.");
	expect(result.content.filter((block) => block.type === "toolCall")).toEqual([]);
	expect(turn.isComplete()).toBe(true);
});

it.each(["error", "aborted", "length"] as const)(
	"replaces a failed post-submission tool message without executing its calls (%s)", (stopReason) => {
		const turn = new PublicationTurn();
		turn.finalizeSubmission();
		const status = {
			type: "toolCall" as const,
			id: "status-1",
			name: "corpus_status",
			arguments: {},
		};
		const message = assistant([
			{ type: "text", text: "Draft follow-up should not be published." },
			status,
		], {
			stopReason,
			errorMessage: "The provider did not finish this tool call.",
		});

		const result = finalizePublicationMessage(turn, message);
		const { errorMessage: _errorMessage, ...messageWithoutError } = message;
		expect(result).toEqual({
			...messageWithoutError,
			stopReason: "stop",
			content: [{ type: "text", text: "Archivist could not publish a validated answer." }],
		});
		expect(result).not.toHaveProperty("errorMessage");
		expect(turn.isComplete()).toBe(true);
	},
);

it("observes stale and schema-invalid finalized read attempts without removing them", () => {
	const turn = new PublicationTurn();
	const staleRead = {
		type: "toolCall" as const,
		id: "read-stale",
		name: "read_evidence",
		arguments: { queryRunId: "prior-run", evidenceId: "prior-evidence" },
	};
	const invalidRead = {
		type: "toolCall" as const,
		id: "read-invalid",
		name: "read_evidence",
		arguments: { queryRunId: "", evidenceId: "" },
	};
	const readAttempt = assistant([
		{ type: "text", text: "Draft prose." },
		staleRead,
		invalidRead,
	]);

	expect(finalizePublicationMessage(turn, readAttempt)).toBe(readAttempt);
	expect(turn.requiresEnforcement()).toBe(true);

	const retry = assistant([
		{ type: "toolCall", id: "search-retry", name: "search_corpus", arguments: { question: "Retry" } },
		{ ...staleRead, id: "read-retry" },
	]);
	expect(finalizePublicationMessage(turn, retry)).toBe(retry);

	const followUp = assistant([{ type: "text", text: "Uncited follow-up." }]);
	expect(finalizePublicationMessage(turn, followUp)).toEqual({
		...followUp,
		content: [],
	});

	turn.reset();
	expect(turn.requiresEnforcement()).toBe(false);
	const nextRequest = assistant([{ type: "text", text: "Ordinary answer." }]);
	expect(finalizePublicationMessage(turn, nextRequest)).toBe(nextRequest);
});

it.each([
	{
		name: "ingest",
		content: [{
			type: "toolCall" as const,
			id: "ingest-1",
			name: "ingest_documents",
			arguments: { paths: ["fixture.md"], confirmReplacement: false },
		}],
	},
	{
		name: "confirmed removal",
		content: [{
			type: "toolCall" as const,
			id: "remove-1",
			name: "remove_documents",
			arguments: { mnemonics: ["senso-udell-coarb-3389"], confirmed: true },
		}],
	},
	{
		name: "mixed preparatory and built-in calls",
		content: [
			{ type: "toolCall" as const, id: "search-1", name: "search_corpus", arguments: { question: "Question" } },
			{ type: "toolCall" as const, id: "bash-1", name: "bash", arguments: { command: "touch side-effect" } },
		],
	},
])("removes every Pi-selectable tool call and safe-fails for post-search $name", ({ content }) => {
	const turn = new PublicationTurn();
	recordSearch(turn);
	const message = assistant(content, { stopReason: "toolUse" });

	const result = finalizePublicationMessage(turn, message);
	expect(result).toEqual({
		...message,
		stopReason: "stop",
		content: [{ type: "text", text: "Archivist could not publish a validated answer." }],
	});
	if (result.role !== "assistant") throw new Error("Expected an assistant message.");
	// Pi 0.84.1 selects calls from finalized content after message_end handlers finish.
	expect(result.content.filter((block) => block.type === "toolCall")).toEqual([]);
	expect(turn.isComplete()).toBe(true);
});

it("blocks later tools and output after the request completes", () => {
	const turn = new PublicationTurn();
	recordSearch(turn);
	const failure = assistant([{ type: "text", text: "Unvalidated answer." }]);
	finalizePublicationMessage(turn, failure);
	finalizePublicationMessage(turn, assistant([{ type: "text", text: "Reminder ignored." }]));
	expect(turn.isComplete()).toBe(true);
	const later = assistant([
		{ type: "text", text: "Late output." },
		{ type: "toolCall", id: "rebuild-late", name: "rebuild_corpus", arguments: { confirmed: true } },
	], { stopReason: "toolUse" });

	expect(finalizePublicationMessage(turn, later)).toEqual({
		...later,
		stopReason: "stop",
		content: [],
	});
});

it("passes finalized no-submission assistant output through unchanged", () => {
	const turn = new PublicationTurn();
	const message = assistant([{ type: "text", text: "Ordinary answer." }]);

	expect(finalizePublicationMessage(turn, message)).toBe(message);
	expect(transformPublicationMarkdown("Ordinary draft.", {
		messageType: "assistant",
		isStreaming: false,
		availableWidth: 80,
	})).toBe("Ordinary draft.");
});

it("hides streamed assistant markdown before enforcement is known", () => {
	const turn = new PublicationTurn();
	turn.reset();

	expect(transformPublicationMarkdown("Prose draft before submission appears", {
		messageType: "assistant",
		isStreaming: true,
		availableWidth: 80,
	})).toBe("");
	expect(transformPublicationMarkdown("Thinking prose before submission appears", {
		messageType: "assistant-thinking",
		isStreaming: true,
		availableWidth: 80,
	})).toBe("");
	expect(transformPublicationMarkdown("User prompt", {
		messageType: "user",
		isStreaming: true,
		availableWidth: 80,
	})).toBe("User prompt");
});

it.each(["error", "aborted", "length"] as const)(
	"safe-fails a stopped all-preparatory message while enforcement is active (%s)",
	(stopReason) => {
		const turn = new PublicationTurn();
		recordSearch(turn);
		const message = assistant(
			[
				{ type: "toolCall", id: "search-1", name: "search_corpus", arguments: { question: "Question" } },
				{
					type: "toolCall",
					id: "read-1",
					name: "read_evidence",
					arguments: { queryRunId: "query-run", evidenceId: "evidence-1" },
				},
			],
			{
				stopReason,
				errorMessage: "Provider warning: toolUse in progress",
			},
		);

		const result = finalizePublicationMessage(turn, message);
		const { errorMessage: _errorMessage, ...messageWithoutError } = message;
		expect(result).toEqual({
			...messageWithoutError,
			stopReason: "stop",
			content: [{ type: "text", text: "Archivist could not publish a validated answer." }],
		});
		expect(result).not.toHaveProperty("errorMessage");
		if (result.role !== "assistant") {
			throw new Error("Expected an assistant message.");
		}
		expect(result.content.filter((block) => block.type === "toolCall")).toEqual([]);
		expect(turn.isComplete()).toBe(true);
	},
);

it("keeps preparatory calls unchanged for safe stop reasons while enforcement is active", () => {
	const turn = new PublicationTurn();
	recordSearch(turn);
	const message = assistant([
		{ type: "toolCall", id: "search-1", name: "search_corpus", arguments: { question: "Question" } },
		{
			type: "toolCall",
			id: "read-1",
			name: "read_evidence",
			arguments: { queryRunId: "query-run", evidenceId: "evidence-1" },
		},
	], { stopReason: "toolUse" });

	expect(finalizePublicationMessage(turn, message)).toBe(message);
	expect(turn.isComplete()).toBe(false);
});

it.each(["error", "aborted", "length"] as const)(
	"leaves ordinary unenforced tool calls unchanged on unsafe stop reasons (%s)",
	(stopReason) => {
		const turn = new PublicationTurn();
		const message = assistant([
			{ type: "toolCall", id: "search-1", name: "search_corpus", arguments: { question: "Question" } },
		], {
			stopReason,
			errorMessage: "Provider warning: toolUse in progress",
		});

		expect(finalizePublicationMessage(turn, message)).toBe(message);
		expect(turn.isComplete()).toBe(false);
	},
);

it("suppresses post-search streaming assistant markdown at the renderer boundary", () => {
	const turn = new PublicationTurn();
	const handlers = new Map<string, Array<(event: never, context: never) => unknown>>();
	let markdownTransformer: MarkdownTransformer | undefined;
	const guard = createPublicationGuard(turn);
	const pi = {
		on(event: string, handler: (event: never, context: never) => unknown) {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		},
		registerMarkdownTransformer(transformer: MarkdownTransformer) {
			markdownTransformer = transformer;
		},
	} as unknown as ExtensionAPI;
	if (typeof guard === "function") guard(pi);
	else guard.factory(pi);

	const renderMarkdown = (markdown: string, context: MarkdownTransformContext): string =>
		markdownTransformer?.(markdown, context) ?? markdown;
	const streamingAssistant = {
		messageType: "assistant" as const,
		isStreaming: true,
		availableWidth: 80,
	};

	expect(renderMarkdown("Ordinary draft.", streamingAssistant)).toBe("");
	expect(renderMarkdown("Ordinary reasoning.", {
		...streamingAssistant,
		messageType: "assistant-thinking",
	})).toBe("");

	recordSearch(turn);
	expect(renderMarkdown("Corpus draft.", streamingAssistant)).toBe("");
	expect(renderMarkdown("Corpus reasoning.", { ...streamingAssistant, messageType: "assistant-thinking" })).toBe("");
	expect(renderMarkdown("Validated answer.", { ...streamingAssistant, isStreaming: false })).toBe("Validated answer.");
	expect(renderMarkdown("Question", { ...streamingAssistant, messageType: "user" })).toBe("Question");
});

it("queues exactly the narrow reminder through Pi continuation", async () => {
	const turn = new PublicationTurn();
	const handlers = new Map<string, Array<(event: never, context: never) => unknown>>();
	const sent: unknown[][] = [];
	const guard = createPublicationGuard(turn);
	const pi = {
		on(event: string, handler: (event: never, context: never) => unknown) {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		},
		registerMarkdownTransformer() {},
		sendMessage: async (...args: unknown[]) => { sent.push(args); },
	} as unknown as ExtensionAPI;
	if (typeof guard === "function") guard(pi);
	else guard.factory(pi);
	const messageEnd = handlers.get("message_end")?.[0];
	if (messageEnd === undefined) throw new Error("Expected publication-guard message handler.");

	recordSearch(turn);
	await messageEnd({ type: "message_end", message: assistant([{ type: "text", text: "Ordinary prose." }]) } as never, { hasPendingMessages: () => false } as never);
	expect(sent).toEqual([[
		{
			customType: "archivist-publication-reminder",
			content: "call `submit_grounded_answer` now; use `no_evidence` if corpus evidence is insufficient or `retrieval_error` if retrieval failed.",
			display: false,
		},
		{ deliverAs: "steer" },
	]]);

	await messageEnd({ type: "message_end", message: assistant([{ type: "text", text: "Reminder ignored." }]) } as never, { hasPendingMessages: () => false } as never);
	expect(sent).toHaveLength(1);
});

it("resets publication state for session starts and user messages through the inline guard", async () => {
	const turn = new PublicationTurn();
	const handlers = new Map<string, Array<(event: never, context: never) => unknown>>();
	const guard = createPublicationGuard(turn);
	const pi = {
		on(event: string, handler: (event: never, context: never) => unknown) {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		},
		registerMarkdownTransformer() {},
	} as unknown as ExtensionAPI;
	if (typeof guard === "function") guard(pi);
	else guard.factory(pi);
	const sessionStart = handlers.get("session_start")?.[0];
	const messageStart = handlers.get("message_start")?.[0];
	if (sessionStart === undefined || messageStart === undefined) {
		throw new Error("Expected publication-guard lifecycle handlers.");
	}

	recordSearch(turn);
	turn.finalizeSubmission();
	turn.beginSubmission();
	turn.accept("Validated answer.");
	turn.complete();
	await sessionStart({ type: "session_start", reason: "startup" } as never, undefined as never);
	await sessionStart({ type: "session_start", reason: "startup" } as never, undefined as never);
	expect(turn.hasSearches()).toBe(false);
	expect(turn.pendingRendering()).toBeUndefined();
	expect(turn.requiresEnforcement()).toBe(false);
	expect(turn.isComplete()).toBe(false);

	recordSearch(turn);
	turn.finalizeSubmission();
	turn.beginSubmission();
	turn.accept("Validated answer.");
	turn.complete();
	await messageStart({ type: "message_start", message: user() } as never, undefined as never);
	await messageStart({ type: "message_start", message: user() } as never, undefined as never);
	expect(turn.hasSearches()).toBe(false);
	expect(turn.pendingRendering()).toBeUndefined();
	expect(turn.requiresEnforcement()).toBe(false);
	expect(turn.isComplete()).toBe(false);
});

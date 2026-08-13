import type {
	InlineExtension,
	MarkdownTransformContext,
	MessageEndEvent,
} from "@earendil-works/pi-coding-agent";
import { PublicationTurn } from "./publication-turn.js";

const SAFE_FAILURE = "Archivist could not publish a validated answer.";

type FinalizedMessage = MessageEndEvent["message"];

type FinalizedAssistantMessage = Extract<FinalizedMessage, { role: "assistant" }>;

function groundedAnswerSubmission(
	message: FinalizedAssistantMessage,
): FinalizedAssistantMessage["content"][number] | undefined {
	return message.content.find(
		(block) => block.type === "toolCall" && block.name === "submit_grounded_answer",
	);
}

function hasToolCall(message: FinalizedAssistantMessage): boolean {
	return message.content.some((block) => block.type === "toolCall");
}

function hasEvidenceReadCall(message: FinalizedAssistantMessage): boolean {
	return message.content.some(
		(block) => block.type === "toolCall" && block.name === "read_evidence",
	);
}

function hasOnlyPreparatoryToolCalls(message: FinalizedAssistantMessage): boolean {
	return message.content.every(
		(block) =>
			block.type !== "toolCall" ||
			block.name === "search_corpus" ||
			block.name === "read_evidence",
	);
}

// Pi agent-core skips error and aborted messages, and marks length-stopped tool calls failed.
function hasUnsafeToolExecutionStopReason(message: FinalizedAssistantMessage): boolean {
	return (
		message.stopReason === "error" ||
		message.stopReason === "aborted" ||
		message.stopReason === "length"
	);
}

function replaceContentForPublication(
	message: FinalizedAssistantMessage,
	content: FinalizedAssistantMessage["content"],
): FinalizedAssistantMessage {
	const { errorMessage: _errorMessage, ...messageWithoutError } = message;
	return {
		...messageWithoutError,
		stopReason: "stop",
		content,
	};
}

export function finalizePublicationMessage(
	turn: PublicationTurn,
	message: FinalizedMessage,
): FinalizedMessage {
	if (message.role !== "assistant") return message;

	if (message.stopReason === "error") turn.recordProviderFailure();
	if (hasEvidenceReadCall(message)) turn.recordEvidenceReadAttempt();

	const pendingRendering = turn.pendingRendering();
	if (pendingRendering !== undefined) {
		turn.complete();
		return replaceContentForPublication(message, [{ type: "text", text: pendingRendering }]);
	}

	const submission = groundedAnswerSubmission(message);
	if (turn.awaitingCorrection() && submission === undefined) {
		turn.complete();
		return replaceContentForPublication(message, [{ type: "text", text: SAFE_FAILURE }]);
	}

	if (submission !== undefined) {
		if (turn.isComplete()) {
			return replaceContentForPublication(message, []);
		}
		if (hasUnsafeToolExecutionStopReason(message)) {
			turn.complete();
			return replaceContentForPublication(message, [{ type: "text", text: SAFE_FAILURE }]);
		}
		if (turn.finalizeSubmission()) {
			return { ...message, content: [submission] };
		}
		turn.complete();
		return replaceContentForPublication(message, [{ type: "text", text: SAFE_FAILURE }]);
	}

	if (turn.isComplete()) return replaceContentForPublication(message, []);

	if (turn.hasSubmissionAttempt()) {
		turn.complete();
		return replaceContentForPublication(message, [{ type: "text", text: SAFE_FAILURE }]);
	}

	if (hasToolCall(message)) {
		const requiresEnforcement = turn.requiresEnforcement();
		const hasOnlyPreparatoryTools = hasOnlyPreparatoryToolCalls(message);
		if (
			requiresEnforcement &&
			hasOnlyPreparatoryTools &&
			hasUnsafeToolExecutionStopReason(message)
		) {
			turn.complete();
			return replaceContentForPublication(message, [{
				type: "text",
				text: SAFE_FAILURE,
			}]);
		}
		if (!requiresEnforcement || hasOnlyPreparatoryTools) {
			return message;
		}
		turn.complete();
		return replaceContentForPublication(message, [{ type: "text", text: SAFE_FAILURE }]);
	}

	if (turn.requiresEnforcement()) {
		turn.complete();
		return replaceContentForPublication(message, [{ type: "text", text: SAFE_FAILURE }]);
	}

	return message;
}

export function transformPublicationMarkdown(
	markdown: string,
	context: MarkdownTransformContext,
): string {
	if (
		context.isStreaming &&
		(context.messageType === "assistant" || context.messageType === "assistant-thinking")
	) {
		return "";
	}

	return markdown;
}

export function createPublicationGuard(turn: PublicationTurn): InlineExtension {
	return {
		name: "archivist-publication-guard",
		hidden: true,
		factory(pi) {
			pi.registerMarkdownTransformer((markdown, context) =>
				transformPublicationMarkdown(markdown, context),
			);
			pi.on("session_start", () => {
				turn.reset();
			});
			pi.on("message_start", (event) => {
				if (event.message.role === "user") turn.reset();
			});
			pi.on("message_end", (event) => ({
				message: finalizePublicationMessage(turn, event.message),
			}));
		},
	};
}

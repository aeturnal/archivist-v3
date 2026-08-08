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

function ordinaryToolCalls(
	message: FinalizedAssistantMessage,
): FinalizedAssistantMessage["content"] {
	return message.content.filter((block) => block.type === "toolCall");
}

export function finalizePublicationMessage(
	turn: PublicationTurn,
	message: FinalizedMessage,
): FinalizedMessage {
	if (message.role !== "assistant") return message;

	const pendingRendering = turn.pendingRendering();
	if (pendingRendering !== undefined) {
		turn.complete();
		return {
			...message,
			content: [{ type: "text", text: pendingRendering }],
		};
	}

	const submission = groundedAnswerSubmission(message);
	if (submission !== undefined) {
		if (turn.isComplete()) {
			return { ...message, content: [] };
		}
		if (turn.finalizeSubmission()) {
			return { ...message, content: [submission] };
		}
		turn.complete();
		return {
			...message,
			content: [{ type: "text", text: SAFE_FAILURE }],
		};
	}

	if (turn.hasSubmissionAttempt() && hasToolCall(message)) {
		if (turn.isComplete()) return { ...message, content: [] };
		return {
			...message,
			content: ordinaryToolCalls(message),
		};
	}

	if (hasToolCall(message)) return message;

	if (turn.requiresEnforcement()) {
		if (turn.isComplete()) return { ...message, content: [] };
		turn.complete();
		return {
			...message,
			content: [{ type: "text", text: SAFE_FAILURE }],
		};
	}

	return message;
}

export function transformPublicationMarkdown(
	turn: PublicationTurn,
	markdown: string,
	context: MarkdownTransformContext,
): string {
	if (
		turn.requiresEnforcement() &&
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
				transformPublicationMarkdown(turn, markdown, context),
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

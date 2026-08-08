import type {
	InlineExtension,
	MarkdownTransformContext,
	MessageEndEvent,
} from "@earendil-works/pi-coding-agent";
import { PublicationTurn } from "./publication-turn.js";

const SAFE_FAILURE = "Archivist could not publish a validated answer.";

type FinalizedMessage = MessageEndEvent["message"];

type FinalizedAssistantMessage = Extract<FinalizedMessage, { role: "assistant" }>;

function isGroundedAnswerSubmission(message: FinalizedAssistantMessage): boolean {
	return message.content.some(
		(block) => block.type === "toolCall" && block.name === "submit_grounded_answer",
	);
}

function hasToolCall(message: FinalizedAssistantMessage): boolean {
	return message.content.some((block) => block.type === "toolCall");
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

	if (isGroundedAnswerSubmission(message)) {
		return {
			...message,
			content: message.content.filter(
				(block) => block.type === "toolCall" && block.name === "submit_grounded_answer",
			),
		};
	}

	if (hasToolCall(message)) return message;

	if (turn.hasSearches()) {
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
		turn.hasSearches() &&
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

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { renderEvidence, searchHeader } from "./tools.js";

type Evidence = Parameters<typeof renderEvidence>[0] & { readonly chunkId: string };

function isEvidence(value: unknown): value is Evidence {
	if (typeof value !== "object" || value === null) return false;
	const item = value as Record<string, unknown>;
	return ["chunkId", "mnemonic", "evidenceId", "displayName", "heading", "text"]
		.every((key) => typeof item[key] === "string");
}

export function deduplicateEvidenceContext(messages: AgentMessage[]): AgentMessage[] {
	const seen = new Map<string, Map<string, { run: string; id: string; position: number }>>();
	return messages.map((message) => {
		if (message.role !== "toolResult" || message.toolName !== "search_corpus" || message.isError !== false ||
			!Array.isArray(message.content) || message.content.length !== 1 || message.content[0]?.type !== "text") return message;
		const details: unknown = message.details;
		if (typeof details !== "object" || details === null) return message;
		const data = details as Record<string, unknown>;
		if (data.kind !== "search" || data.outcome !== "success" || typeof data.queryRunId !== "string" ||
			typeof data.searchCount !== "number" || !Number.isInteger(data.searchCount) ||
			typeof data.searchLimit !== "number" || !Number.isInteger(data.searchLimit) ||
			!Array.isArray(data.evidence) || !data.evidence.every(isEvidence)) return message;
		const items: Evidence[] = data.evidence;
		const header = searchHeader(data.searchCount, data.searchLimit, data.queryRunId);
		const body = items.map(renderEvidence).join("\n\n");
		if (message.content[0].text !== (body ? `${header}\n\n${body}` : header)) return message;
		let changed = false;
		const rendered = items.map((item, index) => {
			let texts = seen.get(item.chunkId);
			if (texts === undefined) {
				texts = new Map();
				seen.set(item.chunkId, texts);
			}
			const earlier = texts.get(item.text);
			if (earlier === undefined) {
				texts.set(item.text, { run: data.queryRunId as string, id: item.evidenceId, position: index + 1 });
				return renderEvidence(item);
			}
			changed = true;
			return renderEvidence({ ...item, text: `Passage text appears earlier under ${earlier.id} in query run ${earlier.run}, evidence item ${earlier.position}. For this answer, cite ${item.evidenceId} from the current search (query run ${data.queryRunId}, evidence item ${index + 1}).` });
		});
		if (!changed) return message;
		return { ...message, content: [{ ...message.content[0], text: `${header}\n\n${rendered.join("\n\n")}` }] };
	});
}

export function createEvidenceContextExtension(isEnabled: () => boolean): InlineExtension {
	return {
		name: "archivist-evidence-context",
		hidden: true,
		factory(pi) {
			pi.on("context", (event) => isEnabled() ? { messages: deduplicateEvidenceContext(event.messages) } : undefined);
		},
	};
}

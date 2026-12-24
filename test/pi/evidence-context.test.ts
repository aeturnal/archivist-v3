import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createEvidenceContextExtension, deduplicateEvidenceContext } from "../../src/pi/evidence-context.js";

type Evidence = { chunkId: string; mnemonic: string; evidenceId: string; displayName: string; heading: string; text: string };
const evidence = (evidenceId: string, overrides: Partial<Evidence> = {}): Evidence => ({
	chunkId: "chunk-1", mnemonic: "doc", evidenceId, displayName: "Document", heading: "Section", text: "The original passage.", ...overrides,
});
function search(run: string, items: Evidence[]): AgentMessage {
	const header = `Search 1 of 3\nQuery Run ID: ${run}`;
	const body = items.map((item) => `Citation: [${item.mnemonic}]\nEvidence ID: ${item.evidenceId}\nDocument: ${item.displayName}\nHeading: ${item.heading}\n${item.text}`).join("\n\n");
	return { role: "toolResult", toolCallId: `call-${run}`, toolName: "search_corpus", content: [{ type: "text", text: body ? `${header}\n\n${body}` : header }], details: { kind: "search", outcome: "success", queryRunId: run, searchCount: 1, searchLimit: 3, evidence: items }, isError: false, timestamp: 0 };
}
function text(message: AgentMessage): string {
	if (message.role !== "toolResult" || message.content[0]?.type !== "text") throw new Error("not a text result");
	return message.content[0].text;
}

describe("deduplicateEvidenceContext", () => {
	it("retains the first body and fresh metadata while referencing the earlier run and ID without mutating input", () => {
		const messages = [search("run-1", [evidence("old")]), search("run-2", [evidence("new")])];
		const original = structuredClone(messages);
		const output = deduplicateEvidenceContext(messages);
		expect(messages).toEqual(original);
		expect(output[0]).toEqual(messages[0]);
		expect(text(output[1]!)).toContain("Search 1 of 3\nQuery Run ID: run-2\n\nCitation: [doc]\nEvidence ID: new\nDocument: Document\nHeading: Section\n");
		expect(text(output[1]!)).not.toContain("The original passage.");
		expect(text(output[1]!)).toMatch(/run-1/);
		expect(text(output[1]!)).toMatch(/old/);
		expect(text(output[1]!)).toMatch(/cite.*new/i);
		expect((output[1] as any).details).toEqual((messages[1] as any).details);
	});
	it("keeps an appended context prefix stable and restores a body if the first result is absent or edited", () => {
		const first = search("run-1", [evidence("old")]);
		const second = search("run-2", [evidence("new")]);
		const prior = deduplicateEvidenceContext([first, second]);
		expect(deduplicateEvidenceContext([first, second, search("run-3", [evidence("third")])]).slice(0, 2)).toEqual(prior);
		expect(deduplicateEvidenceContext([second])).toEqual([second]);
		const edited = { ...first, content: [{ type: "text" as const, text: "edited" }] } as AgentMessage;
		expect(deduplicateEvidenceContext([edited, second])).toEqual([edited, second]);
	});
	it("distinguishes same-run aliases and preserves neighboring unique chunks and changed text", () => {
		const input = search("same-run", [evidence("first"), evidence("second"), evidence("other", { chunkId: "chunk-2" }), evidence("changed", { text: "Changed passage." })]);
		const output = text(deduplicateEvidenceContext([input])[0]!);
		expect(output.match(/The original passage\./g)).toHaveLength(2);
		expect(output).toContain("Evidence ID: second\nDocument: Document\nHeading: Section\n");
		expect(output).toMatch(/first/);
		expect(output).toMatch(/cite.*second/i);
		expect(output).toContain("Evidence ID: other\nDocument: Document\nHeading: Section\nThe original passage.");
		expect(output).toContain("Evidence ID: changed\nDocument: Document\nHeading: Section\nChanged passage.");
	});
	it("identifies positions when the same run reuses an evidence ID", () => {
		const output = text(deduplicateEvidenceContext([search("same-run", [evidence("same"), evidence("same")])])[0]!);
		expect(output).toMatch(/earlier under same in query run same-run, evidence item 1/);
		expect(output).toMatch(/cite same.*query run same-run, evidence item 2/);
	});
	it("does not rewrite or use failed, malformed, unrelated, read, or non-text results as sources", () => {
		const first = search("run-1", [evidence("old")]) as any;
		const invalid = [
			{ ...first, isError: true },
			{ ...first, isError: undefined },
			{ ...first, details: { ...first.details, outcome: "retrieval_error" } },
			{ ...first, details: { ...first.details, evidence: [{ ...evidence("old"), chunkId: 2 }] } },
			{ ...first, toolName: "read_evidence" },
			{ ...first, toolName: "other" },
			{ ...first, content: [...first.content, { type: "text", text: "extra" }] },
			{ ...first, content: null },
			{ role: "user", content: "question", timestamp: 0 },
		] as AgentMessage[];
		const later = search("run-2", [evidence("new")]);
		expect(deduplicateEvidenceContext([...invalid, later])).toEqual([...invalid, later]);
		expect(deduplicateEvidenceContext([later, ...invalid]).slice(1)).toEqual(invalid);
	});
});

it("consults the preference on every context event", async () => {
	let enabled = false;
	let handler: ((event: { messages: AgentMessage[] }) => unknown) | undefined;
	const pi = { on(name: string, callback: typeof handler) { if (name === "context") handler = callback; } } as unknown as ExtensionAPI;
	await createEvidenceContextExtension(() => enabled).factory(pi);
	const messages = [search("run-1", [evidence("old")]), search("run-2", [evidence("new")])];
	expect(handler).toBeDefined();
	expect(await handler!({ messages })).toBeUndefined();
	enabled = true;
	const result = await handler!({ messages }) as { messages: AgentMessage[] };
	expect(text(result.messages[1]!)).not.toContain("The original passage.");
});

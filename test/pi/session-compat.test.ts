import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";

const zeroUsage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

it("loads historical submission messages without an active submission tool", async () => {
	const root = await mkdtemp(join(tmpdir(), "archivist-legacy-session-"));
	const sessions = join(root, "sessions");
	const manager = SessionManager.create(root, sessions);
	manager.appendMessage({
		role: "assistant",
		content: [{
			type: "toolCall",
			id: "legacy-submit-call",
			name: "submit_grounded_answer",
			arguments: {
				queryRunId: "run_legacy",
				answer: { status: "no_evidence", sections: [], limitations: [] },
			},
		}],
		api: "openai-codex-responses",
		provider: "openai-codex",
		model: "gpt-5.6-sol",
		usage: zeroUsage,
		stopReason: "toolUse",
		timestamp: 1,
	});
	manager.appendMessage({
		role: "toolResult",
		toolCallId: "legacy-submit-call",
		toolName: "submit_grounded_answer",
		content: [{ type: "text", text: "No evidence was found in the corpus." }],
		details: { kind: "validated_final", queryRunId: "run_legacy" },
		isError: false,
		timestamp: 2,
	});

	const sessionFile = manager.getSessionFile();
	if (sessionFile === undefined) throw new Error("Expected a persisted session.");
	const storedHistory = await readFile(sessionFile, "utf8");
	const reopened = SessionManager.open(sessionFile, sessions);
	const messages = reopened.getBranch().flatMap((entry) =>
		entry.type === "message" ? [entry.message] : [],
	);

	expect(messages.map((message) => message.role)).toEqual([
		"assistant",
		"toolResult",
	]);
	expect(messages[1]).toMatchObject({
		role: "toolResult",
		toolName: "submit_grounded_answer",
		details: { kind: "validated_final", queryRunId: "run_legacy" },
	});
	expect(await readFile(sessionFile, "utf8")).toBe(storedHistory);
});

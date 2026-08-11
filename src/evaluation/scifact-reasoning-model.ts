import {
	createAgentSession,
	createExtensionRuntime,
	defineTool,
	SessionManager,
	SettingsManager,
	type AgentSessionEvent,
	type ResourceLoader,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { ArchivistRuntime } from "../pi/runtime.js";
import {
	formatSciFactReasoningPrompt,
	type SciFactReasoningPassage,
} from "./scifact-reasoning-evidence.js";
import type { SciFactJudgmentSubmission } from "./scifact-reasoning-score.js";
import type { SciFactReasoningClaim } from "./scifact-reasoning-source.js";

export const SCIFACT_REASONING_PROMPT_VERSION = "scifact-reasoning-v1";

export interface SciFactModelIdentity {
	readonly provider: string;
	readonly model: string;
	readonly thinkingLevel: string;
}

export interface SciFactModelUsage {
	readonly input: number;
	readonly output: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
	readonly reasoning?: number;
	readonly cost: number;
}

export type SciFactModelAttempt =
	| { readonly outcome: "submitted"; readonly submission: SciFactJudgmentSubmission; readonly latencyMs: number; readonly usage: SciFactModelUsage }
	| { readonly outcome: "invalid_model_output"; readonly reason: "missing_submission" | "repeated_submission" | "malformed_submission"; readonly latencyMs: number; readonly usage: SciFactModelUsage };

export interface SciFactJudge {
	readonly identity: SciFactModelIdentity;
	judge(claim: Pick<SciFactReasoningClaim, "claimId" | "text">, passages: readonly SciFactReasoningPassage[]): Promise<SciFactModelAttempt>;
}

const systemPrompt = `You judge a SciFact claim from supplied passages. Use only the supplied passages.
Choose SUPPORT only when the passages establish the claim.
Choose CONTRADICT only when the passages establish the opposite.
Otherwise choose NOT_ENOUGH_EVIDENCE.
Cite only passages that directly justify the judgment. Copy citation quotes exactly.
Submit exactly one final judgment. SUPPORT and CONTRADICT require at least one citation; NOT_ENOUGH_EVIDENCE requires no citations.`;

const citation = Type.Object({
	documentId: Type.String({ minLength: 1 }),
	chunkId: Type.String({ minLength: 1 }),
	quote: Type.String({ minLength: 1 }),
}, { additionalProperties: false });
const explanation = Type.String({ minLength: 1, maxLength: 2_000 });
const submissionParameters = Type.Union([
	Type.Object({ judgment: Type.Literal("SUPPORT"), citations: Type.Array(citation, { minItems: 1, maxItems: 10 }), explanation }, { additionalProperties: false }),
	Type.Object({ judgment: Type.Literal("CONTRADICT"), citations: Type.Array(citation, { minItems: 1, maxItems: 10 }), explanation }, { additionalProperties: false }),
	Type.Object({ judgment: Type.Literal("NOT_ENOUGH_EVIDENCE"), citations: Type.Array(citation, { maxItems: 0 }), explanation }, { additionalProperties: false }),
]);

function resourceLoader(): ResourceLoader {
	return {
		getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
		getSkills: () => ({ skills: [], diagnostics: [] }),
		getPrompts: () => ({ prompts: [], diagnostics: [] }),
		getThemes: () => ({ themes: [], diagnostics: [] }),
		getAgentsFiles: () => ({ agentsFiles: [] }),
		getSystemPrompt: () => systemPrompt,
		getSystemPromptSource: () => undefined,
		getAppendSystemPrompt: () => [],
		getAppendSystemPromptSources: () => [],
		extendResources: () => {},
		reload: async () => {},
	};
}

function validSubmission(value: unknown): value is SciFactJudgmentSubmission {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const row = value as Record<string, unknown>;
	if (Object.keys(row).length !== 3 || !Object.hasOwn(row, "judgment") || !Object.hasOwn(row, "citations") || !Object.hasOwn(row, "explanation") ||
		(row.judgment !== "SUPPORT" && row.judgment !== "CONTRADICT" && row.judgment !== "NOT_ENOUGH_EVIDENCE") ||
		typeof row.explanation !== "string" || row.explanation.length < 1 || row.explanation.length > 2_000 ||
		!Array.isArray(row.citations) || row.citations.length > 10 ||
		(row.judgment === "NOT_ENOUGH_EVIDENCE" ? row.citations.length !== 0 : row.citations.length === 0)) return false;
	return row.citations.every((item) => {
		if (typeof item !== "object" || item === null || Array.isArray(item)) return false;
		const citation = item as Record<string, unknown>;
		return Object.keys(citation).length === 3 && Object.hasOwn(citation, "documentId") && Object.hasOwn(citation, "chunkId") && Object.hasOwn(citation, "quote") &&
			typeof citation.documentId === "string" && citation.documentId.length > 0 &&
			typeof citation.chunkId === "string" && citation.chunkId.length > 0 &&
			typeof citation.quote === "string" && citation.quote.length > 0;
	});
}

function measurement(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new Error("Invalid SciFact model measurement.");
	return value;
}

function addUsage(total: SciFactModelUsage, event: AgentSessionEvent): SciFactModelUsage {
	if (event.type !== "agent_end") return total;
	return event.messages.reduce((sum, message) => {
		if (message.role !== "assistant") return sum;
		const usage = message.usage as unknown as Record<string, unknown>;
		const cost = usage.cost as Record<string, unknown>;
		const reasoning = usage.reasoning === undefined ? undefined : measurement(usage.reasoning);
		return {
			input: sum.input + measurement(usage.input),
			output: sum.output + measurement(usage.output),
			cacheRead: sum.cacheRead + measurement(usage.cacheRead),
			cacheWrite: sum.cacheWrite + measurement(usage.cacheWrite),
			...(sum.reasoning === undefined && reasoning === undefined ? {} : { reasoning: (sum.reasoning ?? 0) + (reasoning ?? 0) }),
			cost: sum.cost + measurement(cost.total),
		};
	}, total);
}

export function createSciFactJudge(input: {
	readonly runtime: ArchivistRuntime;
	readonly cwd: string;
	readonly agentDir: string;
	readonly now?: () => number;
	readonly createSession?: typeof createAgentSession;
}): SciFactJudge {
	const model = input.runtime.session.model;
	if (model === undefined) throw new Error("SciFact judgment requires a selected model.");
	const identity = { provider: model.provider, model: model.id, thinkingLevel: input.runtime.session.thinkingLevel };
	const createSession = input.createSession ?? createAgentSession;
	const now = input.now ?? Date.now;
	return {
		identity,
		async judge(claim, passages) {
			let submission: SciFactJudgmentSubmission | undefined;
			let malformed = false;
			let repeated = false;
			let sessionError: Error | undefined;
			let usage: SciFactModelUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
			const judgmentTool = defineTool({
				name: "submit_scifact_judgment",
				label: "Submit SciFact judgment",
				description: "Submit the single final SciFact judgment.",
				parameters: submissionParameters,
				prepareArguments: (arguments_: unknown) => {
					if (validSubmission(arguments_)) return arguments_ as never;
					malformed = true;
					return { judgment: "NOT_ENOUGH_EVIDENCE", citations: [], explanation: "Invalid submission." } as never;
				},
				async execute(_id, arguments_) {
					if (malformed || !validSubmission(arguments_) || arguments_.citations.some((item) => {
						const passage = passages.find((candidate) => candidate.documentId === item.documentId && candidate.bestChunkId === item.chunkId);
						return passage === undefined || item.quote.length > passage.text.length;
					})) malformed = true;
					else if (submission !== undefined) repeated = true;
					else submission = arguments_;
					return { content: [{ type: "text", text: "SciFact judgment recorded." }], details: undefined, terminate: true };
				},
			});
			const started = now();
			const { session } = await createSession({
				cwd: input.cwd,
				agentDir: input.agentDir,
				model,
				thinkingLevel: input.runtime.session.thinkingLevel,
				modelRuntime: input.runtime.services.modelRuntime,
				resourceLoader: resourceLoader(),
				tools: ["submit_scifact_judgment"],
				customTools: [judgmentTool],
				sessionManager: SessionManager.inMemory(input.cwd),
				settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }),
			});
			try {
				session.subscribe((event) => {
					usage = addUsage(usage, event);
					if (event.type === "agent_end") for (const message of event.messages) {
						if (message.role === "assistant" && message.stopReason === "error") {
							sessionError = new Error(message.errorMessage ?? "SciFact model provider failed.");
							break;
						}
					}
				});
				await session.prompt(formatSciFactReasoningPrompt(claim, passages));
				if (sessionError !== undefined) throw sessionError;
				const latencyMs = measurement(now() - started);
				if (malformed) return { outcome: "invalid_model_output", reason: "malformed_submission", latencyMs, usage };
				if (repeated) return { outcome: "invalid_model_output", reason: "repeated_submission", latencyMs, usage };
				if (submission === undefined) return { outcome: "invalid_model_output", reason: "missing_submission", latencyMs, usage };
				return { outcome: "submitted", submission, latencyMs, usage };
			} finally {
				await session.dispose();
			}
		},
	};
}

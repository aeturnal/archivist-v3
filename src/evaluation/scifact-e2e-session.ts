import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { ArchivistContainer } from "../app/container.js";
import type { GroundedAnswer } from "../domain/contracts.js";
import {
	createArchivistRuntime,
	type ArchivistRuntime,
	type RuntimeSelection,
} from "../pi/runtime.js";
import {
	createSciFactE2ETraceCollector,
	type SciFactE2ETrace,
} from "./scifact-e2e-trace.js";

export interface SciFactE2ERunnerIdentity {
	readonly provider: string;
	readonly model: string;
	readonly thinkingLevel: string;
}

export interface SciFactE2EUsage {
	readonly input: number;
	readonly output: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
	readonly reasoning?: number;
	readonly cost: number;
}

export interface SciFactE2EAttempt {
	readonly trace: SciFactE2ETrace;
	readonly answer?: GroundedAnswer;
	readonly latencyMs: number;
	readonly usage: SciFactE2EUsage;
	readonly failure?: "missing_publication" | "invalid_tool_output" | "destructive_tool_attempt";
}

export interface SciFactE2ERunner {
	readonly identity: SciFactE2ERunnerIdentity;
	run(question: string): Promise<SciFactE2EAttempt>;
}

function measurement(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		throw new Error("Invalid SciFact end-to-end measurement.");
	}
	return value;
}

function addUsage(total: SciFactE2EUsage, event: AgentSessionEvent): SciFactE2EUsage {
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
			...(sum.reasoning === undefined && reasoning === undefined
				? {}
				: { reasoning: (sum.reasoning ?? 0) + (reasoning ?? 0) }),
			cost: sum.cost + measurement(cost.total),
		};
	}, total);
}

function providerError(event: AgentSessionEvent): Error | undefined {
	if (event.type !== "agent_end") return undefined;
	for (const message of event.messages) {
		if (message.role === "assistant" && message.stopReason === "error") {
			return new Error(message.errorMessage ?? "SciFact end-to-end model provider failed.");
		}
	}
	return undefined;
}

function destructiveConfirmation(event: AgentSessionEvent): boolean {
	return event.type === "tool_execution_start" &&
		(event.toolName === "remove_documents" || event.toolName === "rebuild_corpus") &&
		typeof event.args === "object" && event.args !== null &&
		(event.args as Record<string, unknown>).confirmed === true;
}

export function createSciFactE2ERunner(input: {
	readonly container: ArchivistContainer;
	readonly launchCwd: string;
	readonly selection: RuntimeSelection;
	readonly createRuntime?: typeof createArchivistRuntime;
	readonly now?: () => number;
}): SciFactE2ERunner {
	const now = input.now ?? (() => performance.now());
	const createRuntime = input.createRuntime ?? createArchivistRuntime;
	return {
		identity: {
			provider: input.selection.provider,
			model: input.selection.modelId,
			thinkingLevel: input.selection.thinking,
		},
		async run(question) {
			const started = now();
			const runtime = await createRuntime(
				input.container,
				input.launchCwd,
				input.selection,
				{ inMemory: true },
			);
			const collector = createSciFactE2ETraceCollector();
			let usage: SciFactE2EUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
			let sessionError: Error | undefined;
			let destructive = false;
			let unsubscribe: (() => void) | undefined;
			try {
				unsubscribe = runtime.session.subscribe((event) => {
					collector.record(event);
					usage = addUsage(usage, event);
					sessionError ??= providerError(event);
					destructive ||= destructiveConfirmation(event);
				});
				await runtime.session.prompt(question);
				if (sessionError !== undefined || runtime.services.publicationTurn.hasProviderFailure()) {
					throw sessionError ?? new Error("SciFact end-to-end model provider failed.");
				}
				const latencyMs = measurement(now() - started);
				const trace = collector.trace();
				const rendered = trace.publication?.rendered;
				const answer = rendered !== undefined && rendered.length > 0 &&
					rendered === runtime.services.publicationTurn.acceptedRendering()
					? trace.publication?.answer
					: undefined;
				const failure = destructive
					? "destructive_tool_attempt"
					: trace.malformedEvents.length > 0
						? "invalid_tool_output"
						: answer === undefined ? "missing_publication" : undefined;
				return {
					trace,
					...(answer === undefined ? {} : { answer }),
					latencyMs,
					usage,
					...(failure === undefined ? {} : { failure }),
				};
			} finally {
				unsubscribe?.();
				await runtime.dispose();
			}
		},
	};
}

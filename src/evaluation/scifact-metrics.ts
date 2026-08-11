import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";

const metricKeys = [
	"recallAt1",
	"recallAt5",
	"recallAt10",
	"mrrAt10",
	"ndcgAt10",
] as const;

function absorbLateError(): void {
	// Node throws an unhandled `error` event. A settled child can still emit one.
}

export interface SciFactMetrics {
	readonly recallAt1: number;
	readonly recallAt5: number;
	readonly recallAt10: number;
	readonly mrrAt10: number;
	readonly ndcgAt10: number;
}

export interface SciFactMetricInput {
	readonly qrels: readonly {
		readonly queryId: string;
		readonly documentId: string;
	}[];
	readonly run: readonly {
		readonly queryId: string;
		readonly documentId: string;
		readonly rank: number;
	}[];
}

export type SciFactMetricsProcess = (request: string) => Promise<string>;

export const IR_MEASURES_VERSION = "0.4.3";

function invalidResponse(): never {
	throw new Error("Invalid SciFact metrics response.");
}

export function parseSciFactMetrics(input: unknown): SciFactMetrics {
	if (typeof input !== "object" || input === null || Array.isArray(input)) {
		return invalidResponse();
	}

	const response = input as Record<string, unknown>;
	if (
		Object.keys(response).length !== metricKeys.length ||
		!metricKeys.every((key) => Object.hasOwn(response, key)) ||
		!metricKeys.every((key) => typeof response[key] === "number" && Number.isFinite(response[key]))
	) {
		return invalidResponse();
	}

	return {
		recallAt1: response.recallAt1 as number,
		recallAt5: response.recallAt5 as number,
		recallAt10: response.recallAt10 as number,
		mrrAt10: response.mrrAt10 as number,
		ndcgAt10: response.ndcgAt10 as number,
	};
}

function defaultSciFactMetricsProcess(request: string): Promise<string> {
	return new Promise((resolve, reject) => {
		let child: ChildProcessByStdio<Writable, Readable, null>;
		try {
			child = spawn(
				"uv",
				[
					"run",
					"--project",
					"python/scifact-eval",
					"--locked",
					"python",
					"python/scifact-eval/metrics.py",
				],
				{ shell: false, stdio: ["pipe", "pipe", "ignore"] },
			);
		} catch {
			reject(new Error("Could not start SciFact metrics process."));
			return;
		}

		let stdout = "";
		let settled = false;
		const onStdoutData = (chunk: Buffer | string): void => {
			stdout += chunk.toString();
		};
		const onStdoutError = (): void => {
			settle(() => reject(new Error("SciFact metrics process stdout failed.")));
		};
		const onStdinError = (): void => {
			settle(() => reject(new Error("Could not write to SciFact metrics process.")));
		};
		const onChildError = (): void => {
			settle(() => reject(new Error("Could not start SciFact metrics process.")));
		};
		const onChildClose = (code: number | null, signal: NodeJS.Signals | null): void => {
			if (code === 0 && signal === null) {
				settle(() => resolve(stdout));
				return;
			}
			if (code !== null) {
				settle(() => reject(new Error(`SciFact metrics process exited with code ${code}.`)));
				return;
			}
			settle(() => reject(new Error(`SciFact metrics process exited with signal ${signal}.`)));
		};
		const cleanup = (): void => {
			child.stdout.off("data", onStdoutData);
			child.stdout.off("error", onStdoutError);
			child.stdin.off("error", onStdinError);
			child.off("error", onChildError);
			child.off("close", onChildClose);
			// `settle` runs once, leaving one sink per emitter without accumulating listeners.
			child.stdout.on("error", absorbLateError);
			child.stdin.on("error", absorbLateError);
			child.on("error", absorbLateError);
		};
		const settle = (outcome: () => void): void => {
			if (settled) return;
			settled = true;
			cleanup();
			outcome();
		};

		child.stdout.on("data", onStdoutData);
		child.stdout.on("error", onStdoutError);
		child.stdin.on("error", onStdinError);
		child.on("error", onChildError);
		child.on("close", onChildClose);
		try {
			child.stdin.end(request);
		} catch {
			settle(() => reject(new Error("Could not write to SciFact metrics process.")));
		}
	});
}

export async function calculateSciFactMetrics(
	input: SciFactMetricInput,
	runProcess: SciFactMetricsProcess = defaultSciFactMetricsProcess,
): Promise<SciFactMetrics> {
	const response = await runProcess(JSON.stringify(input));
	let parsed: unknown;
	try {
		parsed = JSON.parse(response);
	} catch {
		throw new Error("SciFact metrics process returned malformed JSON.");
	}
	return parseSciFactMetrics(parsed);
}

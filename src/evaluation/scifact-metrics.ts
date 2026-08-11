import { spawn } from "node:child_process";

const metricKeys = [
	"recallAt1",
	"recallAt5",
	"recallAt10",
	"mrrAt10",
	"ndcgAt10",
] as const;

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
		let child;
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
				{ shell: false, stdio: ["pipe", "pipe", "pipe"] },
			);
		} catch {
			reject(new Error("Could not start SciFact metrics process."));
			return;
		}

		let stdout = "";
		child.stdout.on("data", (chunk: Buffer | string) => {
			stdout += chunk.toString();
		});
		child.stdout.once("error", () => {
			reject(new Error("SciFact metrics process stdout failed."));
		});
		child.stdin.once("error", () => {
			reject(new Error("Could not write to SciFact metrics process."));
		});
		child.once("error", () => {
			reject(new Error("Could not start SciFact metrics process."));
		});
		child.once("close", (code, signal) => {
			if (code === 0 && signal === null) {
				resolve(stdout);
				return;
			}
			if (code !== null) {
				reject(new Error(`SciFact metrics process exited with code ${code}.`));
				return;
			}
			reject(new Error(`SciFact metrics process exited with signal ${signal}.`));
		});

		child.stdin.end(request);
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

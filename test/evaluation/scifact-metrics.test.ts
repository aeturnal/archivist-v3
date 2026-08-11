import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { expect, it, vi } from "vitest";

const spawn = vi.hoisted(() => vi.fn());

vi.mock("node:child_process", () => ({ spawn }));

import {
	calculateSciFactMetrics,
	parseSciFactMetrics,
} from "../../src/evaluation/scifact-metrics.js";

const input = {
	qrels: [{ queryId: "1", documentId: "10" }],
	run: [{ queryId: "1", documentId: "10", rank: 1 }],
};

const expected = {
	recallAt1: 1,
	recallAt5: 1,
	recallAt10: 1,
	mrrAt10: 1,
	ndcgAt10: 1,
};

class FakeChild extends EventEmitter {
	readonly stdout = new PassThrough();
	readonly stderr = new PassThrough();
	readonly stdin: Writable;
	readonly requests: string[] = [];

	constructor(
		response = JSON.stringify(expected),
		exitCode = 0,
		closeOnStdinEnd = true,
	) {
		super();
		this.stdin = new Writable({
			write: (chunk, _encoding, callback) => {
				this.requests.push(chunk.toString());
				callback();
			},
		});
		if (closeOnStdinEnd) {
			this.stdin.on("finish", () => {
				this.stdout.end(response);
				this.emit("close", exitCode, null);
			});
		}
	}

	asChildProcess(): ChildProcessWithoutNullStreams {
		return this as unknown as ChildProcessWithoutNullStreams;
	}
}

it("accepts the complete finite SciFact metrics response", () => {
	expect(parseSciFactMetrics(expected)).toEqual(expected);
});

it("rejects an extra SciFact metrics response key", () => {
	expect(() =>
		parseSciFactMetrics({ ...expected, unsupported: 0 }),
	).toThrow("Invalid SciFact metrics response.");
});

it.each([
	{ recallAt1: 1, recallAt5: 1, recallAt10: 1, mrrAt10: 1 },
	{ ...expected, recallAt1: Number.NaN },
	{ ...expected, recallAt5: Number.POSITIVE_INFINITY },
	{ ...expected, recallAt10: Number.NEGATIVE_INFINITY },
])("rejects an incomplete or non-finite SciFact metrics response", (response) => {
	expect(() => parseSciFactMetrics(response)).toThrow(
		"Invalid SciFact metrics response.",
	);
});

it("serializes the input and validates an injected process response", async () => {
	const process = vi.fn(async () => JSON.stringify(expected));

	const metrics = await calculateSciFactMetrics(input, process);

	expect(metrics).toEqual(expected);
	expect(process).toHaveBeenCalledWith(JSON.stringify(input));
});

it("rejects malformed JSON from an injected process", async () => {
	await expect(calculateSciFactMetrics(input, async () => "not-json")).rejects.toThrow(
		"SciFact metrics process returned malformed JSON.",
	);
});

it("propagates an injected process failure", async () => {
	await expect(
		calculateSciFactMetrics(input, async () => {
			throw new Error("metrics process failed");
		}),
	).rejects.toThrow("metrics process failed");
});

it("runs the locked SciFact metrics command once and captures its stdout", async () => {
	const child = new FakeChild();
	spawn.mockReturnValueOnce(child.asChildProcess());

	await expect(calculateSciFactMetrics(input)).resolves.toEqual(expected);

	expect(spawn).toHaveBeenCalledWith(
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
	expect(child.requests).toEqual([JSON.stringify(input)]);
});

it("cleans up listeners and keeps the first terminal result during a terminal-event race", async () => {
	const child = new FakeChild(JSON.stringify(expected), 0, false);
	child.on("error", () => undefined);
	child.stdout.on("error", () => undefined);
	child.stdin.on("error", () => undefined);
	spawn.mockReturnValueOnce(child.asChildProcess());

	const metrics = calculateSciFactMetrics(input);
	child.stdout.write(JSON.stringify(expected));
	child.emit("close", 0, null);

	expect(child.listenerCount("error")).toBe(1);
	expect(child.listenerCount("close")).toBe(0);
	expect(child.stdout.listenerCount("data")).toBe(0);
	expect(child.stdout.listenerCount("error")).toBe(1);
	expect(child.stdin.listenerCount("error")).toBe(1);

	child.emit("error", new Error("late child failure"));
	child.stdout.emit("error", new Error("late stdout failure"));
	child.stdin.emit("error", new Error("late stdin failure"));
	child.emit("close", 1, null);

	await expect(metrics).resolves.toEqual(expected);
});

it("rejects a non-zero SciFact metrics process exit", async () => {
	const child = new FakeChild(JSON.stringify(expected), 1);
	spawn.mockReturnValueOnce(child.asChildProcess());

	await expect(calculateSciFactMetrics(input)).rejects.toThrow(
		"SciFact metrics process exited with code 1.",
	);
});

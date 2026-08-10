import { createHash } from "node:crypto";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import type { VersionId } from "../../src/domain/contracts.js";

const spawn = vi.hoisted(() => vi.fn());

vi.mock("node:child_process", () => ({ spawn }));

import { DoclingWorkerChunker } from "../../src/documents/docling-worker-client.js";

const versionId = "ver-1" as VersionId;

type Request = Record<string, unknown>;
type RequestHandler = (request: Request, child: FakeChild) => void;

class FakeChild extends EventEmitter {
	readonly stdout = new PassThrough();
	readonly stderr = new PassThrough();
	readonly requests: Request[] = [];
	readonly kill = vi.fn(() => true);
	readonly stdin: Writable;

	constructor(
		private readonly handleRequest: RequestHandler = respondSuccessfully,
		closeOnStdinEnd = true,
	) {
		super();
		this.stdin = new Writable({
			write: (chunk, _encoding, callback) => {
				const request = JSON.parse(chunk.toString()) as Request;
				this.requests.push(request);
				this.handleRequest(request, this);
				callback();
			},
		});
		if (closeOnStdinEnd) {
			this.stdin.on("finish", () => {
				queueMicrotask(() => this.emit("close", 0, null));
			});
		}
	}

	asChildProcess(): ChildProcessWithoutNullStreams {
		return this as unknown as ChildProcessWithoutNullStreams;
	}
}

function successfulResponse(request: Request): Record<string, unknown> {
	return {
		protocolVersion: "archivist-docling-v1",
		requestId: request.requestId,
		ok: true,
		candidates: [
			{
				sourceText: request.sourceText,
				embeddingText: `Heading\n${request.sourceText as string}`,
				headingPath: ["Heading"],
				docItemRefs: ["#/texts/1"],
				tokenCount: 1,
			},
		],
	};
}

function respondSuccessfully(request: Request, child: FakeChild): void {
	child.stdout.write(`${JSON.stringify(successfulResponse(request))}\n`);
}

function chunkInput(text = "Body.") {
	return {
		text,
		mediaType: "text/plain" as const,
		versionId,
		maxTokens: 768 as const,
	};
}

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.clearAllMocks();
});

function expectedChunkId(sourceText: string): string {
	return createHash("sha256")
		.update(`${versionId}\0${0}\0${sourceText}`)
		.digest("hex")
		.slice(0, 32);
}

it("does not spawn a worker when opening a session", async () => {
	const chunker = new DoclingWorkerChunker({ command: "fake-worker", args: [] });

	const session = chunker.openSession();

	expect(session).toBeDefined();
	expect(spawn).not.toHaveBeenCalled();
	await session.close();
});

it("starts one worker for sequential chunks and sends exact requests", async () => {
	const child = new FakeChild();
	spawn.mockReturnValue(child.asChildProcess());
	const session = new DoclingWorkerChunker({
		command: "fake-worker",
		args: ["--test"],
	}).openSession();

	const first = await session.chunk({
		text: "First body.",
		mediaType: "text/markdown",
		versionId,
		maxTokens: 512,
	});
	const second = await session.chunk({
		text: "Second body.",
		mediaType: "text/plain",
		versionId,
		maxTokens: 1536,
	});

	expect(spawn).toHaveBeenCalledTimes(1);
	expect(spawn).toHaveBeenCalledWith("fake-worker", ["--test"], {
		shell: false,
		stdio: ["pipe", "pipe", "pipe"],
	});
	expect(child.requests).toEqual([
		{
			protocolVersion: "archivist-docling-v1",
			requestId: expect.any(String),
			mediaType: "text/markdown",
			sourceText: "First body.",
			maxTokens: 512,
		},
		{
			protocolVersion: "archivist-docling-v1",
			requestId: expect.any(String),
			mediaType: "text/plain",
			sourceText: "Second body.",
			maxTokens: 1536,
		},
	]);
	expect(child.requests[0]?.requestId).not.toBe(child.requests[1]?.requestId);
	expect(first).toEqual([
		{
			chunkId: expectedChunkId("First body."),
			versionId,
			text: "First body.",
			embeddingText: "Heading\nFirst body.",
			tokenCount: 1,
			headingPath: ["Heading"],
			characterStart: 0,
			characterEnd: 11,
			lineStart: 1,
			lineEnd: 1,
		},
	]);
	expect(second).toEqual([
		{
			chunkId: expectedChunkId("Second body."),
			versionId,
			text: "Second body.",
			embeddingText: "Heading\nSecond body.",
			tokenCount: 1,
			headingPath: ["Heading"],
			characterStart: 0,
			characterEnd: 12,
			lineStart: 1,
			lineEnd: 1,
		},
	]);

	await session.close();
});

it("rejects malformed JSON and poisons the session", async () => {
	const child = new FakeChild((_request, worker) => {
		worker.stdout.write("not-json\n");
	});
	spawn.mockReturnValue(child.asChildProcess());
	const session = new DoclingWorkerChunker({ command: "fake-worker", args: [] }).openSession();

	await expect(session.chunk(chunkInput())).rejects.toThrow(
		"Docling worker returned malformed JSON.",
	);
	await expect(session.chunk(chunkInput("Later."))).rejects.toThrow(
		"Docling worker returned malformed JSON.",
	);
	expect(spawn).toHaveBeenCalledTimes(1);
	await session.close();
});

it("rejects malformed UTF-8 and poisons the session", async () => {
	const child = new FakeChild((request, worker) => {
		const response = JSON.stringify(successfulResponse(request));
		const sourceText = `"sourceText":"${request.sourceText as string}"`;
		const [before, after] = response.split(sourceText);
		worker.stdout.write(
			Buffer.concat([
				Buffer.from(`${before}"sourceText":"`),
				Buffer.from([0xc3, 0x28]),
				Buffer.from(`"${after}\n`),
			]),
		);
	});
	spawn.mockReturnValue(child.asChildProcess());
	const session = new DoclingWorkerChunker({ command: "fake-worker", args: [] }).openSession();

	await expect(session.chunk(chunkInput())).rejects.toThrow(
		"Docling worker returned invalid UTF-8.",
	);
	await expect(session.chunk(chunkInput("Later."))).rejects.toThrow(
		"Docling worker returned invalid UTF-8.",
	);
	expect(child.requests).toHaveLength(1);
	expect(spawn).toHaveBeenCalledTimes(1);
	await session.close();
});

it("rejects a wrong request ID and poisons the session", async () => {
	const child = new FakeChild((_request, worker) => {
		worker.stdout.write(
			`${JSON.stringify({
				protocolVersion: "archivist-docling-v1",
				requestId: "wrong-request",
				ok: true,
				candidates: [],
			})}\n`,
		);
	});
	spawn.mockReturnValue(child.asChildProcess());
	const session = new DoclingWorkerChunker({ command: "fake-worker", args: [] }).openSession();

	await expect(session.chunk(chunkInput())).rejects.toThrow(
		"Docling worker response request ID mismatch.",
	);
	await expect(session.chunk(chunkInput("Later."))).rejects.toThrow(
		"Docling worker response request ID mismatch.",
	);
	expect(spawn).toHaveBeenCalledTimes(1);
	await session.close();
});

it("rejects a protocol failure and poisons the session", async () => {
	const child = new FakeChild((request, worker) => {
		worker.stdout.write(
			`${JSON.stringify({
				protocolVersion: "wrong-version",
				requestId: request.requestId,
				ok: true,
				candidates: [],
			})}\n`,
		);
	});
	spawn.mockReturnValue(child.asChildProcess());
	const session = new DoclingWorkerChunker({ command: "fake-worker", args: [] }).openSession();

	await expect(session.chunk(chunkInput())).rejects.toThrow(
		"Invalid Docling worker response.",
	);
	await expect(session.chunk(chunkInput("Later."))).rejects.toThrow(
		"Invalid Docling worker response.",
	);
	expect(spawn).toHaveBeenCalledTimes(1);
	await session.close();
});

it("poisons the session on an extra response line in the same stdout chunk", async () => {
	let requestCount = 0;
	const child = new FakeChild((request, worker) => {
		requestCount += 1;
		if (requestCount === 1) {
			worker.stdout.write(
				`${JSON.stringify(successfulResponse(request))}\n{}\n`,
			);
			return;
		}
		respondSuccessfully(request, worker);
	});
	spawn.mockReturnValue(child.asChildProcess());
	const session = new DoclingWorkerChunker({ command: "fake-worker", args: [] }).openSession();

	await expect(session.chunk(chunkInput())).resolves.toHaveLength(1);
	await expect(session.chunk(chunkInput("Later."))).rejects.toThrow(
		"Docling worker returned an unexpected response.",
	);
	expect(child.requests).toHaveLength(1);
	expect(spawn).toHaveBeenCalledTimes(1);
	await session.close();
});

it("rejects a response over the byte limit and poisons the session", async () => {
	const child = new FakeChild((_request, worker) => {
		worker.stdout.write("123456789\n");
	});
	spawn.mockReturnValue(child.asChildProcess());
	const session = new DoclingWorkerChunker({
		command: "fake-worker",
		args: [],
		responseLimitBytes: 8,
	}).openSession();

	await expect(session.chunk(chunkInput())).rejects.toThrow(
		"Docling worker response exceeded the byte limit.",
	);
	await expect(session.chunk(chunkInput("Later."))).rejects.toThrow(
		"Docling worker response exceeded the byte limit.",
	);
	expect(spawn).toHaveBeenCalledTimes(1);
	await session.close();
});

it("rejects stderr over the byte limit and poisons the session", async () => {
	const child = new FakeChild((request, worker) => {
		worker.stderr.write("123456789");
		respondSuccessfully(request, worker);
	});
	spawn.mockReturnValue(child.asChildProcess());
	const session = new DoclingWorkerChunker({
		command: "fake-worker",
		args: [],
		stderrLimitBytes: 8,
	}).openSession();

	await expect(session.chunk(chunkInput())).rejects.toThrow(
		"Docling worker stderr exceeded the byte limit.",
	);
	await expect(session.chunk(chunkInput("Later."))).rejects.toThrow(
		"Docling worker stderr exceeded the byte limit.",
	);
	expect(spawn).toHaveBeenCalledTimes(1);
	await session.close();
});

it("assembles a valid response line from many stdout chunks", async () => {
	const child = new FakeChild((request, worker) => {
		const response = Buffer.from(
			`${JSON.stringify(successfulResponse(request))}\n`,
		);
		for (const byte of response) worker.stdout.write(Buffer.from([byte]));
	});
	spawn.mockReturnValue(child.asChildProcess());
	const concat = vi.spyOn(Buffer, "concat");
	const session = new DoclingWorkerChunker({ command: "fake-worker", args: [] }).openSession();

	await expect(session.chunk(chunkInput())).resolves.toHaveLength(1);
	await session.close();
	expect(concat).toHaveBeenCalledTimes(1);
});

it("rejects a worker spawn failure and poisons the session", async () => {
	spawn.mockImplementationOnce(() => {
		throw new Error("spawn ENOENT");
	});
	const session = new DoclingWorkerChunker({ command: "missing-worker", args: [] }).openSession();

	await expect(session.chunk(chunkInput())).rejects.toThrow(
		"Could not start Docling worker.",
	);
	await expect(session.chunk(chunkInput("Later."))).rejects.toThrow(
		"Could not start Docling worker.",
	);
	expect(spawn).toHaveBeenCalledTimes(1);
	await session.close();
});

it("rejects an early worker exit and poisons the session", async () => {
	const child = new FakeChild((_request, worker) => {
		queueMicrotask(() => worker.emit("close", 7, null));
	});
	spawn.mockReturnValue(child.asChildProcess());
	const session = new DoclingWorkerChunker({ command: "fake-worker", args: [] }).openSession();
	const request = session.chunk(chunkInput());
	let settled = false;
	void request.catch(() => {
		settled = true;
	});

	await new Promise<void>((resolve) => setImmediate(resolve));

	expect(settled).toBe(true);
	await expect(request).rejects.toThrow("Docling worker exited before responding.");
	await expect(session.chunk(chunkInput("Later."))).rejects.toThrow(
		"Docling worker exited before responding.",
	);
	expect(spawn).toHaveBeenCalledTimes(1);
	await session.close();
});

it("rejects empty stdout termination during a pending request immediately", async () => {
	const child = new FakeChild((_request, worker) => {
		worker.stdout.end();
	});
	spawn.mockReturnValue(child.asChildProcess());
	const session = new DoclingWorkerChunker({ command: "fake-worker", args: [] }).openSession();
	const request = session.chunk(chunkInput());
	let settled = false;
	void request.catch(() => {
		settled = true;
	});

	await new Promise<void>((resolve) => setImmediate(resolve));

	expect(settled).toBe(true);
	await expect(request).rejects.toThrow(
		"Docling worker stdout ended unexpectedly.",
	);
	await expect(session.chunk(chunkInput("Later."))).rejects.toThrow(
		"Docling worker stdout ended unexpectedly.",
	);
	expect(spawn).toHaveBeenCalledTimes(1);
	await session.close();
});

it("poisons the session when stdout ends while idle", async () => {
	let requestCount = 0;
	const child = new FakeChild((request, worker) => {
		requestCount += 1;
		if (requestCount === 1) respondSuccessfully(request, worker);
	});
	spawn.mockReturnValue(child.asChildProcess());
	const session = new DoclingWorkerChunker({ command: "fake-worker", args: [] }).openSession();
	await session.chunk(chunkInput());

	child.stdout.end();
	await new Promise<void>((resolve) => setImmediate(resolve));
	const later = session.chunk(chunkInput("Later."));
	let settled = false;
	void later.catch(() => {
		settled = true;
	});
	await new Promise<void>((resolve) => setImmediate(resolve));

	expect(settled).toBe(true);
	await expect(later).rejects.toThrow(
		"Docling worker stdout ended unexpectedly.",
	);
	expect(child.requests).toHaveLength(1);
	expect(spawn).toHaveBeenCalledTimes(1);
	await session.close();
});

it("rejects a truncated response line and poisons the session", async () => {
	const child = new FakeChild((_request, worker) => {
		worker.stdout.end('{"partial":true}');
	});
	spawn.mockReturnValue(child.asChildProcess());
	const session = new DoclingWorkerChunker({ command: "fake-worker", args: [] }).openSession();
	const request = session.chunk(chunkInput());
	let settled = false;
	void request.catch(() => {
		settled = true;
	});

	await new Promise<void>((resolve) => setImmediate(resolve));

	expect(settled).toBe(true);
	await expect(request).rejects.toThrow(
		"Docling worker response ended before a newline.",
	);
	await expect(session.chunk(chunkInput("Later."))).rejects.toThrow(
		"Docling worker response ended before a newline.",
	);
	expect(spawn).toHaveBeenCalledTimes(1);
	await session.close();
});

it("rejects a stdin write failure and poisons the session", async () => {
	const child = new FakeChild();
	vi.spyOn(child.stdin, "write").mockImplementationOnce(() => {
		throw new Error("broken pipe");
	});
	spawn.mockReturnValue(child.asChildProcess());
	const session = new DoclingWorkerChunker({ command: "fake-worker", args: [] }).openSession();

	await expect(session.chunk(chunkInput())).rejects.toThrow(
		"Could not write to Docling worker.",
	);
	await expect(session.chunk(chunkInput("Later."))).rejects.toThrow(
		"Could not write to Docling worker.",
	);
	expect(spawn).toHaveBeenCalledTimes(1);
	await session.close();
});

it("times out a request and poisons the session", async () => {
	vi.useFakeTimers();
	const child = new FakeChild(() => undefined);
	spawn.mockReturnValue(child.asChildProcess());
	const session = new DoclingWorkerChunker({
		command: "fake-worker",
		args: [],
		requestTimeoutMs: 10,
	}).openSession();
	const request = session.chunk(chunkInput());
	let settled = false;
	void request.catch(() => {
		settled = true;
	});

	await vi.advanceTimersByTimeAsync(11);

	expect(settled).toBe(true);
	await expect(request).rejects.toThrow("Docling worker request timed out.");
	await expect(session.chunk(chunkInput("Later."))).rejects.toThrow(
		"Docling worker request timed out.",
	);
	expect(spawn).toHaveBeenCalledTimes(1);
	await session.close();
	expect(vi.getTimerCount()).toBe(0);
});

it("keeps a well-formed worker error local to its request", async () => {
	let requestCount = 0;
	const child = new FakeChild((request, worker) => {
		requestCount += 1;
		if (requestCount === 1) {
			worker.stdout.write(
				`${JSON.stringify({
					protocolVersion: "archivist-docling-v1",
					requestId: request.requestId,
					ok: false,
					code: "DOCLING_REQUEST_FAILED",
				})}\n`,
			);
			return;
		}
		respondSuccessfully(request, worker);
	});
	spawn.mockReturnValue(child.asChildProcess());
	const session = new DoclingWorkerChunker({ command: "fake-worker", args: [] }).openSession();

	await expect(session.chunk(chunkInput())).rejects.toThrow(
		"Docling worker returned an error.",
	);
	await expect(session.chunk(chunkInput("Later."))).resolves.toHaveLength(1);
	expect(spawn).toHaveBeenCalledTimes(1);
	await session.close();
});

it("rejects a pending request and removes its timer when closing", async () => {
	vi.useFakeTimers();
	const child = new FakeChild(() => undefined);
	spawn.mockReturnValue(child.asChildProcess());
	const session = new DoclingWorkerChunker({ command: "fake-worker", args: [] }).openSession();
	const request = session.chunk(chunkInput());
	let settled = false;
	void request.catch(() => {
		settled = true;
	});

	await session.close();

	expect(settled).toBe(true);
	await expect(request).rejects.toThrow(
		"Docling worker session closed before responding.",
	);
	expect(vi.getTimerCount()).toBe(0);
});

it("force kills a child that ignores graceful close", async () => {
	vi.useFakeTimers();
	const child = new FakeChild(respondSuccessfully, false);
	spawn.mockReturnValue(child.asChildProcess());
	const session = new DoclingWorkerChunker({
		command: "fake-worker",
		args: [],
		closeTimeoutMs: 10,
	}).openSession();
	await session.chunk(chunkInput());
	const end = vi.spyOn(child.stdin, "end");
	let closed = false;

	const close = session.close().then(() => {
		closed = true;
	});

	expect(end).toHaveBeenCalledTimes(1);
	expect(child.kill).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(9);
	expect(child.kill).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(1);
	expect(child.kill).toHaveBeenCalledTimes(1);
	expect(child.kill).toHaveBeenCalledWith("SIGKILL");
	expect(closed).toBe(false);
	child.emit("close", null, "SIGKILL");
	await close;
	expect(vi.getTimerCount()).toBe(0);
});

it("closes a started worker once when close is called repeatedly", async () => {
	const child = new FakeChild();
	spawn.mockReturnValue(child.asChildProcess());
	const session = new DoclingWorkerChunker({ command: "fake-worker", args: [] }).openSession();
	await session.chunk({
		text: "Body.",
		mediaType: "text/plain",
		versionId,
		maxTokens: 768,
	});
	const end = vi.spyOn(child.stdin, "end");

	const firstClose = session.close();
	const secondClose = session.close();

	expect(secondClose).toBe(firstClose);
	await firstClose;
	expect(end).toHaveBeenCalledTimes(1);
	expect(child.listenerCount("error")).toBe(0);
	expect(child.listenerCount("close")).toBe(0);
	expect(child.stdout.listenerCount("data")).toBe(0);
	expect(child.stdout.listenerCount("end")).toBe(0);
	expect(child.stdout.listenerCount("error")).toBe(0);
	expect(child.stderr.listenerCount("data")).toBe(0);
	expect(child.stderr.listenerCount("error")).toBe(0);
	expect(child.stdin.listenerCount("error")).toBe(0);
});

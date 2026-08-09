import { createHash } from "node:crypto";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { expect, it, vi } from "vitest";
import type { VersionId } from "../../src/domain/contracts.js";

const spawn = vi.hoisted(() => vi.fn());

vi.mock("node:child_process", () => ({ spawn }));

import { DoclingWorkerChunker } from "../../src/documents/docling-worker-client.js";

const versionId = "ver-1" as VersionId;

class FakeChild extends EventEmitter {
	readonly stdout = new PassThrough();
	readonly stderr = new PassThrough();
	readonly requests: Record<string, unknown>[] = [];
	readonly stdin = new Writable({
		write: (chunk, _encoding, callback) => {
			const request = JSON.parse(chunk.toString()) as Record<string, unknown>;
			this.requests.push(request);
			this.stdout.write(
				`${JSON.stringify({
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
				})}\n`,
			);
			callback();
		},
	});

	constructor() {
		super();
		this.stdin.on("finish", () => {
			queueMicrotask(() => this.emit("close", 0, null));
		});
	}

	asChildProcess(): ChildProcessWithoutNullStreams {
		return this as unknown as ChildProcessWithoutNullStreams;
	}
}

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
			headingPath: ["Heading"],
			characterStart: 0,
			characterEnd: 12,
			lineStart: 1,
			lineEnd: 1,
		},
	]);

	await session.close();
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
});

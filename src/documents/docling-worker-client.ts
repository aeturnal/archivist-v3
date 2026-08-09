import {
	spawn,
	type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { createInterface, type Interface } from "node:readline";
import type { VersionId } from "../domain/contracts.js";
import { buildChunkDrafts, type DoclingChunkDraft } from "./docling-chunks.js";
import { parseWorkerResponse } from "./docling-protocol.js";

const packageDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const defaultCommand = "uv";
const defaultArguments = [
	"run",
	"--project",
	resolve(packageDirectory, "python/docling-worker"),
	"--locked",
	"--offline",
	"python",
	resolve(packageDirectory, "python/docling-worker/worker.py"),
];

export interface ChunkingInput {
	readonly text: string;
	readonly mediaType: "text/markdown" | "text/plain";
	readonly versionId: VersionId;
	readonly maxTokens: 512 | 768 | 1024 | 1536;
}

export interface ChunkingSession {
	chunk(input: ChunkingInput): Promise<readonly DoclingChunkDraft[]>;
	close(): Promise<void>;
}

export interface DocumentChunker {
	openSession(): ChunkingSession;
}

export interface DoclingWorkerChunkerOptions {
	readonly command?: string;
	readonly args?: readonly string[];
}

export class DoclingWorkerChunker implements DocumentChunker {
	readonly command: string;
	readonly args: readonly string[];

	constructor(options: DoclingWorkerChunkerOptions = {}) {
		this.command = options.command ?? defaultCommand;
		this.args = options.args ?? defaultArguments;
	}

	openSession(): ChunkingSession {
		return new WorkerSession(this.command, this.args);
	}
}

class WorkerSession implements ChunkingSession {
	private child: ChildProcessWithoutNullStreams | undefined;
	private lines: Interface | undefined;
	private requestNumber = 0;
	private pending:
		| {
				readonly requestId: string;
				readonly input: ChunkingInput;
				readonly resolve: (drafts: readonly DoclingChunkDraft[]) => void;
			  }
		| undefined;
	private closePromise: Promise<void> | undefined;

	constructor(
		private readonly command: string,
		private readonly args: readonly string[],
	) {}

	async chunk(input: ChunkingInput): Promise<readonly DoclingChunkDraft[]> {
		if (this.closePromise !== undefined) {
			throw new Error("Docling worker session is closed.");
		}
		if (this.pending !== undefined) {
			throw new Error("Docling worker session already has a pending request.");
		}

		const child = this.start();
		const requestId = `req-${this.requestNumber}-${randomUUID()}`;
		this.requestNumber += 1;

		return new Promise<readonly DoclingChunkDraft[]>((resolveRequest) => {
			this.pending = { requestId, input, resolve: resolveRequest };
			child.stdin.write(
				`${JSON.stringify({
					protocolVersion: "archivist-docling-v1",
					requestId,
					mediaType: input.mediaType,
					sourceText: input.text,
					maxTokens: input.maxTokens,
				})}\n`,
			);
		});
	}

	close(): Promise<void> {
		if (this.closePromise !== undefined) return this.closePromise;

		const child = this.child;
		if (child === undefined) {
			this.closePromise = Promise.resolve();
			return this.closePromise;
		}

		this.closePromise = new Promise<void>((resolveClose) => {
			child.once("close", () => resolveClose());
		});
		this.lines?.close();
		child.stdin.end();
		return this.closePromise;
	}

	private start(): ChildProcessWithoutNullStreams {
		if (this.child !== undefined) return this.child;

		const child = spawn(this.command, this.args, {
			shell: false,
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.child = child;
		this.lines = createInterface({ input: child.stdout });
		this.lines.on("line", (line) => this.handleResponseLine(line));
		return child;
	}

	private handleResponseLine(line: string): void {
		const pending = this.pending;
		if (pending === undefined) return;

		const candidates = parseWorkerResponse(JSON.parse(line), pending.requestId);
		const drafts = buildChunkDrafts(
			candidates,
			pending.input.versionId,
			pending.input.maxTokens,
		);
		this.pending = undefined;
		pending.resolve(drafts);
	}
}

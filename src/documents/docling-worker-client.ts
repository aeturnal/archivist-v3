import {
	spawn,
	type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import type { VersionId } from "../domain/contracts.js";
import { buildChunkDrafts, type DoclingChunkDraft } from "./docling-chunks.js";
import { parseWorkerResponse } from "./docling-protocol.js";

const packageDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const defaultCommand = "uv";
const defaultResponseLimitBytes = 128 * 1024 * 1024;
const defaultStderrLimitBytes = 64 * 1024;
const defaultRequestTimeoutMs = 120_000;
const defaultCloseTimeoutMs = 5_000;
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
	readonly responseLimitBytes?: number;
	readonly stderrLimitBytes?: number;
	readonly requestTimeoutMs?: number;
	readonly closeTimeoutMs?: number;
}

export class DoclingWorkerChunker implements DocumentChunker {
	readonly command: string;
	readonly args: readonly string[];
	private readonly responseLimitBytes: number;
	private readonly stderrLimitBytes: number;
	private readonly requestTimeoutMs: number;
	private readonly closeTimeoutMs: number;

	constructor(options: DoclingWorkerChunkerOptions = {}) {
		this.command = options.command ?? defaultCommand;
		this.args = options.args ?? defaultArguments;
		this.responseLimitBytes =
			options.responseLimitBytes ?? defaultResponseLimitBytes;
		this.stderrLimitBytes = options.stderrLimitBytes ?? defaultStderrLimitBytes;
		this.requestTimeoutMs = options.requestTimeoutMs ?? defaultRequestTimeoutMs;
		this.closeTimeoutMs = options.closeTimeoutMs ?? defaultCloseTimeoutMs;
	}

	openSession(): ChunkingSession {
		return new WorkerSession(
			this.command,
			this.args,
			this.responseLimitBytes,
			this.stderrLimitBytes,
			this.requestTimeoutMs,
			this.closeTimeoutMs,
		);
	}
}

class WorkerSession implements ChunkingSession {
	private child: ChildProcessWithoutNullStreams | undefined;
	private responseChunks: Buffer[] = [];
	private responseBytes = 0;
	private stderrBytes = 0;
	private requestNumber = 0;
	private childClosed = false;
	private resolveClose: (() => void) | undefined;
	private closeTimer: NodeJS.Timeout | undefined;
	private readonly onStdoutData = (chunk: Buffer | string): void => {
		this.handleStdoutData(chunk);
	};
	private readonly onStdoutEnd = (): void => {
		if (this.closePromise !== undefined) return;
		const error =
			this.responseBytes > 0
				? new Error("Docling worker response ended before a newline.")
				: new Error("Docling worker stdout ended unexpectedly.");
		this.poison(error);
	};
	private readonly onStdoutError = (): void => {
		this.poison(new Error("Docling worker stdout failed."));
	};
	private readonly onStderrData = (chunk: Buffer | string): void => {
		this.handleStderrData(chunk);
	};
	private readonly onStderrError = (): void => {
		this.poison(new Error("Docling worker stderr failed."));
	};
	private readonly onStdinError = (): void => {
		if (this.closePromise === undefined) {
			this.poison(new Error("Could not write to Docling worker."));
		}
	};
	private readonly onChildError = (): void => {
		this.poison(new Error("Could not start Docling worker."));
	};
	private readonly onChildClose = (): void => {
		const expectedClose = this.closePromise !== undefined;
		this.childClosed = true;
		if (!expectedClose) {
			const error =
				this.responseBytes > 0
					? new Error("Docling worker response ended before a newline.")
					: new Error("Docling worker exited before responding.");
			this.poison(error);
		}
		if (this.closeTimer !== undefined) {
			clearTimeout(this.closeTimer);
			this.closeTimer = undefined;
		}
		this.cleanupListeners();
		this.resolveClose?.();
		this.resolveClose = undefined;
	};
	private pending:
		| {
				readonly requestId: string;
				readonly input: ChunkingInput;
				readonly resolve: (drafts: readonly DoclingChunkDraft[]) => void;
				readonly reject: (error: Error) => void;
				readonly timeout: NodeJS.Timeout;
			  }
		| undefined;
	private poisonError: Error | undefined;
	private closePromise: Promise<void> | undefined;

	constructor(
		private readonly command: string,
		private readonly args: readonly string[],
		private readonly responseLimitBytes: number,
		private readonly stderrLimitBytes: number,
		private readonly requestTimeoutMs: number,
		private readonly closeTimeoutMs: number,
	) {}

	async chunk(input: ChunkingInput): Promise<readonly DoclingChunkDraft[]> {
		if (this.poisonError !== undefined) throw this.poisonError;
		if (this.closePromise !== undefined) {
			throw new Error("Docling worker session is closed.");
		}
		if (this.pending !== undefined) {
			throw new Error("Docling worker session already has a pending request.");
		}

		const child = this.start();
		const requestId = `req-${this.requestNumber}-${randomUUID()}`;
		this.requestNumber += 1;

		return new Promise<readonly DoclingChunkDraft[]>((resolveRequest, rejectRequest) => {
			const timeout = setTimeout(() => {
				this.poison(new Error("Docling worker request timed out."));
			}, this.requestTimeoutMs);
			this.pending = {
				requestId,
				input,
				resolve: resolveRequest,
				reject: rejectRequest,
				timeout,
			};
			const request = `${JSON.stringify({
				protocolVersion: "archivist-docling-v1",
				requestId,
				mediaType: input.mediaType,
				sourceText: input.text,
				maxTokens: input.maxTokens,
			})}\n`;
			try {
				child.stdin.write(request, (error) => {
					if (error !== undefined && error !== null) {
						this.poison(new Error("Could not write to Docling worker."));
					}
				});
			} catch {
				this.poison(new Error("Could not write to Docling worker."));
			}
		});
	}

	close(): Promise<void> {
		if (this.closePromise !== undefined) return this.closePromise;

		const pending = this.pending;
		this.pending = undefined;
		if (pending !== undefined) {
			clearTimeout(pending.timeout);
			pending.reject(
				new Error("Docling worker session closed before responding."),
			);
		}

		const child = this.child;
		if (child === undefined || this.childClosed) {
			this.cleanupListeners();
			this.closePromise = Promise.resolve();
			return this.closePromise;
		}

		this.closePromise = new Promise<void>((resolveClose) => {
			this.resolveClose = resolveClose;
		});
		child.stdin.end();
		if (!this.childClosed) {
			this.closeTimer = setTimeout(() => {
				this.closeTimer = undefined;
				if (!this.childClosed) child.kill("SIGKILL");
			}, this.closeTimeoutMs);
		}
		return this.closePromise;
	}

	private start(): ChildProcessWithoutNullStreams {
		if (this.child !== undefined) return this.child;

		let child: ChildProcessWithoutNullStreams;
		try {
			child = spawn(this.command, this.args, {
				shell: false,
				stdio: ["pipe", "pipe", "pipe"],
			});
		} catch {
			const error = new Error("Could not start Docling worker.");
			this.poison(error);
			throw error;
		}
		this.child = child;
		child.stdout.on("data", this.onStdoutData);
		child.stdout.once("end", this.onStdoutEnd);
		child.stdout.once("error", this.onStdoutError);
		child.stderr.on("data", this.onStderrData);
		child.stderr.once("error", this.onStderrError);
		child.stdin.once("error", this.onStdinError);
		child.once("error", this.onChildError);
		child.once("close", this.onChildClose);
		return child;
	}

	private handleStdoutData(chunk: Buffer | string): void {
		if (this.poisonError !== undefined) return;
		const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		let offset = 0;

		while (offset < bytes.length) {
			if (this.pending === undefined && this.responseBytes === 0) {
				this.poison(
					new Error("Docling worker returned an unexpected response."),
				);
				return;
			}

			const newline = bytes.indexOf(0x0a, offset);
			const end = newline === -1 ? bytes.length : newline;
			const segmentLength = end - offset;
			if (this.responseBytes + segmentLength > this.responseLimitBytes) {
				this.poison(
					new Error("Docling worker response exceeded the byte limit."),
				);
				return;
			}
			if (segmentLength > 0) {
				this.responseChunks.push(bytes.subarray(offset, end));
				this.responseBytes += segmentLength;
			}
			if (newline === -1) return;

			let line: string;
			try {
				line = new TextDecoder("utf-8", { fatal: true }).decode(
					Buffer.concat(this.responseChunks, this.responseBytes),
				);
			} catch {
				this.poison(new Error("Docling worker returned invalid UTF-8."));
				return;
			}
			this.responseChunks = [];
			this.responseBytes = 0;
			this.handleResponseLine(line);
			if (this.poisonError !== undefined) return;
			offset = newline + 1;
		}
	}

	private handleStderrData(chunk: Buffer | string): void {
		if (this.poisonError !== undefined) return;
		this.stderrBytes += Buffer.isBuffer(chunk)
			? chunk.length
			: Buffer.byteLength(chunk);
		if (this.stderrBytes > this.stderrLimitBytes) {
			this.poison(
				new Error("Docling worker stderr exceeded the byte limit."),
			);
		}
	}

	private handleResponseLine(line: string): void {
		const pending = this.pending;
		if (pending === undefined) {
			this.poison(
				new Error("Docling worker returned an unexpected response."),
			);
			return;
		}

		let response: unknown;
		try {
			response = JSON.parse(line);
		} catch {
			this.poison(new Error("Docling worker returned malformed JSON."));
			return;
		}

		try {
			const candidates = parseWorkerResponse(response, pending.requestId);
			const drafts = buildChunkDrafts(
				candidates,
				pending.input.versionId,
				pending.input.maxTokens,
			);
			this.pending = undefined;
			clearTimeout(pending.timeout);
			pending.resolve(drafts);
		} catch (error) {
			const failure = toError(error);
			this.pending = undefined;
			clearTimeout(pending.timeout);
			pending.reject(failure);
			if (!isRequestFailure(response, pending.requestId)) {
				this.poisonError = failure;
				void this.close();
			}
		}
	}

	private poison(error: Error): void {
		if (this.poisonError !== undefined) return;
		this.poisonError = error;
		const pending = this.pending;
		this.pending = undefined;
		if (pending !== undefined) {
			clearTimeout(pending.timeout);
			pending.reject(error);
		}
		void this.close();
	}

	private cleanupListeners(): void {
		const child = this.child;
		if (child === undefined) return;
		child.stdout.off("data", this.onStdoutData);
		child.stdout.off("end", this.onStdoutEnd);
		child.stdout.off("error", this.onStdoutError);
		child.stderr.off("data", this.onStderrData);
		child.stderr.off("error", this.onStderrError);
		child.stdin.off("error", this.onStdinError);
		child.off("error", this.onChildError);
		child.off("close", this.onChildClose);
	}
}

function isRequestFailure(response: unknown, requestId: string): boolean {
	if (typeof response !== "object" || response === null) return false;
	const value = response as Record<string, unknown>;
	return (
		Object.keys(value).length === 4 &&
		value.protocolVersion === "archivist-docling-v1" &&
		value.requestId === requestId &&
		value.ok === false &&
		value.code === "DOCLING_REQUEST_FAILED"
	);
}

function toError(error: unknown): Error {
	return error instanceof Error ? error : new Error("Docling worker failed.");
}

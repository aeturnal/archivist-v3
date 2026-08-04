import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import OpenAI from "openai";
import type { EmbeddingProvider, StableError } from "../domain/contracts.js";
import { EMBEDDING_DIMENSIONS, normalizeVector } from "./provider.js";

const MODEL = "text-embedding-3-small" as const;
const MAX_AUTH_BYTES = 64 * 1024;

function authRequired(): StableError {
	return {
		code: "ARCHIVIST_EMBEDDING_AUTH_REQUIRED",
		message:
			"Set an OpenAI API key in Archivist's isolated login before indexing or searching.",
	};
}

function invalidEmbedding(): StableError {
	return {
		code: "ARCHIVIST_EMBEDDING_INVALID",
		message: "The embedding input or response is invalid.",
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

async function readIsolatedApiKey(authPath: string): Promise<string | undefined> {
	try {
		const pathDetails = await lstat(authPath);
		if (!pathDetails.isFile() || pathDetails.size > MAX_AUTH_BYTES) {
			return undefined;
		}
		if (process.platform !== "win32") {
			if ((pathDetails.mode & 0o777) !== 0o600) return undefined;
			const uid = process.getuid?.();
			if (uid !== undefined && pathDetails.uid !== uid) return undefined;
		}

		const handle = await open(
			authPath,
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
		try {
			const openedDetails = await handle.stat();
			if (
				!openedDetails.isFile() ||
				openedDetails.size > MAX_AUTH_BYTES ||
				openedDetails.dev !== pathDetails.dev ||
				openedDetails.ino !== pathDetails.ino
			) {
				return undefined;
			}
			if (process.platform !== "win32") {
				if ((openedDetails.mode & 0o777) !== 0o600) return undefined;
				const uid = process.getuid?.();
				if (uid !== undefined && openedDetails.uid !== uid) return undefined;
			}

			const content = Buffer.alloc(MAX_AUTH_BYTES + 1);
			const { bytesRead } = await handle.read(content, 0, content.length, 0);
			if (bytesRead > MAX_AUTH_BYTES) return undefined;
			const parsed: unknown = JSON.parse(
				new TextDecoder("utf-8", { fatal: true }).decode(
					content.subarray(0, bytesRead),
				),
			);
			if (!isRecord(parsed) || !isRecord(parsed.openai)) return undefined;
			const credential = parsed.openai;
			if (
				credential.type !== "api_key" ||
				typeof credential.key !== "string" ||
				credential.key.trim() === "" ||
				credential.key.includes("$") ||
				credential.key.includes("!")
			) {
				return undefined;
			}
			return credential.key;
		} finally {
			await handle.close();
		}
	} catch {
		return undefined;
	}
}

export async function hasUsableIsolatedOpenAiApiKey(
	authPath: string,
): Promise<boolean> {
	return (await readIsolatedApiKey(authPath)) !== undefined;
}

function responseData(response: unknown): unknown[] {
	if (!isRecord(response) || !Array.isArray(response.data)) {
		throw invalidEmbedding();
	}
	return response.data;
}

function responseEntry(value: unknown): {
	index: number;
	embedding: number[];
} {
	if (
		!isRecord(value) ||
		typeof value.index !== "number" ||
		!Array.isArray(value.embedding) ||
		!value.embedding.every((item) => typeof item === "number")
	) {
		throw invalidEmbedding();
	}
	return { index: value.index, embedding: value.embedding };
}

export class OpenAiEmbeddingProvider implements EmbeddingProvider {
	readonly provider = "openai" as const;
	readonly model = MODEL;
	readonly dimensions: 1536 = EMBEDDING_DIMENSIONS;

	private constructor(private readonly client: OpenAI) {}

	static async fromIsolatedAuth(
		authPath: string,
	): Promise<OpenAiEmbeddingProvider> {
		if (typeof authPath !== "string" || authPath.trim() === "") {
			throw authRequired();
		}
		const apiKey = await readIsolatedApiKey(authPath);
		if (apiKey === undefined) throw authRequired();

		return new OpenAiEmbeddingProvider(new OpenAI({ apiKey }));
	}

	async embed(texts: readonly string[]): Promise<Float32Array[]> {
		if (
			!Array.isArray(texts) ||
			texts.length === 0 ||
			texts.some((text) => typeof text !== "string")
		) {
			throw invalidEmbedding();
		}

		const response: unknown = await this.client.embeddings.create({
			model: MODEL,
			input: [...texts],
			encoding_format: "float",
		});
		const data = responseData(response);

		if (data.length !== texts.length) {
			throw invalidEmbedding();
		}

		const byIndex = new Map<number, Float32Array>();
		for (const value of data) {
			const entry = responseEntry(value);
			if (
				!Number.isInteger(entry.index) ||
				entry.index < 0 ||
				entry.index >= texts.length ||
				byIndex.has(entry.index)
			) {
				throw invalidEmbedding();
			}
			byIndex.set(entry.index, normalizeVector(entry.embedding));
		}

		const vectors: Float32Array[] = [];
		for (let index = 0; index < texts.length; index += 1) {
			const vector = byIndex.get(index);
			if (vector === undefined) {
				throw invalidEmbedding();
			}
			vectors.push(vector);
		}
		return vectors;
	}
}

export class DeferredOpenAiEmbeddingProvider implements EmbeddingProvider {
	readonly provider = "openai" as const;
	readonly model = MODEL;
	readonly dimensions: 1536 = EMBEDDING_DIMENSIONS;
	private initialized: OpenAiEmbeddingProvider | undefined;
	private initialization: Promise<OpenAiEmbeddingProvider> | undefined;

	constructor(private readonly authPath: string) {}

	private getProvider(): Promise<OpenAiEmbeddingProvider> {
		if (this.initialization === undefined) {
			const initialization = OpenAiEmbeddingProvider.fromIsolatedAuth(
				this.authPath,
			);
			this.initialization = initialization;
			void initialization.catch(() => {
				if (this.initialization === initialization) {
					this.initialization = undefined;
				}
			});
		}
		return this.initialization;
	}

	async embed(texts: readonly string[]): Promise<Float32Array[]> {
		if (this.initialized === undefined) {
			this.initialized = await this.getProvider();
		}
		return this.initialized.embed(texts);
	}
}

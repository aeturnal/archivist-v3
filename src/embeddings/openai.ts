import { readStoredCredential } from "@earendil-works/pi-coding-agent";
import OpenAI from "openai";
import type { EmbeddingProvider, StableError } from "../domain/contracts.js";
import { EMBEDDING_DIMENSIONS, normalizeVector } from "./provider.js";

const MODEL = "text-embedding-3-small" as const;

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
		const credential = readStoredCredential("openai", authPath);
		if (
			credential?.type !== "api_key" ||
			typeof credential.key !== "string" ||
			credential.key.trim() === ""
		) {
			throw authRequired();
		}

		return new OpenAiEmbeddingProvider(new OpenAI({ apiKey: credential.key }));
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

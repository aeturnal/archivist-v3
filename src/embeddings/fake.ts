import { createHash } from "node:crypto";
import type { EmbeddingProvider } from "../domain/contracts.js";
import { EMBEDDING_DIMENSIONS, normalizeVector } from "./provider.js";

const FAKE_MODEL = "archivist-fake-v1" as const;
const INVALID_EMBEDDING_CODE = "ARCHIVIST_EMBEDDING_INVALID" as const;
const BLOCK_BYTES = 32;

function stableError(): {
	code: typeof INVALID_EMBEDDING_CODE;
	message: string;
} {
	return {
		code: INVALID_EMBEDDING_CODE,
		message: "The embedding input or vector is invalid.",
	};
}

function valuesForText(text: string): number[] {
	const seed = Buffer.from(`${FAKE_MODEL}\0${text}`, "utf8");
	const values: number[] = [];

	for (
		let blockIndex = 0;
		values.length < EMBEDDING_DIMENSIONS;
		blockIndex += 1
	) {
		const counter = Buffer.alloc(4);
		counter.writeUInt32BE(blockIndex);
		const block = createHash("sha256").update(seed).update(counter).digest();

		for (
			let byteIndex = 0;
			byteIndex < BLOCK_BYTES && values.length < EMBEDDING_DIMENSIONS;
			byteIndex += 1
		) {
			values.push(block[byteIndex]! / 127.5 - 1);
		}
	}

	return values;
}

export class DeterministicFakeEmbeddingProvider implements EmbeddingProvider {
	readonly provider = "fake" as const;
	readonly model = FAKE_MODEL;
	readonly dimensions: 1536 = EMBEDDING_DIMENSIONS;

	async embed(texts: readonly string[]): Promise<Float32Array[]> {
		if (
			!Array.isArray(texts) ||
			texts.length === 0 ||
			texts.some((text) => typeof text !== "string")
		) {
			throw stableError();
		}

		return texts.map((text) => normalizeVector(valuesForText(text)));
	}
}

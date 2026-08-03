import { createHash } from "node:crypto";
import type { IndexFingerprint, StableError } from "../domain/contracts.js";

const canonical = JSON.stringify({
	chunkingVersion: "heading-v1",
	dimensions: 1536,
	embeddingImplementation: "openai-v1",
	metric: "cosine",
	model: "text-embedding-3-small",
	normalization: "l2-v1",
	overlapCharacters: 0,
	provider: "openai",
	schemaVersion: 1,
	targetChunkCharacters: 1800,
});

const structuralFields = [
	"provider",
	"model",
	"dimensions",
	"normalization",
	"metric",
	"embeddingImplementation",
	"chunkingVersion",
	"targetChunkCharacters",
	"overlapCharacters",
	"schemaVersion",
] as const satisfies readonly (keyof Omit<IndexFingerprint, "value">)[];

function fingerprintMismatch(): StableError {
	return {
		code: "ARCHIVIST_FINGERPRINT_MISMATCH",
		message: "The index fingerprint does not match the required values.",
	};
}

export function createFingerprint(): IndexFingerprint {
	return {
		value: createHash("sha256").update(canonical, "utf8").digest("hex"),
		provider: "openai",
		model: "text-embedding-3-small",
		dimensions: 1536,
		normalization: "l2-v1",
		metric: "cosine",
		embeddingImplementation: "openai-v1",
		chunkingVersion: "heading-v1",
		targetChunkCharacters: 1800,
		overlapCharacters: 0,
		schemaVersion: 1,
	};
}

export function assertSameFingerprint(
	actual: IndexFingerprint,
	expected: IndexFingerprint,
): void {
	if (
		actual.value !== expected.value ||
		structuralFields.some((field) => actual[field] !== expected[field])
	) {
		throw fingerprintMismatch();
	}
}

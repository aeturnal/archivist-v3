import { createHash } from "node:crypto";
import type {
	FingerprintAgreement,
	IndexFingerprint,
	IndexFingerprintV1,
	IndexFingerprintV2,
	StableError,
} from "../domain/contracts.js";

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
] as const;

type StructuralFingerprint = Omit<IndexFingerprint, "value">;
type FingerprintComparable = StructuralFingerprint & { readonly value: string };

function canonicalFingerprint(fingerprint: StructuralFingerprint): string {
	return JSON.stringify({
		chunkingVersion: fingerprint.chunkingVersion,
		dimensions: fingerprint.dimensions,
		embeddingImplementation: fingerprint.embeddingImplementation,
		metric: fingerprint.metric,
		model: fingerprint.model,
		normalization: fingerprint.normalization,
		overlapCharacters: fingerprint.overlapCharacters,
		provider: fingerprint.provider,
		schemaVersion: fingerprint.schemaVersion,
		targetChunkCharacters: fingerprint.targetChunkCharacters,
	});
}

function withValue<Fingerprint extends StructuralFingerprint>(
	fingerprint: Fingerprint,
): Fingerprint & { readonly value: string } {
	return {
		value: createHash("sha256")
			.update(canonicalFingerprint(fingerprint), "utf8")
			.digest("hex"),
		...fingerprint,
	};
}

function fingerprintMismatch(): StableError {
	return {
		code: "ARCHIVIST_FINGERPRINT_MISMATCH",
		message: "The index fingerprint does not match the required values.",
	};
}

function integrityError(): StableError {
	return {
		code: "ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN",
		message: "The corpus fingerprint agreement could not be verified.",
	};
}

export function createLayer1Fingerprint(): IndexFingerprintV1 {
	return withValue({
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
	}) as IndexFingerprintV1;
}

export function createLayer2Fingerprint(): IndexFingerprintV2 {
	return withValue({
		provider: "openai",
		model: "text-embedding-3-small",
		dimensions: 1536,
		normalization: "l2-v1",
		metric: "cosine",
		embeddingImplementation: "openai-v1",
		chunkingVersion: "markdown-atomic-v2",
		targetChunkCharacters: 1800,
		overlapCharacters: 0,
		schemaVersion: 2,
	}) as IndexFingerprintV2;
}

export function createFingerprint(): IndexFingerprintV1 {
	return createLayer1Fingerprint();
}

export function isCanonicalFingerprint(fingerprint: IndexFingerprint): boolean {
	const expected =
		fingerprint.schemaVersion === 1
			? createLayer1Fingerprint()
			: createLayer2Fingerprint();
	try {
		assertSameFingerprint(fingerprint, expected);
		return true;
	} catch {
		return false;
	}
}

export function assertSameFingerprint(
	actual: FingerprintComparable,
	expected: FingerprintComparable,
): void {
	if (
		actual.value !== expected.value ||
		structuralFields.some((field) => actual[field] !== expected[field])
	) {
		throw fingerprintMismatch();
	}
}

export function classifyFingerprintAgreement(input: {
	readonly profile: IndexFingerprint;
	readonly registry: IndexFingerprint;
	readonly lance: IndexFingerprint;
}): FingerprintAgreement {
	try {
		assertSameFingerprint(input.profile, input.registry);
		assertSameFingerprint(input.profile, input.lance);
	} catch {
		return { kind: "integrity_error", error: integrityError() };
	}

	return input.profile.schemaVersion === 1
		? { kind: "legacy", fingerprint: input.profile }
		: { kind: "current", fingerprint: input.profile };
}

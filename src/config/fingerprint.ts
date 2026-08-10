import { createHash } from "node:crypto";
import type {
	FingerprintAgreement,
	IndexFingerprint,
	IndexFingerprintV1,
	IndexFingerprintV2,
	StableError,
} from "../domain/contracts.js";

type StructuralFingerprint =
	| Omit<IndexFingerprintV1, "value">
	| Omit<IndexFingerprintV2, "value">;
type FingerprintComparable = StructuralFingerprint & { readonly value: string };

function canonicalFingerprint(fingerprint: StructuralFingerprint): string {
	if (fingerprint.schemaVersion === 1) {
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

	return JSON.stringify({
		alwaysEmitHeadings: fingerprint.alwaysEmitHeadings,
		canonicalStreamSeparator: fingerprint.canonicalStreamSeparator,
		chunkingVersion: fingerprint.chunkingVersion,
		contextualizationVersion: fingerprint.contextualizationVersion,
		conversionVersion: fingerprint.conversionVersion,
		dimensions: fingerprint.dimensions,
		doclingCoreVersion: fingerprint.doclingCoreVersion,
		doclingVersion: fingerprint.doclingVersion,
		embeddingImplementation: fingerprint.embeddingImplementation,
		maxChunkTokens: fingerprint.maxChunkTokens,
		mergePeers: fingerprint.mergePeers,
		metric: fingerprint.metric,
		model: fingerprint.model,
		normalization: fingerprint.normalization,
		omitHeaderOnOverflow: fingerprint.omitHeaderOnOverflow,
		overlapTokens: fingerprint.overlapTokens,
		provider: fingerprint.provider,
		repeatTableHeader: fingerprint.repeatTableHeader,
		schemaVersion: fingerprint.schemaVersion,
		semchunkVersion: fingerprint.semchunkVersion,
		tiktokenVersion: fingerprint.tiktokenVersion,
		tokenizerEncoding: fingerprint.tokenizerEncoding,
		workerProtocolVersion: fingerprint.workerProtocolVersion,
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
		chunkingVersion: "docling-hybrid-v1",
		workerProtocolVersion: "archivist-docling-v1",
		conversionVersion: "docling-markdown-v1",
		doclingVersion: "2.118.1",
		doclingCoreVersion: "2.91.0",
		tiktokenVersion: "0.12.0",
		semchunkVersion: "3.2.5",
		tokenizerEncoding: "cl100k_base",
		maxChunkTokens: 1024,
		mergePeers: true,
		repeatTableHeader: true,
		omitHeaderOnOverflow: false,
		alwaysEmitHeadings: false,
		overlapTokens: 0,
		contextualizationVersion: "docling-stock-contextualize-v1",
		canonicalStreamSeparator: "\n\n",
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
		canonicalFingerprint(actual) !== canonicalFingerprint(expected)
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

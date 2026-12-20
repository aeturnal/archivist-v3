import { createHash, timingSafeEqual } from "node:crypto";
import { classifyFingerprintAgreement } from "../config/fingerprint.js";
import { readCorpusProfile } from "../config/profile.js";
import type { ArchivistLayout } from "../config/layout.js";
import type {
	CorpusRegistry,
	IncompleteVersion,
	IndexFingerprintV2,
	StableError,
	VectorIndex,
} from "../domain/contracts.js";
import {
	RECOVERY_ITEM_LIMIT,
	type CleanupServiceLike,
} from "./cleanup-service.js";
import type { ManagedSourceOperations } from "./import-service.js";
import type {
	ChunkingSession,
	DocumentChunker,
} from "./docling-worker-client.js";
import { isManagedSourceAbsentError, ManagedSourceDestinationOccupiedError } from "./managed-source.js";
import { normalizeText } from "./text.js";
import { nonVectorChunkPayloadDigest } from "../storage/chunk-payload.js";
import type { MnemonicIdentity } from "../identity/mnemonic.js";

export { RECOVERY_ITEM_LIMIT } from "./cleanup-service.js";

export interface RecoveryReport {
	readonly inspectedVersions: number;
	readonly activatedVersions: number;
	readonly failedVersions: number;
	readonly completedCleanupRecords: number;
	readonly workRemaining: boolean;
}

export interface RecoveryServiceLike {
	recover(): Promise<RecoveryReport>;
}

export interface RecoveryServiceDependencies {
	readonly layout: ArchivistLayout;
	readonly mnemonics: MnemonicIdentity;
	readonly registry: Pick<
		CorpusRegistry,
		| "readFingerprint"
		| "readRebuildOperation"
		| "markInterruptedRebuildFailed"
		| "listIncomplete"
		| "failAndScheduleCleanup"
		| "recordVerification"
		| "activateReady"
		| "counts"
	>;
	readonly index: Pick<VectorIndex, "readFingerprint" | "verify">;
	readonly sources: Pick<
		ManagedSourceOperations,
		"readStaged" | "readFinal" | "finalize"
	>;
	readonly chunker: DocumentChunker;
	readonly cleanup: CleanupServiceLike;
}

function recoveryFailure(): StableError {
	return {
		code: "ARCHIVIST_RECOVERY_FAILED",
		message: "Recovery could not complete this document version.",
	};
}

function matchesHash(bytes: Uint8Array, expected: string): boolean {
	const actual = createHash("sha256").update(bytes).digest("hex");
	return actual.length === expected.length && timingSafeEqual(
		Buffer.from(actual),
		Buffer.from(expected),
	);
}

async function expectedFromSource(
	version: IncompleteVersion,
	bytes: Uint8Array,
	fingerprint: IndexFingerprintV2,
	session: ChunkingSession,
) {
	const chunks = await session.chunk({
		text: normalizeText(bytes).text,
		mediaType: version.mediaType,
		versionId: version.versionId,
		maxTokens: 1024,
	});
	return chunks.map((chunk) => {
		const rowId = `${version.versionId}_${chunk.chunkId}`;
		return {
			chunkId: chunk.chunkId,
			rowId,
			payloadDigest: nonVectorChunkPayloadDigest({
				rowId,
				documentId: version.documentId,
				versionId: version.versionId,
				chunkId: chunk.chunkId,
				text: chunk.text,
				headingPath: chunk.headingPath,
				characterStart: chunk.characterStart,
				characterEnd: chunk.characterEnd,
				lineStart: chunk.lineStart,
				lineEnd: chunk.lineEnd,
				contentHash: version.contentHash,
				chunkingVersion: fingerprint.chunkingVersion,
				indexFingerprint: fingerprint.value,
			}),
		};
	});
}

function sameExpected(
	first: readonly { readonly chunkId: string; readonly rowId: string; readonly payloadDigest: string }[],
	second: readonly { readonly chunkId: string; readonly rowId: string; readonly payloadDigest: string }[],
): boolean {
	return first.length === second.length && first.every((identity, index) =>
		identity.chunkId === second[index]?.chunkId &&
		identity.rowId === second[index]?.rowId &&
		identity.payloadDigest === second[index]?.payloadDigest,
	);
}

export class RecoveryService implements RecoveryServiceLike {
	public constructor(private readonly dependencies: RecoveryServiceDependencies) {}

	public async recover(): Promise<RecoveryReport> {
		let inspectedVersions = 0;
		let activatedVersions = 0;
		let failedVersions = 0;
		let completedCleanupRecords = 0;

		try {
			await this.dependencies.registry.markInterruptedRebuildFailed();
		} catch {
			// The later agreement check keeps recovery blocked if rebuild state is unreadable.
		}

		const fingerprint = await this.currentFingerprint();
		if (fingerprint !== undefined) {
			let incomplete: readonly IncompleteVersion[] = [];
			try {
				incomplete = await this.dependencies.registry.listIncomplete(RECOVERY_ITEM_LIMIT);
			} catch {
				// Counts below conservatively retain blocked/recovering status.
			}
			let session: ChunkingSession | undefined;
			try {
				for (const version of incomplete) {
					inspectedVersions += 1;
					let failure = recoveryFailure();
					if (
						version.fingerprint !== undefined &&
						version.fingerprint.value === fingerprint.value &&
						version.expected !== undefined &&
						version.state === "indexed"
					) {
						try {
							await this.resumeIndexed(version, fingerprint, () => {
								session ??= this.dependencies.chunker.openSession();
								return session;
							});
							activatedVersions += 1;
							continue;
						} catch (error) {
							if (error instanceof ManagedSourceDestinationOccupiedError) failure = error;
						}
					}
					try {
						await this.dependencies.registry.failAndScheduleCleanup(version.versionId, failure);
						failedVersions += 1;
					} catch {
						// A failed transition remains incomplete and is reported by counts.
					}
				}
			} finally {
				try {
					await session?.close();
				} catch {
					// Recovery and cleanup state remain authoritative if worker close fails.
				}
			}
		}

		try {
			const cleanup = await this.dependencies.cleanup.runPending(RECOVERY_ITEM_LIMIT);
			completedCleanupRecords = cleanup.completed;
		} catch {
			// Startup must remain available with retained, retryable cleanup work.
		}

		let workRemaining = true;
		try {
			const counts = await this.dependencies.registry.counts();
			workRemaining = counts.incompleteVersionCount > 0 || counts.pendingCleanupCount > 0;
		} catch {
			// Unknown counts are treated as remaining work.
		}
		return {
			inspectedVersions,
			activatedVersions,
			failedVersions,
			completedCleanupRecords,
			workRemaining,
		};
	}

	private async currentFingerprint(): Promise<IndexFingerprintV2 | undefined> {
		try {
			const [profile, registry, lance, rebuild] = await Promise.all([
				readCorpusProfile(this.dependencies.layout),
				this.dependencies.registry.readFingerprint(),
				this.dependencies.index.readFingerprint(),
				this.dependencies.registry.readRebuildOperation(),
			]);
			const agreement = classifyFingerprintAgreement({ profile, registry, lance });
			return agreement.kind === "current" && rebuild === undefined
				? agreement.fingerprint
				: undefined;
		} catch {
			return undefined;
		}
	}

	private async resumeIndexed(
		version: IncompleteVersion,
		fingerprint: IndexFingerprintV2,
		openSession: () => ChunkingSession,
	): Promise<void> {
		if (
			version.expected === undefined ||
			version.expected.length === 0 ||
			version.actualChunkCount !== version.expected.length
		) {
			throw recoveryFailure();
		}
		const staged = await this.readManaged(version);
		if (!matchesHash(staged.bytes, version.contentHash)) throw recoveryFailure();
		if (this.dependencies.mnemonics.fromContentHash(version.contentHash) !== version.mnemonic) {
			throw {
				code: "ARCHIVIST_MNEMONIC_INTEGRITY_ERROR",
				message: "The document mnemonic could not be verified.",
			};
		}
		const expected = await expectedFromSource(
			version,
			staged.bytes,
			fingerprint,
			openSession(),
		);
		if (!sameExpected(expected, version.expected)) throw recoveryFailure();
		const verification = await this.dependencies.index.verify(
			version.versionId,
			expected,
			fingerprint,
		);
		if (
			verification.versionId !== version.versionId ||
			verification.expectedChunkCount !== expected.length ||
			verification.actualChunkCount !== expected.length
		) {
			throw recoveryFailure();
		}
		if (staged.isStaged) {
			await this.dependencies.sources.finalize(version.documentId, version.versionId);
		}
		const final = await this.dependencies.sources.readFinal(
			version.documentId,
			version.versionId,
		);
		if (!matchesHash(final, version.contentHash)) throw recoveryFailure();
		await this.dependencies.registry.recordVerification(
			version.versionId,
			verification.actualChunkCount,
		);
		await this.dependencies.registry.activateReady(version.versionId);
	}

	private async readManaged(version: IncompleteVersion): Promise<{
		readonly bytes: Uint8Array;
		readonly isStaged: boolean;
	}> {
		try {
			return {
				bytes: await this.dependencies.sources.readStaged(
					version.documentId,
					version.versionId,
				),
				isStaged: true,
			};
		} catch (error) {
			if (!isManagedSourceAbsentError(error)) throw error;
			return {
				bytes: await this.dependencies.sources.readFinal(
					version.documentId,
					version.versionId,
				),
				isStaged: false,
			};
		}
	}
}

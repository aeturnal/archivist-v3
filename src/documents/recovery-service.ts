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
import { isManagedSourceAbsentError } from "./managed-source.js";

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
			for (const version of incomplete) {
				inspectedVersions += 1;
				if (
					version.fingerprint !== undefined &&
					version.fingerprint.value === fingerprint.value &&
					version.state === "indexed"
				) {
					try {
						await this.resumeIndexed(version, fingerprint);
						activatedVersions += 1;
						continue;
					} catch {
						// Unsafe local state is failed and cleaned below.
					}
				}
				try {
					await this.dependencies.registry.failAndScheduleCleanup(
						version.versionId,
						recoveryFailure(),
					);
					failedVersions += 1;
				} catch {
					// A failed transition remains incomplete and is reported by counts.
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
	): Promise<void> {
		if (
			version.expected.length === 0 ||
			version.actualChunkCount !== version.expected.length
		) {
			throw recoveryFailure();
		}
		const staged = await this.readManaged(version);
		if (!matchesHash(staged.bytes, version.contentHash)) throw recoveryFailure();
		const verification = await this.dependencies.index.verify(
			version.versionId,
			version.expected,
			fingerprint,
		);
		if (
			verification.versionId !== version.versionId ||
			verification.expectedChunkCount !== version.expected.length ||
			verification.actualChunkCount !== version.expected.length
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

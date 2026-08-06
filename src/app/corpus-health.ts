import { classifyFingerprintAgreement } from "../config/fingerprint.js";
import { readCorpusProfile } from "../config/profile.js";
import type { ArchivistLayout } from "../config/layout.js";
import type {
	CorpusHealthServiceLike,
	CorpusRegistry,
	CorpusStatus,
	CorpusStatusCode,
	IndexFingerprint,
	StableError,
	VectorIndex,
} from "../domain/contracts.js";

export interface CorpusHealthServiceDependencies {
	readonly layout: ArchivistLayout;
	readonly registry: Pick<
		CorpusRegistry,
		"readFingerprint" | "readRebuildOperation" | "counts"
	>;
	readonly index: Pick<VectorIndex, "readFingerprint">;
	readonly initialIntegrityError?: StableError;
}

function integrityError(): StableError {
	return {
		code: "ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN",
		message: "The corpus integrity could not be verified.",
	};
}

function statusError(code: CorpusStatusCode): StableError {
	switch (code) {
		case "ARCHIVIST_REBUILD_REQUIRED":
			return {
				code,
				message: "The corpus must be rebuilt before importing documents.",
			};
		case "ARCHIVIST_CLEANUP_PENDING":
			return { code, message: "Corpus cleanup must finish before importing documents." };
		case "ARCHIVIST_RECOVERY_PENDING":
			return { code, message: "Corpus recovery must finish before importing documents." };
		case "ARCHIVIST_REBUILD_IN_PROGRESS":
			return { code, message: "A corpus rebuild is in progress." };
		case "ARCHIVIST_REBUILD_INTERRUPTED":
			return { code, message: "The corpus rebuild was interrupted." };
		case "ARCHIVIST_REBUILD_FAILED":
			return { code, message: "The corpus rebuild failed." };
		case "ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN":
			return integrityError();
	}
}

function failedResult<T>(result: PromiseSettledResult<T>): result is PromiseRejectedResult {
	return result.status === "rejected";
}

function failedCode(code: unknown): CorpusStatusCode | undefined {
	switch (code) {
		case "ARCHIVIST_REBUILD_INTERRUPTED":
		case "ARCHIVIST_REBUILD_FAILED":
			return code;
		default:
			return undefined;
	}
}

export class CorpusHealthService implements CorpusHealthServiceLike {
	private initialIntegrityError: StableError | undefined;

	public constructor(private readonly dependencies: CorpusHealthServiceDependencies) {
		this.initialIntegrityError = dependencies.initialIntegrityError;
	}

	public async status(): Promise<CorpusStatus> {
		return this.readStatus();
	}

	public async assertReadyForRebuildCompletion(operationId: string): Promise<void> {
		const status = await this.readStatus(operationId);
		if (status.health === "ready") return;
		throw statusError(status.codes[0] ?? "ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN");
	}

	private async readStatus(ownedRunningOperationId?: string): Promise<CorpusStatus> {
		const [profile, registry, index, operation, counts] = await Promise.allSettled([
			readCorpusProfile(this.dependencies.layout),
			this.dependencies.registry.readFingerprint(),
			this.dependencies.index.readFingerprint(),
			this.dependencies.registry.readRebuildOperation(),
			this.dependencies.registry.counts(),
		]);
		const readableCounts = failedResult(counts)
			? { incompleteVersionCount: 0, pendingCleanupCount: 0 }
			: counts.value;
		if (
			failedResult(profile) ||
			failedResult(registry) ||
			failedResult(index) ||
			failedResult(operation) ||
			failedResult(counts)
		) {
			return this.report(
				"blocked",
				readableCounts.incompleteVersionCount,
				readableCounts.pendingCleanupCount,
				["ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN"],
			);
		}

		const ownedRunningOperation =
			operation.value?.state === "running" &&
			operation.value.operationId === ownedRunningOperationId;
		if (operation.value?.state === "running" && !ownedRunningOperation) {
			return this.report(
				"blocked",
				counts.value.incompleteVersionCount,
				counts.value.pendingCleanupCount,
				["ARCHIVIST_REBUILD_IN_PROGRESS"],
			);
		}
		const agreement = classifyFingerprintAgreement({
			profile: profile.value,
			registry: registry.value,
			lance: index.value,
		});
		if (agreement.kind === "integrity_error") {
			return this.report("blocked", counts.value.incompleteVersionCount, counts.value.pendingCleanupCount, [
				"ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN",
			]);
		}
		if (this.initialIntegrityError !== undefined) {
			// A fresh exact agreement supersedes the startup-only profile read failure.
			this.initialIntegrityError = undefined;
		}
		if (agreement.kind === "legacy") {
			const codes: CorpusStatusCode[] = ["ARCHIVIST_REBUILD_REQUIRED"];
			if (
				operation.value?.state === "failed" &&
				failedCode(operation.value.stableErrorCode) === "ARCHIVIST_REBUILD_INTERRUPTED"
			) {
				codes.push("ARCHIVIST_REBUILD_INTERRUPTED");
			}
			return this.report(
				"blocked",
				counts.value.incompleteVersionCount,
				counts.value.pendingCleanupCount,
				codes,
			);
		}
		if (operation.value !== undefined && !ownedRunningOperation) {
			const code = failedCode(operation.value.stableErrorCode) ?? "ARCHIVIST_REBUILD_FAILED";
			return this.report("blocked", counts.value.incompleteVersionCount, counts.value.pendingCleanupCount, [code]);
		}
		const codes: CorpusStatusCode[] = [];
		if (counts.value.incompleteVersionCount > 0) codes.push("ARCHIVIST_RECOVERY_PENDING");
		if (counts.value.pendingCleanupCount > 0) codes.push("ARCHIVIST_CLEANUP_PENDING");
		return this.report(
			codes.length === 0 ? "ready" : "recovering",
			counts.value.incompleteVersionCount,
			counts.value.pendingCleanupCount,
			codes,
		);
	}

	public async assertImportable(): Promise<void> {
		const status = await this.status();
		if (status.health === "ready") return;
		throw statusError(status.codes[0] ?? "ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN");
	}

	public async preflightSearch(): Promise<CorpusStatus> {
		const status = await this.status();
		if (status.health === "blocked") {
			throw statusError(status.codes[0] ?? "ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN");
		}
		return status;
	}

	private report(
		health: CorpusStatus["health"],
		incompleteVersionCount: number,
		pendingCleanupCount: number,
		codes: readonly CorpusStatusCode[],
	): CorpusStatus {
		return { health, incompleteVersionCount, pendingCleanupCount, codes };
	}
}

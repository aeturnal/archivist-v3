import type {
	CorpusRegistry,
	VectorIndex,
} from "../domain/contracts.js";
import type { ManagedSourceOperations } from "./import-service.js";

export const RECOVERY_ITEM_LIMIT = 25;

export interface CleanupRunReport {
	readonly completed: number;
	readonly remaining: number;
}

export interface CleanupServiceLike {
	run(cleanupId: string): Promise<void>;
	runPending(limit: number): Promise<CleanupRunReport>;
}

export interface CleanupServiceDependencies {
	readonly registry: Pick<
		CorpusRegistry,
		| "getCleanup"
		| "getActiveByVersionIds"
		| "listPendingCleanup"
		| "advanceCleanup"
		| "finishCleanup"
		| "counts"
	>;
	readonly index: Pick<VectorIndex, "deleteVersion">;
	readonly sources: Pick<ManagedSourceOperations, "discard" | "discardStaged">;
}

export class CleanupService implements CleanupServiceLike {
	public constructor(private readonly dependencies: CleanupServiceDependencies) {}

	public async run(cleanupId: string): Promise<void> {
		let record = await this.dependencies.registry.getCleanup(cleanupId);
		if (
			record !== undefined &&
			(await this.dependencies.registry.getActiveByVersionIds([record.versionId])).length > 0
		) {
			throw new Error("Refusing to clean an active document version.");
		}
		if (record?.step === "pending") {
			await this.dependencies.index.deleteVersion(record.versionId);
			await this.dependencies.registry.advanceCleanup(
				record.cleanupId,
				"pending",
				"vectors_deleted",
			);
		}

		record = await this.dependencies.registry.getCleanup(cleanupId);
		if (record?.step === "vectors_deleted") {
			if (record.kind === "staged_source" || record.preserveFinal) {
				await this.dependencies.sources.discardStaged(record.documentId, record.versionId);
			} else {
				await this.dependencies.sources.discard(record.documentId, record.versionId);
			}
			await this.dependencies.registry.advanceCleanup(
				record.cleanupId,
				"vectors_deleted",
				"source_deleted",
			);
		}

		record = await this.dependencies.registry.getCleanup(cleanupId);
		if (record?.step === "source_deleted") {
			await this.dependencies.registry.finishCleanup(record.cleanupId);
		}
	}

	public async runPending(limit: number): Promise<CleanupRunReport> {
		if (!Number.isInteger(limit) || limit < 1 || limit > RECOVERY_ITEM_LIMIT) {
			throw new RangeError("Cleanup limit must be between 1 and 25.");
		}
		const records = await this.dependencies.registry.listPendingCleanup(limit);
		let completed = 0;
		for (const record of records) {
			try {
				await this.run(record.cleanupId);
				if (await this.dependencies.registry.getCleanup(record.cleanupId) === undefined) {
					completed += 1;
				}
			} catch {
				// Keep the durable record at its last completed boundary for a later pass.
			}
		}
		const { pendingCleanupCount: remaining } = await this.dependencies.registry.counts();
		return { completed, remaining };
	}
}

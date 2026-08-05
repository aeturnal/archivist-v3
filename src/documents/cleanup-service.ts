import type {
	CorpusRegistry,
	VectorIndex,
} from "../domain/contracts.js";
import type { ManagedSourceOperations } from "./import-service.js";

export interface CleanupServiceLike {
	run(cleanupId: string): Promise<void>;
}

export interface CleanupServiceDependencies {
	readonly registry: Pick<
		CorpusRegistry,
		"getCleanup" | "advanceCleanup" | "finishCleanup"
	>;
	readonly index: Pick<VectorIndex, "deleteVersion">;
	readonly sources: Pick<ManagedSourceOperations, "discard">;
}

export class CleanupService implements CleanupServiceLike {
	public constructor(private readonly dependencies: CleanupServiceDependencies) {}

	public async run(cleanupId: string): Promise<void> {
		let record = await this.dependencies.registry.getCleanup(cleanupId);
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
			await this.dependencies.sources.discard(record.documentId, record.versionId);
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
}

import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { chunkMarkdownAtomicV2, type ChunkDraft } from "./chunker.js";
import {
	decideImport,
	selectImportFiles,
	type SelectedImportFile,
} from "./import-request.js";
import type { CleanupServiceLike } from "./cleanup-service.js";
import type {
	ManagedCopy,
	StageManagedSourceInput,
} from "./managed-source.js";
import { normalizeText } from "./text.js";
import type {
	CorpusHealthServiceLike,
	CorpusRegistry,
	DocumentId,
	EmbeddingProvider,
	ImportRequest,
	IndexFingerprint,
	IndexedChunk,
	StableError,
	VectorIndex,
	VersionId,
} from "../domain/contracts.js";

const EMBEDDING_BATCH_SIZE = 32;

export type ImportItem =
	| {
			readonly normalizedName: string;
			readonly outcome: "imported";
			readonly cleanupPending?: true;
	  }
	| {
			readonly normalizedName: string;
			readonly outcome: "skipped" | "replacement_confirmation_required";
	  }
	| {
			readonly normalizedName: string;
			readonly outcome: "failed";
			readonly error: StableError;
	  };

export interface ImportReport {
	readonly items: readonly ImportItem[];
}

export interface ManagedSourceOperations {
	stageFromOriginal(input: StageManagedSourceInput): Promise<ManagedCopy>;
	readStaged(documentId: DocumentId, versionId: VersionId): Promise<Uint8Array>;
	readFinal(documentId: DocumentId, versionId: VersionId): Promise<Uint8Array>;
	finalize(documentId: DocumentId, versionId: VersionId): Promise<void>;
	discardStaged(documentId: DocumentId, versionId: VersionId): Promise<void>;
	discard(documentId: DocumentId, versionId: VersionId): Promise<void>;
}

export interface ImportServiceDependencies {
	readonly registry: CorpusRegistry;
	readonly sources: ManagedSourceOperations;
	readonly embeddings: EmbeddingProvider;
	readonly index: VectorIndex;
	readonly fingerprint: IndexFingerprint;
	readonly health: CorpusHealthServiceLike;
	readonly cleanup: CleanupServiceLike;
}

interface OpaqueIdentity {
	readonly documentId: DocumentId;
	readonly versionId: VersionId;
}

class ImportServiceError extends Error {
	public constructor(readonly stableError: StableError) {
		super(stableError.message);
	}
}

function importFailure(): StableError {
	return {
		code: "ARCHIVIST_IMPORT_FAILED",
		message: "The document import could not be completed.",
	};
}

function zeroChunksFailure(): StableError {
	return {
		code: "ARCHIVIST_ZERO_CHUNKS",
		message: "The document did not produce any indexable chunks.",
	};
}

function isStableError(error: unknown): error is StableError {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		typeof error.code === "string" &&
		"message" in error &&
		typeof error.message === "string"
	);
}

function publicFailure(error: unknown): StableError {
	if (error instanceof ImportServiceError) return error.stableError;
	return isStableError(error) ? error : importFailure();
}

function opaqueIdentity(documentId: DocumentId = randomUUID()): OpaqueIdentity {
	return { documentId, versionId: randomUUID() };
}

function assertHash(bytes: Uint8Array, expected: string): void {
	const actual = createHash("sha256").update(bytes).digest("hex");
	if (
		actual.length !== expected.length ||
		!timingSafeEqual(Buffer.from(actual), Buffer.from(expected))
	) {
		throw new ImportServiceError(importFailure());
	}
}

export class ImportService {
	public constructor(private readonly dependencies: ImportServiceDependencies) {}

	public async import(request: ImportRequest): Promise<ImportReport> {
		const files = await selectImportFiles(request);
		const items: ImportItem[] = [];

		for (const file of files) {
			items.push(await this.importFile(file, request.confirmReplacement));
		}
		return { items };
	}

	private async importFile(
		file: SelectedImportFile,
		confirmed: boolean,
	): Promise<ImportItem> {
		let identity: OpaqueIdentity | undefined;
		let staged = false;
		let pending: OpaqueIdentity | undefined;
		let activated = false;

		try {
			await this.dependencies.health.assertImportable();
			const summary = await this.dependencies.registry.findByNormalizedName(
				file.normalizedName,
			);
			const active = summary === undefined
				? undefined
				: await this.dependencies.registry.getActive(summary.documentId);
			if (summary !== undefined && active === undefined) {
				throw new ImportServiceError(importFailure());
			}
			const decision = decideImport(active, file, confirmed);
			if (decision.outcome === "replacement_confirmation_required") {
				return { normalizedName: file.normalizedName, outcome: decision.outcome };
			}
			if (decision.outcome === "skip") {
				if (active === undefined) throw new ImportServiceError(importFailure());
				await this.verifyActive(active);
				return { normalizedName: file.normalizedName, outcome: "skipped" };
			}

			identity = opaqueIdentity(summary?.documentId);
			const copy = await this.dependencies.sources.stageFromOriginal({
				originalPath: file.originalPath,
				...identity,
				mediaType: file.mediaType,
			});
			staged = true;
			const created = await this.dependencies.registry.createPending({
				...identity,
				normalizedName: file.normalizedName,
				displayName: file.displayName,
				contentHash: copy.contentHash,
				mediaType: copy.mediaType,
				expectedChunkCount: 0,
				indexFingerprint: this.dependencies.fingerprint.value,
			});
			pending = created;
			await this.dependencies.registry.markState(created.versionId, "copied");
			const normalized = normalizeText(
				await this.dependencies.sources.readStaged(
					created.documentId,
					created.versionId,
				),
			).text;
			await this.dependencies.registry.markState(created.versionId, "chunking");
			const chunks = chunkMarkdownAtomicV2(normalized, created.versionId);
			if (chunks.length === 0) {
				throw new ImportServiceError(zeroChunksFailure());
			}
			const expected = chunks.map((chunk) => ({
				chunkId: chunk.chunkId,
				rowId: `${created.versionId}_${chunk.chunkId}`,
			}));
			await this.dependencies.registry.recordExpectedChunks(created.versionId, expected);
			await this.dependencies.registry.markState(created.versionId, "embedding");
			const indexed = await this.embedChunks(chunks, created, copy.contentHash);
			await this.dependencies.index.index(indexed);
			await this.dependencies.registry.markState(created.versionId, "indexed", {
				actualChunkCount: chunks.length,
			});
			await this.dependencies.index.verify(
				created.versionId,
				expected,
				this.dependencies.fingerprint,
			);
			await this.dependencies.sources.finalize(created.documentId, created.versionId);
			assertHash(
				await this.dependencies.sources.readFinal(
					created.documentId,
					created.versionId,
				),
				created.contentHash,
			);
			await this.dependencies.registry.recordVerification(
				created.versionId,
				chunks.length,
			);
			const activation = await this.dependencies.registry.activateReady(created.versionId);
			activated = true;
			if (activation.cleanupId !== undefined) {
				try {
					await this.dependencies.cleanup.run(activation.cleanupId);
				} catch {
					return {
						normalizedName: file.normalizedName,
						outcome: "imported",
						cleanupPending: true,
					};
				}
			}
			return { normalizedName: file.normalizedName, outcome: "imported" };
		} catch (error) {
			const failure = publicFailure(error);
			if (activated) {
				return { normalizedName: file.normalizedName, outcome: "imported", cleanupPending: true };
			}
			if (pending !== undefined) {
				await this.failAndClean(pending, failure);
			} else if (staged && identity !== undefined) {
				await this.discardStaged(identity);
			}
			return { normalizedName: file.normalizedName, outcome: "failed", error: failure };
		}
	}

	private async verifyActive(active: {
		readonly documentId: DocumentId;
		readonly versionId: VersionId;
	}): Promise<void> {
		const normalized = normalizeText(
			await this.dependencies.sources.readFinal(active.documentId, active.versionId),
		).text;
		const chunks = chunkMarkdownAtomicV2(normalized, active.versionId);
		await this.dependencies.index.verify(
			active.versionId,
			chunks.map((chunk) => ({
				chunkId: chunk.chunkId,
				rowId: `${active.versionId}_${chunk.chunkId}`,
			})),
			this.dependencies.fingerprint,
		);
	}

	private async embedChunks(
		chunks: readonly ChunkDraft[],
		pending: OpaqueIdentity,
		contentHash: string,
	): Promise<readonly IndexedChunk[]> {
		const indexed: IndexedChunk[] = [];
		for (let start = 0; start < chunks.length; start += EMBEDDING_BATCH_SIZE) {
			const batch = chunks.slice(start, start + EMBEDDING_BATCH_SIZE);
			const vectors = await this.dependencies.embeddings.embed(
				batch.map((chunk) => chunk.text),
			);
			if (vectors.length !== batch.length) {
				throw new ImportServiceError(importFailure());
			}
			for (let index = 0; index < batch.length; index += 1) {
				const chunk = batch[index];
				const vector = vectors[index];
				if (chunk === undefined || vector === undefined) {
					throw new ImportServiceError(importFailure());
				}
				indexed.push({
					rowId: `${pending.versionId}_${chunk.chunkId}`,
					documentId: pending.documentId,
					versionId: pending.versionId,
					chunkId: chunk.chunkId,
					text: chunk.text,
					vector,
					headingPath: chunk.headingPath,
					characterStart: chunk.characterStart,
					characterEnd: chunk.characterEnd,
					lineStart: chunk.lineStart,
					lineEnd: chunk.lineEnd,
					contentHash,
					chunkingVersion: chunk.chunkingVersion,
					indexFingerprint: this.dependencies.fingerprint.value,
				});
			}
		}
		return indexed;
	}

	private async failAndClean(
		pending: OpaqueIdentity,
		failure: StableError,
	): Promise<void> {
		try {
			const cleanupId = await this.dependencies.registry.failAndScheduleCleanup(
				pending.versionId,
				failure,
			);
			await this.dependencies.cleanup.run(cleanupId);
		} catch {
			// The original import failure is stable; recovery owns any retained cleanup.
		}
	}

	private async discardStaged(identity: OpaqueIdentity): Promise<void> {
		try {
			await this.dependencies.sources.discardStaged(
				identity.documentId,
				identity.versionId,
			);
		} catch {
			// No registry record exists yet, so this remains a direct best-effort discard.
		}
	}
}

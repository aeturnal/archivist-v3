import { randomUUID } from "node:crypto";
import { chunkMarkdown, type ChunkDraft } from "./chunker.js";
import {
	decideImport,
	selectImportFiles,
	type SelectedImportFile,
} from "./import-request.js";
import type {
	ManagedCopy,
	StageManagedSourceInput,
} from "./managed-source.js";
import { normalizeText } from "./text.js";
import type {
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
			readonly outcome:
				| "imported"
				| "skipped"
				| "replacement_confirmation_required";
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
	read(documentId: DocumentId, versionId: VersionId): Promise<Uint8Array>;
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
}

interface OpaqueIdentity {
	readonly documentId: DocumentId;
	readonly versionId: VersionId;
}

class ImportServiceError extends Error {
	constructor(readonly stableError: StableError) {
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

function replacementUnavailableFailure(): StableError {
	return {
		code: "ARCHIVIST_REPLACEMENT_NOT_AVAILABLE",
		message: "Document replacement is not available in Layer 1.",
	};
}

function publicFailure(error: unknown): StableError {
	return error instanceof ImportServiceError
		? error.stableError
		: importFailure();
}

function opaqueIdentity(): OpaqueIdentity {
	return {
		documentId: randomUUID(),
		versionId: randomUUID(),
	};
}

export class ImportService {
	constructor(private readonly dependencies: ImportServiceDependencies) {}

	async import(request: ImportRequest): Promise<ImportReport> {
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
		const identity = opaqueIdentity();
		let staged = false;
		let pending:
			| {
					readonly documentId: DocumentId;
					readonly versionId: VersionId;
				  }
			| undefined;

		try {
			const summary = await this.dependencies.registry.findByNormalizedName(
				file.normalizedName,
			);
			const active =
				summary === undefined
					? undefined
					: await this.dependencies.registry.getActive(summary.documentId);
			if (summary !== undefined && active === undefined) {
				throw new ImportServiceError(importFailure());
			}
			const decision = decideImport(active, file, confirmed);
			if (decision.outcome === "replacement_confirmation_required") {
				return {
					normalizedName: file.normalizedName,
					outcome: decision.outcome,
				};
			}
			if (decision.outcome === "replacement_not_available") {
				return {
					normalizedName: file.normalizedName,
					outcome: "failed",
					error: replacementUnavailableFailure(),
				};
			}
			if (decision.outcome === "skip") {
				if (active === undefined) {
					throw new ImportServiceError(importFailure());
				}
				await this.verifyActive(active);
				return { normalizedName: file.normalizedName, outcome: "skipped" };
			}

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
			const bytes = await this.dependencies.sources.read(
				created.documentId,
				created.versionId,
			);
			await this.dependencies.registry.markState(created.versionId, "chunking");
			const chunks = chunkMarkdown(normalizeText(bytes).text, created.versionId);
			await this.dependencies.registry.setExpectedChunkCount(
				created.versionId,
				chunks.length,
			);
			if (chunks.length === 0) {
				throw new ImportServiceError(zeroChunksFailure());
			}
			await this.dependencies.registry.markState(created.versionId, "embedding");
			const indexed = await this.embedChunks(chunks, created, copy.contentHash);
			await this.dependencies.index.index(indexed);
			await this.dependencies.registry.markState(created.versionId, "indexed", {
				actualChunkCount: chunks.length,
			});
			await this.dependencies.index.verify(
				created.versionId,
				chunks.map((chunk) => chunk.chunkId),
				this.dependencies.fingerprint,
			);
			await this.dependencies.sources.finalize(
				created.documentId,
				created.versionId,
			);
			await this.dependencies.registry.activateReady(created.versionId);
			return { normalizedName: file.normalizedName, outcome: "imported" };
		} catch (error) {
			const failure = publicFailure(error);
			if (pending !== undefined) {
				await this.compensate(pending, failure.code);
			} else if (staged) {
				await this.discardStaged(identity);
			}
			return {
				normalizedName: file.normalizedName,
				outcome: "failed",
				error: failure,
			};
		}
	}

	private async verifyActive(active: {
		readonly documentId: DocumentId;
		readonly versionId: VersionId;
	}): Promise<void> {
		const bytes = await this.dependencies.sources.read(
			active.documentId,
			active.versionId,
		);
		const chunks = chunkMarkdown(normalizeText(bytes).text, active.versionId);
		await this.dependencies.index.verify(
			active.versionId,
			chunks.map((chunk) => chunk.chunkId),
			this.dependencies.fingerprint,
		);
	}

	private async embedChunks(
		chunks: readonly ChunkDraft[],
		pending: { readonly documentId: DocumentId; readonly versionId: VersionId },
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
					chunkingVersion: "heading-v1",
					indexFingerprint: this.dependencies.fingerprint.value,
				});
			}
		}
		return indexed;
	}

	private async compensate(
		pending: { readonly documentId: DocumentId; readonly versionId: VersionId },
		stableErrorCode: string,
	): Promise<void> {
		try {
			await this.dependencies.registry.markState(pending.versionId, "failed", {
				stableErrorCode,
			});
		} catch {
			// Continue the remaining best-effort compensation steps.
		}
		try {
			await this.dependencies.index.deleteVersion(pending.versionId);
		} catch {
			// Best-effort compensation must preserve the import result.
		}
		try {
			await this.dependencies.sources.discard(
				pending.documentId,
				pending.versionId,
			);
		} catch {
			// Best-effort compensation must preserve the import result.
		}
		try {
			await this.dependencies.registry.discardFailedNeverActiveVersion(
				pending.versionId,
			);
		} catch {
			// Best-effort compensation must preserve the import result.
		}
	}

	private async discardStaged(identity: OpaqueIdentity): Promise<void> {
		try {
			await this.dependencies.sources.discardStaged(
				identity.documentId,
				identity.versionId,
			);
		} catch {
			// Best-effort compensation must preserve the import result.
		}
	}
}

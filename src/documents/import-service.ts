import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { resolve } from "node:path";
import type { DoclingChunkDraft } from "./docling-chunks.js";
import type {
	ChunkingSession,
	DocumentChunker,
} from "./docling-worker-client.js";
import {
	isImportSelectionMismatch,
	normalizeReplacementName,
	selectValidatedImportFiles,
	validateImportRequest,
	type SelectedImportFile,
} from "./import-request.js";
import type { CleanupServiceLike } from "./cleanup-service.js";
import {
	ManagedSourceDestinationOccupiedError,
	newManagedVersionId,
	type ManagedCopy,
	type StageManagedSourceInput,
} from "./managed-source.js";
import { normalizeText } from "./text.js";
import { nonVectorChunkPayloadDigest } from "../storage/chunk-payload.js";
import type { MnemonicIdentity } from "../identity/mnemonic.js";
import type {
	CorpusHealthServiceLike,
	CorpusRegistry,
	DocumentId,
	DocumentMnemonic,
	EmbeddingProvider,
	ImportBatchLabel,
	ImportRequest,
	IndexFingerprint,
	IndexedChunk,
	ReadyDocumentVersion,
	StableError,
	VectorIndex,
	VersionId,
} from "../domain/contracts.js";

const EMBEDDING_BATCH_SIZE = 32;

export type ImportItem =
	| {
			readonly normalizedName: string;
			readonly mnemonic: DocumentMnemonic;
			readonly outcome: "imported";
			readonly cleanupPending?: true;
	  }
	| {
			readonly normalizedName: string;
			readonly mnemonic: DocumentMnemonic;
			readonly outcome: "skipped";
	  }
	| {
			readonly normalizedName: string;
			readonly mnemonic: DocumentMnemonic;
			readonly displayName: string;
			readonly previewRef: string;
			readonly outcome: "replacement_confirmation_required";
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
	readonly mnemonics: MnemonicIdentity;
	readonly registry: CorpusRegistry;
	readonly sources: ManagedSourceOperations;
	readonly embeddings: EmbeddingProvider;
	readonly chunker: DocumentChunker;
	readonly index: VectorIndex;
	readonly fingerprint: IndexFingerprint;
	readonly health: CorpusHealthServiceLike;
	readonly cleanup: CleanupServiceLike;
}

interface OpaqueIdentity {
	readonly documentId: DocumentId;
	readonly versionId: VersionId;
}

interface ReplacementPreview {
	readonly ref: string;
	readonly target: ReadyDocumentVersion;
	readonly input: SelectedImportFile;
	readonly batchLabel: string | undefined;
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

const replacementStale: StableError = {
	code: "ARCHIVIST_REPLACEMENT_STALE",
	message: "The replacement preview is stale; choose the current citation ID and preview again.",
};
const targetUnknown: StableError = {
	code: "ARCHIVIST_DOCUMENT_UNKNOWN",
	message: "The replacement target is not an active document.",
};

const publicImportFailures: Readonly<Record<string, StableError>> = {
	ARCHIVIST_REPLACEMENT_STALE: replacementStale,
	ARCHIVIST_IMPORT_PATH_LIMIT: {
		code: "ARCHIVIST_IMPORT_PATH_LIMIT",
		message: "An import cannot select more than 250 files.",
	},
	ARCHIVIST_IMPORT_SOURCE_INVALID: {
		code: "ARCHIVIST_IMPORT_SOURCE_INVALID",
		message: "An import source must be a supported regular file or directory.",
	},
	ARCHIVIST_IMPORT_SIZE_LIMIT: {
		code: "ARCHIVIST_IMPORT_SIZE_LIMIT",
		message: "An import cannot exceed 100 MiB.",
	},
	ARCHIVIST_IMPORT_REQUEST_INVALID: {
		code: "ARCHIVIST_IMPORT_REQUEST_INVALID",
		message: "The import request does not match the required shape.",
	},
	ARCHIVIST_IMPORT_PATH_INVALID: {
		code: "ARCHIVIST_IMPORT_PATH_INVALID",
		message: "Every import path must be absolute.",
	},
	ARCHIVIST_BATCH_CONFIRMATION_REQUIRED: {
		code: "ARCHIVIST_BATCH_CONFIRMATION_REQUIRED",
		message: "Batch confirmation is required for more than 10 files.",
	},
	ARCHIVIST_EMBEDDING_AUTH_REQUIRED: {
		code: "ARCHIVIST_EMBEDDING_AUTH_REQUIRED",
		message: "Set an OpenAI API key in Archivist's isolated login before indexing or searching.",
	},
	ARCHIVIST_INDEX_VERIFY_MISMATCH: {
		code: "ARCHIVIST_INDEX_VERIFY_MISMATCH",
		message: "The stored chunk IDs do not match the expected version.",
	},
	ARCHIVIST_REBUILD_REQUIRED: {
		code: "ARCHIVIST_REBUILD_REQUIRED",
		message: "The corpus must be rebuilt before importing documents.",
	},
	ARCHIVIST_CLEANUP_PENDING: {
		code: "ARCHIVIST_CLEANUP_PENDING",
		message: "Corpus cleanup must finish before importing documents.",
	},
	ARCHIVIST_RECOVERY_PENDING: {
		code: "ARCHIVIST_RECOVERY_PENDING",
		message: "Corpus recovery must finish before importing documents.",
	},
	ARCHIVIST_REBUILD_IN_PROGRESS: {
		code: "ARCHIVIST_REBUILD_IN_PROGRESS",
		message: "A corpus rebuild is in progress.",
	},
	ARCHIVIST_REBUILD_INTERRUPTED: {
		code: "ARCHIVIST_REBUILD_INTERRUPTED",
		message: "The corpus rebuild was interrupted.",
	},
	ARCHIVIST_REBUILD_FAILED: {
		code: "ARCHIVIST_REBUILD_FAILED",
		message: "The corpus rebuild failed.",
	},
	ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN: {
		code: "ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN",
		message: "The corpus integrity could not be verified.",
	},
	ARCHIVIST_DOCUMENT_DUPLICATE: {
		code: "ARCHIVIST_DOCUMENT_DUPLICATE",
		message: "The document content is already registered.",
	},
	ARCHIVIST_MNEMONIC_COLLISION: {
		code: "ARCHIVIST_MNEMONIC_COLLISION",
		message: "The document mnemonic collides with different content.",
	},
	ARCHIVIST_MNEMONIC_INTEGRITY_ERROR: {
		code: "ARCHIVIST_MNEMONIC_INTEGRITY_ERROR",
		message: "The document mnemonic could not be verified.",
	},
};

function publicFailure(error: unknown): StableError {
	if (error instanceof ImportServiceError) return error.stableError;
	return isStableError(error) ? publicImportFailures[error.code] ?? importFailure() : importFailure();
}

function opaqueIdentity(displayName: string, documentId: DocumentId = randomUUID()): OpaqueIdentity {
	return { documentId, versionId: newManagedVersionId(displayName) };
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

function sameSelectedInput(left: SelectedImportFile, right: SelectedImportFile): boolean {
	return left.originalPath === right.originalPath && left.byteLength === right.byteLength &&
		left.contentHash === right.contentHash && left.mediaType === right.mediaType &&
		left.sourceIdentity.dev === right.sourceIdentity.dev && left.sourceIdentity.ino === right.sourceIdentity.ino;
}

export class ImportService {
	// One runtime owns this service, so later imports must observe earlier lifecycle results.
	private importTail: Promise<void> = Promise.resolve();
	private latestPreview: ReplacementPreview | undefined;

	public constructor(private readonly dependencies: ImportServiceDependencies) {}

	public async import(input: ImportRequest): Promise<ImportReport> {
		const request = structuredClone(input);
		const previous = this.importTail;
		let release: (() => void) | undefined;
		const current = new Promise<void>((resolve) => { release = resolve; });
		this.importTail = previous.then(() => current, () => current);
		await previous.catch(() => undefined);

		try {
			const replacement = request?.replacement;
			const ref = replacement?.previewRef;
			const preview = ref !== undefined && this.latestPreview?.ref === ref ? this.latestPreview : undefined;
			// The queue serializes preview publication and takes the matching ref before any attempt can await I/O.
			if (preview !== undefined || (replacement != null && ref === undefined)) this.latestPreview = undefined;
			validateImportRequest(request);
			let files: readonly SelectedImportFile[];
			try {
				if (ref !== undefined && replacement !== undefined) {
					if (preview === undefined || preview.batchLabel !== request.batchLabel ||
						preview.input.originalPath !== resolve(request.paths[0]!) ||
						preview.target.mnemonic !== this.normalizeTarget(replacement.mnemonic, replacementStale)) {
						throw new ImportServiceError(replacementStale);
					}
					try {
						await this.assertActivePointer(preview.target, replacementStale);
					} catch (error) {
						return { items: [{
							normalizedName: normalizeReplacementName(request.paths[0]!), outcome: "failed", error: publicFailure(error),
						}] };
					}
				}
				files = await selectValidatedImportFiles(request);
			} catch (error) {
				if (ref === undefined || !(isImportSelectionMismatch(error) ||
					(error instanceof ImportServiceError && error.stableError === replacementStale))) throw error;
				return { items: [{
					normalizedName: normalizeReplacementName(request.paths[0]!), outcome: "failed", error: replacementStale,
				}] };
			}
			const batch: { current: ImportBatchLabel } = {
				current: request.batchLabel === undefined
					? { kind: "generated", batchId: randomUUID(), base: `Import ${new Date(Date.now()).toISOString()}` }
					: { kind: "supplied", label: request.batchLabel },
			};
			let session: ChunkingSession | undefined;
			try {
				const items: ImportItem[] = [];
				for (const file of files) {
					items.push(await this.importFile(file, request, preview,
						() => session ??= this.dependencies.chunker.openSession(), batch));
				}
				return { items };
			} finally {
				await session?.close();
			}
		} finally {
			release?.();
		}
	}

	private async importFile(
		file: SelectedImportFile,
		request: ImportRequest,
		preview: ReplacementPreview | undefined,
		openSession: () => ChunkingSession,
		batch: { current: ImportBatchLabel },
	): Promise<ImportItem> {
		let identity: OpaqueIdentity | undefined;
		let staged = false;
		let pending: (OpaqueIdentity & { readonly mnemonic: DocumentMnemonic }) | undefined;
		let activated = false;

		try {
			let target: ReadyDocumentVersion | undefined;
			if (request.replacement !== undefined) {
				const { mnemonic, previewRef } = request.replacement;
				if (previewRef === undefined) {
					const normalizedMnemonic = this.normalizeTarget(mnemonic, targetUnknown);
					await this.dependencies.health.assertImportable();
					const active = await this.dependencies.registry.findActiveByMnemonic(normalizedMnemonic);
					if (active === undefined) throw new ImportServiceError(targetUnknown);
					await this.verifyActive(active);
					const ref = randomUUID();
					this.latestPreview = { ref, target: active, input: file, batchLabel: request.batchLabel };
					return {
						normalizedName: active.normalizedName, displayName: active.displayName, mnemonic: active.mnemonic,
						outcome: "replacement_confirmation_required", previewRef: ref,
					};
				}
				if (preview === undefined || !sameSelectedInput(preview.input, file)) {
					throw new ImportServiceError(replacementStale);
				}
				target = preview.target;
				await this.assertActivePointer(target, replacementStale);
			}
			await this.dependencies.health.assertImportable();

			const existing = await this.dependencies.registry.findActiveByContentHash(file.contentHash);
			if (existing !== undefined) {
				await this.verifyActive(existing, target);
				if (target !== undefined) await this.assertActivePointer(target, replacementStale);
				return { normalizedName: file.normalizedName, mnemonic: existing.mnemonic, outcome: "skipped" };
			}

			if (target !== undefined) await this.assertActivePointer(target, replacementStale);
			identity = opaqueIdentity(target?.displayName ?? file.displayName, target?.documentId);
			const expectedActiveVersionId = target?.versionId;
			const copy = await this.dependencies.sources.stageFromOriginal({
				originalPath: file.originalPath,
				expectedSourceIdentity: file.sourceIdentity,
				...identity,
				mediaType: file.mediaType,
			});
			staged = true;
			if (copy.byteLength !== file.byteLength || copy.contentHash !== file.contentHash) {
				throw new ImportServiceError(importFailure());
			}
			const duplicate = await this.dependencies.registry.findActiveByContentHash(
				copy.contentHash,
			);
			if (duplicate !== undefined) {
				const cleanupId = await this.dependencies.registry.scheduleStagedSourceCleanup(
					identity.documentId,
					identity.versionId,
				);
				staged = false;
				await this.verifyActive(duplicate, target);
				await this.dependencies.cleanup.run(cleanupId);
				await this.assertSkipPointers(duplicate, target);
				return {
					normalizedName: file.normalizedName,
					mnemonic: duplicate.mnemonic,
					outcome: "skipped",
				};
			}
			const mnemonic = this.dependencies.mnemonics.fromContentHash(copy.contentHash);
			let created: Awaited<ReturnType<CorpusRegistry["createPending"]>>;
			try {
				created = await this.dependencies.registry.createPending({
					...identity,
					batch: batch.current,
					mnemonic,
					normalizedName: target?.normalizedName ?? file.normalizedName,
					displayName: target?.displayName ?? file.displayName,
					contentHash: copy.contentHash,
					mediaType: copy.mediaType,
					expectedChunkCount: 0,
					indexFingerprint: this.dependencies.fingerprint.value,
					...(expectedActiveVersionId === undefined ? {} : { expectedActiveVersionId }),
				});
			} catch (error) {
				if (!isStableError(error) || error.code !== "ARCHIVIST_DOCUMENT_DUPLICATE") throw error;
				const cleanupId = await this.dependencies.registry.scheduleStagedSourceCleanup(identity.documentId, identity.versionId);
				staged = false;
				const winner = await this.dependencies.registry.findActiveByContentHash(copy.contentHash);
				if (winner === undefined) {
					await this.dependencies.cleanup.run(cleanupId);
					throw error;
				}
				await this.verifyActive(winner, target);
				await this.dependencies.cleanup.run(cleanupId);
				await this.assertSkipPointers(winner, target);
				return { normalizedName: file.normalizedName, mnemonic: winner.mnemonic, outcome: "skipped" };
			}
			pending = created;
			if (batch.current.kind === "generated" && batch.current.allocatedLabel === undefined) {
				batch.current = { ...batch.current, allocatedLabel: created.batchLabel };
			}
			await this.dependencies.registry.markState(created.versionId, "copied");
			const stagedBytes = await this.dependencies.sources.readStaged(
				created.documentId,
				created.versionId,
			);
			assertHash(stagedBytes, created.contentHash);
			const normalized = normalizeText(stagedBytes).text;
			await this.dependencies.registry.markState(created.versionId, "chunking");
			const chunks = await openSession().chunk({
				text: normalized,
				mediaType: file.mediaType,
				versionId: created.versionId,
				maxTokens: 1024,
			});
			if (chunks.length === 0) {
				throw new ImportServiceError(zeroChunksFailure());
			}
			const indexed = await this.embedChunks(chunks, created, copy.contentHash);
			const expected = indexed.map(({ vector: _vector, ...chunk }) => ({
				chunkId: chunk.chunkId,
				rowId: chunk.rowId,
				payloadDigest: nonVectorChunkPayloadDigest(chunk),
			}));
			await this.dependencies.registry.recordExpectedChunks(created.versionId, expected);
			await this.dependencies.registry.markState(created.versionId, "embedding");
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
			if (
				this.dependencies.mnemonics.fromContentHash(created.contentHash) !==
				created.mnemonic
			) {
				throw new ImportServiceError({
					code: "ARCHIVIST_MNEMONIC_INTEGRITY_ERROR",
					message: "The document mnemonic could not be verified.",
				});
			}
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
						mnemonic: created.mnemonic,
						outcome: "imported",
						cleanupPending: true,
					};
				}
			}
			return {
				normalizedName: file.normalizedName,
				mnemonic: created.mnemonic,
				outcome: "imported",
			};
		} catch (error) {
			const failure = publicFailure(error);
			if (activated && pending !== undefined) {
				return {
					normalizedName: file.normalizedName,
					mnemonic: pending.mnemonic,
					outcome: "imported",
					cleanupPending: true,
				};
			}
			if (pending !== undefined) {
				await this.failAndClean(pending, error instanceof ManagedSourceDestinationOccupiedError ? error : failure);
			} else if (staged && identity !== undefined) {
				await this.discardStaged(identity);
			}
			return { normalizedName: file.normalizedName, outcome: "failed", error: failure };
		}
	}

	private normalizeTarget(mnemonic: DocumentMnemonic, failure: StableError): DocumentMnemonic {
		try {
			return this.dependencies.mnemonics.normalize(mnemonic);
		} catch {
			throw new ImportServiceError(failure);
		}
	}

	private async assertSkipPointers(duplicate: OpaqueIdentity, target: OpaqueIdentity | undefined): Promise<void> {
		const sameVersion = target?.versionId === duplicate.versionId;
		await this.assertActivePointer(duplicate, sameVersion ? replacementStale : undefined);
		if (!sameVersion && target !== undefined) await this.assertActivePointer(target, replacementStale);
	}

	private async verifyActive(active: {
		readonly documentId: DocumentId;
		readonly versionId: VersionId;
		readonly contentHash: string;
	}, target?: OpaqueIdentity): Promise<void> {
		const confirmedTarget = target?.documentId === active.documentId && target.versionId === active.versionId;
		try {
			assertHash(
				await this.dependencies.sources.readFinal(active.documentId, active.versionId),
				active.contentHash,
			);
			await this.dependencies.index.verify(
				active.versionId,
				await this.dependencies.registry.expectedChunks(active.versionId),
				this.dependencies.fingerprint,
			);
		} catch (error) {
			// Concurrent retirement may have removed this version's evidence during verification.
			if (confirmedTarget) await this.assertActivePointer(active, replacementStale);
			throw error;
		}
		await this.assertActivePointer(active, confirmedTarget ? replacementStale : undefined);
	}

	private async assertActivePointer(active: OpaqueIdentity, failure = importFailure()): Promise<void> {
		const current = await this.dependencies.registry.getActive(active.documentId);
		if (current?.versionId !== active.versionId) throw new ImportServiceError(failure);
	}

	private async embedChunks(
		chunks: readonly DoclingChunkDraft[],
		pending: OpaqueIdentity,
		contentHash: string,
	): Promise<readonly IndexedChunk[]> {
		const indexed: IndexedChunk[] = [];
		for (let start = 0; start < chunks.length; start += EMBEDDING_BATCH_SIZE) {
			const batch = chunks.slice(start, start + EMBEDDING_BATCH_SIZE);
			const vectors = await this.dependencies.embeddings.embed(
				batch.map((chunk) => chunk.embeddingText),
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
					chunkingVersion: this.dependencies.fingerprint.chunkingVersion,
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

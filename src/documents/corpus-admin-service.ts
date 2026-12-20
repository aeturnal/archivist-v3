import { createHash, timingSafeEqual } from "node:crypto";
import { Value } from "typebox/value";
import { assertSameFingerprint, createLayer2Fingerprint } from "../config/fingerprint.js";
import { SearchRebuildGate } from "../app/search-rebuild-gate.js";
import {
	prepareCorpusProfileReplacementForConfirmedRebuild,
	readCorpusProfile,
	replaceCorpusProfileForConfirmedRebuild,
} from "../config/profile.js";
import type { ArchivistLayout } from "../config/layout.js";
import {
	RebuildRequestSchema,
	RemovalRequestSchema,
	type ChunkingVersion,
	type CorpusAdminServiceLike,
	type CorpusHealthServiceLike,
	type CorpusRegistry,
	type EmbeddingProvider,
	type ExpectedChunkIdentity,
	type IndexedChunk,
	type ReadyDocumentVersion,
	type RebuildReport,
	type RebuildRequest,
	type RemovalReport,
	type RemovalRequest,
	type StableError,
	type VectorIndex,
} from "../domain/contracts.js";
import type { CleanupServiceLike } from "./cleanup-service.js";
import type { DoclingChunkDraft } from "./docling-chunks.js";
import type {
	ChunkingSession,
	DocumentChunker,
} from "./docling-worker-client.js";
import type { ManagedSourceOperations } from "./import-service.js";
import { normalizeText } from "./text.js";
import { nonVectorChunkPayloadDigest } from "../storage/chunk-payload.js";
import type { MnemonicIdentity } from "../identity/mnemonic.js";

export interface CorpusAdminServiceDependencies {
	readonly layout: ArchivistLayout;
	readonly mnemonics: MnemonicIdentity;
	readonly registry: Pick<
		CorpusRegistry,
		| "findActiveByMnemonic"
		| "countActiveDocuments"
		| "rebuildPreview"
		| "deactivateDocuments"
		| "listManagedActiveVersions"
		| "beginRebuild"
		| "failRebuild"
		| "completeRebuild"
		| "finishRebuild"
		| "readFingerprint"
	>;
	readonly index: Pick<VectorIndex, "index" | "verify" | "readFingerprint" | "resetForConfirmedRebuild">;
	readonly rebuildGate?: SearchRebuildGate;
	readonly chunker: DocumentChunker;
	readonly replaceProfile?: typeof replaceCorpusProfileForConfirmedRebuild;
	readonly sources: Pick<ManagedSourceOperations, "readFinal">;
	readonly embeddings: EmbeddingProvider;
	readonly health: CorpusHealthServiceLike;
	readonly cleanup: CleanupServiceLike;
}

function requestError(): StableError {
	return {
		code: "ARCHIVIST_CORPUS_ADMIN_REQUEST_INVALID",
		message: "The corpus administration request is invalid.",
	};
}

function cleanupError(): StableError {
	return {
		code: "ARCHIVIST_CLEANUP_PENDING",
		message: "Corpus cleanup must finish before importing documents.",
	};
}

function rebuildError(): StableError {
	return {
		code: "ARCHIVIST_REBUILD_FAILED",
		message: "The corpus rebuild failed.",
	};
}

function assertHash(bytes: Uint8Array, expected: string): void {
	const actual = createHash("sha256").update(bytes).digest("hex");
	if (
		actual.length !== expected.length ||
		!timingSafeEqual(Buffer.from(actual), Buffer.from(expected))
	) {
		throw new Error("Managed source hash mismatch.");
	}
}

export class CorpusAdminService implements CorpusAdminServiceLike {
	private readonly rebuildGate: SearchRebuildGate;
	private readonly replaceProfile: typeof replaceCorpusProfileForConfirmedRebuild;

	public constructor(private readonly dependencies: CorpusAdminServiceDependencies) {
		this.rebuildGate = dependencies.rebuildGate ?? new SearchRebuildGate();
		this.replaceProfile = dependencies.replaceProfile ?? replaceCorpusProfileForConfirmedRebuild;
	}

	public status() {
		return this.dependencies.health.status();
	}

	public async remove(request: RemovalRequest): Promise<RemovalReport> {
		if (!Value.Check(RemovalRequestSchema, request)) return this.removalRequestFailure();
		const validated = Value.Clone(request);
		let documents: Awaited<ReturnType<CorpusRegistry["findActiveByMnemonic"]>>[];
		let mnemonics: readonly RemovalRequest["mnemonics"][number][];
		try {
			mnemonics = validated.mnemonics.map((mnemonic) => this.dependencies.mnemonics.normalize(mnemonic));
			if (new Set(mnemonics).size !== mnemonics.length) return this.removalRequestFailure();
			documents = await Promise.all(
				mnemonics.map((mnemonic) => this.dependencies.registry.findActiveByMnemonic(mnemonic)),
			);
			if (documents.some((document) => document === undefined)) return this.removalRequestFailure();
		} catch {
			return this.removalRequestFailure();
		}
		const active = documents as NonNullable<typeof documents[number]>[];
		const displayNames = active.map((document) => document.displayName);
		if (!validated.confirmed) {
			return {
				outcome: "confirmation_required",
				documentCount: active.length,
				mnemonics,
				displayNames,
				errors: [],
			};
		}
		let removed: { readonly displayNames: readonly string[]; readonly cleanupIds: readonly string[] };
		try {
			removed = await this.dependencies.registry.deactivateDocuments(
				active.map((document) => document.documentId),
			);
		} catch {
			return this.removalRequestFailure();
		}
		for (const cleanupId of removed.cleanupIds) {
			try {
				await this.dependencies.cleanup.run(cleanupId);
			} catch {
				return {
					outcome: "removed",
					documentCount: active.length,
					mnemonics,
					displayNames: removed.displayNames,
					errors: [cleanupError()],
				};
			}
		}
		return {
			outcome: "removed",
			documentCount: active.length,
			mnemonics,
			displayNames: removed.displayNames,
			errors: [],
		};
	}

	private removalRequestFailure(): RemovalReport {
		return {
			outcome: "failed",
			documentCount: 0,
			mnemonics: [],
			displayNames: [],
			errors: [requestError()],
		};
	}

	public async rebuild(request: RebuildRequest): Promise<RebuildReport> {
		if (!Value.Check(RebuildRequestSchema, request)) {
			return { outcome: "failed", documentCount: 0, errors: [requestError()], legacyIncompleteCount: 0 };
		}
		const validated = Value.Clone(request);
		if (!validated.confirmed) {
			try {
				const preview = await this.dependencies.registry.rebuildPreview();
				return {
					outcome: "confirmation_required",
					documentCount: preview.documentCount,
					errors: [],
					legacyIncompleteCount: preview.legacyIncompleteCount,
					...(preview.legacyIncompleteCount === 0 ? {} : { legacyIncompleteWarning: true as const }),
				};
			} catch {
				return { outcome: "failed", documentCount: 0, errors: [requestError()], legacyIncompleteCount: 0 };
			}
		}
		const releaseRebuild = await this.rebuildGate.enterRebuild();
		const target = createLayer2Fingerprint();
		let operationId: string | undefined;
		let documentCount = 0;
		let legacyIncompleteCount = 0;
		try {
			const windowsProfile = process.platform === "win32"
				? await prepareCorpusProfileReplacementForConfirmedRebuild(this.dependencies.layout)
				: undefined;
			if (windowsProfile !== undefined && ("state" in windowsProfile || windowsProfile.value !== target.value)) {
				return { outcome: "failed", documentCount, errors: [rebuildError()], legacyIncompleteCount };
			}
			const operation = await this.dependencies.registry.beginRebuild(target);
			operationId = operation.operationId;
			legacyIncompleteCount = operation.legacyIncompleteCount;
			for (const cleanupId of operation.cleanupIds) {
				await this.dependencies.cleanup.run(cleanupId);
			}
			const active = await this.dependencies.registry.listManagedActiveVersions();
			documentCount = active.length;
			const profileState = windowsProfile ?? await prepareCorpusProfileReplacementForConfirmedRebuild(
				this.dependencies.layout,
			);
			for (const version of active) {
				assertHash(
					await this.dependencies.sources.readFinal(version.documentId, version.versionId),
					version.contentHash,
				);
				if (this.dependencies.mnemonics.fromContentHash(version.contentHash) !== version.mnemonic) {
					throw {
						code: "ARCHIVIST_MNEMONIC_INTEGRITY_ERROR",
						message: "The document mnemonic could not be verified.",
					};
				}
			}
			await this.dependencies.index.resetForConfirmedRebuild(target);
			const verified = [] as {
				versionId: ReadyDocumentVersion["versionId"];
				expected: readonly ExpectedChunkIdentity[];
				actualChunkCount: number;
			}[];
			let session: ChunkingSession | undefined;
			try {
				for (const version of active) {
					const bytes = await this.dependencies.sources.readFinal(version.documentId, version.versionId);
					assertHash(bytes, version.contentHash);
					if (this.dependencies.mnemonics.fromContentHash(version.contentHash) !== version.mnemonic) {
						throw {
							code: "ARCHIVIST_MNEMONIC_INTEGRITY_ERROR",
							message: "The document mnemonic could not be verified.",
						};
					}
					session ??= this.dependencies.chunker.openSession();
					const chunks = await session.chunk({
						text: normalizeText(bytes).text,
						mediaType: version.mediaType,
						versionId: version.versionId,
						maxTokens: 1024,
					});
					if (chunks.length === 0) throw new Error("Managed source produced no chunks.");
					const indexed = await this.embedChunks(chunks, version, target.value, target.chunkingVersion);
					const expected = indexed.map(({ vector: _vector, ...chunk }) => ({
						chunkId: chunk.chunkId,
						rowId: chunk.rowId,
						payloadDigest: nonVectorChunkPayloadDigest(chunk),
					}));
					await this.dependencies.index.index(indexed);
					const confirmation = await this.dependencies.index.verify(
						version.versionId,
						expected,
						target,
					);
					if (
						confirmation.versionId !== version.versionId ||
						confirmation.expectedChunkCount !== expected.length ||
						confirmation.actualChunkCount !== expected.length
					) {
						throw new Error("Rebuild index verification failed.");
					}
					verified.push({ versionId: version.versionId, expected, actualChunkCount: expected.length });
				}
			} finally {
				await session?.close();
			}
			if (windowsProfile === undefined) {
				await this.replaceProfile(this.dependencies.layout, profileState, target);
			}
			await this.dependencies.registry.completeRebuild(operationId, verified, target);
			const [profile, registry, index] = await Promise.all([
				readCorpusProfile(this.dependencies.layout),
				this.dependencies.registry.readFingerprint(),
				this.dependencies.index.readFingerprint(),
			]);
			try {
				assertSameFingerprint(profile, target);
				assertSameFingerprint(registry, target);
				assertSameFingerprint(index, target);
			} catch {
				throw new Error("Rebuild fingerprint agreement failed.");
			}
			await this.dependencies.health.assertReadyForRebuildCompletion(operationId);
			await this.dependencies.registry.finishRebuild(operationId, target);
			return { outcome: "rebuilt", documentCount, errors: [], legacyIncompleteCount };
		} catch {
			if (operationId !== undefined) {
				try {
					await this.dependencies.registry.failRebuild(operationId, rebuildError());
				} catch {
					// The stored operation remains the durable search and import fence.
				}
			}
			return { outcome: "failed", documentCount, errors: [rebuildError()], legacyIncompleteCount };
		} finally {
			releaseRebuild();
		}
	}

	private async embedChunks(
		chunks: readonly DoclingChunkDraft[],
		version: ReadyDocumentVersion,
		fingerprint: string,
		chunkingVersion: ChunkingVersion,
	): Promise<readonly IndexedChunk[]> {
		const indexed: IndexedChunk[] = [];
		for (let start = 0; start < chunks.length; start += 32) {
			const batch = chunks.slice(start, start + 32);
			const vectors = await this.dependencies.embeddings.embed(batch.map((chunk) => chunk.embeddingText));
			if (vectors.length !== batch.length) throw new Error("Embedding count mismatch.");
			for (let offset = 0; offset < batch.length; offset += 1) {
				const chunk = batch[offset];
				const vector = vectors[offset];
				if (chunk === undefined || vector === undefined) throw new Error("Embedding is missing.");
				indexed.push({
					rowId: `${version.versionId}_${chunk.chunkId}`,
					documentId: version.documentId,
					versionId: version.versionId,
					chunkId: chunk.chunkId,
					text: chunk.text,
					vector,
					headingPath: chunk.headingPath,
					characterStart: chunk.characterStart,
					characterEnd: chunk.characterEnd,
					lineStart: chunk.lineStart,
					lineEnd: chunk.lineEnd,
					contentHash: version.contentHash,
					chunkingVersion,
					indexFingerprint: fingerprint,
				});
			}
		}
		return indexed;
	}
}

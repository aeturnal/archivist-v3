# Durable Ingestion Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver Layer 2 durable ingestion and corpus administration with exact integrity checks, safe confirmed replacement/removal/rebuild, bounded local-only recovery, and no change to the established query-completion contract.

**Architecture:** SQLite stays authoritative for lifecycle stages, active pointers, expected row identities and canonical non-vector payload digests, cleanup progress, and the singleton rebuild operation. Managed sources and LanceDB remain separate version-scoped stores; activation occurs only after source, fingerprint, row, chunk, payload-digest, and vector checks pass, and one SQLite transaction switches the pointer and records cleanup. A validated exact v1/v2 fingerprint union lets a valid Layer 1 corpus open in blocked administration mode. Malformed or disagreeing stores fail closed; a malformed profile must be manually moved or removed before a fresh confirmed rebuild may repair the resulting missing profile.

**Tech Stack:** Node.js `>=22.19.0`; npm; TypeScript `5.9.3` strict NodeNext ESM; `@types/node` `24.12.4`; TypeBox `1.3.10`; Vitest `4.1.10`; `node:sqlite`; LanceDB `0.33.0`; OpenAI SDK `7.3.0`; Pi SDK `0.83.0`; `@iarna/toml` `2.2.5`; `tsx` `4.23.5`.

## Global Constraints

- Modify only files listed in this plan. Do not change `src/bin/archivist.ts`; the existing bare command and `--check` behavior remain the complete CLI surface.
- Require Node.js `>=22.19.0`. Keep TypeScript `module` and `moduleResolution` as `NodeNext`, `strict: true`, `noUncheckedIndexedAccess: true`, `exactOptionalPropertyTypes: true`, and ESM output.
- Do not add or upgrade dependencies. Use the exact package versions in the Tech Stack.
- Ordinary tests are offline. Use deterministic fake embeddings and never contact OpenAI, a conversational provider, or another network service.
- TypeBox remains canonical for tool input, fingerprints, persisted cleanup/rebuild records, and public corpus status. Validate data read from profile, SQLite JSON, Lance metadata, and tool requests before use.
- Preserve the current no-follow, bounded-size, exact-mode, inode/device identity, physical-containment, and private-mode protections. Directories remain `0o700` and sensitive files remain `0o600` where modes are supported.
- Keep the existing profile read limit at `16 * 1024` bytes. Valid v1 profile replacement uses an exclusive no-follow temporary file, file `fsync`, atomic same-directory rename, and parent-directory `fsync`. Confirmed missing-profile repair uses exclusive no-clobber publication plus file and parent-directory `fsync`. A malformed existing profile is never moved, unlinked, overwritten, renamed, hard-linked, or otherwise mutated; the user must manually move or remove it before a fresh confirmed rebuild.
- Keep opaque document, version, chunk, row, query-run, evidence, cleanup, and operation IDs. Layer 2 persists an exact SHA-256 digest of each canonical non-vector indexed chunk payload with its expected chunk/row identity, but corpus-tool output, status, administration reports, and traces never reveal original or managed paths, content hashes, vectors, scores, distances, credentials, raw fingerprints, SQLite details, or private exception text. Preserve the separate existing `--check` health contract.
- Preserve import limits: at most `50` selected files, `100 * 1024 * 1024` selected bytes, confirmation above `10` files, and embedding batches of at most `32` chunks. Keep supported inputs to Markdown and plain text.
- Preserve replacement-key behavior: source basename normalized with Unicode NFC and lowercased. Managed copies remain authoritative after import.
- Preserve OpenAI `text-embedding-3-small`, exactly `1536` finite float components, explicit `l2-v1` normalization, cosine distance, and `openai-v1` embedding implementation.
- The exact v1 fingerprint is `heading-v1`, target `1800`, overlap `0`, schema `1`. The exact v2 fingerprint is `markdown-atomic-v2`, target `1800`, overlap `0`, schema `2`. Both use the other embedding fields above.
- `IndexFingerprintSchema` is a validated union of exact v1 and exact v2 objects. It does not accept partial, mixed, semantically close, or unknown-field values.
- Fresh empty corpora initialize v2. Three valid stores agreeing on v1 produce blocked health with `ARCHIVIST_REBUILD_REQUIRED`; status, inspection/listing, confirmed removal, and confirmed rebuild remain available. Malformed values or disagreement produce blocked health with `ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN`.
- The Layer 2 registry remains schema2. There is no mixed-fingerprint indexing/search, compatibility search/import, implicit migration, automatic rebuild, retained version history, rollback command, vector digest, extra generation, or extra lifecycle stage. The payload digest covers only the canonical non-vector indexed payload; vectors, scores, and distances are excluded, and no vector digest exists. Its exact canonical field order is row ID, document ID, version ID, chunk ID, content hash, chunking version, index fingerprint, heading path, complete text, character start/end, and line start/end.
- A confirmed rebuild is the only code path allowed to replace v1 profile/registry/Lance metadata with v2. Before creating its singleton operation, it may consume only never-active nonterminal attempts from an exact v1 registry in the same `BEGIN IMMEDIATE` transaction: it marks them failed, creates cleanup records, returns their opaque cleanup IDs/count internally, and establishes the running fence. It runs that authorized cleanup in vector/source/metadata order before reading rebuild sources or changing target index data. A cleanup failure fails the rebuild and retains the cleanup and fence; startup never creates new legacy failure transitions.
- Registry mutation gates prevent races: `createPending` and confirmed removal reject a running rebuild in their own SQLite transactions; `beginRebuild` rejects existing cleanup, a running operation, current-v2 incomplete work, and any legacy candidate named by an active pointer. Its legacy preview exposes only a safe count and warning, never identities or private data. These checks, not a prompt or process-local timing assumption, serialize import/removal against rebuild.
- Keep lifecycle states exactly `pending -> copied -> chunking -> embedding -> indexed -> ready`, with any nonterminal state able to transition to `failed`. Do not add another lifecycle value.
- Only a `ready` version named by `documents.active_version_id` is searchable. Replacement keeps the old active-ready version searchable until the new source, exact identities, rows, and vectors pass verification.
- Activation is one SQLite transaction that marks the candidate ready, switches the active pointer, and inserts superseded-version cleanup. A pre-activation failure never changes the old pointer.
- Confirmed removal first atomically clears active pointers and inserts cleanup records, then performs idempotent external deletion. An absent row/file during cleanup counts as completed work.
- Cleanup order is vectors, managed source, then eligible SQLite version/document metadata. Persist progress after each store boundary. Never remove an active version.
- Startup recovery handles at most `25` incomplete versions and `25` cleanup records per launch. It performs no provider call. It may locally re-verify/finalize/activate an already indexed version only when all stores already agree on v2 and no rebuild operation exists; otherwise it finishes only already-authorized idempotent cleanup. In current v2 state it marks other never-active incomplete work failed.
- Startup never resumes or continues rebuild target changes. It changes an interrupted `running` rebuild operation to `failed` with `ARCHIVIST_REBUILD_INTERRUPTED`, may finish only cleanup already authorized by completed activation, removal, or the confirmed rebuild, and leaves the corpus blocked until a new confirmed request.
- Layer 2 public `CorpusStatus` stays exactly lean: `health`, `incompleteVersionCount`, `pendingCleanupCount`, and `codes`. It contains no raw fingerprint, store-match marker, path, identity, exhaustive diagnostic, or private error.
- Keep `SearchResponse` discriminated only by `kind: "success" | "retrieval_error"`. Every service failure includes a `queryRunId` and returns `results: []` with a stable error.
- Search starts its evidence run and trace first. It then performs status/integrity preflight before embedding or vector search. A blocked preflight returns retrieval error for that run, issues no evidence, and leaves trace closure to the current Pi tool mapping.
- A recovering corpus may search verified active-ready versions; a blocked corpus may not. Candidate-version checks are bounded by the existing `12`-candidate search limit and issue no partial evidence after any integrity error.
- Preserve exactly three valid `search_corpus` calls per real user message, the visible `Search N of 3` line, visible query-run/evidence IDs, at most `12` candidates, at most `8` exact evidence chunks, at most `8` rereads, the `120_000` ms deadline, and no aggregate evidence-character cap.
- Preserve normal assistant prose, import terminal behavior, live trace mappings, process-local traces, dormant answer modules, historical sessions, four standard tools, isolated Pi state/resources, redaction, and all existing tests. A committed replacement with failed immediate cleanup remains `imported` and carries only `cleanupPending: true`; the corpus is `recovering` until cleanup finishes.
- Layer 2 adds only `remove_documents` and `rebuild_corpus`. The final active set is four standard tools plus eight corpus tools, exactly twelve total. The active custom corpus list does not include the historical final-answer tool. Unconfirmed previews are nonterminal; confirmed removal/rebuild results and handled failures are terminal after execution begins.
- Keep `npm run e2e` unchanged; it continues to run only `test/e2e/secure-vertical-slice.test.ts`. The Layer 2 demo is a separate offline Vitest command.
- Layer 2 does not add query expansion, ranking changes, synthesis, grounding review, document cards, durable query history, or provider-backed evaluation.

---

## Exact File Map

| Path | Action | Responsibility |
| --- | --- | --- |
| `src/domain/contracts.ts` | Modify | Exact v1/v2 schemas, durable internal records/interfaces, lean public status, and removal/rebuild request/report schemas. |
| `src/config/fingerprint.ts` | Modify | Build exact v1/v2 fingerprints, validate canonical values, and classify three-store agreement without fallback. |
| `src/config/profile.ts` | Modify | Refactor existing `ensureCorpusProfile`; securely read either exact version, initialize fresh v2, and securely compare-and-replace only for confirmed rebuild. |
| `src/storage/registry.ts` | Modify | Migrate schema 1 to 2; persist expected identities, lifecycle verification, cleanup progress, active-pointer changes, removal, and singleton rebuild state. |
| `src/storage/lance-index.ts` | Modify | Read exact metadata without startup coercion, verify exact rows, canonical non-vector payload digests, and vectors, delete versions idempotently, and reset the one target table only for confirmed rebuild. |
| `src/storage/chunk-payload.ts` | Create | Compute the exact SHA-256 digest for the canonical non-vector indexed chunk payload; vectors, scores, and distances are not included. |
| `src/documents/chunker.ts` | Modify | Keep the current v1 helper for historical tests and add deterministic `chunkMarkdownAtomicV2`. |
| `src/documents/managed-source.ts` | Modify | Add exact staged/final reads and idempotent version cleanup while retaining all current filesystem protections. |
| `src/documents/import-request.ts` | Modify | Turn a confirmed changed-content decision into replacement import while preserving every current request bound. |
| `src/documents/import-service.ts` | Modify | Use v2, enforce corpus write preflight, verify source/index state, activate atomically, and run immediate cleanup. |
| `src/documents/cleanup-service.ts` | Create | Execute persisted vector/source/metadata cleanup steps idempotently. |
| `src/documents/recovery-service.ts` | Create | Perform bounded local-only startup recovery and stop interrupted rebuilds. |
| `src/documents/corpus-admin-service.ts` | Create | Implement confirmed removal and in-place confirmed rebuild from authoritative managed sources. |
| `src/app/corpus-health.ts` | Create | Produce lean health and stable blocked/recovering gates from profile/registry/Lance state. |
| `src/retrieval/search-service.ts` | Modify | Run health preflight inside a started run/trace and verify bounded active candidate versions before evidence issuance. |
| `src/app/container.ts` | Modify | Open valid v1/v2 stores without coercion, initialize fresh v2, compose Layer 2 services, and run bounded recovery before returning. |
| `src/pi/tools.ts` | Modify | Expose lean status plus confirmed removal/rebuild with public-code allowlisting. |
| `src/pi/runtime.ts` | Modify | Allow exactly eight corpus tools plus the four existing standard tools. |
| `resources/main-agent/AGENTS.md` | Modify | Describe exactly twelve active tools and the blocked/recovery administration policy. |
| `test/helpers.ts` | Modify | Add v1/v2 temporary corpus builders, raw test-only corruption helpers, crash seams, restart helpers, and fake-provider call counters. |
| `test/domain/contracts.test.ts` | Modify | Validate exact fingerprint union, lean status, and administration schemas. |
| `test/config/fingerprint.test.ts` | Modify | Test exact v1/v2 canonical construction and three-store classification. |
| `test/config/profile.test.ts` | Create | Test secure v1/v2 profile reads, fresh v2 initialization, invalid profiles, and confirmed compare-and-replace. |
| `test/storage/registry.test.ts` | Modify | Preserve existing registry security and active-ready behavior under schema 2. |
| `test/storage/registry-lifecycle.test.ts` | Create | Test migration, transition matrix, expected identities, atomic activation/cleanup, removal, and rebuild-operation state. |
| `test/storage/lance-index.test.ts` | Modify | Preserve current Lance schema/search/delete behavior for exact-version rows. |
| `test/storage/lance-index-verification.test.ts` | Create | Test metadata, exact count/chunk/row/payload-digest/vector verification failures, and corrupted candidate rows. |
| `test/storage/chunk-payload.test.ts` | Create | Lock the canonical field order, covered fields, SHA-256 result, and explicit vector/score/distance exclusion. |
| `test/documents/chunker.test.ts` | Modify | Keep current v1 coordinate/identity regression coverage. |
| `test/documents/chunker-atomic.test.ts` | Create | Test v2 fences, tables, oversized atomic blocks, prose splitting, zero overlap, and coordinates. |
| `test/documents/managed-source.test.ts` | Modify | Test staged/final reads, private modes, no-follow behavior, and repeated cleanup. |
| `test/documents/import-request.test.ts` | Modify | Test confirmed replacement decision without changing selection bounds. |
| `test/documents/import-service.test.ts` | Modify | Preserve first-import, duplicate, batching, compensation, redaction, and terminal report behavior under v2. |
| `test/documents/durable-import.test.ts` | Create | Test confirmed replacement verification, pre/post-activation failures, and immediate cleanup. |
| `test/documents/recovery.test.ts` | Create | Test finite limits, local indexed resume, failure of unsafe work, cleanup progress, and interrupted rebuild handling. |
| `test/documents/corpus-admin.test.ts` | Create | Test confirmation, atomic removal, in-place rebuild, failure/interruption blocking, restart, and source preservation. |
| `test/retrieval/search-service.test.ts` | Modify | Preserve current response, budgets, active filtering, evidence, and trace-start behavior with health dependency. |
| `test/retrieval/integrity-fence.test.ts` | Create | Test pre-embedding blocking, recovering search, bounded exact candidate checks, zero evidence on error, and stable response shape. |
| `test/app/container.test.ts` | Modify | Test fresh v2, valid-v1 blocked startup, composition, recovery-before-return, security, health, and disposal. |
| `test/pi/tools.test.ts` | Modify | Test exactly eight custom tools, schemas, lean status, confirmation, redaction, terminal import, gate, and trace mappings. |
| `test/pi/runtime.test.ts` | Modify | Test exactly twelve active tools across initial/new/resumed/forked sessions while preserving runtime isolation and search reset. |
| `test/pi/resources.test.ts` | Modify | Test the exact twelve-tool bundled policy and absence of the historical final-answer tool. |
| `test/release/layer-1-contract.test.ts` | Modify | Extend the release/package contract to Layer 2 without weakening Layer 1 assertions. |
| `test/e2e/durable-ingestion.test.ts` | Create | Offline demo of v2 import, replacement, restart cleanup, blocked v1, confirmed rebuild, search, and removal. |
| `README.md` | Modify | Describe current Layer 2 behavior, twelve tools, confirmation, and link the detailed guide. |
| `docs/layer-2.md` | Create | Ship the executable offline demo, health/codes, recovery bounds, administration behavior, security limits, and exclusions. |
| `package.json` | Modify | Include `docs/layer-2.md` in the package allowlist; leave scripts and dependency versions unchanged. |

## Shared Interfaces

These names and signatures are fixed across tasks. Internal records may contain hashes and identities, but `CorpusStatus`, Pi details, rendered text, and traces may not.

```ts
export type IndexFingerprintV1 = Static<typeof IndexFingerprintV1Schema>;
export type IndexFingerprintV2 = Static<typeof IndexFingerprintV2Schema>;
export type IndexFingerprint = IndexFingerprintV1 | IndexFingerprintV2;
export type ChunkingVersion = "heading-v1" | "markdown-atomic-v2";

export interface ExpectedChunkIdentity {
  readonly chunkId: ChunkId;
  readonly rowId: string;
  readonly payloadDigest: string;
}

export type CleanupKind =
  | "superseded_version"
  | "removed_document"
  | "failed_version";
export type CleanupStep = "pending" | "vectors_deleted" | "source_deleted";

export interface CleanupRecord {
  readonly cleanupId: string;
  readonly kind: CleanupKind;
  readonly documentId: DocumentId;
  readonly versionId: VersionId;
  readonly step: CleanupStep;
}

export interface IncompleteVersion {
  readonly documentId: DocumentId;
  readonly versionId: VersionId;
  readonly state: Exclude<DocumentVersionState, "ready" | "failed">;
  readonly contentHash: string;
  readonly fingerprint: IndexFingerprint;
  readonly expected: readonly ExpectedChunkIdentity[];
  readonly actualChunkCount?: number;
  readonly verificationCompleted: boolean;
}

export interface VersionVerification {
  readonly versionId: VersionId;
  readonly expectedChunkCount: number;
  readonly actualChunkCount: number;
}

export interface ActivationResult {
  readonly ready: ReadyDocumentVersion;
  readonly cleanupId?: string;
}

export interface RegistryCounts {
  readonly incompleteVersionCount: number;
  readonly pendingCleanupCount: number;
}

export type RebuildOperation = {
  readonly operationId: string;
  readonly state: "running" | "failed";
  readonly targetFingerprint: IndexFingerprintV2;
  readonly stableErrorCode?: string;
};

export type CorpusHealth = "ready" | "blocked" | "recovering";
export type CorpusStatusCode =
  | "ARCHIVIST_REBUILD_REQUIRED"
  | "ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN"
  | "ARCHIVIST_REBUILD_IN_PROGRESS"
  | "ARCHIVIST_REBUILD_INTERRUPTED"
  | "ARCHIVIST_REBUILD_FAILED"
  | "ARCHIVIST_RECOVERY_PENDING"
  | "ARCHIVIST_CLEANUP_PENDING";

export interface CorpusStatus {
  readonly health: CorpusHealth;
  readonly incompleteVersionCount: number;
  readonly pendingCleanupCount: number;
  readonly codes: readonly CorpusStatusCode[];
}

export type FingerprintAgreement =
  | { readonly kind: "current"; readonly fingerprint: IndexFingerprintV2 }
  | { readonly kind: "legacy"; readonly fingerprint: IndexFingerprintV1 }
  | { readonly kind: "integrity_error"; readonly error: StableError };

export interface CleanupRunReport {
  readonly completed: number;
  readonly remaining: number;
}

export interface RecoveryRunReport {
  readonly inspectedVersions: number;
  readonly activatedVersions: number;
  readonly failedVersions: number;
  readonly completedCleanup: number;
  readonly workRemaining: boolean;
}

export interface RemovalRequest {
  readonly documentIds: readonly DocumentId[];
  readonly confirmed: boolean;
}
export interface RemovalReport {
  readonly outcome: "confirmation_required" | "removed" | "failed";
  readonly documentCount: number;
  readonly displayNames: readonly string[];
  readonly errors: readonly StableError[];
}
export interface RebuildRequest { readonly confirmed: boolean }
export interface RebuildReport {
  readonly outcome: "confirmation_required" | "rebuilt" | "failed";
  readonly documentCount: number;
  readonly errors: readonly StableError[];
}

export type ImportItem =
  | { readonly normalizedName: string; readonly outcome: "imported"; readonly cleanupPending?: true }
  | { readonly normalizedName: string; readonly outcome: "skipped" | "replacement_confirmation_required" }
  | { readonly normalizedName: string; readonly outcome: "failed"; readonly error: StableError };

export interface CorpusHealthServiceLike {
  status(): Promise<CorpusStatus>;
  assertImportable(): Promise<void>;
  preflightSearch(): Promise<CorpusStatus>;
}

export interface CleanupServiceLike {
  run(cleanupId: string): Promise<void>;
  runPending(limit: number): Promise<CleanupRunReport>;
}

export interface RecoveryServiceLike {
  recover(): Promise<RecoveryRunReport>;
}

export interface CorpusAdminServiceLike {
  status(): Promise<CorpusStatus>;
  remove(request: RemovalRequest): Promise<RemovalReport>;
  rebuild(request: RebuildRequest): Promise<RebuildReport>;
}
```

The additive storage methods used by later tasks are also fixed:

```ts
interface CorpusRegistry {
  readFingerprint(): Promise<IndexFingerprint>;
  recordExpectedChunks(
    versionId: VersionId,
    expected: readonly ExpectedChunkIdentity[],
  ): Promise<void>;
  recordVerification(versionId: VersionId, actualChunkCount: number): Promise<void>;
  activateReady(versionId: VersionId): Promise<ActivationResult>;
  listIncomplete(limit: number): Promise<readonly IncompleteVersion[]>;
  failAndScheduleCleanup(versionId: VersionId, error: StableError): Promise<string>;
  listPendingCleanup(limit: number): Promise<readonly CleanupRecord[]>;
  advanceCleanup(cleanupId: string, from: CleanupStep, to: CleanupStep): Promise<void>;
  finishCleanup(cleanupId: string): Promise<void>;
  getCleanup(cleanupId: string): Promise<CleanupRecord | undefined>;
  getActiveByVersionIds(versionIds: readonly VersionId[]): Promise<readonly DocumentSummary[]>;
  expectedChunks(versionId: VersionId): Promise<readonly ExpectedChunkIdentity[]>;
  counts(): Promise<RegistryCounts>;
  deactivateDocuments(documentIds: readonly DocumentId[]): Promise<{
    readonly displayNames: readonly string[];
    readonly cleanupIds: readonly string[];
  }>;
  listManagedActiveVersions(): Promise<readonly ReadyDocumentVersion[]>;
  rebuildPreview(): Promise<{ readonly documentCount: number; readonly legacyIncompleteCount: number }>;
  beginRebuild(target: IndexFingerprintV2): Promise<RebuildOperation & {
    readonly cleanupIds: readonly string[];
    readonly legacyIncompleteCount: number;
  }>;
  readRebuildOperation(): Promise<RebuildOperation | undefined>;
  markInterruptedRebuildFailed(): Promise<boolean>;
  failRebuild(operationId: string, error: StableError): Promise<void>;
  completeRebuild(operationId: string, input: readonly {
    readonly versionId: VersionId;
    readonly expected: readonly ExpectedChunkIdentity[];
    readonly actualChunkCount: number;
  }[], fingerprint: IndexFingerprintV2): Promise<void>;
  finishRebuild(operationId: string, fingerprint: IndexFingerprintV2): Promise<void>;
}

interface VectorIndex {
  readFingerprint(): Promise<IndexFingerprint>;
  assertFingerprint(fingerprint: IndexFingerprint): Promise<void>;
  index(chunks: readonly IndexedChunk[]): Promise<void>;
  verify(
    versionId: VersionId,
    expected: readonly ExpectedChunkIdentity[] | readonly ChunkId[],
    fingerprint: IndexFingerprint,
  ): Promise<VersionVerification>;
  search(vector: Float32Array, limit: number): Promise<readonly VectorHit[]>;
  deleteVersion(versionId: VersionId): Promise<void>;
  resetForConfirmedRebuild(fingerprint: IndexFingerprintV2): Promise<void>;
}
```

The test-only helpers added incrementally to `test/helpers.ts` also use fixed names. They may inspect only temporary test homes and never appear in production exports:

```ts
export class CountingFakeEmbeddingProvider extends DeterministicFakeEmbeddingProvider {
  calls: number;
  embed(texts: readonly string[]): Promise<Float32Array[]>;
}

export function stable(code: string): StableError;
export function failOnce<Target extends object>(
  target: Target,
  operation: keyof Target,
): Target;

export interface RegistryFixture {
  readonly layout: ArchivistLayout;
  readonly registry: SqliteCorpusRegistry;
  readonly fingerprint: IndexFingerprint;
}
export function createSchema1RegistryFixture(
  path: string,
  fingerprint: IndexFingerprintV1,
): Promise<void>;
export function makeRegistryFixture(
  fingerprint: IndexFingerprint,
): Promise<RegistryFixture>;
export function seedReadyVersion(
  fixture: RegistryFixture,
  identity: { readonly documentId: DocumentId; readonly versionId: VersionId },
): Promise<ReadyDocumentVersion>;
export function seedIndexedVersion(
  fixture: RegistryFixture,
  identity: { readonly documentId: DocumentId; readonly versionId: VersionId },
): Promise<PendingDocumentVersion>;

export interface LanceFixture {
  readonly layout: ArchivistLayout;
  readonly index: LanceChunkIndex;
  readonly fingerprint: IndexFingerprint;
}
export function makeLanceFixture(fingerprint: IndexFingerprint): Promise<LanceFixture>;
export function indexedChunk(
  fingerprint: IndexFingerprint,
  versionId: VersionId,
  chunkId: ChunkId,
): IndexedChunk;
export function makeCorruptLanceFixture(
  corruption: "wrong_dimensions" | "nan" | "infinite" | "zero" | "not_normalized",
): Promise<LanceFixture & { readonly expected: readonly ExpectedChunkIdentity[] }>;
export function tableNames(lanceDbDir: string): Promise<readonly string[]>;

export interface Layer2TestHarness extends ArchivistContainer {
  readonly index: LanceChunkIndex;
  readonly sources: ManagedSourceStore;
  readonly cleanup: CleanupService;
  readonly recovery: RecoveryService;
  readonly health: CorpusHealthService;
  readonly corpus: CorpusAdminService;
  readonly embeddings: EmbeddingProvider;
  makeImportService(overrides: Partial<ImportServiceDependencies>): ImportService;
  makeCleanupService(overrides: Partial<CleanupServiceDependencies>): CleanupService;
  seedActive(displayName: string, text: string): Promise<ReadyDocumentVersion>;
  seedLegacyActive(displayName: string, text: string): Promise<ReadyDocumentVersion>;
  seedIncompleteVersions(count: number, state: Exclude<DocumentVersionState, "indexed" | "ready" | "failed">): Promise<void>;
  seedIndexedNeverActive(displayName: string, text: string): Promise<IncompleteVersion>;
  seedFailedVersionCleanup(): Promise<string>;
  corruptActiveVector(displayName: string): Promise<void>;
  rawLanceRows(): Promise<readonly Record<string, unknown>[]>;
  issuedEvidenceCount(): number;
  profile(): Promise<IndexFingerprint>;
  importPath(relativePath: string, text: string): Promise<ImportReport>;
  replacePath(relativePath: string, text: string, confirmed: boolean): Promise<ImportReport>;
  restart(options?: { readonly recoverOnCreate?: boolean }): Promise<Layer2TestHarness>;
}

export function makeLayer2Container(options?: {
  readonly embeddings?: EmbeddingProvider;
  readonly recoverOnCreate?: boolean;
}): Promise<Layer2TestHarness>;
export function makeLegacyLayer1Container(options?: {
  readonly embeddings?: EmbeddingProvider;
  readonly recoverOnCreate?: boolean;
}): Promise<Layer2TestHarness>;
```

`CleanupServiceDependencies` is exactly `{ registry: CorpusRegistry; index: VectorIndex; sources: ManagedSourceOperations }`. `makeCleanupService` and `makeImportService` merge supplied overrides over the harness's real temporary-home dependencies. `restart` disposes open handles, reopens the same temporary home, and optionally runs the normal bounded startup pass.

### Task 1: Add exact v1/v2 fingerprints, secure profile APIs, and lean contracts

**Files:**
- Modify: `src/domain/contracts.ts`
- Modify: `src/config/fingerprint.ts`
- Modify: `src/config/profile.ts`
- Modify: `test/domain/contracts.test.ts`
- Modify: `test/config/fingerprint.test.ts`
- Create: `test/config/profile.test.ts`

**Interfaces:**
- Consumes: existing `IndexFingerprintSchema`, `IndexFingerprint`, `ensureCorpusProfile(layout, fingerprint)`, `assertContained`, `StableError`, and existing domain exports.
- Produces: every fingerprint/status/administration type in Shared Interfaces; internal startup-fatal `ARCHIVIST_PROFILE_SECURITY_ERROR` for containment, symlink, type, mode, inode/device, and unsafe I/O failures; redacted `ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN` for malformed canonical profile content; `createLayer1Fingerprint(): IndexFingerprintV1`; `createLayer2Fingerprint(): IndexFingerprintV2`; historical fixture helper `createFingerprint(): IndexFingerprintV1`; `classifyFingerprintAgreement(input: { profile: IndexFingerprint; registry: IndexFingerprint; lance: IndexFingerprint }): FingerprintAgreement`; `readCorpusProfile(layout: ArchivistLayout): Promise<IndexFingerprint>`; `ensureCorpusProfile(layout: ArchivistLayout, fresh: IndexFingerprint): Promise<IndexFingerprint>`; `prepareCorpusProfileReplacementForConfirmedRebuild(layout: ArchivistLayout): Promise<IndexFingerprint | { readonly state: "missing" }>`; `replaceCorpusProfileForConfirmedRebuild(layout: ArchivistLayout, expected: IndexFingerprint | { readonly state: "missing" }, replacement: IndexFingerprintV2): Promise<void>`. A present profile must validate before preparation; malformed content fails closed without publication artifacts. The existing v1 argument remains only so current historical fixtures compile through Tasks 1-4; Task 5 changes the sole production caller to v2, and final application startup never supplies v1 for a fresh corpus.

- [ ] **Step 1: Write exact-union and canonical-fingerprint tests**

```ts
const v1 = createLayer1Fingerprint();
const v2 = createLayer2Fingerprint();

it("accepts only the two exact fingerprint objects", () => {
  expect(Value.Check(IndexFingerprintSchema, v1)).toBe(true);
  expect(Value.Check(IndexFingerprintSchema, v2)).toBe(true);
  expect(Value.Check(IndexFingerprintSchema, { ...v2, chunkingVersion: "heading-v1" })).toBe(false);
  expect(Value.Check(IndexFingerprintSchema, { ...v2, unknown: true })).toBe(false);
});

it("classifies unanimous v1 separately from disagreement", () => {
  expect(classifyFingerprintAgreement({ profile: v1, registry: v1, lance: v1 }))
    .toEqual({ kind: "legacy", fingerprint: v1 });
  expect(classifyFingerprintAgreement({ profile: v2, registry: v1, lance: v2 }))
    .toMatchObject({ kind: "integrity_error", error: { code: "ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN" } });
});
```

Add a contract assertion that `CorpusStatusSchema` accepts only:

```ts
{
  health: "recovering",
  incompleteVersionCount: 2,
  pendingCleanupCount: 1,
  codes: ["ARCHIVIST_RECOVERY_PENDING", "ARCHIVIST_CLEANUP_PENDING"],
}
```

and rejects added `fingerprint`, `registry`, `lance`, `matches`, or arbitrary fields.

- [ ] **Step 2: Write secure profile tests**

```ts
it("initializes a fresh empty corpus with v2 and can read a valid v1 profile", async () => {
  const fresh = await temporaryLayout();
  await expect(ensureCorpusProfile(fresh, createLayer2Fingerprint()))
    .resolves.toEqual(createLayer2Fingerprint());

  const legacy = await temporaryLayout();
  await writeFile(legacy.profilePath, `${JSON.stringify(createLayer1Fingerprint(), null, 2)}\n`, { mode: 0o600 });
  await expect(readCorpusProfile(legacy)).resolves.toEqual(createLayer1Fingerprint());
});

it("allows only an exact confirmed compare-and-replace profile write", async () => {
  const layout = await temporaryLayout();
  const v1 = createLayer1Fingerprint();
  const v2 = createLayer2Fingerprint();
  await writeFile(layout.profilePath, `${JSON.stringify(v1, null, 2)}\n`, { mode: 0o600 });
  await replaceCorpusProfileForConfirmedRebuild(layout, v1, v2);
  await expect(readCorpusProfile(layout)).resolves.toEqual(v2);
  await expect(replaceCorpusProfileForConfirmedRebuild(layout, v1, v2))
    .rejects.toMatchObject({ code: "ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN" });
});
```

Keep tests for malformed JSON, invalid UTF-8, more than 16 KiB, unknown fields, symlinks, nonregular entries, wrong mode, path containment, and redacted errors. Assert malformed content returns `ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN`, while containment, symlink, nonregular-entry, wrong-mode, inode/device, and unsafe I/O failures return startup-fatal `ARCHIVIST_PROFILE_SECURITY_ERROR`; neither error includes the path or raw value.

- [ ] **Step 3: Run RED tests**

Run: `npm test -- test/domain/contracts.test.ts test/config/fingerprint.test.ts test/config/profile.test.ts`

Expected: FAIL because v2 schemas/builders, lean status/admin schemas, profile read return value, and confirmed replacement API do not exist.

- [ ] **Step 4: Implement exact schemas, classification, and secure profile operations**

Define two `Type.Object(..., { additionalProperties: false })` schemas and `Type.Union([IndexFingerprintV1Schema, IndexFingerprintV2Schema])`. Hash stable key-ordered JSON of the ten structural fields, excluding `value`; keep v1 canonical bytes unchanged so its existing hash remains valid.

Define administration/public schemas exactly:

```ts
export const CorpusStatusSchema = Type.Object({
  health: Type.Union([Type.Literal("ready"), Type.Literal("blocked"), Type.Literal("recovering")]),
  incompleteVersionCount: Type.Integer({ minimum: 0 }),
  pendingCleanupCount: Type.Integer({ minimum: 0 }),
  codes: Type.Immutable(Type.Array(CorpusStatusCodeSchema, { uniqueItems: true })),
}, { additionalProperties: false });
export const RemovalRequestSchema = Type.Object({
  documentIds: Type.Immutable(Type.Array(DocumentIdSchema, { minItems: 1, maxItems: 50, uniqueItems: true })),
  confirmed: Type.Boolean(),
}, { additionalProperties: false });
export const RebuildRequestSchema = Type.Object({ confirmed: Type.Boolean() }, { additionalProperties: false });
```

Define `RemovalReportSchema` and `RebuildReportSchema` from the exact report unions in Shared Interfaces, with nonnegative integer counts, allowlisted `StableErrorSchema` arrays, no unknown fields, and display names only on removal. Clone validated external requests before service use.

Refactor the existing profile module rather than replacing its security model:

```ts
export async function ensureCorpusProfile(
  layout: ArchivistLayout,
  fresh: IndexFingerprint,
): Promise<IndexFingerprint> {
  try {
    return await readCorpusProfile(layout);
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw integrityError();
  }
  if (!(await corpusIsFresh(layout))) throw integrityError();
  await createProfileWithoutReplacement(layout, fresh);
  return readCorpusProfile(layout);
}
```

`readCorpusProfile` keeps two identity checks around bounded fatal UTF-8 decode and TypeBox validation. Map malformed decoded content to `ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN`, but preserve the distinct startup-fatal `ARCHIVIST_PROFILE_SECURITY_ERROR` for containment, symlink, type, mode, inode/device, and unsafe I/O failures so administration mode never opens through a compromised profile boundary. `prepareCorpusProfileReplacementForConfirmedRebuild` returns a validated fingerprint for a present profile or a missing marker for `ENOENT`; malformed present content fails closed without mutation. For a valid present profile, `replaceCorpusProfileForConfirmedRebuild` securely reads and exactly compares `expected`, writes the replacement to an exclusive sibling temporary file with `0o600`, syncs it, verifies destination containment/type/no-symlink again, renames in the same directory, opens and syncs the parent directory, then re-reads the exact v2 object. For a missing profile, it publishes the synced temporary file exclusively without clobbering a concurrent file, removes the temporary name, syncs the parent directory, and re-reads exact v2. Return only stable redacted errors.

- [ ] **Step 5: Run GREEN tests and source typecheck**

Run: `npm test -- test/domain/contracts.test.ts test/config/fingerprint.test.ts test/config/profile.test.ts && npm run typecheck`

Expected: PASS; v1 and v2 exact objects validate, fresh direct profile initialization writes v2, valid v1 reads successfully, unsafe/malformed profiles fail with no private value, and source typecheck has no errors.

- [ ] **Step 6: Commit**

```bash
git add src/domain/contracts.ts src/config/fingerprint.ts src/config/profile.ts test/domain/contracts.test.ts test/config/fingerprint.test.ts test/config/profile.test.ts
git commit -m "feat: add exact layer 2 corpus contracts"
```

### Task 2: Migrate SQLite to durable lifecycle, pointer, cleanup, and rebuild state

**Files:**
- Modify: `src/storage/registry.ts`
- Modify: `test/storage/registry.test.ts`
- Create: `test/storage/registry-lifecycle.test.ts`
- Modify: `test/helpers.ts`

**Interfaces:**
- Consumes: all Shared Interfaces; existing `SqliteCorpusRegistry.open(path, initialFingerprint)`, `createPending`, `markState`, `setExpectedChunkCount`, active/list/inspect methods, secure SQLite open, and current state transition map.
- Produces: all additive `CorpusRegistry` signatures in Shared Interfaces; schema migration `1 -> 2`; valid v1/v2 `readFingerprint`; atomic activation/cleanup; atomic removal; singleton rebuild state. `open(path, initialFingerprint?: IndexFingerprint)` uses `initialFingerprint` only when creating an empty registry, can open an existing registry when the profile is invalid, and does not reject an existing valid different fingerprint.

- [ ] **Step 1: Write migration and exact transition tests**

Create a real schema-1 fixture with the current tables/profile hash, close it, then open with the Layer 2 registry:

```ts
it("migrates a valid schema-1 registry without changing its v1 fingerprint", async () => {
  const layout = await temporaryLayout();
  await createSchema1RegistryFixture(layout.registryPath, createLayer1Fingerprint());
  const registry = await SqliteCorpusRegistry.open(layout.registryPath, createLayer2Fingerprint());
  await expect(registry.readFingerprint()).resolves.toEqual(createLayer1Fingerprint());
  registry.close();
  const db = new DatabaseSync(layout.registryPath);
  expect(db.prepare("SELECT version FROM schema_meta WHERE id = 1").get()).toEqual({ version: 2 });
  db.close();
});
```

Retain the complete legal/illegal matrix test for the seven existing states and assert no eighth value is accepted by SQLite or TypeScript schemas. Keep the registry at schema2 while persisting `payload_digest` with each expected chunk/row identity.

- [ ] **Step 2: Write atomic activation, cleanup, and removal tests**

Expected identities in these tests include the persisted lowercase SHA-256 `payloadDigest` for the canonical non-vector indexed payload; this digest is internal and is not part of public status or tool output.

```ts
it("switches the active pointer and records superseded cleanup in one transaction", async () => {
  const app = await makeRegistryFixture(createLayer2Fingerprint());
  const oldVersion = await seedReadyVersion(app, { documentId: "doc_a", versionId: "ver_old" });
  const next = await seedIndexedVersion(app, { documentId: oldVersion.documentId, versionId: "ver_new" });
  await app.registry.recordExpectedChunks(next.versionId, [{ chunkId: "chunk_new", rowId: "ver_new_chunk_new", payloadDigest: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08" }]);
  await app.registry.recordVerification(next.versionId, 1);
  const activated = await app.registry.activateReady(next.versionId);
  expect((await app.registry.getActive(oldVersion.documentId))?.versionId).toBe(next.versionId);
  expect(await app.registry.getCleanup(activated.cleanupId!)).toMatchObject({
    kind: "superseded_version", versionId: oldVersion.versionId, step: "pending",
  });
});

it("inactivates all confirmed removal targets before external cleanup", async () => {
  const app = await makeRegistryFixture(createLayer2Fingerprint());
  const one = await seedReadyVersion(app, { documentId: "doc_one", versionId: "ver_one" });
  const two = await seedReadyVersion(app, { documentId: "doc_two", versionId: "ver_two" });
  const result = await app.registry.deactivateDocuments([one.documentId, two.documentId]);
  expect(await app.registry.listActive()).toEqual([]);
  expect(result.cleanupIds).toHaveLength(2);
});
```

Add trigger-induced rollback tests proving pointer/cleanup insertion are one transaction and all-document removal is all-or-nothing. Test duplicate/unknown IDs before mutation, cleanup compare-and-set progress, absent cleanup completion, `getActiveByVersionIds` maximum input of 12, and metadata deletion refusing an active version.

- [ ] **Step 3: Write singleton rebuild-operation tests**

```ts
it("stores one rebuild operation and requires its ID to complete or fail", async () => {
  const app = await makeRegistryFixture(createLayer1Fingerprint());
  const operation = await app.registry.beginRebuild(createLayer2Fingerprint());
  expect(await app.registry.readRebuildOperation()).toEqual(operation);
  await expect(app.registry.failRebuild("wrong_operation", stable("ARCHIVIST_REBUILD_FAILED")))
    .rejects.toMatchObject({ code: "ARCHIVIST_REGISTRY_ERROR" });
  await app.registry.failRebuild(operation.operationId, stable("ARCHIVIST_REBUILD_FAILED"));
  expect(await app.registry.readRebuildOperation()).toMatchObject({ state: "failed" });
});
```

Add schema-1 fixture and transaction-race tests proving that a preview exposes only a safe never-active legacy count/warning, and confirmed `beginRebuild` atomically rejects existing cleanup, a running operation, current-v2 incomplete work, and active-pointer legacy work. It alone transitions approved exact-v1 never-active attempts to failed, creates cleanup, and returns their opaque cleanup IDs/count with the running singleton. A fresh `beginRebuild` overwrites only the failed singleton row with a new opaque operation ID. `markInterruptedRebuildFailed` changes only `running` to `failed` and returns whether it changed a row. `completeRebuild` updates all supplied active-version expected identities/counts/fingerprints plus registry profile fingerprint in one transaction while retaining the running singleton. After agreement and readiness checks, `finishRebuild` removes the singleton operation row; it retains no operation history.

- [ ] **Step 4: Run RED tests**

Run: `npm test -- test/storage/registry.test.ts test/storage/registry-lifecycle.test.ts`

Expected: FAIL because schema 2 tables/columns and additive methods are absent, and existing open rejects a valid stored v1 value when passed v2.

- [ ] **Step 5: Implement schema 2 and transactional methods**

Use a transaction-controlled migration with these exact additions:

```sql
ALTER TABLE profile_fingerprint ADD COLUMN fingerprint_json TEXT;
ALTER TABLE document_versions ADD COLUMN verification_completed_at INTEGER;

CREATE TABLE expected_chunk_identities (
  version_id TEXT NOT NULL REFERENCES document_versions(version_id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  chunk_id TEXT NOT NULL,
  row_id TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  PRIMARY KEY (version_id, ordinal),
  UNIQUE (version_id, chunk_id),
  UNIQUE (version_id, row_id)
) STRICT;

CREATE TABLE cleanup_records (
  cleanup_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('superseded_version','removed_document','failed_version')),
  document_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  step TEXT NOT NULL CHECK (step IN ('pending','vectors_deleted','source_deleted')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (kind, version_id)
) STRICT;
CREATE INDEX cleanup_pending_idx ON cleanup_records(created_at, cleanup_id);

CREATE TABLE rebuild_operation (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  operation_id TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK (state IN ('running','failed')),
  target_fingerprint_json TEXT NOT NULL,
  stable_error_code TEXT,
  updated_at INTEGER NOT NULL
) STRICT;
```

Migrate `profile_fingerprint.value` into canonical `fingerprint_json` after mapping only the exact known v1/v2 hash to its validated object. Unknown/malformed values remain readable only as an integrity error from `readFingerprint`; registry open itself stays available for status/removal/rebuild.

`createPending` checks in the same SQLite transaction that no running rebuild exists. `deactivateDocuments` performs the same running-rebuild check before clearing any pointer. `rebuildPreview` reports only document and approved legacy-incomplete counts. In `beginRebuild`, a `BEGIN IMMEDIATE` transaction first rejects existing cleanup and a running singleton. If incomplete rows exist, it requires an exact v1 registry and exact-v1 never-active rows; it rejects current-v2 incomplete or active-pointer work. It transitions every approved row to failed, inserts `failed_version` cleanup records, and then writes the running singleton. `recordExpectedChunks` is valid only in `chunking`, validates nonempty unique chunk/row IDs, inserts in ordinal order, and updates expected count. `recordVerification` is valid only in `indexed`, requires positive actual count equal to persisted expected rows, and stores the timestamp. For v2, `activateReady` rechecks the timestamp/count/fingerprint, then updates state/pointer and inserts cleanup for the old pointer in one `BEGIN IMMEDIATE` transaction. Keep the current count/fingerprint-only v1 activation branch solely so existing schema-1 fixtures remain constructible through Task 4; Task 5's production health gate rejects all v1 import work before `createPending`, so the final application has no v1 import path.

`finishCleanup` rechecks that the target version is not active, deletes eligible version metadata, deletes an empty inactive logical document, and removes the cleanup row in one transaction. Calling it after the cleanup row is absent succeeds. Every method sanitizes SQLite exceptions.

- [ ] **Step 6: Run GREEN tests and typecheck**

Run: `npm test -- test/storage/registry.test.ts test/storage/registry-lifecycle.test.ts && npm run typecheck`

Expected: PASS; schema-1 v1 data migrates unchanged, lifecycle legality is exact, activation/removal transactions roll back together under injected failure, cleanup progress is idempotent, and singleton rebuild state has no history.

- [ ] **Step 7: Commit**

```bash
git add src/storage/registry.ts test/storage/registry.test.ts test/storage/registry-lifecycle.test.ts test/helpers.ts
git commit -m "feat: persist durable corpus lifecycle state"
```

### Task 3: Enforce Lance metadata and exact chunk/row/vector verification

**Files:**
- Modify: `src/storage/lance-index.ts`
- Modify: `test/storage/lance-index.test.ts`
- Create: `test/storage/lance-index-verification.test.ts`
- Modify: `test/helpers.ts`

**Interfaces:**
- Consumes: exact fingerprint union, `ExpectedChunkIdentity` including `payloadDigest`, `VersionVerification`, current `IndexedChunk`/`VectorHit`, current Arrow schema metadata key, secure predicate validation, and Shared `VectorIndex` signatures.
- Produces: `readFingerprint`, exact `verify` of identities, canonical non-vector payload digests, and vectors, idempotent `deleteVersion`, and `resetForConfirmedRebuild`. `LanceChunkIndex.open(uri, initialFingerprint?: IndexFingerprint)` creates metadata only when an initial fingerprint is available for an empty database, can open an existing index when the profile is invalid, opens valid v1/v2 existing tables without coercion, and leaves mismatch classification to health.

- [ ] **Step 1: Write exact identity and vector tests**

```ts
it("rejects missing, duplicate, extra, or wrong row identities", async () => {
  const app = await makeLanceFixture(createLayer2Fingerprint());
  const chunk = indexedChunk(app.fingerprint, "ver_a", "chunk_a");
  await app.index.index([chunk]);
  for (const expected of [
    [],
    [{ chunkId: chunk.chunkId, rowId: "wrong_row", payloadDigest: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08" }],
    [{ chunkId: chunk.chunkId, rowId: chunk.rowId, payloadDigest: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08" }, { chunkId: "extra", rowId: "extra", payloadDigest: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08" }],
  ] as const) {
    await expect(app.index.verify(chunk.versionId, expected, app.fingerprint))
      .rejects.toMatchObject({ code: "ARCHIVIST_INDEX_VERIFY_MISMATCH" });
  }
});

it.each(["wrong_dimensions", "nan", "infinite", "zero", "not_normalized"] as const)(
  "rejects %s vectors during exact verification",
  async (corruption) => {
    const app = await makeCorruptLanceFixture(corruption);
    await expect(app.index.verify("ver_bad", app.expected, createLayer2Fingerprint()))
      .rejects.toMatchObject({ code: "ARCHIVIST_INDEX_VECTOR_INVALID" });
  },
);
```

Add focused cases that mutate each covered non-vector field (text, heading path, content hash, or coordinates) and expect the persisted digest check to fail. Use raw `@lancedb/lancedb` connections only in `test/helpers.ts` to insert duplicate/corrupt rows. Production code exposes no unchecked test method.

- [ ] **Step 2: Write metadata/open/reset tests**

```ts
it("opens unanimous valid v1 metadata without rewriting it", async () => {
  const app = await makeLanceFixture(createLayer1Fingerprint());
  app.index.close();
  const reopened = await LanceChunkIndex.open(app.layout.lanceDbDir, createLayer2Fingerprint());
  await expect(reopened.readFingerprint()).resolves.toEqual(createLayer1Fingerprint());
  reopened.close();
});

it("changes metadata only through confirmed rebuild reset and leaves one chunks table", async () => {
  const app = await makeLanceFixture(createLayer1Fingerprint());
  await app.index.resetForConfirmedRebuild(createLayer2Fingerprint());
  await expect(app.index.readFingerprint()).resolves.toEqual(createLayer2Fingerprint());
  expect(await tableNames(app.layout.lanceDbDir)).toEqual(["chunks"]);
});
```

Malformed metadata/schema returns `ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN` from reads/search/verify without exposing serialized metadata. `resetForConfirmedRebuild` is still able to drop and recreate the single target table after explicit administration has blocked the corpus.

- [ ] **Step 3: Run RED tests**

Run: `npm test -- test/storage/lance-index.test.ts test/storage/lance-index-verification.test.ts`

Expected: FAIL because verify accepts row-ID mismatches and non-unit vectors, read/reset metadata APIs are absent, and open currently enforces its supplied fingerprint immediately.

- [ ] **Step 4: Implement exact verification and one-table reset**

Keep fingerprint JSON in the existing Arrow schema metadata; do not add another metadata table. Parse it with `IndexFingerprintSchema`. Allow stored row `chunking_version` to be either exact fingerprint version, but require each row to match the fingerprint passed to verify/search.

Verification performs all checks before returning:

```ts
const normalizedExpected = expected.map((item) => {
  if (typeof item === "string") {
    // Layer 1 compatibility: string identities remain digest-free.
    return { chunkId: item, rowId: `${versionId}_${item}` };
  }
  // Layer 2 identities require { chunkId, rowId, payloadDigest }.
  return item;
});
const rows = await rowsForVersion(versionId);
if (rows.length !== normalizedExpected.length || normalizedExpected.length === 0) throw verifyMismatch();
const expectedByChunk = new Map(normalizedExpected.map((item) => [item.chunkId, item]));
if (expectedByChunk.size !== normalizedExpected.length) throw verifyMismatch();
const actualChunks = new Set<string>();
const actualRows = new Set<string>();
for (const row of rows) {
  const chunk = readStoredChunk(row);
  if (actualChunks.has(chunk.chunkId) || actualRows.has(chunk.rowId)) throw verifyMismatch();
  const identity = expectedByChunk.get(chunk.chunkId);
  if (
    identity === undefined ||
    identity.rowId !== chunk.rowId ||
    ("payloadDigest" in identity &&
      nonVectorChunkPayloadDigest(chunk) !== identity.payloadDigest)
  ) throw verifyMismatch();
  actualChunks.add(chunk.chunkId);
  actualRows.add(chunk.rowId);
  assertRowFingerprint(chunk, fingerprint);
  assertExactUnitVector(row.vector, 1536, 1e-6);
}
return { versionId, expectedChunkCount: normalizedExpected.length, actualChunkCount: rows.length };
```

Validate unit norm without spreading 1,536 values. `index` rejects mixed version/document/fingerprint batches, duplicate row/chunk IDs, wrong chunking version, and vectors outside `1e-6` before writing. `verify` recomputes the exact SHA-256 digest from the stored non-vector fields in canonical order; vectors, scores, and distances are not hashed, and no vector digest exists. `deleteVersion` verifies zero rows remain and succeeds repeatedly. `resetForConfirmedRebuild` closes/drops the existing `chunks` table and creates the same one-table schema with v2 metadata; it does not create a second target.

- [ ] **Step 5: Run GREEN tests and typecheck**

Run: `npm test -- test/storage/lance-index.test.ts test/storage/lance-index-verification.test.ts && npm run typecheck`

Expected: PASS; valid v1 metadata opens unchanged, all exact v2 checks pass, every corrupt count/identity/vector case fails with a redacted stable code, and repeated deletion succeeds.

- [ ] **Step 6: Commit**

```bash
git add src/storage/lance-index.ts test/storage/lance-index.test.ts test/storage/lance-index-verification.test.ts test/helpers.ts
git commit -m "feat: verify exact lance version integrity"
```

### Task 4: Add `markdown-atomic-v2` and idempotent managed-source cleanup

**Files:**
- Modify: `src/documents/chunker.ts`
- Modify: `src/documents/managed-source.ts`
- Modify: `test/documents/chunker.test.ts`
- Create: `test/documents/chunker-atomic.test.ts`
- Modify: `test/documents/managed-source.test.ts`

**Interfaces:**
- Consumes: current `chunkMarkdown(text, versionId)` v1 behavior, normalized newline rules, half-open character coordinates, inclusive line coordinates, deterministic IDs, and current managed-source stage/read/finalize/discard/exists APIs.
- Produces: `chunkMarkdownAtomicV2(text: string, versionId: VersionId): readonly ChunkDraft[]`; `ChunkDraft.chunkingVersion: ChunkingVersion`; `ManagedSourceStore.readStaged(documentId, versionId): Promise<Uint8Array>`; `readFinal(documentId, versionId): Promise<Uint8Array>`; existing `discard(documentId, versionId)` becomes fully idempotent and removes an empty opaque document directory.

- [ ] **Step 1: Write deterministic atomic chunk tests**

```ts
it("keeps a fenced block whole when it exceeds the target", () => {
  const fence = `~~~ts\n${"const x = 1;\n".repeat(170)}~~~\n`;
  const chunks = chunkMarkdownAtomicV2(`# Code\n${fence}After\n`, "ver_fence");
  expect(chunks.filter((chunk) => chunk.text.includes("~~~ts"))).toHaveLength(1);
  expect(chunks.find((chunk) => chunk.text.includes("~~~ts"))?.text).toContain(fence);
  expect(chunks.find((chunk) => chunk.text.includes("~~~ts"))!.text.length).toBeGreaterThan(1800);
});

it("keeps a table whole and has zero overlap with stable coordinates", () => {
  const table = `| A | B |\n| --- | --- |\n${"| one | two |\n".repeat(160)}`;
  const text = `# Data\n${table}Tail`;
  const chunks = chunkMarkdownAtomicV2(text, "ver_table");
  expect(chunks.find((chunk) => chunk.text.includes("| --- | --- |"))?.text).toContain(table);
  for (let index = 1; index < chunks.length; index += 1) {
    expect(chunks[index]!.characterStart).toBe(chunks[index - 1]!.characterEnd);
  }
  expect(chunks.map((chunk) => chunk.text).join("")).toBe(text);
});
```

Also test backtick and tilde fences with matching delimiter length, fence-like text inside a fence, table delimiter recognition, ordinary pipe prose not treated as a table, deterministic prose whitespace split near 1,800, headings, empty input, canonical newlines, stable IDs, and oversized indivisible content.

- [ ] **Step 2: Write managed-source idempotence/security tests**

```ts
it("distinguishes staged and final reads and cleans an absent version repeatedly", async () => {
  const layout = await temporaryLayout();
  const source = await writeFixture(layout.home, "guide.md", "# Guide\ntext");
  const store = new ManagedSourceStore(layout.sourcesDir);
  await store.stageFromOriginal({ originalPath: source, documentId: "doc_a", versionId: "ver_a", mediaType: "text/markdown" });
  await expect(store.readStaged("doc_a", "ver_a")).resolves.toEqual(expect.any(Uint8Array));
  await expect(store.readFinal("doc_a", "ver_a")).rejects.toThrow("Managed source does not exist.");
  await store.finalize("doc_a", "ver_a");
  await store.discard("doc_a", "ver_a");
  await expect(store.discard("doc_a", "ver_a")).resolves.toBeUndefined();
  await expect(readdir(join(layout.sourcesDir, "doc_a"))).rejects.toMatchObject({ code: "ENOENT" });
});
```

Repeat the current symlink, traversal, inode-swap, regular-file, extension, mode, collision, and concurrent-finalize tests for the new operations.

- [ ] **Step 3: Run RED tests**

Run: `npm test -- test/documents/chunker.test.ts test/documents/chunker-atomic.test.ts test/documents/managed-source.test.ts`

Expected: FAIL because the v2 chunker and exact staged/final reads are absent and cleanup leaves the empty document directory.

- [ ] **Step 4: Implement line-aware atomic segmentation**

Normalize newlines first. Tokenize line spans while maintaining heading path. A fence opener matches up to three leading spaces followed by at least three identical backticks or tildes; only a same-character closing run at least as long closes it. A table starts when a nonblank pipe-containing line is immediately followed by a valid delimiter row whose cells match `:?-{3,}:?`; consume subsequent nonblank pipe rows. Fences and tables are atomic segments.

Group segments under heading boundaries. Pack whole atomic segments without overlap. Split only ordinary prose at the last whitespace at or below 1,800 characters, using the current 400-character lower bound; hard split only ordinary prose when no eligible whitespace exists. An atomic segment may exceed 1,800. Emit source slices exactly once in order and set `chunkingVersion: "markdown-atomic-v2"`.

Refactor managed-source entry lookup to accept an exact state. `readStaged` and `readFinal` use the same directory/file no-follow and inode/device checks as `read`. `discard` unlinks only verified non-directory entries, treats `ENOENT` as success, then removes the opaque directory with `rmdir`; `ENOTEMPTY` is safe completion for another version, and symlinks are never followed.

- [ ] **Step 5: Run GREEN tests and full current document tests**

Run: `npm test -- test/documents/chunker.test.ts test/documents/chunker-atomic.test.ts test/documents/managed-source.test.ts && npm run typecheck`

Expected: PASS; v1 regressions remain stable, v2 emits exact nonoverlapping source coverage with atomic fences/tables, and managed-source operations preserve all security checks.

- [ ] **Step 6: Commit**

```bash
git add src/documents/chunker.ts src/documents/managed-source.ts test/documents/chunker.test.ts test/documents/chunker-atomic.test.ts test/documents/managed-source.test.ts
git commit -m "feat: add atomic markdown v2 chunking"
```

### Task 5: Implement v2 imports, verified confirmed replacement, and atomic activation

**Files:**
- Modify: `src/documents/import-request.ts`
- Modify: `src/documents/import-service.ts`
- Create: `src/documents/cleanup-service.ts`
- Create: `src/app/corpus-health.ts`
- Modify: `src/app/container.ts`
- Modify: `test/documents/import-request.test.ts`
- Modify: `test/documents/import-service.test.ts`
- Create: `test/documents/durable-import.test.ts`
- Modify: `test/app/container.test.ts`
- Modify: `test/helpers.ts`

**Interfaces:**
- Consumes: Shared registry/index contracts, `chunkMarkdownAtomicV2`, managed staged/final reads, existing `ImportService.import(request): Promise<ImportReport>`, current item outcomes, current app container/check/dispose behavior, and the profile APIs from Task 1.
- Produces: `CleanupService implements CleanupServiceLike`; `CorpusHealthService implements CorpusHealthServiceLike`; `ImportServiceDependencies` adds `health: CorpusHealthServiceLike` and `cleanup: CleanupServiceLike`; the imported `ImportItem` branch adds optional `cleanupPending: true` only after committed activation leaves durable cleanup; production container initializes fresh v2 and exposes `health`, `cleanup`, and existing services. Existing valid v1 opens but imports fail with `ARCHIVIST_REBUILD_REQUIRED`.

- [ ] **Step 1: Change the request-decision test before production code**

```ts
it("permits changed content only after explicit replacement confirmation", () => {
  const active = { contentHash: "old" };
  expect(decideImport(active, { contentHash: "new" }, false))
    .toEqual({ outcome: "replacement_confirmation_required" });
  expect(decideImport(active, { contentHash: "new" }, true))
    .toEqual({ outcome: "import" });
});
```

Keep every path, size, symlink, ordering, normalized-basename, and batch-confirmation test unchanged.

- [ ] **Step 2: Write confirmed replacement and crash-boundary tests**

```ts
it("keeps old active evidence until the replacement verifies and activates", async () => {
  const app = await makeLayer2Container();
  const first = await writeFixture(app.layout.home, "one/guide.md", "# Guide\nold evidence");
  const changed = await writeFixture(app.layout.home, "two/guide.md", "# Guide\nnew evidence");
  await app.imports.import({ paths: [first], confirmReplacement: false });
  const old = (await app.registry.listActive())[0]!;
  const blockedActivation = failOnce(app.registry, "activateReady");
  const imports = app.makeImportService({ registry: blockedActivation });
  const report = await imports.import({ paths: [changed], confirmReplacement: true });
  expect(report.items[0]).toMatchObject({ outcome: "failed" });
  expect((await app.registry.listActive())[0]?.activeVersionId).toBe(old.activeVersionId);
  expect((await app.search.search("old evidence")).kind).toBe("success");
});

it("activates once then leaves durable cleanup when immediate cleanup fails", async () => {
  const app = await makeLayer2Container();
  await app.seedActive("guide.md", "# Guide\nold");
  const imports = app.makeImportService({ cleanup: failOnce(app.cleanup, "run") });
  const changed = await writeFixture(app.layout.home, "next/guide.md", "# Guide\nnew");
  const report = await imports.import({ paths: [changed], confirmReplacement: true });
  expect(report.items[0]).toMatchObject({ outcome: "imported", cleanupPending: true });
  expect((await app.registry.counts()).pendingCleanupCount).toBe(1);
  expect((await app.health.status()).health).toBe("recovering");
});
```

Add failures at stage, registry creation, each lifecycle transition, chunk count, embedding/cardinality, index write, exact identity/payload-digest/vector verification, raw non-vector payload corruption, final-source hash verification, finalization, verification record, activation, vector deletion, source deletion, and metadata completion. Every pre-activation case keeps the old pointer/source/rows; post-activation cleanup failure keeps the new pointer and durable cleanup.

- [ ] **Step 3: Run RED tests**

Run: `npm test -- test/documents/import-request.test.ts test/documents/import-service.test.ts test/documents/durable-import.test.ts test/app/container.test.ts`

Expected: FAIL because confirmed replacement still reports unavailable, production uses v1, health/cleanup dependencies are absent, and activation does not record durable cleanup.

- [ ] **Step 4: Implement the verified import protocol**

For a new name, create a new document/version. For confirmed changed content, reuse the existing logical `documentId` and create only a new immutable `versionId`. Execute this exact order:

```ts
await health.assertImportable();
const copy = await sources.stageFromOriginal(input);
const pending = await registry.createPending({ ...identity, indexFingerprint: v2.value, expectedChunkCount: 0 });
await registry.markState(pending.versionId, "copied");
const normalized = normalizeText(await sources.readStaged(pending.documentId, pending.versionId)).text;
await registry.markState(pending.versionId, "chunking");
const chunks = chunkMarkdownAtomicV2(normalized, pending.versionId);
if (chunks.length === 0) throw zeroChunksFailure();
await registry.markState(pending.versionId, "embedding");
const indexed = await embedInBatchesOf32(chunks);
const expected = indexed.map(({ vector: _vector, ...chunk }) => ({
  chunkId: chunk.chunkId,
  rowId: chunk.rowId,
  payloadDigest: nonVectorChunkPayloadDigest(chunk),
}));
await registry.recordExpectedChunks(pending.versionId, expected);
await index.index(indexed);
await registry.markState(pending.versionId, "indexed", { actualChunkCount: chunks.length });
await index.verify(pending.versionId, expected, v2);
await sources.finalize(pending.documentId, pending.versionId);
assertHash(await sources.readFinal(pending.documentId, pending.versionId), pending.contentHash);
await registry.recordVerification(pending.versionId, chunks.length);
const activation = await registry.activateReady(pending.versionId);
if (activation.cleanupId !== undefined) await cleanup.run(activation.cleanupId);
```

If staging succeeds but `createPending` fails, discard that exact staged identity directly because no registry cleanup record exists yet. On any later failure before activation, call `failAndScheduleCleanup` and run that one cleanup once; preserve the original stable import error if cleanup also fails. A transactional `createPending` rejection after `assertImportable` closes the race with a concurrently started rebuild. Once activation commits, report `imported` even if immediate cleanup fails, because the new pointer is authoritative and recovery owns the durable cleanup record. Add only `cleanupPending: true` to that imported item; omit the field when cleanup completes. The Pi import summary reports the safe pending-cleanup count without exposing cleanup IDs or private details.

`CorpusHealthService` reads profile/registry/Lance fingerprints every call, classifies v1/current/integrity, checks rebuild operation and counts, and returns only the lean status. `assertImportable` allows only current-v2 `ready`; it returns public stable errors for legacy, blocked, or recovering state. Container startup uses `createLayer2Fingerprint` and `ensureCorpusProfile`. If profile validation returns `ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN`, container startup records that redacted condition and opens existing registry/Lance stores with no initial fingerprint so status/removal/rebuild composition remains available; it never creates/coerces store metadata from an invalid profile. Otherwise it opens stores with the valid returned profile fingerprint. Any non-integrity filesystem/security startup error still aborts startup.

- [ ] **Step 5: Run GREEN focused tests and typecheck**

Run: `npm test -- test/documents/import-request.test.ts test/documents/import-service.test.ts test/documents/durable-import.test.ts test/app/container.test.ts && npm run typecheck`

Expected: PASS; fresh containers use v2, valid v1 opens blocked, first import/skip/report behavior remains, confirmed replacement is verified before activation, and cleanup failure remains durable without undoing the pointer.

- [ ] **Step 6: Commit**

```bash
git add src/documents/import-request.ts src/documents/import-service.ts src/documents/cleanup-service.ts src/app/corpus-health.ts src/app/container.ts test/documents/import-request.test.ts test/documents/import-service.test.ts test/documents/durable-import.test.ts test/app/container.test.ts test/helpers.ts
git commit -m "feat: add verified durable replacement"
```

### Task 6: Add bounded startup recovery and idempotent cleanup

**Files:**
- Modify: `src/documents/cleanup-service.ts`
- Create: `src/documents/recovery-service.ts`
- Modify: `src/storage/registry.ts`
- Modify: `src/app/container.ts`
- Create: `test/documents/recovery.test.ts`
- Modify: `test/storage/registry-lifecycle.test.ts`
- Modify: `test/app/container.test.ts`
- Modify: `test/helpers.ts`

**Interfaces:**
- Consumes: `CleanupServiceLike`, `RecoveryServiceLike`, `IncompleteVersion`, registry cleanup/rebuild methods, index exact verify/delete, managed staged/final read/finalize/discard, and one shared `RECOVERY_ITEM_LIMIT = 25` applied independently to incomplete versions and cleanup records.
- Produces: `CleanupService.run/runPending`; `RecoveryService.recover`; `ArchivistContainer.recovery`; `createArchivistContainer` runs exactly one recovery pass after stores/services open and before it returns or Pi runtime creation can begin.

- [ ] **Step 1: Write bounded no-provider recovery tests**

```ts
it("processes at most 25 incomplete versions and makes no embedding call", async () => {
  const embeddings = new CountingFakeEmbeddingProvider();
  const app = await makeLayer2Container({ embeddings, recoverOnCreate: false });
  await app.seedIncompleteVersions(26, "copied");
  const report = await app.recovery.recover();
  expect(report.inspectedVersions).toBe(25);
  expect(report.failedVersions).toBe(25);
  expect(report.workRemaining).toBe(true);
  expect(embeddings.calls).toBe(0);
});

it("locally verifies and activates only a fully indexed version", async () => {
  const app = await makeLayer2Container({ recoverOnCreate: false });
  const work = await app.seedIndexedNeverActive("guide.md", "# Guide\ncomplete");
  const report = await app.recovery.recover();
  expect(report.activatedVersions).toBe(1);
  expect((await app.registry.getActive(work.documentId))?.versionId).toBe(work.versionId);
});
```

For indexed resume, test both staged-source finalization and already-final source. Missing/mismatched source, missing/extra rows, invalid vectors, and missing verification inputs become failed plus cleanup; they never activate.

- [ ] **Step 2: Write cleanup progress and interrupted-rebuild tests**

```ts
it("persists each cleanup boundary and resumes after restart", async () => {
  const app = await makeLayer2Container({ recoverOnCreate: false });
  const cleanupId = await app.seedFailedVersionCleanup();
  const cleanup = app.makeCleanupService({ sources: failOnce(app.sources, "discard") });
  await expect(cleanup.run(cleanupId)).rejects.toThrow();
  expect(await app.registry.getCleanup(cleanupId)).toMatchObject({ step: "vectors_deleted" });
  const restarted = await app.restart({ recoverOnCreate: true });
  expect(await restarted.registry.getCleanup(cleanupId)).toBeUndefined();
});

it("fails an interrupted rebuild without touching target data or calling embeddings", async () => {
  const embeddings = new CountingFakeEmbeddingProvider();
  const app = await makeLegacyLayer1Container({ embeddings, recoverOnCreate: false });
  await app.registry.beginRebuild(createLayer2Fingerprint());
  const before = await app.rawLanceRows();
  await app.recovery.recover();
  expect((await app.registry.readRebuildOperation())?.state).toBe("failed");
  expect(await app.rawLanceRows()).toEqual(before);
  expect(embeddings.calls).toBe(0);
});
```

Use a test dependency seam on `CleanupService` rather than adding production crash flags. Test a maximum of 25 cleanup records, remaining count, repeated absent vector/source/record behavior, no active-version deletion, and unrelated cleanup after an interrupted rebuild.

- [ ] **Step 3: Run RED tests**

Run: `npm test -- test/documents/recovery.test.ts test/storage/registry-lifecycle.test.ts test/app/container.test.ts`

Expected: FAIL because recovery does not exist, startup does not run it, and cleanup does not persist/resume each boundary.

- [ ] **Step 4: Implement cleanup and local-only recovery**

`CleanupService.run` reloads the record before each step:

```ts
if (record.step === "pending") {
  await index.deleteVersion(record.versionId);
  await registry.advanceCleanup(record.cleanupId, "pending", "vectors_deleted");
}
if ((await registry.getCleanup(id))?.step === "vectors_deleted") {
  await sources.discard(record.documentId, record.versionId);
  await registry.advanceCleanup(record.cleanupId, "vectors_deleted", "source_deleted");
}
if ((await registry.getCleanup(id))?.step === "source_deleted") {
  await registry.finishCleanup(record.cleanupId);
}
```

`runPending(limit)` rejects limits outside `1..25`, processes creation order, continues after a failed record without deleting it, and reports completed/remaining safe counts.

At recovery start, call `markInterruptedRebuildFailed` only; never reset/index/embed rebuild data. Read exact profile/registry/Lance agreement and the rebuild operation before processing incomplete versions. Unless all stores agree on v2 and no rebuild operation exists, skip incomplete-version activation/failure transitions and perform only unrelated idempotent cleanup. In unanimous current-v2 state, load at most 25 incomplete versions. For `indexed`, re-read and hash staged or final managed data, derive the canonical non-vector chunk payloads, require persisted expected identities/counts/digests, call exact index verify, finalize staged data if needed, re-read/hash final data, record verification, and activate. A digest mismatch is unsafe work and is failed with stable redacted recovery behavior. For `pending`, `copied`, `chunking`, or `embedding`, and for any unsafe indexed work, call `failAndScheduleCleanup`. Then run at most 25 cleanup records. Catch and retain stable redacted failures so startup returns a report and status remains blocked/recovering rather than exposing an exception.

- [ ] **Step 5: Run GREEN tests and no-provider regression**

Run: `npm test -- test/documents/recovery.test.ts test/storage/registry-lifecycle.test.ts test/app/container.test.ts test/embeddings/openai.test.ts && npm run typecheck`

Expected: PASS; exact finite limits hold, startup calls no provider, safe indexed work activates only under unanimous v2 with no rebuild operation, blocked/legacy state performs only unrelated cleanup, all other current-v2 incomplete work fails and cleans idempotently, interrupted rebuild remains blocked, and container startup performs one bounded pass.

- [ ] **Step 6: Commit**

```bash
git add src/documents/cleanup-service.ts src/documents/recovery-service.ts src/storage/registry.ts src/app/container.ts test/documents/recovery.test.ts test/storage/registry-lifecycle.test.ts test/app/container.test.ts test/helpers.ts
git commit -m "feat: add bounded corpus startup recovery"
```

### Task 7: Report lean corpus health and fail closed inside started search runs

**Files:**
- Modify: `src/app/corpus-health.ts`
- Modify: `src/retrieval/search-service.ts`
- Modify: `src/app/container.ts`
- Modify: `test/retrieval/search-service.test.ts`
- Create: `test/retrieval/integrity-fence.test.ts`
- Modify: `test/app/container.test.ts`
- Modify: `test/helpers.ts`

**Interfaces:**
- Consumes: `CorpusHealthServiceLike`, exact profile/registry/index fingerprints, registry counts/rebuild state, bounded `getActiveByVersionIds`/`expectedChunks`, index verify, existing `SearchResponse`, evidence store `begin/issue`, and trace store `start/append`.
- Produces: final lean `CorpusHealthService.status/assertImportable/preflightSearch`; `SearchServiceDependencies` adds `health: Pick<CorpusHealthServiceLike, "preflightSearch">` and expands registry/index picks for bounded exact verification; every failure retains the existing `SearchResponse` family.

- [ ] **Step 1: Write lean status tests**

```ts
it.each([
  ["v2", "ready", []],
  ["v1", "blocked", ["ARCHIVIST_REBUILD_REQUIRED"]],
] as const)("reports exact %s health without store details", async (version, health, codes) => {
  const app = version === "v1" ? await makeLegacyLayer1Container() : await makeLayer2Container();
  const status = await app.health.status();
  expect(status).toEqual({
    health,
    incompleteVersionCount: 0,
    pendingCleanupCount: 0,
    codes,
  });
  expect(Object.keys(status).sort()).toEqual(["codes", "health", "incompleteVersionCount", "pendingCleanupCount"]);
});
```

Add disagreement/malformed profile, registry, Lance metadata, running rebuild, interrupted rebuild, failed rebuild, incomplete versions, pending cleanup, and combined-count tests. Assert serialized status excludes home, paths, hashes, raw fingerprints, match/mismatch words, vectors, IDs, and exceptions.

- [ ] **Step 2: Write search-preflight response and ordering tests**

```ts
it("starts run and trace, then blocks v1 before embedding/search", async () => {
  const embeddings = new CountingFakeEmbeddingProvider();
  const app = await makeLegacyLayer1Container({ embeddings });
  const vectorSearch = vi.spyOn(app.index, "search");
  const response = await app.search.search("private question");
  expect(response).toMatchObject({
    kind: "retrieval_error",
    queryRunId: expect.any(String),
    results: [],
    error: { code: "ARCHIVIST_REBUILD_REQUIRED" },
  });
  expect(app.traces.get(response.queryRunId)?.events.at(-1)).toMatchObject({ type: "search_failed" });
  expect(embeddings.calls).toBe(0);
  expect(vectorSearch).not.toHaveBeenCalled();
});

it("issues no partial evidence when one bounded active candidate fails verification", async () => {
  const app = await makeLayer2Container();
  await app.seedActive("good.md", "# Good\ntext");
  await app.seedActive("bad.md", "# Bad\ntext");
  await app.corruptActiveVector("bad.md");
  const response = await app.search.search("text");
  expect(response).toMatchObject({
    kind: "retrieval_error",
    results: [],
    error: { code: "ARCHIVIST_RETRIEVAL_FAILED" },
  });
  expect(app.issuedEvidenceCount()).toBe(0);
});
```

Test that `recovering` permits search of valid active-ready rows, current successful empty search remains success, candidate search remains 12, returned evidence remains at most 8, only candidate version IDs are looked up/verified, every candidate's canonical non-vector payload digest is checked before issuance, corrupted payload issues zero evidence with stable `ARCHIVIST_RETRIEVAL_FAILED`, every error has queryRunId, and Pi remains responsible for terminal trace closure.

- [ ] **Step 3: Run RED tests**

Run: `npm test -- test/retrieval/search-service.test.ts test/retrieval/integrity-fence.test.ts test/app/container.test.ts`

Expected: FAIL because search has no health dependency, existing preflight occurs after embedding, and active candidate rows are not exactly re-verified before evidence issuance.

- [ ] **Step 4: Implement health and search ordering**

Health ordering is deterministic:

1. Securely read all three fingerprints. Any read/validation error or disagreement => `blocked` plus only `ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN`.
2. Unanimous v1 => `blocked` plus only `ARCHIVIST_REBUILD_REQUIRED` unless a failed interrupted operation adds `ARCHIVIST_REBUILD_INTERRUPTED`.
3. Running rebuild => `blocked` plus `ARCHIVIST_REBUILD_IN_PROGRESS`.
4. Failed rebuild => `blocked` plus its allowlisted rebuild code.
5. Valid unanimous v2 with incomplete/cleanup count => `recovering` and corresponding pending codes.
6. Otherwise => `ready` with no codes.

`preflightSearch` throws only when health is blocked; recovering is searchable. `assertImportable` requires ready.

Reorder search exactly:

```ts
const run = evidence.begin(question, Date.now());
traces.start(run.queryRunId, question);
try {
  const budget = policy.permitSearch(run.budget, Date.now());
  await health.preflightSearch();
  assertDeadline(budget, Date.now());
  const vector = assertQueryVector(await embeddings.embed([question]), embeddings.dimensions);
  const hits = assertVectorHits(await index.search(vector, QUERY_LIMITS.candidates));
  const candidateIds = [...new Set(hits.slice(0, QUERY_LIMITS.candidates).map((hit) => hit.versionId))];
  const active = await registry.getActiveByVersionIds(candidateIds);
  for (const version of active) {
    await index.verify(version.activeVersionId, await registry.expectedChunks(version.activeVersionId), fingerprintV2);
  }
  const activeNames = new Map(active.map((version) => [version.activeVersionId, version.displayName]));
  const selected = hits.slice(0, QUERY_LIMITS.candidates).flatMap((hit) => {
    const displayName = activeNames.get(hit.versionId);
    return displayName === undefined ? [] : [{ hit, displayName }];
  }).slice(0, QUERY_LIMITS.evidenceReads);
  assertDeadline(budget, Date.now());
  traces.append(run.queryRunId, {
    type: "search_completed",
    elapsedMs: elapsedSince(traceStartedAt),
    details: { evidenceCount: selected.length },
  });
  const results = selected.map(({ hit, displayName }) => {
    const issued = evidence.issue(run.queryRunId, hit, displayName);
    return { evidenceId: issued.evidenceId, text: issued.text, displayName, heading: issued.headingPath.join(" > ") };
  });
  return { kind: "success" as const, queryRunId: run.queryRunId, results };
} catch (error) {
  const failure = publicFailure(error);
  traces.append(run.queryRunId, {
    type: "search_failed",
    elapsedMs: elapsedSince(traceStartedAt),
    code: failure.code,
    details: {},
  });
  return { kind: "retrieval_error" as const, queryRunId: run.queryRunId, results: [] as const, error: failure };
}
```

Map known blocked codes through unchanged; sanitize all other failures to the existing retrieval/integrity public errors. Never issue selected evidence until all selected active versions verify their identities, canonical non-vector payload digests, and vectors. A corrupted candidate therefore returns `results: []` and issues zero evidence with the stable retrieval error.

- [ ] **Step 5: Run GREEN tests plus query/trace regressions**

Run: `npm test -- test/retrieval/search-service.test.ts test/retrieval/integrity-fence.test.ts test/pi/tools.test.ts test/trace/trace.test.ts && npm run typecheck`

Expected: PASS; blocked preflight occurs inside a run/trace and before provider/index work, recovering search remains available, exact candidate uncertainty returns zero evidence, and existing response/trace semantics remain unchanged.

- [ ] **Step 6: Commit**

```bash
git add src/app/corpus-health.ts src/retrieval/search-service.ts src/app/container.ts test/retrieval/search-service.test.ts test/retrieval/integrity-fence.test.ts test/app/container.test.ts test/helpers.ts
git commit -m "feat: fail closed on corpus integrity"
```

### Task 8: Add confirmed removal and confirmed in-place rebuild

**Files:**
- Create: `src/documents/corpus-admin-service.ts`
- Modify: `src/app/corpus-health.ts`
- Modify: `src/app/container.ts`
- Modify: `src/storage/registry.ts`
- Modify: `src/storage/lance-index.ts`
- Modify: `src/config/profile.ts`
- Create: `test/documents/corpus-admin.test.ts`
- Modify: `test/documents/recovery.test.ts`
- Modify: `test/app/container.test.ts`
- Modify: `test/helpers.ts`

**Interfaces:**
- Consumes: `CorpusAdminServiceLike`, confirmation schemas/reports, registry removal/rebuild APIs, cleanup service, secure profile replacement, one-table Lance reset, v2 chunker, embeddings, managed final sources, and existing batch size 32.
- Produces: `CorpusAdminService.status/remove/rebuild`; `ArchivistContainer.corpus`; removal and rebuild stable public codes. Rebuild updates existing active version IDs in place and creates no second index target or retained document versions.

- [ ] **Step 1: Write no-mutation confirmation tests**

```ts
it("does nothing before removal confirmation", async () => {
  const app = await makeLayer2Container();
  const active = await app.seedActive("guide.md", "# Guide\ntext");
  const beforeRows = await app.rawLanceRows();
  const report = await app.corpus.remove({ documentIds: [active.documentId], confirmed: false });
  expect(report).toMatchObject({ outcome: "confirmation_required", documentCount: 1 });
  expect((await app.registry.getActive(active.documentId))?.versionId).toBe(active.versionId);
  expect(await app.rawLanceRows()).toEqual(beforeRows);
});

it("does not spend on an unconfirmed rebuild", async () => {
  const embeddings = new CountingFakeEmbeddingProvider();
  const app = await makeLegacyLayer1Container({ embeddings });
  const beforeRows = await app.rawLanceRows();
  expect(await app.corpus.rebuild({ confirmed: false }))
    .toMatchObject({ outcome: "confirmation_required" });
  expect(embeddings.calls).toBe(0);
  expect(await app.rawLanceRows()).toEqual(beforeRows);
});
```

Test empty/duplicate/unknown removal IDs and more than 50 IDs as input errors before mutation.

- [ ] **Step 2: Write confirmed removal and rebuild tests**

```ts
it("inactivates removal before idempotent source/vector cleanup", async () => {
  const app = await makeLayer2Container();
  const active = await app.seedActive("guide.md", "# Guide\ntext");
  const report = await app.corpus.remove({ documentIds: [active.documentId], confirmed: true });
  expect(report).toMatchObject({ outcome: "removed", documentCount: 1 });
  expect(await app.registry.getActive(active.documentId)).toBeUndefined();
  expect((await app.registry.counts()).pendingCleanupCount).toBe(0);
  expect(await app.sources.exists(active.documentId, active.versionId)).toBe(false);
});

it("rebuilds the one target from managed sources and becomes exact v2", async () => {
  const app = await makeLegacyLayer1Container();
  await app.seedLegacyActive("guide.md", "# Guide\n| A | B |\n| --- | --- |\n| one | two |");
  const report = await app.corpus.rebuild({ confirmed: true });
  expect(report).toMatchObject({ outcome: "rebuilt", documentCount: 1 });
  expect(await app.profile()).toEqual(createLayer2Fingerprint());
  expect(await app.registry.readFingerprint()).toEqual(createLayer2Fingerprint());
  expect(await app.index.readFingerprint()).toEqual(createLayer2Fingerprint());
  expect((await app.health.status()).health).toBe("ready");
});
```

Add failures before operation creation, after operation creation, after target reset, during source read/hash, chunking, embedding, index, exact identity/payload-digest/vector verify, corrupted non-vector payload, profile replacement, and SQLite completion. Before operation creation leaves v1 unchanged. Every later failure keeps managed sources, leaves operation failed and health blocked, and startup does not continue it. A fresh confirmed call creates a new operation ID and restarts from managed sources. Test an empty v1 corpus can be confirmed-rebuilt to empty v2.

- [ ] **Step 3: Run RED tests**

Run: `npm test -- test/documents/corpus-admin.test.ts test/documents/recovery.test.ts test/app/container.test.ts`

Expected: FAIL because corpus administration service and confirmed operations are absent.

- [ ] **Step 4: Implement confirmed removal**

Validate and clone the TypeBox request first. For `confirmed: false`, resolve safe display names/count and return without creating cleanup. For `confirmed: true`, call one `deactivateDocuments` transaction for the complete set, then call `cleanup.run` for each returned ID, at most 50. If external cleanup fails, return `removed` for the already-inactivated documents with an allowlisted cleanup error and leave records pending; never reactivate.

- [ ] **Step 5: Implement confirmed rebuild protocol**

For `confirmed: false`, return only safe active-document and approved legacy-incomplete counts, with a warning when the latter is nonzero. For `confirmed: true`:

1. Call `beginRebuild(v2)` before reading sources or changing Lance data. Its SQLite transaction consumes only qualifying exact-v1 never-active incomplete attempts, rejects all other incomplete work, and makes later import/removal transactions reject while the rebuild runs. This immediately blocks search/import/removal.
2. Run every returned cleanup ID to completion in vector, source, metadata order. On any failure, fail the operation and retain its cleanup/fence; do not reset the index or read rebuild sources.
3. Securely prepare profile publication before target work. A present profile must validate and yields its expected fingerprint. A missing profile yields only a missing marker. Malformed present bytes fail closed and remain untouched; the user must manually move or remove them before a fresh confirmed rebuild can use missing-profile repair.
4. Securely read all authoritative final managed sources selected after the operation begins and verify each against its registry content hash.
5. Call `resetForConfirmedRebuild(v2)` on the one `chunks` table.
6. For each existing active version, normalize its managed bytes, call `chunkMarkdownAtomicV2` with the same version ID, embed in batches of 32, compute and retain the expected identities plus canonical non-vector payload digests in bounded per-document memory through indexing and exact verification of chunk/row identities, payload digests, and vectors; do not persist them or create replacement versions at this stage.
7. After every document verifies, call `replaceCorpusProfileForConfirmedRebuild(layout, preparedProfileState, v2)`. Missing publication must be exclusive and preserve any concurrently created destination.
8. Call `completeRebuild(operationId, verifiedVersions, v2)` in one SQLite transaction. That atomically persists the retained expected identities, counts, and digests with the active-version fingerprint updates and registry fingerprint while retaining the running singleton and its fence.
9. Re-read all three fingerprints, require profile/Lance/registry agreement, and run the readiness checks.
10. Call `finishRebuild(operationId, v2)` as the final action; it removes the running singleton and its fence. Return rebuilt only after it succeeds.

On any failure after beginning the operation, call `failRebuild` with an allowlisted stable code. Do not delete managed sources other than already authorized cleanup, restore old vectors, report ready, or continue automatically. A crash after profile replacement but before SQLite completion leaves disagreement plus an interrupted operation; startup marks it failed and a fresh confirmed request resets/rebuilds again.

- [ ] **Step 6: Run GREEN administration, recovery, and search tests**

Run: `npm test -- test/documents/corpus-admin.test.ts test/documents/recovery.test.ts test/retrieval/integrity-fence.test.ts test/app/container.test.ts && npm run typecheck`

Expected: PASS; confirmation gates mutate/spend nothing, removal inactivates first, rebuild is one-target in-place work from managed sources, all stores become v2 only after full verification, and every interruption remains blocked until a fresh confirmed request.

- [ ] **Step 7: Commit**

```bash
git add src/documents/corpus-admin-service.ts src/app/corpus-health.ts src/app/container.ts src/storage/registry.ts src/storage/lance-index.ts src/config/profile.ts test/documents/corpus-admin.test.ts test/documents/recovery.test.ts test/app/container.test.ts test/helpers.ts
git commit -m "feat: add confirmed corpus administration"
```

### Task 9: Wire twelve tools, policy, release docs, and full offline verification

**Files:**
- Modify: `src/pi/tools.ts`
- Modify: `src/pi/runtime.ts`
- Modify: `resources/main-agent/AGENTS.md`
- Modify: `test/pi/tools.test.ts`
- Modify: `test/pi/runtime.test.ts`
- Modify: `test/pi/resources.test.ts`
- Modify: `test/release/layer-1-contract.test.ts`
- Create: `test/e2e/durable-ingestion.test.ts`
- Modify: `README.md`
- Create: `docs/layer-2.md`
- Modify: `package.json`

**Interfaces:**
- Consumes: `ArchivistContainer.corpus`, exact `RemovalRequestSchema`, `RebuildRequestSchema`, lean `CorpusStatus`, current `createArchivistTools(container, searchGate)`, runtime allowlist, search gate, terminal ingest behavior, trace-finishing helper, bundled policy loader, and historical session readability.
- Produces: custom corpus tools in this exact order: `ingest_documents`, `list_documents`, `inspect_document`, `search_corpus`, `read_evidence`, `corpus_status`, `remove_documents`, `rebuild_corpus`; runtime active tools are `read`, `bash`, `edit`, `write` plus those eight; package includes `docs/layer-2.md`.

- [ ] **Step 1: Write tool, runtime, and policy count tests**

```ts
const corpusToolNames = [
  "ingest_documents", "list_documents", "inspect_document", "search_corpus",
  "read_evidence", "corpus_status", "remove_documents", "rebuild_corpus",
] as const;

it("exposes exactly eight custom corpus tools", async () => {
  const app = await makeLayer2Container();
  expect(createArchivistTools(app).map((tool) => tool.name)).toEqual(corpusToolNames);
  expect(createArchivistTools(app).map((tool) => tool.name)).not.toContain("submit_grounded_answer");
});
```

Update runtime tests to expect length 12 for initial, unconfigured, new, resumed, and forked sessions. Update resource tests to require four standard plus the exact eight custom names and keep the historical final-answer name absent from bundled policy. Keep `test/pi/session-compat.test.ts` in focused runs to prove old messages still load.

- [ ] **Step 2: Write concrete tool schema/rendering tests**

```ts
it("renders lean status and requires explicit administration confirmation", async () => {
  const app = await makeLayer2Container();
  const active = await app.seedActive("guide.md", "# Guide\ntext");
  const tools = createArchivistTools(app);
  const status = await executeTool(tools, "corpus_status", {});
  expect(status.details).toEqual({
    kind: "status", health: "ready", incompleteVersionCount: 0,
    pendingCleanupCount: 0, codes: [],
  });
  const preview = await executeTool(tools, "remove_documents", {
    documentIds: [active.documentId], confirmed: false,
  });
  expect(preview.details).toMatchObject({ kind: "removal", outcome: "confirmation_required" });
  expect(await app.registry.getActive(active.documentId)).toBeDefined();
});
```

Test invalid input before service calls, cancellation before a service call, known-code allowlisting, unknown-code redaction, no paths/hashes/fingerprints/vectors/private messages, nonterminal status and unconfirmed previews, and terminal confirmed removal/rebuild results plus handled failures. For confirmed removal/rebuild, also abort the signal while the awaited service is running and prove that a completed mutation returns its real terminal report rather than a cancellation result. Keep ingest terminal and search trace mapping tests unchanged. Add one import-rendering regression proving a committed replacement with failed immediate cleanup remains terminal, reports `imported`, and shows only a safe cleanup-pending count.

- [ ] **Step 3: Write the offline Layer 2 demonstration test**

```ts
it("demonstrates durable Layer 2 lifecycle offline", async () => {
  const app = await makeLayer2Container();
  await app.importPath("one/guide.md", "# Guide\nold evidence");
  await app.replacePath("two/guide.md", "# Guide\nnew evidence", true);
  const restarted = await app.restart({ recoverOnCreate: true });
  expect((await restarted.health.status()).health).toBe("ready");
  expect((await restarted.search.search("new evidence")).kind).toBe("success");

  const legacy = await makeLegacyLayer1Container();
  expect((await legacy.search.search("legacy")).kind).toBe("retrieval_error");
  await legacy.corpus.rebuild({ confirmed: true });
  expect((await legacy.health.status()).health).toBe("ready");

  const active = (await restarted.registry.listActive())[0]!;
  await restarted.corpus.remove({ documentIds: [active.documentId], confirmed: true });
  expect(await restarted.registry.listActive()).toEqual([]);
});
```

The test uses deterministic fake embeddings and temporary homes only.

- [ ] **Step 4: Run RED tests**

Run: `npm test -- test/pi/tools.test.ts test/pi/runtime.test.ts test/pi/resources.test.ts test/pi/session-compat.test.ts test/e2e/durable-ingestion.test.ts test/release/layer-1-contract.test.ts`

Expected: FAIL because the two administration tools are not registered, runtime/policy still expose ten tools, and Layer 2 docs/package/demo do not exist.

- [ ] **Step 5: Wire tools and runtime without changing query behavior**

Add handlers using the canonical schemas:

```ts
const removeDocuments = defineTool<typeof RemovalRequestSchema, ToolDetails>({
  name: "remove_documents",
  label: "Remove documents",
  description: "Preview or confirm removal of logical corpus documents.",
  parameters: RemovalRequestSchema,
  async execute(_id, params, signal) {
    const stopped = cancelled(signal);
    if (stopped !== undefined) return stopped;
    if (!Value.Check(RemovalRequestSchema, params)) return error("ARCHIVIST_TOOL_INPUT_INVALID");
    try {
      const report = await container.corpus.remove(params);
      if (!params.confirmed) {
        const stoppedAfterPreview = cancelled(signal);
        if (stoppedAfterPreview !== undefined) return stoppedAfterPreview;
      }
      // Confirmed work cannot be rolled back. Report its actual outcome even
      // if the caller aborts while it runs, and end the agent turn.
      const codes = report.errors.map((item) => publicCode(item.code));
      return result(`Document removal ${report.outcome}: ${report.documentCount} document(s).`, {
        kind: "removal" as const,
        outcome: report.outcome,
        documentCount: report.documentCount,
        displayNames: report.displayNames,
        codes,
      }, params.confirmed);
    } catch (cause) {
      return cancelled(signal) ?? error(stableCode(cause));
    }
  },
});

const rebuildCorpus = defineTool<typeof RebuildRequestSchema, ToolDetails>({
  name: "rebuild_corpus",
  label: "Rebuild corpus",
  description: "Preview or confirm a corpus rebuild from managed sources.",
  parameters: RebuildRequestSchema,
  async execute(_id, params, signal) {
    const stopped = cancelled(signal);
    if (stopped !== undefined) return stopped;
    if (!Value.Check(RebuildRequestSchema, params)) return error("ARCHIVIST_TOOL_INPUT_INVALID");
    try {
      const report = await container.corpus.rebuild(params);
      if (!params.confirmed) {
        const stoppedAfterPreview = cancelled(signal);
        if (stoppedAfterPreview !== undefined) return stoppedAfterPreview;
      }
      // Confirmed work cannot be rolled back. Report its actual outcome even
      // if the caller aborts while it runs, and end the agent turn.
      const codes = report.errors.map((item) => publicCode(item.code));
      return result(`Corpus rebuild ${report.outcome}: ${report.documentCount} document(s).`, {
        kind: "rebuild" as const,
        outcome: report.outcome,
        documentCount: report.documentCount,
        codes,
      }, params.confirmed);
    } catch (cause) {
      return cancelled(signal) ?? error(stableCode(cause));
    }
  },
});
```

Use these handlers as written. Extend `error` with an optional terminal flag, and use this exact catch policy in both administration tools:

```ts
} catch (cause) {
  if (params.confirmed) return error(stableCode(cause), true);
  return cancelled(signal) ?? error(stableCode(cause));
}
```

A confirmed call therefore returns a terminal redacted error rather than cancellation; unconfirmed work keeps the existing cancellation-first behavior. Add exactly these new public codes to `PUBLIC_TOOL_CODES`: `ARCHIVIST_REBUILD_REQUIRED`, `ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN`, `ARCHIVIST_CORPUS_RECOVERING`, `ARCHIVIST_REBUILD_IN_PROGRESS`, `ARCHIVIST_REBUILD_INTERRUPTED`, `ARCHIVIST_REBUILD_FAILED`, `ARCHIVIST_REMOVAL_FAILED`, `ARCHIVIST_CLEANUP_FAILED`, `ARCHIVIST_RECOVERY_PENDING`, and `ARCHIVIST_CLEANUP_PENDING`. `corpus_status` calls `container.corpus.status()` and emits only the four `CorpusStatus` fields plus `kind: "status"`.

Append the two names to `TOOL_NAMES` in `src/pi/runtime.ts`; do not alter search gate/coordinator/session/trace logic. Update policy wording to twelve tools, confirmed destructive administration, blocked legacy behavior, closed-world evidence, standard-tool host access, and no ambient resources.

- [ ] **Step 6: Write release documentation and package contract**

`docs/layer-2.md` must include:

```bash
npm test -- test/e2e/durable-ingestion.test.ts
npm run check
npm run e2e
```

State that all three are offline and the first is the Layer 2 lifecycle demo, while `npm run e2e` intentionally remains the Layer 1 secure vertical slice. Document exact v2 chunk rules, three health values, stable blocked codes, one 25-item startup bound applied independently to versions and cleanup, no provider spending during recovery, confirmation behavior, old-pointer replacement safety, immediate/durable cleanup, interrupted rebuild restart rule, twelve tools, standard-tool host access, redaction, and out-of-scope later query features. Do not add a new CLI command.

Update README from ten to twelve active tools, link both layer documents, and explain that valid v1 opens blocked until confirmed rebuild. Add `"docs/layer-2.md"` to `package.json.files`; do not change scripts, versions, dependencies, package lock, or `npm run e2e`.

Extend release tests so package dry-run allows exactly package metadata, README, both layer docs, `dist/**`, and `resources/**`, while continuing to reject source, tests, private state, credentials, sessions, and generated tarballs.

- [ ] **Step 7: Run GREEN focused and historical tests**

Run: `npm test -- test/pi/tools.test.ts test/pi/runtime.test.ts test/pi/resources.test.ts test/pi/session-compat.test.ts test/e2e/durable-ingestion.test.ts test/release/layer-1-contract.test.ts`

Expected: PASS; exact custom list has eight names, exact runtime/policy list has twelve, previews are nonterminal, confirmed administration and handled failures are terminal, cleanup-pending imports render safely, old session fixtures remain readable, docs/package contract includes Layer 2, and the demo uses no network.

- [ ] **Step 8: Typecheck modified tests explicitly**

Run:

```bash
npm exec -- tsc --noEmit --target ES2024 --module NodeNext --moduleResolution NodeNext \
  --strict --noUncheckedIndexedAccess --exactOptionalPropertyTypes \
  --verbatimModuleSyntax --skipLibCheck --types node,vitest/globals \
  $(git diff --name-only 75bcc01 -- 'test/**/*.ts')
```

Expected: PASS with no diagnostics. This is required because `tsconfig.json` includes only `src/**/*.ts`.

- [ ] **Step 9: Run full offline verification**

Run each command separately and preserve its output:

```bash
npm test
npm run typecheck
npm run build
npm pack --dry-run --json
git diff --check
```

Expected: all tests pass offline; source typecheck passes; build succeeds; package listing contains `docs/layer-2.md` and no private/source/test files; no tarball is created; diff whitespace check is clean.

Run the coding harness LSP diagnostics action on every modified `.ts` file listed by `git diff --name-only 75bcc01 -- '*.ts' 'test/**/*.ts'`. Expected: zero diagnostics.

Run security/redaction scans:

```bash
if rg -n '(sk-[A-Za-z0-9_-]{12,}|api[_-]?key[[:space:]]*[:=][[:space:]]*["'"'][^"'"']+)' \
  src resources README.md docs/layer-2.md package.json; then exit 1; fi
if rg -n '(originalPath|managedPath|contentHash|indexFingerprint|Float32Array|private exception)' \
  src/pi/tools.ts resources/main-agent/AGENTS.md; then exit 1; fi
npm test -- test/pi/tools.test.ts test/retrieval/integrity-fence.test.ts test/trace/trace.test.ts
```

Expected: the secret scan finds no credential value; the model-facing scan finds no private storage/vector field in rendered contracts; redaction tests pass.

- [ ] **Step 10: Commit**

```bash
git add src/pi/tools.ts src/pi/runtime.ts resources/main-agent/AGENTS.md test/pi/tools.test.ts test/pi/runtime.test.ts test/pi/resources.test.ts test/release/layer-1-contract.test.ts test/e2e/durable-ingestion.test.ts README.md docs/layer-2.md package.json
git commit -m "feat: ship layer 2 durable ingestion"
```

## Plan Self-Review

### Spec coverage map

- **Sections 18 and 33, Layer 2 scope/acceptance:** Tasks 1-9 implement storage, ingestion, integrity, recovery, administration, tools, docs, and offline acceptance without query-intelligence work.
- **Section 19, durable lifecycle:** Task 2 persists the exact seven-state machine, expected identities, verification marker, active pointers, cleanup, and rebuild state. Tasks 5-6 exercise durable transitions and restart boundaries.
- **Section 20, `markdown-atomic-v2`:** Task 4 implements target 1,800, overlap 0, headings, atomic fences/tables, oversized blocks, deterministic normalization, IDs, and coordinates. Task 5 makes it the only production import format.
- **Section 21, exact integrity:** Tasks 1-3 cover exact three-store fingerprints, exact chunk/row sets, counts, canonical non-vector payload digests, dimensions, finite values, and L2 norm. Tasks 5, 6, 7, and 8 require digest checks before activation, recovery activation, candidate evidence, and rebuild completion; vectors, scores, and distances remain excluded and no vector digest exists.
- **Section 22, replacement:** Task 5 keeps the old pointer searchable through new-version verification, switches/records cleanup in one SQLite transaction, performs immediate cleanup, and preserves the pointer on every pre-activation failure.
- **Section 23, removal/cleanup:** Tasks 2, 5, 6, and 8 persist vector/source/metadata cleanup steps in that order, make absence safe, report committed replacement with safe cleanup-pending state, inactivate before deletion, retain failed work, serialize removal against rebuild in SQLite, and preserve unrelated active-ready search during recovering health.
- **Section 24, existing-corpus rebuild:** Tasks 1, 2, 5, 7, and 8 open unanimous valid v1 as blocked, expose administration, prohibit search/import/mixing, require confirmation, establish a transactional mutation gate before reading sources or changing target data, rebuild the one target from managed sources, and require fresh confirmation after failure/interruption.
- **Section 25, bounded startup recovery:** Task 6 applies one fixed limit of 25 independently to versions and cleanup records, calls no provider, resumes local indexed verification/finalization/activation only under unanimous current-v2 state without a rebuild operation, limits blocked/legacy startup to unrelated cleanup, fails other current-v2 incomplete work, and never continues rebuild target changes.
- **Section 26, status/administration:** Tasks 1, 7, 8, and 9 keep status to four fields, add only removal/rebuild, use stable public codes, and produce eight corpus plus four standard tools.
- **Current query contract (Sections 12-15):** Task 7 starts run/trace before preflight, keeps the exact `kind` discriminant and queryRunId on failures, distinguishes successful empty search, preserves candidate/evidence/read/deadline limits, issues no partial evidence, and leaves live terminal trace mapping to Task 9’s unchanged Pi boundary.
- **Current runtime/tools (Sections 7, 13, 14, 16):** Task 9 preserves normal prose, standard tools, terminal import, historical session loading, isolated resources, redaction, three-search gate/reset, and the current dormant modules while changing only tool counts/allowlists/policy. Previews remain nonterminal; completed or handled-failure confirmed administration is terminal and reported truthfully even if cancellation arrives after irreversible work starts.
- **Testing and delivery (Sections 29, 31):** Every task has focused RED/GREEN tests and a separate commit. Task 9 runs full tests, source and modified-test TypeScript checks, build, package dry-run, LSP diagnostics, diff check, security scans, redaction tests, and the offline Layer 2 demo.

### Interface reconciliation

- `IndexFingerprint` is one exact v1/v2 union in Task 1 and is used unchanged by registry, Lance, health, import, search, and rebuild.
- Expected verification identity is always `{ chunkId, rowId, payloadDigest }` for Layer 2; the registry remains schema2, Lance recomputes the digest from canonical non-vector indexed fields, import/recovery/rebuild produce it, and search consumes it before evidence issuance.
- Lifecycle remains the current seven-value `DocumentVersionState`; successful verification is a persisted marker and method, not another state.
- Cleanup uses one `CleanupRecord` and one progress enum through registry, immediate import cleanup, startup recovery, removal, and status counts.
- Rebuild uses one singleton `RebuildOperation`; successful completion removes it, failure retains only current failed operation state, and fresh confirmation replaces it.
- `CorpusStatus` has exactly four fields everywhere: health, two outstanding-work counts, and stable codes. No task adds raw/store comparison fields.
- Search failure uses `{ kind: "retrieval_error", queryRunId, results: [], error }` in service tests, integrity tests, tools, and traces.
- Final custom corpus tool names are repeated exactly in Task 9 and exclude the historical final-answer name; runtime adds only the four existing standard names.

### Completeness and stale-term scan results

- Every task contains exact paths, fixed interfaces, concrete tests, implementation algorithms, commands, expected RED/GREEN outcomes, and one commit.
- The plan contains no unfinished implementation marker, no cross-task shorthand, and no omitted error-policy choice. It names the exact non-vector digest contract, its covered fields, the schema2 registry boundary, the zero-evidence stable-error behavior, and the explicit exclusion of vector/score/distance digests.
- Stale-plan behavior has been removed: there is no extra CLI health command, raw fingerprint status, broad automatic recovery, provider-spending startup work, destructive rebuild continuation, old response discriminant, extra corpus tool, second index target, vector digest, retained version history, rollback, or automatic migration.
- Self-review tightened four load-bearing boundaries: profile security failures remain startup-fatal rather than entering administration mode; SQLite transaction gates serialize rebuild against import/removal; blocked or legacy recovery cannot activate incomplete versions; and post-mutation cancellation cannot hide a completed destructive result.
- `src/config/profile.ts` is correctly marked Modify and its existing secure functions are refactored rather than recreated.
- `src/bin/archivist.ts` is explicitly unchanged because current inspection found no non-CLI reason to touch it.
- There are no deferred or parked plan decisions. Later-layer features are fixed exclusions, not open implementation choices.

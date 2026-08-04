# Durable Ingestion Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add Layer 2 durable ingestion: verified version replacement, recoverable lifecycle work, integrity fencing, and confirmed corpus administration without weakening the completed Layer 1 query path.

**Architecture:** Keep SQLite authoritative for document identity, version state, active pointers, operation records, and cleanup intents. Keep managed sources and LanceDB rows version-scoped; a new version is verified before one SQLite transaction moves the active pointer, then idempotent cleanup removes the superseded source and vectors. Fingerprint consistency is enforced at the profile, registry, and LanceDB boundaries; any uncertainty blocks indexing and affected search until a confirmed rebuild or removal resolves it.

**Tech Stack:** Node.js 22.19.0+, npm, TypeScript 5.9.3 strict ESM, TypeBox 1.3.10, Vitest 4.1.10, Node `node:sqlite`, LanceDB 0.33.0, OpenAI SDK 7.3.0, Pi SDK 0.83.0.

## Global Constraints

- Require Node.js `>=22.19.0`; reject startup before any storage or Pi runtime work on an older version.
- Use npm and strict TypeScript ESM: `module` and `moduleResolution` are `NodeNext`, `strict` is `true`, `noUncheckedIndexedAccess` is `true`, and emitted JavaScript is ESM.
- Use `vitest --run` for ordinary tests; ordinary tests never contact OpenAI, Pi providers, or another network service.
- Make TypeBox canonical for tool parameters, persisted records, trace events, lifecycle operations, and corpus-status JSON; validate external input before it crosses a module boundary.
- Preserve every Layer 1 public interface and module boundary. Add methods and types only; do not move document policy into Pi, SQLite, LanceDB, or provider adapters.
- Resolve every application path from `ARCHIVIST_HOME`, defaulting only to `~/.archivist`; do not read `~/.pi/agent`, project `.pi`, ambient `AGENTS.md`, normal Pi extensions, skills, prompts, or themes.
- Use only `<ARCHIVIST_HOME>/pi/auth.json` and `<ARCHIVIST_HOME>/pi/models.json` for Pi credentials and models; environment credentials and normal Pi credentials are never a fallback.
- Create sensitive directories with mode `0o700` and sensitive files with mode `0o600` where platform modes are supported.
- Support only UTF-8 Markdown (`text/markdown`) and text (`text/plain`) managed imports; replace invalid UTF-8 bytes with U+FFFD deterministically and normalize all newlines to `\n`.
- Keep opaque document, version, chunk, evidence, query-run, cleanup, and operation IDs. Normal output and traces never expose original source paths, credential values, raw content hashes, or managed internal paths.
- SQLite remains the authoritative document registry. LanceDB remains accessible only through `VectorIndex`; SQLite and LanceDB do not claim a shared transaction.
- Retain Layer 1 embedding settings exactly: OpenAI `text-embedding-3-small`, exactly `1536` finite float dimensions, explicit L2 normalization, and cosine distance.
- Use fingerprint fields exactly: embedding provider, exact embedding model, vector dimensions, normalization policy, distance metric, embedding implementation version, chunking algorithm and version, target chunk size, overlap policy, and application schema version.
- Layer 2 writes and requires `markdown-atomic-v2`, target `1800`, overlap `0`, `l2-v1`, `cosine`, `openai-v1`, and schema version `2`; an existing `heading-v1` corpus is blocked until an explicit confirmed rebuild succeeds.
- Require equality of the canonical fingerprint in `profile.json`, SQLite `profile_fingerprint`, LanceDB table metadata, and every active row before indexing or search. A mismatch fails closed with `ARCHIVIST_FINGERPRINT_MISMATCH`; it never silently mixes, ignores, or rebuilds vectors.
- Only a version that is both SQLite `ready` and named by its document’s active-version pointer is searchable. A replacement keeps its old active version searchable until activation.
- Verify every candidate version before activation: exact expected chunk count, exact set of deterministic chunk IDs, one row per chunk ID, matching fingerprint, `1536` finite vector components, and L2 norm within `1e-6` of `1`.
- Delete a superseded managed source and its LanceDB vectors immediately after a successful pointer activation. Record cleanup durably; repeated cleanup must succeed when rows/files are already absent.
- Startup recovery is bounded to at most `100` incomplete versions plus `100` cleanup records per launch, performs no automatic broad rebuild, and never deletes an active ready version. A version that cannot be resumed from its managed staging input is marked failed and offered for explicit cleanup.
- Chunk Markdown without splitting a fenced code block or Markdown table. If one atomic block exceeds `1800` characters, emit that block as one oversized chunk and record `markdown-atomic-v2`; do not split it heuristically.
- Add only `remove_documents` and `rebuild_corpus` to the existing Layer 1 Archivist tool set. Both require an explicit `confirmed: true` request; neither accepts an internal managed path.
- Keep general-knowledge answers disabled. Any active-version, fingerprint, vector, registry, or cleanup uncertainty blocks affected corpus retrieval rather than returning unverified candidates.
- Preserve all Layer 1 query budgets, evidence authorization, answer validation, privacy behavior, isolated runtime behavior, and process-local traces.
- Document Layer 2’s runnable offline demo and its limits. Query expansion, reranking, specialist synthesis, grounding review, document cards, and durable query history remain outside this layer.

---

## File Map

| Path | Responsibility |
| --- | --- |
| `src/domain/contracts.ts` | Extend the canonical Layer 1 TypeBox schemas and types with lifecycle, cleanup, verification, status, rebuild, and removal contracts while retaining all existing exports and signatures. |
| `src/config/fingerprint.ts` | Build canonical Layer 2 fingerprints and compare profile/registry/LanceDB values without any fallback or implicit migration. |
| `src/config/profile.ts` | Read, validate, atomically write, and compare private `profile.json` fingerprint metadata. |
| `src/storage/registry.ts` | Migrate SQLite to lifecycle-operation, cleanup, source-location, verification, and atomic active-pointer records; implement bounded recovery queries and explicit removal/rebuild state changes. |
| `src/storage/lance-index.ts` | Persist and validate table metadata, verify exact version row identity/vector invariants, and idempotently delete version rows. |
| `src/documents/chunker.ts` | Replace heading-only splitting with `markdown-atomic-v2` heading-aware fenced-code/table atomic chunking and deterministic coordinates/IDs. |
| `src/documents/managed-source.ts` | Expose internal-only staging/final-source operations and idempotent source deletion without leaking paths. |
| `src/documents/import-service.ts` | Orchestrate durable new imports and confirmed replacements through durable stages, verification, atomic activation, and immediate cleanup. |
| `src/documents/recovery-service.ts` | Resume only recoverable incomplete versions, fail unrecoverable versions safely, and finish recorded cleanup with fixed per-startup bounds. |
| `src/documents/corpus-admin-service.ts` | Implement status, confirmed document removal, and confirmed corpus rebuild from managed sources. |
| `src/retrieval/search-service.ts` | Fence searches on full cross-store integrity and reject candidates that fail registry/index verification. |
| `src/pi/tools.ts` | Add TypeBox-validated `remove_documents` and `rebuild_corpus`; make `corpus_status` report redacted Layer 2 health. |
| `src/app/container.ts`, `src/bin/archivist.ts` | Compose Layer 2 services, perform bounded startup recovery before interactive use, and expose redacted `--status`. |
| `test/helpers.ts` | Supply temporary homes, fake embeddings, crash injection seams, and helpers that inspect only test-local managed state. |
| `test/config/profile.test.ts` | Test profile fingerprint persistence and mismatch handling. |
| `test/storage/registry-lifecycle.test.ts`, `test/storage/lance-index-verification.test.ts` | Test transitions, atomic pointers, cleanup records, table metadata, count/ID/vector checks, and idempotent deletion. |
| `test/documents/chunker-atomic.test.ts`, `test/documents/durable-import.test.ts`, `test/documents/recovery.test.ts`, `test/documents/corpus-admin.test.ts` | Test atomic Markdown chunks, replacement/crash boundaries, bounded recovery, status, removal, and rebuild. |
| `test/retrieval/integrity-fence.test.ts`, `test/pi/layer-2-tools.test.ts`, `test/e2e/durable-ingestion.test.ts` | Test fail-closed retrieval, tool confirmation, and the full offline Layer 2 demonstration. |
| `README.md`, `docs/layer-2.md` | Document the Layer 2 setup, commands, confirmation behavior, recovery/status meanings, and offline demonstration. |

## Layer 2 Interfaces

All declarations below are additions to `src/domain/contracts.ts`. Existing Layer 1 declarations, including `CorpusRegistry.activateReady(versionId)`, `VectorIndex.verify(versionId, expectedChunkIds, fingerprint)`, and every tool input/output, remain exported with their existing names and behavior.

```ts
export type LifecycleStage =
  | "pending" | "copied" | "chunking" | "embedding" | "indexed" | "ready" | "failed";
export type CleanupKind = "superseded_version" | "removed_document" | "failed_version";
export type CleanupState = "pending" | "completed";
export type CorpusHealth = "ready" | "blocked" | "recovering";
export type RebuildState = "idle" | "confirmed" | "rebuilding" | "completed" | "failed";

export interface VersionVerification {
  readonly versionId: VersionId;
  readonly expectedChunkCount: number;
  readonly actualChunkCount: number;
  readonly verifiedChunkIds: readonly ChunkId[];
  readonly vectorDimensions: 1536;
  readonly fingerprint: string;
}

export interface RecoverableVersion {
  readonly versionId: VersionId;
  readonly documentId: DocumentId;
  readonly state: Exclude<LifecycleStage, "ready" | "failed">;
  readonly stagingSourceRelpath?: string;
  readonly managedSourceRelpath?: string;
}

export interface RemovalReport {
  readonly outcome: "confirmation_required" | "removed" | "failed";
  readonly removedDocuments: number;
  readonly displayNames: readonly string[];
  readonly stableErrors: readonly StableError[];
}

export interface RebuildReport {
  readonly outcome: "confirmation_required" | "rebuilt" | "failed";
  readonly rebuiltDocuments: number;
  readonly stableErrors: readonly StableError[];
}

export interface CleanupRecord {
  readonly cleanupId: string;
  readonly kind: CleanupKind;
  readonly documentId: DocumentId;
  readonly versionId: VersionId;
  readonly state: CleanupState;
}

export interface CorpusStatus {
  readonly health: CorpusHealth;
  readonly fingerprint: { readonly profile: string; readonly registry: string; readonly lance: string };
  readonly activeDocumentCount: number;
  readonly incompleteVersionCount: number;
  readonly pendingCleanupCount: number;
  readonly rebuildState: RebuildState;
  readonly stableErrors: readonly StableError[];
}

export interface CorpusRegistry {
  transition(versionId: VersionId, next: LifecycleStage, patch?: VersionPatch): Promise<void>;
  activateReady(versionId: VersionId): Promise<ReadyDocumentVersion>;
  createCleanup(input: Omit<CleanupRecord, "cleanupId" | "state">): Promise<CleanupRecord>;
  listPendingCleanup(limit: number): Promise<readonly CleanupRecord[]>;
  completeCleanup(cleanupId: string): Promise<void>;
  listRecoverableVersions(limit: number): Promise<readonly RecoverableVersion[]>;
  markFailed(versionId: VersionId, error: StableError): Promise<void>;
  removeDocument(documentId: DocumentId): Promise<CleanupRecord>;
  beginRebuild(target: IndexFingerprint): Promise<string>;
  completeRebuild(operationId: string, fingerprint: IndexFingerprint): Promise<void>;
  failRebuild(operationId: string, error: StableError): Promise<void>;
  status(): Promise<Omit<CorpusStatus, "fingerprint" | "stableErrors">>;
}

export interface VectorIndex {
  assertFingerprint(fingerprint: IndexFingerprint): Promise<void>;
  verify(versionId: VersionId, expectedChunkIds: readonly ChunkId[], fingerprint: IndexFingerprint): Promise<void>;
  readFingerprint(): Promise<string>;
  setFingerprint(fingerprint: IndexFingerprint): Promise<void>;
  deleteVersion(versionId: VersionId): Promise<void>;
}

export interface CleanupService {
  runPending(limit: number): Promise<readonly CleanupRecord[]>;
  run(cleanup: CleanupRecord): Promise<void>;
}

export interface CorpusAdminService {
  status(): Promise<CorpusStatus>;
  remove(input: { readonly documentIds: readonly DocumentId[]; readonly confirmed: boolean }): Promise<RemovalReport>;
  rebuild(input: { readonly confirmed: boolean }): Promise<RebuildReport>;
}
```

### Task 1: Extend canonical contracts and persist the Layer 2 fingerprint profile

**Files:**

- Create: `src/config/profile.ts`
- Modify: `src/domain/contracts.ts`
- Modify: `src/config/fingerprint.ts`
- Create: `test/config/profile.test.ts`
- Modify: `test/domain/contracts.test.ts`

**Interfaces:**

- Consumes: Layer 1 `IndexFingerprint`, `StableError`, `CorpusRegistry`, and `VectorIndex` contracts.
- Produces: `ProfileStore.open(path)`, `ProfileStore.read()`, `ProfileStore.write(fingerprint)`, `compareFingerprints(values)`, and the Layer 2 interface declarations above.

- [ ] **Step 1: Write failing profile and contract tests**

```ts
import { expect, it } from "vitest";
import { ProfileStore } from "../../src/config/profile.js";
import { createLayer2Fingerprint } from "../../src/config/fingerprint.js";
import { temporaryLayout } from "../helpers.js";

it("writes and reads the exact Layer 2 fingerprint atomically", async () => {
  const layout = await temporaryLayout();
  const fingerprint = createLayer2Fingerprint();
  const profile = await ProfileStore.open(layout.profilePath);
  await profile.write(fingerprint);
  await expect(profile.read()).resolves.toEqual(fingerprint);
});

it("rejects a profile whose canonical fingerprint differs from its fields", async () => {
  const layout = await temporaryLayout();
  await expect(ProfileStore.open(layout.profilePath).then((p) => p.read()))
    .rejects.toMatchObject({ code: "ARCHIVIST_PROFILE_INVALID" });
});
```

```ts
import { expect, it } from "vitest";
import { compareFingerprints } from "../../src/config/fingerprint.js";

it("reports every mismatching fingerprint store without selecting a winner", () => {
  const result = compareFingerprints({ profile: "a", registry: "b", lance: "a" });
  expect(result).toMatchObject({ ok: false, error: { code: "ARCHIVIST_FINGERPRINT_MISMATCH" } });
});
```

- [ ] **Step 2: Run focused tests to verify they fail**

Run: `npm test -- test/config/profile.test.ts test/domain/contracts.test.ts`

Expected: FAIL with module-not-found errors for `profile.ts` and missing Layer 2 fingerprint exports.

- [ ] **Step 3: Implement the profile boundary and additive contracts**

Implement `ProfileStore` so `read()` accepts only this TypeBox-checked JSON shape, recomputes `value` from the fields, and rejects a missing, malformed, or self-inconsistent file with `ARCHIVIST_PROFILE_INVALID`:

```ts
export const ProfileSchema = Type.Object({
  schemaVersion: Type.Literal(2),
  fingerprint: Type.Object({
    provider: Type.Literal("openai"), model: Type.Literal("text-embedding-3-small"),
    dimensions: Type.Literal(1536), normalization: Type.Literal("l2-v1"),
    distanceMetric: Type.Literal("cosine"), embeddingImplementation: Type.Literal("openai-v1"),
    chunker: Type.Literal("markdown-atomic-v2"), targetChunkSize: Type.Literal(1800),
    overlap: Type.Literal(0), applicationSchema: Type.Literal(2), value: Type.String({ minLength: 64, maxLength: 64 }),
  }),
});
```

`write()` must serialize stable-key JSON to `<profilePath>.tmp`, `chmod(0o600)`, `fsync` the file handle, rename it over `profile.json`, and `fsync` the parent directory. `createLayer2Fingerprint()` returns precisely the fields above and computes `value` by SHA-256 over sorted-key UTF-8 JSON excluding `value`. `compareFingerprints` accepts all three values, returns `{ ok: true }` only when all are identical, and otherwise returns one redacted `ARCHIVIST_FINGERPRINT_MISMATCH` error containing only store names, never hashes. Add every type and interface from **Layer 2 Interfaces** verbatim while leaving every existing Layer 1 method signature unchanged.

- [ ] **Step 4: Run focused tests and strict typecheck**

Run: `npm test -- test/config/profile.test.ts test/domain/contracts.test.ts && npm run typecheck`

Expected: profile round-trip succeeds, malformed/mismatched content is rejected, mismatch reports no fingerprint value, and TypeScript reports no errors.

- [ ] **Step 5: Commit the canonical Layer 2 boundary**

```bash
git add src/domain/contracts.ts src/config/fingerprint.ts src/config/profile.ts test/config/profile.test.ts test/domain/contracts.test.ts
git commit -m "feat: add durable corpus fingerprint contracts"
```

### Task 2: Make SQLite lifecycle, activation, cleanup, and operations durable

**Files:**

- Modify: `src/storage/registry.ts`
- Create: `test/storage/registry-lifecycle.test.ts`
- Modify: `test/helpers.ts`

**Interfaces:**

- Consumes: `LifecycleStage`, `CleanupRecord`, `RecoverableVersion`, `CorpusStatus`, and `IndexFingerprint` from Task 1.
- Produces: the additive `CorpusRegistry` methods in **Layer 2 Interfaces**, a SQLite migration from schema version `1` to `2`, and an atomic `activateReady` implementation that records superseded cleanup.

- [ ] **Step 1: Write failing lifecycle and crash-boundary tests**

```ts
import { expect, it } from "vitest";
import { makeRegistry } from "../helpers.js";

it("switches the active pointer and records old-version cleanup in one transaction", async () => {
  const registry = await makeRegistry();
  const oldVersion = await registry.createReadyDocument("guide.md", "old content");
  const newVersion = await registry.createIndexedReplacement(oldVersion.documentId, "new content", 2);
  await registry.activateReady(newVersion.versionId);

  expect((await registry.getActive(oldVersion.documentId))?.versionId).toBe(newVersion.versionId);
  expect(await registry.listPendingCleanup(10)).toMatchObject([{
    kind: "superseded_version", versionId: oldVersion.versionId, state: "pending",
  }]);
});

it("makes repeating completion of an already-completed cleanup harmless", async () => {
  const registry = await makeRegistry();
  const cleanup = await registry.createCleanup({ kind: "failed_version", documentId: "doc_a", versionId: "ver_a" });
  await registry.completeCleanup(cleanup.cleanupId);
  await expect(registry.completeCleanup(cleanup.cleanupId)).resolves.toBeUndefined();
});
```

- [ ] **Step 2: Run the lifecycle test to verify it fails**

Run: `npm test -- test/storage/registry-lifecycle.test.ts`

Expected: FAIL because the schema lacks cleanup records and `activateReady` does not persist a superseded-version cleanup intent.

- [ ] **Step 3: Implement migration, transitions, and atomic pointer activation**

In migration `2`, add these tables and columns without changing Layer 1 document IDs or active-ready queries:

```sql
ALTER TABLE document_versions ADD COLUMN managed_source_relpath TEXT;
ALTER TABLE document_versions ADD COLUMN staging_source_relpath TEXT;
ALTER TABLE document_versions ADD COLUMN verified_at TEXT;
ALTER TABLE document_versions ADD COLUMN verification_json TEXT;

CREATE TABLE cleanup_records (
  cleanup_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('superseded_version','removed_document','failed_version')),
  document_id TEXT NOT NULL REFERENCES documents(document_id),
  version_id TEXT NOT NULL REFERENCES document_versions(version_id),
  state TEXT NOT NULL CHECK(state IN ('pending','completed')),
  created_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX cleanup_pending_idx ON cleanup_records(state, created_at);

CREATE TABLE corpus_operations (
  operation_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('rebuild')),
  state TEXT NOT NULL CHECK(state IN ('confirmed','rebuilding','completed','failed')),
  target_fingerprint TEXT NOT NULL,
  stable_error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
```

Keep the approved document-version state set exactly `pending`, `copied`, `chunking`, `embedding`, `indexed`, `ready`, and `failed`. Implement this single transition map and reject every excluded transition with `ARCHIVIST_INVALID_DOCUMENT_STATE`:

```ts
const TRANSITIONS: Record<LifecycleStage, readonly LifecycleStage[]> = {
  pending: ["copied", "failed"], copied: ["chunking", "failed"],
  chunking: ["embedding", "failed"], embedding: ["indexed", "failed"],
  indexed: ["ready", "failed"], ready: [], failed: [],
};
```

`activateReady(versionId)` must begin `BEGIN IMMEDIATE`; require the candidate be `indexed`, have positive equal expected/actual counts, and contain a `verification_json` matching its stored fingerprint; read the current `documents.active_version_id`; update only the candidate to `ready` and the document pointer; insert exactly one pending `superseded_version` cleanup for the former active version when it exists; then commit. Roll back on every error. `completeCleanup` updates only `pending` rows and treats a completed row as success. `listRecoverableVersions(100)` returns only nonterminal versions ordered by creation time and only managed relative paths; it never returns original paths or hashes. `removeDocument` clears its active pointer and records `removed_document` cleanup in the same transaction; it rejects absent or already removed IDs with `ARCHIVIST_DOCUMENT_NOT_FOUND`.

- [ ] **Step 4: Run SQLite tests and typecheck**

Run: `npm test -- test/storage/registry.test.ts test/storage/registry-lifecycle.test.ts && npm run typecheck`

Expected: Layer 1 active-ready behavior remains unchanged; replacement activation atomically leaves only the new pointer active and creates one cleanup record; repeated cleanup completion passes.

- [ ] **Step 5: Commit the durable registry state machine**

```bash
git add src/storage/registry.ts test/storage/registry-lifecycle.test.ts test/helpers.ts
git commit -m "feat: persist durable document lifecycle state"
```

### Task 3: Enforce LanceDB metadata and full version verification

**Files:**

- Modify: `src/storage/lance-index.ts`
- Create: `test/storage/lance-index-verification.test.ts`
- Modify: `test/storage/lance-index.test.ts`

**Interfaces:**

- Consumes: `IndexFingerprint`, `VersionVerification`, the unchanged `VectorIndex.verify`, and Layer 1 `IndexedChunk` data.
- Produces: LanceDB metadata read/write through `readFingerprint`/`setFingerprint`, and `verify` that rejects bad count, ID, fingerprint, dimension, finite-value, or normalization invariants.

- [ ] **Step 1: Write failing cross-store vector verification tests**

```ts
import { expect, it } from "vitest";
import { LanceChunkIndex } from "../../src/storage/lance-index.js";
import { insertCorruptLanceRow, makeIndexedChunk, temporaryLayout } from "../helpers.js";

it("rejects a version whose exact chunk ID set differs from the registry expectation", async () => {
  const layout = await temporaryLayout();
  const index = await LanceChunkIndex.open(layout.lanceDir, layout.fingerprint);
  await index.index([makeIndexedChunk({ versionId: "ver_a", chunkId: "chunk_a" })]);
  await expect(index.verify("ver_a", ["chunk_a", "chunk_b"], layout.fingerprint))
    .rejects.toMatchObject({ code: "ARCHIVIST_INDEX_CHUNK_ID_MISMATCH" });
});

it("rejects non-normalized vectors even when they have 1536 components", async () => {
  const layout = await temporaryLayout();
  const index = await LanceChunkIndex.open(layout.lanceDir, layout.fingerprint);
  await insertCorruptLanceRow(index, makeIndexedChunk({ versionId: "ver_b", vector: new Float32Array(1536).fill(2) }));
  await expect(index.verify("ver_b", ["chunk_a"], layout.fingerprint))
    .rejects.toMatchObject({ code: "ARCHIVIST_INDEX_VECTOR_INVALID" });
});
```

- [ ] **Step 2: Run focused tests to verify they fail**

Run: `npm test -- test/storage/lance-index.test.ts test/storage/lance-index-verification.test.ts`

Expected: FAIL because Layer 1 verification does not compare the complete row identity and vector invariants.

- [ ] **Step 3: Implement metadata fencing and exact verification**

Store one `archivist_metadata` LanceDB table containing exactly one row `{ key: "chunk-index", fingerprint: string, schemaVersion: 2 }`; do not derive the fingerprint from a first data row. `LanceChunkIndex.open` creates it only for an empty database and otherwise reads it. `assertFingerprint` and `setFingerprint` compare the exact canonical values; `setFingerprint` is used only by the confirmed rebuild service after it has removed every old chunk row.

Implement `verify` as follows; `expectedChunkIds` is converted to a `Set`, and all mismatches reject with the named stable code before activation:

```ts
const expected = new Set(expectedChunkIds);
const rows = await this.rowsForVersion(versionId);
if (rows.length !== expectedChunkIds.length) throw stable("ARCHIVIST_INDEX_CHUNK_COUNT_MISMATCH");
if (new Set(rows.map((row) => row.chunkId)).size !== rows.length) throw stable("ARCHIVIST_INDEX_CHUNK_ID_MISMATCH");
if (!rows.every((row) => expected.has(row.chunkId))) throw stable("ARCHIVIST_INDEX_CHUNK_ID_MISMATCH");
if (!rows.every((row) => row.fingerprint === fingerprint.value)) throw stable("ARCHIVIST_FINGERPRINT_MISMATCH");
for (const row of rows) {
  if (row.vector.length !== 1536 || !row.vector.every(Number.isFinite)) throw stable("ARCHIVIST_INDEX_VECTOR_INVALID");
  if (Math.abs(Math.hypot(...row.vector) - 1) > 1e-6) throw stable("ARCHIVIST_INDEX_VECTOR_INVALID");
}
```

Make `deleteVersion(versionId)` delete matching rows and resolve successfully when zero rows remain. Make `index(chunks)` reject a mixed-version call, duplicate chunk IDs, incorrect metadata fingerprint, or any invalid vector before appending a row. Production code must not export `indexUncheckedForTest`; inject a test-only raw-Lance fixture through `test/helpers.ts` to create the corrupted row.

- [ ] **Step 4: Run index tests and typecheck**

Run: `npm test -- test/storage/lance-index.test.ts test/storage/lance-index-verification.test.ts && npm run typecheck`

Expected: mismatched counts/IDs and invalid vectors fail with their stable codes; valid 1,536-D normalized rows verify; deleting the same version twice succeeds.

- [ ] **Step 5: Commit the vector integrity fence**

```bash
git add src/storage/lance-index.ts test/storage/lance-index.test.ts test/storage/lance-index-verification.test.ts test/helpers.ts
git commit -m "feat: verify durable lancedb version integrity"
```

### Task 4: Upgrade Markdown chunking and managed-source cleanup safely

**Files:**

- Modify: `src/documents/chunker.ts`
- Modify: `src/documents/managed-source.ts`
- Create: `test/documents/chunker-atomic.test.ts`
- Modify: `test/documents/managed-source.test.ts`

**Interfaces:**

- Consumes: Layer 1 newline normalization, deterministic chunk IDs, source coordinates, and opaque source directories.
- Produces: `chunkMarkdown(text, versionId, "markdown-atomic-v2")`, `ManagedSourceStore.promoteStaging(versionId)`, `ManagedSourceStore.readManaged(versionId)`, and `ManagedSourceStore.deleteVersion(versionId)` for internal services only.

- [ ] **Step 1: Write failing atomic-boundary and idempotent deletion tests**

```ts
import { expect, it } from "vitest";
import { chunkMarkdown } from "../../src/documents/chunker.js";

it("keeps a fenced code block whole when the target boundary falls inside it", () => {
  const code = "```ts\n" + "x\n".repeat(1_100) + "```";
  const chunks = chunkMarkdown("# Guide\nBefore\n" + code + "\nAfter", "ver_a");
  const codeChunk = chunks.find((chunk) => chunk.text.includes("```ts"));
  expect(codeChunk?.text).toContain(code);
  expect(codeChunk?.chunkingVersion).toBe("markdown-atomic-v2");
});

it("keeps a Markdown table whole and permits an oversized atomic table", () => {
  const table = "| A | B |\n| - | - |\n" + "| value | value |\n".repeat(200);
  const [chunk] = chunkMarkdown("# Data\n" + table, "ver_b");
  expect(chunk?.text).toContain(table);
  expect(chunk!.text.length).toBeGreaterThan(1800);
});
```

```ts
import { expect, it } from "vitest";
import { ManagedSourceStore } from "../../src/documents/managed-source.js";
import { temporaryLayout } from "../helpers.js";

it("treats deletion of an absent managed source as completed cleanup", async () => {
  const layout = await temporaryLayout();
  const sources = new ManagedSourceStore(layout.sourcesDir);
  await expect(sources.deleteVersion("ver_absent")).resolves.toBeUndefined();
});
```

- [ ] **Step 2: Run focused tests to verify they fail**

Run: `npm test -- test/documents/chunker-atomic.test.ts test/documents/managed-source.test.ts`

Expected: FAIL because the Layer 1 chunker can split fenced/table content and managed source deletion is not an internal idempotent operation.

- [ ] **Step 3: Implement atomic Markdown segmentation and source operations**

Scan normalized Markdown line-by-line before target-size splitting. A line matching `/^(```|~~~)/` opens a fence whose matching delimiter closes it; all intervening lines form one atomic segment. A table begins only when a nonblank pipe-containing header line is immediately followed by a delimiter line matching `/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/`; it continues through consecutive nonblank pipe-containing lines. Split only between segments, first at a heading change, then at the last whitespace boundary at or below `1800` within a non-atomic prose segment. Emit an oversized atomic segment unchanged. Keep existing half-open character offsets, inclusive line ranges, heading paths, and deterministic IDs. Every emitted draft has `chunkingVersion: "markdown-atomic-v2"`.

Keep staging and final managed names below the version’s opaque directory. `promoteStaging` uses same-filesystem rename and `fsync` of its parent directory; it rejects a missing staging file with `ARCHIVIST_MANAGED_SOURCE_MISSING`. `readManaged` returns normalized text only to document services and never puts the path in an error. `deleteVersion` removes staging and final files if present, ignores `ENOENT`, removes empty opaque parent directories, and never follows symlinks.

- [ ] **Step 4: Run document tests and the full suite**

Run: `npm test -- test/documents/chunker.test.ts test/documents/chunker-atomic.test.ts test/documents/managed-source.test.ts && npm test`

Expected: headings and existing coordinates remain stable where no atomic block exists; fenced code and tables stay whole; repeated deletion succeeds; all previous tests pass.

- [ ] **Step 5: Commit atomic chunking and source cleanup**

```bash
git add src/documents/chunker.ts src/documents/managed-source.ts test/documents/chunker-atomic.test.ts test/documents/managed-source.test.ts
git commit -m "feat: preserve atomic markdown ingestion blocks"
```

### Task 5: Implement verified replacement, immediate cleanup, and crash-boundary recovery

**Files:**

- Modify: `src/documents/import-service.ts`
- Create: `src/documents/recovery-service.ts`
- Create: `test/documents/durable-import.test.ts`
- Create: `test/documents/recovery.test.ts`
- Modify: `test/helpers.ts`

**Interfaces:**

- Consumes: `CorpusRegistry` from Task 2, `VectorIndex` from Task 3, atomic chunk/source services from Task 4, and the unchanged Layer 1 `ImportService.import` result union.
- Produces: confirmed replacement activation, `RecoveryService.recover(): Promise<RecoveryReport>`, and `ImportService` failure behavior that preserves the existing active version.

- [ ] **Step 1: Write failing replacement and recovery tests**

```ts
import { expect, it } from "vitest";
import { makeOfflineContainer, writeFixture } from "../helpers.js";

it("activates a verified replacement before deleting its old source and vectors", async () => {
  const app = await makeOfflineContainer();
  const first = await writeFixture(app.layout.home, "one/guide.md", "# Guide\nold evidence");
  const second = await writeFixture(app.layout.home, "two/guide.md", "# Guide\nnew evidence");
  await app.imports.import({ paths: [first], confirmReplacement: false });
  const old = (await app.registry.listActive())[0]!;
  await app.imports.import({ paths: [second], confirmReplacement: true });

  expect((await app.registry.getActive(old.documentId))?.versionId).not.toBe(old.activeVersionId);
  await expect(app.index.verify(old.activeVersionId, ["never-present"], app.fingerprint))
    .rejects.toMatchObject({ code: "ARCHIVIST_INDEX_CHUNK_COUNT_MISMATCH" });
  expect(await app.registry.listPendingCleanup(10)).toEqual([]);
});

it("finishes cleanup after a crash immediately after pointer activation", async () => {
  const app = await makeOfflineContainer({ crashAt: "after_activation" });
  await app.seedActiveDocument("guide.md", "# Guide\nold");
  await expect(app.replaceActive("guide.md", "# Guide\nnew")).rejects.toThrow("injected crash");
  const restarted = await app.restart();
  expect((await restarted.registry.listPendingCleanup(10))).toEqual([]);
  expect((await restarted.registry.listActive())[0]?.displayName).toBe("guide.md");
});
```

- [ ] **Step 2: Run focused tests to verify they fail**

Run: `npm test -- test/documents/durable-import.test.ts test/documents/recovery.test.ts`

Expected: FAIL because confirmed replacement is unavailable and no bounded recovery worker exists.

- [ ] **Step 3: Implement the durable ingestion protocol and bounded recovery**

For changed normalized names with `confirmReplacement: false`, retain the Layer 1 `replacement_confirmation_required` result with the opaque document ID and friendly display name. With `confirmReplacement: true`, create a new version of the existing document ID; do not create a new logical document. Persist its staging relative path before `copied`, then perform these stages in order:

```ts
await registry.transition(versionId, "copied");
await registry.transition(versionId, "chunking");
const chunks = chunkMarkdown(await sources.readStaging(versionId), versionId, "markdown-atomic-v2");
if (chunks.length === 0) throw stable("ARCHIVIST_ZERO_CHUNKS");
await registry.transition(versionId, "embedding");
const vectors = await embeddings.embed(chunks.map((chunk) => chunk.text));
await registry.transition(versionId, "indexed");
await index.index(toIndexedChunks(chunks, vectors, fingerprint));
await index.verify(versionId, chunks.map((chunk) => chunk.chunkId), fingerprint);
await registry.recordVerification(toVerification(versionId, chunks, fingerprint));
await sources.promoteStaging(versionId);
await registry.activateReady(versionId);
await cleanup.runPending(1);
```

On any failure before `activateReady`, mark only the new version failed, create a `failed_version` cleanup record, run its cleanup once, and return a redacted stable failure. Never delete or alter the prior active pointer. On failure after activation, leave the new active pointer intact and leave its already-durable cleanup record for recovery.

`RecoveryService.recover` handles at most 100 nonterminal versions and then at most 100 pending cleanup records. It resumes `copied`, `chunking`, `embedding`, and `indexed` only when the staging or final managed file exists and the stored stage permits deterministic continuation; it re-chunks/embeds/indexes only absent work for the exact stored fingerprint. If input is absent, it marks the version failed with `ARCHIVIST_RECOVERY_INPUT_MISSING` and creates cleanup. It never resumes a `ready` version, reads an original path, broad-deletes rows, or contacts a provider in tests. `CleanupService.run` deletes the version’s Lance rows then its managed source, records completion only after both calls return, and treats already absent rows/files as successful cleanup.

- [ ] **Step 4: Run replacement/recovery tests and the offline suite**

Run: `npm test -- test/documents/durable-import.test.ts test/documents/recovery.test.ts && npm test`

Expected: a failed pre-activation replacement leaves old search data intact; a successful replacement immediately removes old rows/source; a simulated post-activation crash is recovered idempotently; no test contacts a network.

- [ ] **Step 5: Commit durable replacement and recovery**

```bash
git add src/documents/import-service.ts src/documents/recovery-service.ts test/documents/durable-import.test.ts test/documents/recovery.test.ts test/helpers.ts
git commit -m "feat: add recoverable verified document replacement"
```

### Task 6: Fence retrieval and report redacted corpus health

**Files:**

- Modify: `src/retrieval/search-service.ts`
- Create: `src/documents/corpus-admin-service.ts`
- Create: `test/retrieval/integrity-fence.test.ts`
- Create: `test/documents/corpus-admin.test.ts`

**Interfaces:**

- Consumes: `ProfileStore` (Task 1), registry/index fingerprint APIs (Tasks 2–3), `RecoveryService` (Task 5), and Layer 1 evidence/query interfaces.
- Produces: `CorpusAdminService.status(): Promise<CorpusStatus>` and a `SearchService.search` integrity gate that returns typed `retrieval_error` results without issuing evidence when integrity is uncertain.

- [ ] **Step 1: Write failing fail-closed status and search tests**

```ts
import { expect, it } from "vitest";
import { makeOfflineContainer } from "../helpers.js";

it("blocks search when profile, SQLite, and LanceDB fingerprints disagree", async () => {
  const app = await makeOfflineContainer();
  await app.registry.setFingerprintForTest("registry-other");
  const result = await app.search.search("any question");
  expect(result).toMatchObject({ status: "retrieval_error", error: { code: "ARCHIVIST_FINGERPRINT_MISMATCH" } });
  expect(app.evidence.runCount()).toBe(0);
});

it("reports blocked health without exposing paths or fingerprint values", async () => {
  const app = await makeOfflineContainer();
  await app.registry.setFingerprintForTest("registry-other");
  const status = await app.corpus.status();
  expect(status.health).toBe("blocked");
  expect(JSON.stringify(status)).not.toContain(app.layout.home);
  expect(JSON.stringify(status)).not.toContain("registry-other");
});
```

- [ ] **Step 2: Run focused tests to verify they fail**

Run: `npm test -- test/retrieval/integrity-fence.test.ts test/documents/corpus-admin.test.ts`

Expected: FAIL because Layer 1 search checks only its local vector fingerprint and corpus status does not aggregate Layer 2 health.

- [ ] **Step 3: Implement the full integrity gate and status service**

`CorpusAdminService.status` reads `profile.read().fingerprint.value`, registry profile fingerprint, and `index.readFingerprint()`; calls `compareFingerprints`; reads registry incomplete/pending-cleanup/rebuild counts; and returns only `{ health, fingerprint: { profile, registry, lance }, activeDocumentCount, incompleteVersionCount, pendingCleanupCount, rebuildState, stableErrors }` where each fingerprint field is either `"match"` or `"mismatch"`, never its stored hash. Health is `blocked` on any mismatch, failed rebuild, active-version verification failure, or unresolved required cleanup; `recovering` when nonterminal work exists without those blockers; otherwise `ready`.

At the start of `SearchService.search`, call `corpus.status()`. If health is not `ready`, return `{ status: "retrieval_error", error }`, append a redacted trace error, and do not create a query run or embed the question. Before issuing each hit as evidence, require its version to be registry-active-ready and call `index.verify` for that version’s expected chunk IDs from SQLite. Any verification error stops the entire search as `ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN`, issues no partial evidence, and records the stable code. Do not convert an integrity failure into `no_evidence`.

- [ ] **Step 4: Run fail-closed tests and the full suite**

Run: `npm test -- test/retrieval/integrity-fence.test.ts test/documents/corpus-admin.test.ts && npm test`

Expected: all cross-store disagreement paths return `retrieval_error`, issue zero evidence IDs, render no private values, and leave completed healthy-search behavior unchanged.

- [ ] **Step 5: Commit health reporting and retrieval fencing**

```bash
git add src/retrieval/search-service.ts src/documents/corpus-admin-service.ts test/retrieval/integrity-fence.test.ts test/documents/corpus-admin.test.ts
git commit -m "feat: fail closed on corpus integrity uncertainty"
```

### Task 7: Add confirmed removal and confirmed corpus rebuild

**Files:**

- Modify: `src/documents/corpus-admin-service.ts`
- Modify: `src/documents/recovery-service.ts`
- Modify: `src/config/profile.ts`
- Modify: `src/storage/registry.ts`
- Modify: `src/storage/lance-index.ts`
- Modify: `test/documents/corpus-admin.test.ts`

**Interfaces:**

- Consumes: `CorpusAdminService`, `CleanupService`, profile/index fingerprint writers, and atomic registry removal/rebuild operations from prior tasks.
- Produces: `remove({ documentIds, confirmed })`, `rebuild({ confirmed })`, `RemovalReport`, and `RebuildReport` with confirmation-required, completed, and failed outcomes.

- [ ] **Step 1: Write failing confirmation/removal/rebuild tests**

```ts
import { expect, it } from "vitest";
import { makeOfflineContainer } from "../helpers.js";

it("requires explicit confirmation before removing a document", async () => {
  const app = await makeOfflineContainer();
  const document = await app.seedActiveDocument("guide.md", "# Guide\ntext");
  await expect(app.corpus.remove({ documentIds: [document.documentId], confirmed: false }))
    .resolves.toMatchObject({ outcome: "confirmation_required" });
  expect(await app.registry.getActive(document.documentId)).toBeDefined();
});

it("rebuilds managed active sources under the new Layer 2 fingerprint only after confirmation", async () => {
  const app = await makeOfflineContainer({ initialFingerprintVersion: "heading-v1" });
  await app.seedActiveDocument("guide.md", "# Guide\ntext");
  await expect(app.corpus.rebuild({ confirmed: false }))
    .resolves.toMatchObject({ outcome: "confirmation_required" });
  await expect(app.corpus.rebuild({ confirmed: true }))
    .resolves.toMatchObject({ outcome: "rebuilt", rebuiltDocuments: 1 });
  expect((await app.corpus.status()).health).toBe("ready");
});
```

- [ ] **Step 2: Run focused tests to verify they fail**

Run: `npm test -- test/documents/corpus-admin.test.ts`

Expected: FAIL because Layer 1 has neither confirmed removal nor an explicit recovery path for a deliberate fingerprint upgrade.

- [ ] **Step 3: Implement explicit, fail-closed administration**

`remove` rejects an empty ID list, duplicate IDs, unknown IDs, and `confirmed: false` without mutation. With `confirmed: true`, call `registry.removeDocument` per ID, then run each recorded cleanup immediately. The registry pointer is cleared before deletion; therefore an interrupted removal blocks that document from search and recovery finishes its idempotent cleanup. Return only friendly display names, count, outcome, and redacted stable errors.

`rebuild` rejects `confirmed: false` without mutation and returns `{ outcome: "confirmation_required", activeDocuments }`. With confirmation, acquire a SQLite rebuild operation using `beginRebuild(createLayer2Fingerprint())`; while it is `rebuilding`, status is blocked and all corpus search returns `ARCHIVIST_REBUILD_IN_PROGRESS`. Read only active managed sources, never original paths. Delete old Lance chunk rows for every active version, set Lance metadata to the target fingerprint, re-chunk each source with `markdown-atomic-v2`, re-embed in bounded batches, index, and verify every active version. If all versions verify, update SQLite profile fingerprint and then atomically write `profile.json`; finish the operation as completed. If any stage fails, mark the operation failed, leave health blocked, and retain the recorded stable error. Do not restore old vectors, silently change the profile, or report ready after a partial rebuild. The user may run the same confirmed rebuild again after correcting the cause.

Before index deletion, persist the rebuild operation; after every document version, persist stage progress in its version record. `RecoveryService` sees an interrupted rebuild as blocked, reports it in status, and does not resume it automatically because it is an explicit destructive operation requiring a fresh `confirmed: true` request.

- [ ] **Step 4: Run corpus administration tests and the full offline suite**

Run: `npm test -- test/documents/corpus-admin.test.ts test/documents/recovery.test.ts && npm test`

Expected: unconfirmed operations perform no mutation; confirmed removal deletes its managed source/vector rows idempotently; confirmed rebuild moves the corpus from `heading-v1` to `markdown-atomic-v2`; interrupted rebuild remains blocked and is never automatically continued.

- [ ] **Step 5: Commit explicit corpus administration**

```bash
git add src/documents/corpus-admin-service.ts src/documents/recovery-service.ts src/config/profile.ts src/storage/registry.ts src/storage/lance-index.ts test/documents/corpus-admin.test.ts test/documents/recovery.test.ts
git commit -m "feat: add confirmed corpus rebuild and removal"
```

### Task 8: Expose Layer 2 operations, startup recovery, and runnable documentation

**Files:**

- Modify: `src/pi/tools.ts`
- Modify: `src/app/container.ts`
- Modify: `src/bin/archivist.ts`
- Create: `test/pi/layer-2-tools.test.ts`
- Create: `test/e2e/durable-ingestion.test.ts`
- Modify: `README.md`
- Create: `docs/layer-2.md`

**Interfaces:**

- Consumes: `CorpusAdminService`, `RecoveryService`, Layer 1 tool construction, and Layer 1 `corpus_status` tool input.
- Produces: `remove_documents`, `rebuild_corpus`, enhanced `corpus_status`, bounded startup recovery, `archivist --status`, and documented Layer 2 offline demo.

- [ ] **Step 1: Write failing tool and offline end-to-end tests**

```ts
import { expect, it } from "vitest";
import { createArchivistTools } from "../../src/pi/tools.js";
import { makeOfflineContainer } from "../helpers.js";

it("adds only confirmed Layer 2 corpus mutation tools", async () => {
  const app = await makeOfflineContainer();
  const tools = createArchivistTools(app).map((tool) => tool.name).sort();
  expect(tools).toEqual([
    "corpus_status", "ingest_documents", "inspect_document", "list_documents",
    "read_evidence", "rebuild_corpus", "remove_documents", "search_corpus", "submit_grounded_answer",
  ]);
});
```

```ts
import { expect, it } from "vitest";
import { makeOfflineContainer, writeFixture } from "../helpers.js";

it("demonstrates durable replacement, restart cleanup, status, and confirmed removal offline", async () => {
  const app = await makeOfflineContainer({ crashAt: "after_activation" });
  const first = await writeFixture(app.layout.home, "one/guide.md", "# Guide\nold evidence");
  const second = await writeFixture(app.layout.home, "two/guide.md", "# Guide\nnew evidence");
  await app.imports.import({ paths: [first], confirmReplacement: false });
  await expect(app.imports.import({ paths: [second], confirmReplacement: true })).rejects.toThrow("injected crash");
  const restarted = await app.restart();
  expect((await restarted.corpus.status()).health).toBe("ready");
  const active = (await restarted.registry.listActive())[0]!;
  await expect(restarted.corpus.remove({ documentIds: [active.documentId], confirmed: false }))
    .resolves.toMatchObject({ outcome: "confirmation_required" });
  await expect(restarted.corpus.remove({ documentIds: [active.documentId], confirmed: true }))
    .resolves.toMatchObject({ outcome: "removed", removedDocuments: 1 });
});
```

- [ ] **Step 2: Run focused tests to verify they fail**

Run: `npm test -- test/pi/layer-2-tools.test.ts test/e2e/durable-ingestion.test.ts`

Expected: FAIL because Layer 2 tools, startup recovery wiring, and the durable end-to-end path do not yet exist.

- [ ] **Step 3: Wire tools, bootstrap, and documentation**

Add only these TypeBox parameter schemas and handlers to the existing Layer 1 custom tools:

```ts
const RemoveDocumentsSchema = Type.Object({
  documentIds: Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 50 }),
  confirmed: Type.Boolean(),
});
const RebuildCorpusSchema = Type.Object({ confirmed: Type.Boolean() });
```

`remove_documents` calls `corpus.remove`; `rebuild_corpus` calls `corpus.rebuild`; both return a text content item plus redacted `details`, and neither takes paths. Change existing `corpus_status` to call `corpus.status` and render health, counts, rebuild state, `match`/`mismatch` markers, and stable codes only. Keep all existing Layer 1 tool names and their exact parameter shapes.

In `createArchivistContainer`, construct `ProfileStore`, `RecoveryService`, cleanup service, and corpus admin service. In `main`, run `await container.recovery.recover()` after opening SQLite/Lance/profile and before constructing the interactive Pi runtime. `archivist --status` performs the same bounded startup recovery and prints the redacted `CorpusStatus`; it does not contact OpenAI or a Pi provider. A recovery error leaves the process exit code `1` and prints only its stable code and user-facing message.

Write `docs/layer-2.md` with this exact offline demonstration sequence and expected outcomes:

```bash
npm test -- test/e2e/durable-ingestion.test.ts
npm run check
ARCHIVIST_HOME="$(mktemp -d)" node dist/bin/archivist.js --status
```

State that the first command runs fake embeddings only; the second performs typecheck, all offline tests, and build; the third prints an empty `ready` corpus with zero active documents. Document that replacements and removals require `confirmed: true` through the agent tool, that a fingerprint mismatch blocks search/indexing, that a rebuild is explicit and can be destructive, that startup processes at most 100 incomplete versions and 100 cleanup records, and that query intelligence/reranking/roles/grounding/cards/history are not Layer 2 capabilities. Update `README.md` to link `docs/layer-2.md` and show `archivist --status` after the existing installation commands.

- [ ] **Step 4: Run complete verification and package checks**

Run: `npm run typecheck && npm test && npm run e2e && npm test -- test/e2e/durable-ingestion.test.ts && npm run build && node dist/bin/archivist.js --status && npm pack --dry-run`

Expected: strict typecheck succeeds; every unit, integration, crash-boundary, and offline end-to-end test passes without network access; `--status` reports only redacted empty-corpus health; and the package listing includes `dist/bin/archivist.js`, bundled policy, `README.md`, `docs/layer-1.md`, and `docs/layer-2.md`.

- [ ] **Step 5: Commit the complete Layer 2 delivery**

```bash
git add src/pi/tools.ts src/app/container.ts src/bin/archivist.ts test/pi/layer-2-tools.test.ts test/e2e/durable-ingestion.test.ts README.md docs/layer-2.md
git commit -m "feat: ship durable corpus ingestion layer"
```

## Plan Self-Review

- **Spec coverage:** Task 1 establishes the Layer 2 fingerprint in profile/SQLite/LanceDB contracts. Task 2 provides the complete persisted document-stage state machine, versioned atomic active pointer, durable cleanup intent, and operation records. Task 3 verifies chunk counts, deterministic IDs, fingerprints, vector dimensions, finite values, and normalization. Task 4 delivers fenced-code/table-aware `markdown-atomic-v2` chunking and idempotent source deletion. Task 5 implements confirmed replacement, immediate post-activation source/vector cleanup, bounded recovery, and crash-boundary tests. Task 6 adds corpus status and fail-closed search. Task 7 provides confirmed rebuild/removal with no automatic destructive recovery. Task 8 exposes tools, runs recovery at startup, and supplies the runnable offline demo/docs.
- **Layer boundary check:** The plan retains Layer 1 contracts, imports, evidence scopes, final-answer validation, query budgets, trace privacy, and isolated Pi runtime. It does not add Layer 3 query intelligence, Layer 4 reranking, Layer 5/6 specialist or grounding work, Layer 7 cards, or Layer 8 durable query history.
- **Placeholder scan:** Every task identifies files, interfaces, test code, implementation behavior, commands, expected results, and a commit. No implementation choice is deferred inside a task.
- **Type consistency:** `LifecycleStage`, `CleanupRecord`, `CorpusStatus`, `CorpusRegistry`, `VectorIndex`, and `CorpusAdminService` are defined once in the Layer 2 interface block and used with those names throughout the tasks.

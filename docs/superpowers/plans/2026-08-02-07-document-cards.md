# Layer 7 Document Cards Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add optional, bounded, source-linked document cards that improve retrieval without ever making raw chunks unavailable or allowing a card to become a cited source.

**Architecture:** A raw-ready document version remains the authority. A best-effort, isolated card-generation role produces a bounded summary and searchable claims whose exact quotes link only to chunks in that version; a separate isolated repair role gets one bounded chance to correct invalid output. Card parts and their vectors live in a distinct LanceDB table, while SQLite owns card lifecycle and fingerprint metadata. Retrieval always converts a card hit back into active raw chunks before evidence is issued, then merges those chunk candidates with raw candidates by full source identity.

**Tech Stack:** Node.js 22.19.0+, npm, TypeScript 5.9.3 strict ESM, TypeBox 1.3.10, Vitest 4.1.10, existing Pi SDK 0.83.0, SQLite registry, LanceDB 0.33.0, OpenAI embeddings, Layer 3 role runner, and Layer 4 ranking pipeline.

## Global Constraints

- Require Node.js `>=22.19.0`; use npm, strict TypeScript ESM (`NodeNext`, `strict`, `noUncheckedIndexedAccess`, and `exactOptionalPropertyTypes`), TypeBox, and Vitest.
- Assume Layers 1–6 are complete. Preserve all existing isolation, active-ready filtering, lifecycle recovery, fingerprint fences, query distillation/expansion, ranking/MMR, citation validation, specialist synthesis, independent grounding review, and answer-regeneration behavior.
- This plan implements only Layer 7 document cards. Do not add durable query history, suggested prompts, trace explanation, PDF extraction, multiple corpus profiles, or general-knowledge answers.
- Ordinary `vitest --run` tests never contact OpenAI, Pi providers, LanceDB cloud services, or any network service. Use deterministic fake embeddings, fake role sessions, and test-local LanceDB directories.
- Raw chunks remain authoritative. A card is a retrieval aid, never evidence. `read_evidence`, final citations, answer synthesis, grounding review, rendering, and traces must use only underlying active raw chunks and their managed-source coordinates.
- A document-card generation or repair failure is optional work. It must not change a raw version’s `ready` state, active pointer, raw vectors, managed source, import/replacement outcome, or raw retrieval result.
- Run card generation only after raw chunk indexing has verified and SQLite has activated the raw version. A replacement keeps its old raw version searchable until raw activation; card work happens only after that activation.
- Use separate isolated roles named `document_card_generation` and `document_card_repair`. Each has a fresh in-memory Pi session, exactly one `submit_role_result` tool, no filesystem, shell, corpus, Pi, user-interaction, role-to-role, or persistent-session capability, and no model/provider/thinking-level fallback.
- Bound card work exactly: at most 16 selected raw chunks and 24,000 input characters; summary text at most 1,200 characters; 1–12 searchable claims of at most 280 characters each; 1–3 source references per summary or claim; two generation attempts through the existing role-runner retry limit; one repair-role invocation; 12 card parts searched; and at most three resolved raw chunks per card-part hit.
- A card source reference contains only a chunk ID, an exact non-empty quote, and optional one-based occurrence. It must refer to a selected raw chunk from the same document version. Omitted occurrence requires exactly one match; supplied occurrence must name a real match.
- Persist card rows in a separate LanceDB `document_cards` table and card metadata in a separate LanceDB `document_card_metadata` table. Do not add card vectors to `chunks` or use a card row as a chunk row.
- SQLite owns card state by raw version. Every indexed card row stores the owning document ID, raw version ID, raw index fingerprint, card fingerprint, card schema version, card-search-text version, and card ID. Card search accepts a row only when all of those values agree with the active ready raw version and current metadata.
- Define `document-card-v1` as the card schema version and `card-search-v1` as the card-search text version. The card fingerprint is SHA-256 of stable-key JSON containing the raw index fingerprint value, `document-card-v1`, `card-search-v1`, embedding provider/model/dimensions/normalization/metric, and application schema version `7`.
- Retrieval modes are `raw`, `summary`, and `hybrid`. `raw` searches chunks only. `summary` searches card parts, resolves valid active raw chunks, and falls back to raw chunk search if the card branch fails or yields no authorized chunks. `hybrid` runs raw and card branches concurrently, preserves valid raw candidates when the card branch fails, and merges valid candidates from both branches.
- Merge candidates only by full raw source identity: document ID, version ID, chunk ID, and half-open character start/end. Preserve all attributions. Equal candidate scores prefer a raw attribution over a summary attribution; public provenance is `raw`, `summary`, or `mixed`.
- A malformed/stale card hit, a source reference to an inactive version, an absent source chunk, or an invalid source quote is discarded and traced. It is never issued as evidence. If this leaves the summary branch without authorized chunks, apply the raw fallback rule.
- Replacement, removal, failed-version cleanup, and explicit rebuild cleanup must delete card rows and SQLite card metadata by version id idempotently. A confirmed raw rebuild clears cards before raw reindexing, completes raw rebuild independently, then tries card generation for each rebuilt active version without turning an optional card failure into a failed raw rebuild.
- Trace events must contain opaque IDs, mode, counts, versions of policies, stable codes, role usage, attempts, latency, and branch outcomes only. They must not contain card text, claim text, source quotes, raw evidence, original paths, hashes, credentials, prompt payloads, or managed paths.
- Documentation must state that cards are optional, bounded retrieval metadata; a card hit is authorized only through active chunks; and all answer citations continue to name raw managed-source line ranges.

---

## File Map

| Path | Responsibility |
| --- | --- |
| `src/domain/contracts.ts` | Canonical TypeBox schemas, branded identifiers, limits, card state, fingerprints, retrieval modes, and interfaces used by every Layer 7 module. |
| `src/config/config.ts` | Validated immutable Layer 7 card and retrieval-mode configuration, including two explicit role routes. |
| `src/config/fingerprint.ts` | Stable-key card-fingerprint construction and redacted card-fingerprint comparison. |
| `src/storage/registry.ts` | SQLite migration and authoritative per-version card lifecycle metadata. |
| `src/storage/lance-index.ts` | Internal chunk lookup by version/chunk ID for card-source validation and summary-hit authorization. |
| `src/storage/document-card-index.ts` | Separate LanceDB card table/metadata table creation, card-part indexing, verification, search, and idempotent deletion. |
| `src/roles/contracts.ts` | TypeBox role input/output contracts plus semantic card-output validation. |
| `src/roles/role-runner.ts` | Role definitions and route validation for the two new isolated roles. |
| `resources/roles/document-card-generation-v1.md` | Versioned generation-role instruction. |
| `resources/roles/document-card-repair-v1.md` | Versioned repair-role instruction. |
| `src/documents/document-card-service.ts` | Bounded source selection, generation/repair orchestration, validation, indexing, and best-effort outcome reporting after raw activation. |
| `src/documents/import-service.ts` | Calls document-card work only after a successful raw activation and reports its optional result without changing import success. |
| `src/documents/recovery-service.ts` | Adds idempotent card cleanup to version cleanup; never retries optional generation at startup. |
| `src/documents/corpus-admin-service.ts` | Clears card state during confirmed removal/rebuild and starts post-rebuild best-effort card generation only after raw rebuild succeeds. |
| `src/retrieval/card-retrieval.ts` | Searches card parts and converts each valid hit into underlying active raw-chunk candidates. |
| `src/retrieval/search-service.ts` | Enforces `raw`/`summary`/`hybrid` branch policy, fallback, full-identity merge, and ranking handoff. |
| `src/evidence/run-store.ts` | Stores safe candidate provenance while issuing and reading raw chunk evidence only. |
| `src/trace/trace.ts` | TypeBox-validated, privacy-safe card generation, repair, indexing, retrieval, authorization, fallback, and cleanup events. |
| `src/app/container.ts` | Composes production card services/routes and deterministic offline fakes without weakening Layer 1–6 startup integrity checks. |
| `src/pi/tools.ts` | Adds a TypeBox-validated retrieval-mode selector to `search_corpus` and renders safe branch/provenance information. |
| `test/helpers.ts` | Test-local card fixtures, fake card roles, fake embeddings, and temporary card indexes. |
| `test/domain/document-card-contracts.test.ts`, `test/config/document-card-config.test.ts` | Limits, schemas, role routes, and card fingerprint unit tests. |
| `test/storage/document-card-index.test.ts`, `test/storage/registry-card-state.test.ts` | Separate-table, metadata, verification, lifecycle, and idempotent-deletion tests. |
| `test/roles/document-card-contracts.test.ts`, `test/roles/document-card-runner.test.ts` | Bounded structured output and two-role isolation tests. |
| `test/documents/document-card-service.test.ts`, `test/documents/document-card-cleanup.test.ts` | Post-ready generation, repair, failure isolation, replacement/removal/rebuild cleanup tests. |
| `test/retrieval/card-retrieval.test.ts`, `test/retrieval/search-service.test.ts`, `test/evidence/card-provenance.test.ts` | Source-chunk authorization, all retrieval modes, merge/fallback, stale-card rejection, and no-card-citation tests. |
| `test/trace/document-cards.test.ts`, `test/e2e/document-cards.test.ts` | Privacy-safe traces and complete offline Layer 7 demonstration. |
| `README.md`, `docs/layer-7.md`, `package.json` | Operator documentation and a no-network `e2e:layer7` command. |

## Stable Layer 7 Interfaces

Task 1 adds these declarations to `src/domain/contracts.ts`. Existing Layer 1–6 exports retain their names and behavior. Card rows are version-scoped: a card ID is never reused for another raw version.

```ts
export type CardId = Brand<string, "CardId">;
export type CardPartId = Brand<string, "CardPartId">;
export type CardState = "pending" | "ready" | "failed" | "deleted";
export type RetrievalMode = "raw" | "summary" | "hybrid";
export type EffectiveRetrievalMode = RetrievalMode | "raw_fallback";
export type RetrievalSource = "raw" | "summary";
export type CardPartKind = "summary" | "claim";

export const DOCUMENT_CARD_LIMITS = {
  inputChunks: 16,
  inputCharacters: 24_000,
  summaryCharacters: 1_200,
  claims: 12,
  claimCharacters: 280,
  sourcesPerStatement: 3,
  generationAttempts: 2,
  repairAttempts: 1,
  searchParts: 12,
  resolvedChunksPerPart: 3,
} as const;

export interface CardSourceReference {
  readonly chunkId: ChunkId;
  readonly quote: string;
  readonly occurrence?: number;
}

export interface CardStatement {
  readonly text: string;
  readonly sources: readonly CardSourceReference[];
}

export interface StructuredDocumentCard {
  readonly cardId: CardId;
  readonly documentId: DocumentId;
  readonly versionId: VersionId;
  readonly summary: CardStatement;
  readonly claims: readonly CardStatement[];
  readonly cardSchemaVersion: "document-card-v1";
  readonly cardSearchTextVersion: "card-search-v1";
}

export interface CardFingerprint {
  readonly value: string;
  readonly rawIndexFingerprint: string;
  readonly cardSchemaVersion: "document-card-v1";
  readonly cardSearchTextVersion: "card-search-v1";
  readonly provider: "openai";
  readonly model: "text-embedding-3-small";
  readonly dimensions: 1536;
  readonly normalization: "l2-v1";
  readonly metric: "cosine";
  readonly applicationSchemaVersion: 7;
}

export interface CardVersionRecord {
  readonly documentId: DocumentId;
  readonly versionId: VersionId;
  readonly cardId: CardId;
  readonly state: CardState;
  readonly rawIndexFingerprint: string;
  readonly cardFingerprint: string;
  readonly stableErrorCode?: string;
}

export interface DocumentCardPart {
  readonly cardId: CardId;
  readonly partId: CardPartId;
  readonly kind: CardPartKind;
  readonly documentId: DocumentId;
  readonly versionId: VersionId;
  readonly text: string;
  readonly sources: readonly CardSourceReference[];
  readonly rawIndexFingerprint: string;
  readonly cardFingerprint: string;
  readonly vector: Float32Array;
}

export interface DocumentCardPartHit extends Omit<DocumentCardPart, "vector"> {
  readonly cosineDistance: number;
}

export interface CardGenerationInput {
  readonly documentId: DocumentId;
  readonly versionId: VersionId;
  readonly displayName: string;
  readonly chunks: readonly Pick<IndexedChunk, "chunkId" | "text" | "headingPath" | "lineStart" | "lineEnd">[];
}

export interface CardRepairInput extends CardGenerationInput {
  readonly invalidCard: Omit<StructuredDocumentCard, "cardId" | "documentId" | "versionId">;
  readonly errors: readonly { readonly code: string; readonly path: string }[];
}

export interface CardGenerationReport {
  readonly versionId: VersionId;
  readonly outcome: "ready" | "failed" | "skipped";
  readonly stableError?: StableError;
}

export interface DocumentCardIndex {
  assertFingerprint(fingerprint: CardFingerprint): Promise<void>;
  indexCard(card: StructuredDocumentCard, parts: readonly DocumentCardPart[], fingerprint: CardFingerprint): Promise<void>;
  verifyCard(versionId: VersionId, cardId: CardId, expectedPartIds: readonly CardPartId[], fingerprint: CardFingerprint): Promise<void>;
  searchParts(vector: Float32Array, limit: number): Promise<readonly DocumentCardPartHit[]>;
  deleteCards(versionId: VersionId): Promise<void>;
}

export interface CorpusRegistry {
  beginCard(versionId: VersionId, cardId: CardId, fingerprint: CardFingerprint): Promise<void>;
  markCardReady(versionId: VersionId, cardId: CardId, fingerprint: CardFingerprint): Promise<void>;
  markCardFailed(versionId: VersionId, error: StableError): Promise<void>;
  getReadyCard(versionId: VersionId): Promise<CardVersionRecord | undefined>;
  deleteCard(versionId: VersionId): Promise<void>;
}
```

`RoleName` gains exactly `"document_card_generation" | "document_card_repair"`. The existing `RoleRunner` contract remains unchanged. `SearchRequest` gains an optional `mode: RetrievalMode`; omitted mode is `"hybrid"`. `SearchResponse` gains `requestedMode: RetrievalMode`, `effectiveMode: EffectiveRetrievalMode`, and each safe result’s `provenance: "raw" | "summary" | "mixed"`; it never gains a card ID, card text, card quote, or card line reference.

### Task 1: Define bounded card contracts, explicit configuration, and fingerprints

**Files:**

- Modify: `src/domain/contracts.ts`
- Modify: `src/config/config.ts`
- Modify: `src/config/fingerprint.ts`
- Create: `test/domain/document-card-contracts.test.ts`
- Create: `test/config/document-card-config.test.ts`

**Interfaces:**

- Consumes: Layer 1–6 brands, `IndexFingerprint`, strict TOML loading, existing `RoleRunner`, and existing role-route validation.
- Produces: all declarations in **Stable Layer 7 Interfaces**, `DocumentCardSchema`, `CardGenerationInputSchema`, `CardRepairInputSchema`, `createCardFingerprint`, `compareCardFingerprints`, and explicit generation/repair role routes.

- [ ] **Step 1: Write failing contract, limit, and fingerprint tests**

```ts
import { expect, it } from "vitest";
import { Value } from "typebox/value";
import {
  DOCUMENT_CARD_LIMITS,
  DocumentCardSchema,
  validateCardShape,
} from "../../src/domain/contracts.js";

it("requires bounded source-linked summaries and claims", () => {
  expect(DOCUMENT_CARD_LIMITS).toMatchObject({
    inputChunks: 16, inputCharacters: 24_000, summaryCharacters: 1_200,
    claims: 12, claimCharacters: 280, sourcesPerStatement: 3,
  });
  const card = {
    cardId: "card_a", documentId: "doc_a", versionId: "ver_a",
    cardSchemaVersion: "document-card-v1", cardSearchTextVersion: "card-search-v1",
    summary: { text: "A bounded summary.", sources: [{ chunkId: "chunk_a", quote: "bounded" }] },
    claims: [{ text: "A searchable claim.", sources: [{ chunkId: "chunk_a", quote: "searchable" }] }],
  };
  expect(Value.Check(DocumentCardSchema, card)).toBe(true);
  expect(validateCardShape({ ...card, claims: [] }).ok).toBe(false);
});
```

```ts
import { expect, it } from "vitest";
import { createCardFingerprint, compareCardFingerprints } from "../../src/config/fingerprint.js";

it("binds card vectors to the raw fingerprint and card search-text version", () => {
  const first = createCardFingerprint("raw-fingerprint-a");
  const changedRaw = createCardFingerprint("raw-fingerprint-b");
  expect(first.value).not.toBe(changedRaw.value);
  expect(compareCardFingerprints({ metadata: first.value, row: changedRaw.value }))
    .toMatchObject({ ok: false, error: { code: "ARCHIVIST_CARD_FINGERPRINT_MISMATCH" } });
});
```

- [ ] **Step 2: Run focused tests to verify they fail**

Run: `npm test -- test/domain/document-card-contracts.test.ts test/config/document-card-config.test.ts`

Expected: FAIL because card schemas, card limits, card fingerprints, and role routes do not exist.

- [ ] **Step 3: Add canonical schemas, immutable defaults, and fingerprint logic**

Use `Type.Object`, `Type.Array`, `Type.Union`, `Type.Literal`, `Type.Optional`, `Static`, and `Value.Check`. Add TypeBox schemas that exactly enforce the stable interfaces. `DocumentCardSchema` must require one summary, 1–12 claims, non-empty statement text at or below its corresponding character bound, and 1–3 sources per statement. A source quote has `minLength: 1`; occurrence is an optional integer `minimum: 1`. `validateCardShape` must reject a card whose `cardId`, document/version IDs, or schema versions are blank, whose summary/claims exceed their bounds, or whose summary/claim text duplicates after NFKC/whitespace canonicalization.

Add the exact defaults below. `parseArchivistConfig` accepts no other values for this layer. It must require both role routes and reject a missing provider/model/thinking level with `ARCHIVIST_CONFIG_INVALID`; it must never derive either route from the main agent or another specialist.

```ts
export const DOCUMENT_CARD_CONFIG = {
  enabled: true,
  defaultRetrievalMode: "hybrid",
  inputChunks: 16,
  inputCharacters: 24_000,
  summaryCharacters: 1_200,
  claims: 12,
  claimCharacters: 280,
  sourcesPerStatement: 3,
  generationAttempts: 2,
  repairAttempts: 1,
  searchParts: 12,
  resolvedChunksPerPart: 3,
} as const;
```

Write this exact default TOML fragment when a new home is initialized:

```toml
[documentCards]
enabled = true
defaultRetrievalMode = "hybrid"

[roles.documentCardGeneration]
provider = "openai"
model = "gpt-5.6-terra"
thinkingLevel = "medium"

[roles.documentCardRepair]
provider = "openai"
model = "gpt-5.6-terra"
thinkingLevel = "medium"
```

Implement `createCardFingerprint(rawIndexFingerprint)` by stable-key serializing these exact fields before SHA-256 hashing: raw index fingerprint, provider `openai`, model `text-embedding-3-small`, dimensions `1536`, normalization `l2-v1`, metric `cosine`, card schema `document-card-v1`, card-search text `card-search-v1`, and application schema version `7`. `compareCardFingerprints` returns `{ ok: true }` only when every supplied value is identical. Its failure exposes only store labels in `ARCHIVIST_CARD_FINGERPRINT_MISMATCH`, never a fingerprint value.

- [ ] **Step 4: Run contract/config tests and strict typecheck**

Run: `npm test -- test/domain/document-card-contracts.test.ts test/config/document-card-config.test.ts && npm run typecheck`

Expected: bounded valid cards pass, empty claims and changed fingerprints fail, missing card role routes are rejected, and strict TypeScript reports no errors.

- [ ] **Step 5: Commit the Layer 7 contract boundary**

```bash
git add src/domain/contracts.ts src/config/config.ts src/config/fingerprint.ts test/domain/document-card-contracts.test.ts test/config/document-card-config.test.ts
git commit -m "feat: define bounded document card contracts"
```

### Task 2: Persist card lifecycle and index cards in a separate LanceDB table

**Files:**

- Modify: `src/storage/registry.ts`
- Modify: `src/storage/lance-index.ts`
- Create: `src/storage/document-card-index.ts`
- Create: `test/storage/registry-card-state.test.ts`
- Create: `test/storage/document-card-index.test.ts`
- Modify: `test/helpers.ts`

**Interfaces:**

- Consumes: `CardFingerprint`, `CardVersionRecord`, `DocumentCardPart`, `DocumentCardIndex`, active raw `IndexedChunk`s, and Layer 2 cleanup records.
- Produces: SQLite migration `7`, per-version card state methods, `LanceDocumentCardIndex.open(uri, fingerprint)`, and `LanceChunkIndex.readVersionChunks(versionId, chunkIds)` for internal authorization only.

- [ ] **Step 1: Write failing lifecycle, table-separation, and verification tests**

```ts
import { expect, it } from "vitest";
import { makeRegistry, cardFingerprint } from "../helpers.js";

it("records a ready card only for an active ready raw version", async () => {
  const registry = await makeRegistry();
  const version = await registry.createReadyDocument("guide.md", "# Guide\nsource text");
  await registry.beginCard(version.versionId, "card_a", cardFingerprint(version.indexFingerprint));
  await registry.markCardReady(version.versionId, "card_a", cardFingerprint(version.indexFingerprint));
  await expect(registry.getReadyCard(version.versionId)).resolves.toMatchObject({
    cardId: "card_a", state: "ready", versionId: version.versionId,
  });
});
```

```ts
import { expect, it } from "vitest";
import { LanceDocumentCardIndex } from "../../src/storage/document-card-index.js";
import { cardFingerprint, makeCard, temporaryLayout } from "../helpers.js";

it("uses document_cards rather than chunks and rejects a wrong card fingerprint", async () => {
  const layout = await temporaryLayout();
  const fingerprint = cardFingerprint(layout.fingerprint.value);
  const index = await LanceDocumentCardIndex.open(layout.lanceDir, fingerprint);
  const { card, parts } = makeCard();
  await index.indexCard(card, parts, fingerprint);
  await expect(index.assertFingerprint({ ...fingerprint, value: "different" }))
    .rejects.toMatchObject({ code: "ARCHIVIST_CARD_FINGERPRINT_MISMATCH" });
  expect(await index.tableNamesForTest()).toEqual(expect.arrayContaining([
    "chunks", "document_cards", "document_card_metadata",
  ]));
});
```

- [ ] **Step 2: Run focused tests to verify they fail**

Run: `npm test -- test/storage/registry-card-state.test.ts test/storage/document-card-index.test.ts`

Expected: FAIL because the SQLite card lifecycle, `document_cards` table, and card metadata table do not exist.

- [ ] **Step 3: Implement version-owned state and separate index operations**

Add SQLite migration `7` with this schema. It does not alter raw document/version state transitions or active-pointer behavior.

```sql
CREATE TABLE document_card_versions (
  version_id TEXT PRIMARY KEY REFERENCES document_versions(version_id),
  document_id TEXT NOT NULL REFERENCES documents(document_id),
  card_id TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK(state IN ('pending','ready','failed','deleted')),
  raw_index_fingerprint TEXT NOT NULL,
  card_fingerprint TEXT NOT NULL,
  stable_error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX document_card_versions_ready_idx
  ON document_card_versions(version_id, state, card_fingerprint);
```

`beginCard` must use `BEGIN IMMEDIATE`, require the raw version to be both `ready` and its document’s active version, and upsert only `pending` for that version/card/fingerprint. `markCardReady` requires that same active-ready check and an equal pending fingerprint. `markCardFailed` changes only its current `pending` row to `failed` and records only the stable error code. `getReadyCard` must join `documents` and `document_versions`, return only a `ready` row owned by the active ready raw version, and omit timestamps/internal paths/hashes. `deleteCard` must delete the record or treat its absence as success; it does not change raw state.

Implement `LanceChunkIndex.readVersionChunks(versionId, chunkIds)` as an internal adapter method. It returns complete raw `IndexedChunk` records only for exactly the requested version and IDs, rejects duplicate request IDs, and never returns a path. It is not exposed by a Pi tool.

`LanceDocumentCardIndex.open` creates these tables when absent:

```ts
const CARD_TABLE = "document_cards";
const METADATA_TABLE = "document_card_metadata";

type StoredCardRow = {
  rowId: string;
  cardId: string;
  partId: string;
  kind: "summary" | "claim";
  documentId: string;
  versionId: string;
  text: string;
  sourcesJson: string;
  rawIndexFingerprint: string;
  cardFingerprint: string;
  cardSchemaVersion: "document-card-v1";
  cardSearchTextVersion: "card-search-v1";
  vector: number[];
};
```

`document_card_metadata` contains exactly one `{ key: "document-card-index", fingerprint: string, schemaVersion: 7 }` row. `indexCard` rejects a wrong metadata fingerprint, a part whose document/version/card identity differs from the card, a vector that is not 1,536 finite L2-normalized values, duplicate part IDs, or a source count outside `1..3`. It appends only `document_cards` rows. `verifyCard` requires the exact part ID set, one row per part, matching owner/fingerprint/schema/search-text fields, valid vectors, and valid JSON source references. `searchParts` uses cosine distance, a caller limit at most 12, and returns no vector. `deleteCards(versionId)` deletes matching rows and succeeds when no row remains.

- [ ] **Step 4: Run storage tests and typecheck**

Run: `npm test -- test/storage/registry-card-state.test.ts test/storage/document-card-index.test.ts && npm run typecheck`

Expected: only an active ready raw version may own a ready card; `chunks` and `document_cards` remain distinct; bad metadata/rows fail closed; repeated card deletion succeeds.

- [ ] **Step 5: Commit card ownership and separate storage**

```bash
git add src/storage/registry.ts src/storage/lance-index.ts src/storage/document-card-index.ts test/storage/registry-card-state.test.ts test/storage/document-card-index.test.ts test/helpers.ts
git commit -m "feat: store versioned document cards separately"
```

### Task 3: Define isolated generation and repair roles with source-linked semantic validation

**Files:**

- Modify: `src/roles/contracts.ts`
- Modify: `src/roles/role-runner.ts`
- Create: `resources/roles/document-card-generation-v1.md`
- Create: `resources/roles/document-card-repair-v1.md`
- Create: `test/roles/document-card-contracts.test.ts`
- Create: `test/roles/document-card-runner.test.ts`
- Modify: `test/helpers.ts`

**Interfaces:**

- Consumes: `CardGenerationInput`, `CardRepairInput`, `StructuredDocumentCard`, `RoleRunner`, configured Layer 7 routes, and existing isolated Pi-role session factory.
- Produces: `DocumentCardGenerationOutputSchema`, `DocumentCardRepairOutputSchema`, `validateCardSources`, `ROLE_DEFINITIONS.document_card_generation`, and `ROLE_DEFINITIONS.document_card_repair`.

- [ ] **Step 1: Write failing output, exact-quote, and isolation tests**

```ts
import { expect, it } from "vitest";
import { validateCardSources } from "../../src/roles/contracts.js";

it("rejects a card source quote that is not in its supplied raw chunk", () => {
  const result = validateCardSources({
    summary: { text: "Summary", sources: [{ chunkId: "chunk_a", quote: "invented" }] },
    claims: [{ text: "Claim", sources: [{ chunkId: "chunk_a", quote: "source fact" }] }],
  }, [{ chunkId: "chunk_a", text: "The source fact is present." }]);
  expect(result).toMatchObject({ ok: false, error: { code: "ARCHIVIST_CARD_SOURCE_INVALID" } });
});
```

```ts
import { expect, it } from "vitest";
import { PiRoleRunner } from "../../src/roles/pi-role-runner.js";
import { scriptedRoleFactory } from "../helpers.js";

it("runs generation and repair in separate structured-tool-only sessions", async () => {
  const factory = scriptedRoleFactory([
    { submission: { summary: { text: "Summary", sources: [{ chunkId: "chunk_a", quote: "fact" }] }, claims: [{ text: "Claim", sources: [{ chunkId: "chunk_a", quote: "fact" }] }] } },
    { submission: { summary: { text: "Fixed", sources: [{ chunkId: "chunk_a", quote: "fact" }] }, claims: [{ text: "Fixed claim", sources: [{ chunkId: "chunk_a", quote: "fact" }] }] } },
  ]);
  const runner = new PiRoleRunner(factory, {
    documentCardGeneration: { provider: "openai", model: "gpt-5.6-terra", thinkingLevel: "medium" },
    documentCardRepair: { provider: "openai", model: "gpt-5.6-terra", thinkingLevel: "medium" },
  });
  await runner.run("document_card_generation", { documentId: "doc_a", versionId: "ver_a", displayName: "Guide", chunks: [{ chunkId: "chunk_a", text: "fact", headingPath: [], lineStart: 1, lineEnd: 1 }] }, { deadlineMs: Date.now() + 1_000, maxAttempts: 2 });
  await runner.run("document_card_repair", { documentId: "doc_a", versionId: "ver_a", displayName: "Guide", chunks: [{ chunkId: "chunk_a", text: "fact", headingPath: [], lineStart: 1, lineEnd: 1 }], invalidCard: { summary: { text: "Bad", sources: [{ chunkId: "chunk_a", quote: "fact" }] }, claims: [{ text: "Bad claim", sources: [{ chunkId: "chunk_a", quote: "fact" }] }], cardSchemaVersion: "document-card-v1", cardSearchTextVersion: "card-search-v1" }, errors: [{ code: "ARCHIVIST_CARD_SOURCE_INVALID", path: "summary.sources[0]" }] }, { deadlineMs: Date.now() + 1_000, maxAttempts: 1 });
  expect(factory.sessions).toHaveLength(2);
  expect(factory.sessions.every((session) => session.tools.join(",") === "submit_role_result" && session.disposed)).toBe(true);
  expect(factory.sessions.every((session) => session.userInteractionEnabled === false && session.resourceDiscoveryEnabled === false)).toBe(true);
});
```

- [ ] **Step 2: Run focused tests to verify they fail**

Run: `npm test -- test/roles/document-card-contracts.test.ts test/roles/document-card-runner.test.ts`

Expected: FAIL because the two role contracts, their resource definitions, and source validation do not exist.

- [ ] **Step 3: Implement bounded contracts, prompts, and role registration**

Generation output and repair output use this exact shape. The service, not either role, adds card/document/version IDs and vector data.

```ts
export const CardRoleOutputSchema = Type.Object({
  summary: Type.Object({
    text: Type.String({ minLength: 1, maxLength: DOCUMENT_CARD_LIMITS.summaryCharacters }),
    sources: Type.Array(CardSourceReferenceSchema, { minItems: 1, maxItems: DOCUMENT_CARD_LIMITS.sourcesPerStatement }),
  }),
  claims: Type.Array(Type.Object({
    text: Type.String({ minLength: 1, maxLength: DOCUMENT_CARD_LIMITS.claimCharacters }),
    sources: Type.Array(CardSourceReferenceSchema, { minItems: 1, maxItems: DOCUMENT_CARD_LIMITS.sourcesPerStatement }),
  }), { minItems: 1, maxItems: DOCUMENT_CARD_LIMITS.claims }),
});
```

`validateCardSources(output, chunks)` first runs `Value.Check(CardRoleOutputSchema, output)`, then validates every source against a map of the supplied chunk IDs. A source is invalid when its chunk ID is absent, its quote is empty/not an exact substring, an omitted occurrence matches other than once, or a supplied occurrence is out of range. It returns every violation as `{ code, path }` without including text/quotes. It also rejects duplicate canonical statement text and repeated `(chunkId, quote, occurrence)` references within one statement. It never guesses an alternative chunk or quote.

Add both role names to `RoleName`, role-route config, and `ROLE_DEFINITIONS`:

```ts
export const ROLE_DEFINITIONS = {
  // existing roles remain unchanged
  document_card_generation: {
    name: "document_card_generation",
    promptPath: "resources/roles/document-card-generation-v1.md",
    submissionTool: "submit_role_result",
  },
  document_card_repair: {
    name: "document_card_repair",
    promptPath: "resources/roles/document-card-repair-v1.md",
    submissionTool: "submit_role_result",
  },
} as const;
```

Write `document-card-generation-v1.md` to require exactly one `submit_role_result` call and no assistant prose. It must tell the role to produce a concise summary and 1–12 retrieval-oriented claims only from supplied chunks; to keep each statement within the provided limits; to attach one to three exact source quotes/chunk IDs to every statement; and to omit material it cannot quote. It must prohibit paths, evidence IDs, citations for a final answer, scores, recommendations, tools other than `submit_role_result`, and user interaction.

Write `document-card-repair-v1.md` with the same one-tool/no-prose prohibition. It must tell the role to return a complete replacement card, use only supplied chunks, correct every listed path/code, retain only statements with exact source quotes, and not explain its changes. It must state that it is not allowed to answer the user or cite a card.

Extend `PiRoleRunner` to select the generation route only for `document_card_generation` and the repair route only for `document_card_repair`. Use `maxAttempts: 2` for generation and `maxAttempts: 1` for repair. Preserve existing `finally` disposal, no-fallback behavior, TypeBox input validation, usage capture, stable role errors, and no-discovery settings.

- [ ] **Step 4: Run role tests and the complete ordinary suite**

Run: `npm test -- test/roles/document-card-contracts.test.ts test/roles/document-card-runner.test.ts && npm test`

Expected: an invented quote is rejected, two role calls use separate single-tool disposable sessions, repair has one allowed attempt, and all tests remain offline.

- [ ] **Step 5: Commit isolated card roles**

```bash
git add src/roles/contracts.ts src/roles/role-runner.ts resources/roles/document-card-generation-v1.md resources/roles/document-card-repair-v1.md test/roles/document-card-contracts.test.ts test/roles/document-card-runner.test.ts test/helpers.ts
git commit -m "feat: add isolated document card roles"
```

### Task 4: Generate, repair, verify, and index cards only after raw activation

**Files:**

- Create: `src/documents/document-card-service.ts`
- Modify: `src/documents/import-service.ts`
- Modify: `src/app/container.ts`
- Create: `test/documents/document-card-service.test.ts`
- Modify: `test/helpers.ts`

**Interfaces:**

- Consumes: active-ready registry/index contracts, `LanceChunkIndex.readVersionChunks`, `DocumentCardIndex`, `EmbeddingProvider`, the two isolated roles, `createCardFingerprint`, and `ProcessTraceStore`.
- Produces: `DocumentCardService.generateAfterRawReady(versionId): Promise<CardGenerationReport>` and an `ImportReport.cardOutcome` that cannot change `outcome: "imported" | "replaced"`.

- [ ] **Step 1: Write failing post-ready, repair, and failure-isolation tests**

```ts
import { expect, it } from "vitest";
import { makeOfflineContainer, writeFixture } from "../helpers.js";

it("indexes a source-linked card only after the raw version is active and ready", async () => {
  const app = await makeOfflineContainer({
    cardRoleScript: [{
      summary: { text: "The guide explains exact evidence.", sources: [{ chunkId: "fixture_chunk", quote: "exact evidence" }] },
      claims: [{ text: "Claims require exact evidence.", sources: [{ chunkId: "fixture_chunk", quote: "Claims require exact evidence" }] }],
    }],
  });
  const source = await writeFixture(app.layout.home, "input/guide.md", "# Guide\nClaims require exact evidence.");
  const report = await app.imports.import({ paths: [source], confirmReplacement: false });
  const active = (await app.registry.listActive())[0]!;
  expect(report.items[0]).toMatchObject({ outcome: "imported", cardOutcome: "ready" });
  expect(await app.registry.getReadyCard(active.activeVersionId)).toMatchObject({ state: "ready" });
  expect(app.cardIndex.indexCalls[0]?.rawWasActive).toBe(true);
});

it("repairs one invalid generated card and never rolls back raw data when card work fails", async () => {
  const app = await makeOfflineContainer({
    cardRoleScript: [
      { summary: { text: "Bad", sources: [{ chunkId: "fixture_chunk", quote: "missing" }] }, claims: [{ text: "Bad claim", sources: [{ chunkId: "fixture_chunk", quote: "missing" }] }] },
      { summary: { text: "Correct", sources: [{ chunkId: "fixture_chunk", quote: "source fact" }] }, claims: [{ text: "Correct claim", sources: [{ chunkId: "fixture_chunk", quote: "source fact" }] }] },
    ],
  });
  const document = await app.seedActiveDocument("guide.md", "# Guide\nsource fact");
  expect(await app.cards.generateAfterRawReady(document.activeVersionId)).toMatchObject({ outcome: "ready" });
  app.roles.failNext("ARCHIVIST_ROLE_AUTH_REQUIRED");
  expect(await app.cards.generateAfterRawReady(document.activeVersionId)).toMatchObject({ outcome: "failed" });
  expect(await app.registry.getActive(document.documentId)).toMatchObject({ versionId: document.activeVersionId });
  expect(await app.index.search(app.fakeVector("source fact"), 12)).not.toHaveLength(0);
});
```

- [ ] **Step 2: Run focused tests to verify they fail**

Run: `npm test -- test/documents/document-card-service.test.ts`

Expected: FAIL because no service selects sources, validates/repairs output, or isolates optional card failure from raw activation.

- [ ] **Step 3: Implement deterministic selection and best-effort orchestration**

`DocumentCardService.generateAfterRawReady` must first obtain the active raw version from the registry and return `{ outcome: "skipped", versionId }` if the supplied version is no longer active-ready. It must read the version’s chunks through `readVersionChunks`, sort them by `characterStart` then `chunkId`, and select at most 16 chunks/24,000 characters deterministically: take the first chunk from each distinct heading path in source order, then fill remaining capacity in source order. It must return `failed` with `ARCHIVIST_CARD_INPUT_EMPTY` when no chunk can be selected; it must not alter raw records.

Use this exact lifecycle order:

```ts
const fingerprint = createCardFingerprint(active.indexFingerprint);
const cardId = crypto.randomUUID() as CardId;
await registry.beginCard(versionId, cardId, fingerprint);
const generated = await roles.run("document_card_generation", generationInput, {
  deadlineMs: Date.now() + 30_000,
  maxAttempts: DOCUMENT_CARD_LIMITS.generationAttempts,
});
const checked = generated.ok ? validateCardSources(generated.output, selectedChunks) : generated;
const repaired = checked.ok ? checked : await roles.run("document_card_repair", repairInput(checked), {
  deadlineMs: Date.now() + 30_000,
  maxAttempts: DOCUMENT_CARD_LIMITS.repairAttempts,
});
const finalCard = requireValidCard(repaired, selectedChunks, cardId, active.documentId, versionId);
const parts = toCardParts(finalCard, fingerprint);
const vectors = await embeddings.embed(parts.map((part) => part.text));
await cardIndex.assertFingerprint(fingerprint);
await cardIndex.indexCard(finalCard, attachVectors(parts, vectors), fingerprint);
await cardIndex.verifyCard(versionId, cardId, parts.map((part) => part.partId), fingerprint);
await registry.markCardReady(versionId, cardId, fingerprint);
```

`toCardParts` emits one `summary` row and one `claim` row per claim. Its part ID is `sha256(cardId + "\0" + kind + "\0" + ordinal).slice(0, 32)`; the search text is precisely the statement text, not the display name, raw source text, quote, or heading. `attachVectors` requires exactly one normalized 1,536-dimensional vector per part.

Any failure after `beginCard` must: append a redacted trace event; call `cardIndex.deleteCards(versionId)`; call `registry.markCardFailed(versionId, toStableError(error))`; and return `{ outcome: "failed", versionId, stableError }`. It must not call `markState`, `activateReady`, raw `deleteVersion`, managed-source deletion, or any raw cleanup method. A repair role is invoked exactly once only after a generated card is structurally or semantically invalid; missing role authentication/session construction does not retry through another route.

In `ImportService`, call `generateAfterRawReady` only after the raw `activateReady` transaction has returned. Keep the existing raw import result successful even when the card report is `failed` or `skipped`; add only the safe `cardOutcome` string to the report. The production container constructs the service from the isolated configured generation/repair routes. The offline container injects scripted roles and a test-local card index.

- [ ] **Step 4: Run document-card tests and all prior tests**

Run: `npm test -- test/documents/document-card-service.test.ts && npm test && npm run typecheck`

Expected: raw activation occurs before card indexing; invalid generation gets one isolated repair attempt; card failure leaves raw version/search intact; all tests pass without provider calls.

- [ ] **Step 5: Commit best-effort post-ready cards**

```bash
git add src/documents/document-card-service.ts src/documents/import-service.ts src/app/container.ts test/documents/document-card-service.test.ts test/helpers.ts
git commit -m "feat: generate document cards after raw indexing"
```

### Task 5: Authorize summary hits through active chunks and add raw, summary, and hybrid retrieval

**Files:**

- Create: `src/retrieval/card-retrieval.ts`
- Modify: `src/retrieval/search-service.ts`
- Modify: `src/evidence/run-store.ts`
- Modify: `src/pi/tools.ts`
- Create: `test/retrieval/card-retrieval.test.ts`
- Modify: `test/retrieval/search-service.test.ts`
- Create: `test/evidence/card-provenance.test.ts`
- Modify: `test/helpers.ts`

**Interfaces:**

- Consumes: `DocumentCardIndex`, `CorpusRegistry.getReadyCard`, raw chunk lookup, active-version checks, existing Layer 3 query attempts, Layer 4 ranking, and run-scoped evidence issuance.
- Produces: `CardRetriever.searchAndResolve(queryVector, limit)`, mode-aware `SearchService.search`, safe evidence provenance, and a `search_corpus` input `{ question: string; mode?: "raw" | "summary" | "hybrid" }`.

- [ ] **Step 1: Write failing authorization, mode, merge, and fallback tests**

```ts
import { expect, it } from "vitest";
import { makeOfflineContainer, importGuide } from "../helpers.js";

it("resolves a summary hit to active raw chunks and never issues the card as evidence", async () => {
  const app = await makeOfflineContainer({ cardSearchFixtures: [{
    kind: "claim", documentId: "doc_a", versionId: "ver_a", partId: "part_a",
    sources: [{ chunkId: "chunk_a", quote: "exact source sentence" }], cosineDistance: 0.05,
  }] });
  await importGuide(app, "# Guide\nexact source sentence");
  const result = await app.search.search("What is the source?", { mode: "summary" });
  expect(result.results[0]).toMatchObject({ provenance: "summary" });
  const evidence = await app.evidence.read(result.queryRunId, result.results[0]!.evidenceId);
  expect(evidence.text).toContain("exact source sentence");
  expect(JSON.stringify(evidence)).not.toContain("part_a");
  await expect(app.answers.submit({ queryRunId: result.queryRunId, answer: app.answerCiting("part_a", "exact source sentence") }))
    .rejects.toMatchObject({ code: "ARCHIVIST_EVIDENCE_UNKNOWN" });
});

it("merges a shared raw chunk by full identity and preserves raw when the summary branch fails", async () => {
  const app = await makeOfflineContainer({ cardSearchError: "ARCHIVIST_CARD_INDEX_UNAVAILABLE" });
  await importGuide(app, "# Guide\nraw source text");
  const result = await app.search.search("raw source text", { mode: "hybrid" });
  expect(result).toMatchObject({ requestedMode: "hybrid", effectiveMode: "raw", outcome: "success" });
  expect(result.results).toHaveLength(1);
  expect(result.results[0]).toMatchObject({ provenance: "raw" });
});

it("falls back from summary mode to raw chunks when no card hit authorizes active source text", async () => {
  const app = await makeOfflineContainer({ cardSearchFixtures: [{
    kind: "summary", documentId: "doc_old", versionId: "ver_old", partId: "part_old",
    sources: [{ chunkId: "chunk_old", quote: "old" }], cosineDistance: 0.01,
  }] });
  await importGuide(app, "# Guide\ncurrent raw source");
  const result = await app.search.search("current raw source", { mode: "summary" });
  expect(result).toMatchObject({ requestedMode: "summary", effectiveMode: "raw_fallback" });
  expect(result.results[0]).toMatchObject({ provenance: "raw" });
});
```

- [ ] **Step 2: Run focused tests to verify they fail**

Run: `npm test -- test/retrieval/card-retrieval.test.ts test/retrieval/search-service.test.ts test/evidence/card-provenance.test.ts`

Expected: FAIL because card parts cannot yet become authorized raw candidates and the search tool has no retrieval modes or fallback policy.

- [ ] **Step 3: Implement authorization-before-issuance and exact branch policy**

`CardRetriever.searchAndResolve` embeds the query through the existing attempt-local cache, calls `cardIndex.assertFingerprint(createCardFingerprint(rawFingerprint))`, then searches at most 12 card parts. For each hit, it must perform this exact authorization sequence before producing any candidate:

1. Load `registry.getReadyCard(hit.versionId)`; discard the hit unless its card ID, state, raw index fingerprint, and card fingerprint match the row and current calculated fingerprint.
2. Confirm that `registry.getActive(hit.documentId)` is `ready` and has exactly `hit.versionId`; otherwise discard the hit.
3. Select at most the first three source references in stored order; load those IDs through `rawIndex.readVersionChunks(hit.versionId, sourceIds)`.
4. Discard each source whose raw chunk is missing or whose stored quote/occurrence no longer validates against that chunk text.
5. Convert every remaining raw chunk to a normal retrieval candidate with its original document/version/chunk/source-span identity and a `summary` attribution derived from the card-part cosine distance and query stage.

Do not place `cardId`, `partId`, `kind`, card text, or a card source reference in `RunEvidenceStore`. The only candidate text stored after resolution is the raw `IndexedChunk.text`. Thus an evidence ID is always created for a chunk ID; `submit_grounded_answer` and the renderer remain unchanged and can only cite raw evidence IDs/quotes/managed line ranges.

Extend attribution with a source while preserving all Layer 3 score rules:

```ts
export interface QueryScoreAttribution {
  readonly query: string;
  readonly stage: QueryStage;
  readonly source: RetrievalSource;
  readonly rank: number;
  readonly cosineDistance: number;
  readonly similarity: number;
  readonly normalizedScore: number;
}
```

When full-identity candidates merge, retain all attributions. Select the winning attribution by normalized score, then similarity, then source order `raw < summary`, then existing query lexical tie-break. Derive public provenance from the source set: only raw is `raw`, only summary is `summary`, and both is `mixed`.

Implement branch behavior for every distilled base/alternate query:

```ts
switch (mode) {
  case "raw":
    return rawRetriever.search(query, stage);
  case "summary": {
    const summary = await cardRetriever.searchAndResolve(query, stage);
    return summary.candidates.length > 0
      ? summary
      : rawRetriever.search(query, stage).then((raw) => ({ ...raw, effectiveMode: "raw_fallback" }));
  }
  case "hybrid": {
    const [raw, summary] = await Promise.all([rawRetriever.search(query, stage), cardRetriever.trySearchAndResolve(query, stage)]);
    return mergeBranchResult(raw, summary);
  }
}
```

`trySearchAndResolve` returns a redacted failure result for card-index/metadata/role-derived-card errors rather than throwing. In `hybrid`, raw retrieval remains required: a raw embedding/index/registry failure remains `retrieval_error`; a card failure appends a trace fallback event and leaves raw candidates unchanged. In `summary`, a card branch error, zero card hits, or zero authorized chunk candidates triggers raw fallback. If that raw fallback fails, return the raw failure as `retrieval_error`. Do not treat an authorized-but-empty completed raw search as an infrastructure failure.

Run existing full-identity merge, near-duplicate removal, Layer 4 reranking/MMR, and evidence issuance only after branch resolution. Preserve all candidate/evidence/read budgets: at most 12 vector candidates, at most 8 complete exact search evidence chunks, and at most 8 explicit `read_evidence` re-reads, with no aggregate evidence-character limit. `search_corpus` validates the optional mode with TypeBox and renders only requested/effective mode, branch status, safe raw complete exact evidence text, and provenance; it does not render card details or scores.

- [ ] **Step 4: Run retrieval/evidence tests and regression suite**

Run: `npm test -- test/retrieval/card-retrieval.test.ts test/retrieval/search-service.test.ts test/evidence/card-provenance.test.ts && npm test && npm run typecheck`

Expected: card hits issue only underlying active chunks; a fabricated card/part ID cannot be cited; raw/summary/hybrid follow their exact branch policies; summary failure or stale cards preserve valid raw retrieval; all earlier tests remain green.

- [ ] **Step 5: Commit card-backed retrieval without card citations**

```bash
git add src/retrieval/card-retrieval.ts src/retrieval/search-service.ts src/evidence/run-store.ts src/pi/tools.ts test/retrieval/card-retrieval.test.ts test/retrieval/search-service.test.ts test/evidence/card-provenance.test.ts test/helpers.ts
git commit -m "feat: add authorized hybrid document card retrieval"
```

### Task 6: Delete stale cards during replacement, removal, failure cleanup, and rebuild

**Files:**

- Modify: `src/documents/recovery-service.ts`
- Modify: `src/documents/corpus-admin-service.ts`
- Modify: `src/documents/import-service.ts`
- Modify: `src/app/container.ts`
- Create: `test/documents/document-card-cleanup.test.ts`
- Modify: `test/documents/durable-import.test.ts`
- Modify: `test/documents/corpus-admin.test.ts`
- Modify: `test/helpers.ts`

**Interfaces:**

- Consumes: durable cleanup records, raw replacement activation, confirmed removal/rebuild flows, `DocumentCardIndex.deleteCards`, `CorpusRegistry.deleteCard`, and `DocumentCardService`.
- Produces: `CardCleanupService.deleteVersion(versionId)`, idempotent cleanup integration, and post-rebuild card generation that cannot affect raw rebuild success.

- [ ] **Step 1: Write failing replacement, removal, and rebuild cleanup tests**

```ts
import { expect, it } from "vitest";
import { makeOfflineContainer } from "../helpers.js";

it("removes superseded card rows after raw replacement activation", async () => {
  const app = await makeOfflineContainer();
  const first = await app.seedActiveDocument("guide.md", "# Guide\nold source");
  await app.cards.generateAfterRawReady(first.activeVersionId);
  const replacement = await app.replaceActive("guide.md", "# Guide\nnew source");
  expect(await app.registry.getReadyCard(first.activeVersionId)).toBeUndefined();
  expect(await app.cardIndex.searchParts(app.fakeVector("old source"), 12)).not.toEqual(
    expect.arrayContaining([expect.objectContaining({ versionId: first.activeVersionId })]),
  );
  expect(await app.registry.getActive(first.documentId)).toMatchObject({ versionId: replacement.activeVersionId });
});

it("deletes cards idempotently for confirmed removal and regenerates cards only after raw rebuild", async () => {
  const app = await makeOfflineContainer();
  const document = await app.seedActiveDocument("guide.md", "# Guide\nsource fact");
  await app.cards.generateAfterRawReady(document.activeVersionId);
  await expect(app.corpus.remove({ documentIds: [document.documentId], confirmed: true }))
    .resolves.toMatchObject({ outcome: "removed" });
  await expect(app.cardCleanup.deleteVersion(document.activeVersionId)).resolves.toBeUndefined();

  const rebuilt = await app.seedActiveDocument("rebuild.md", "# Rebuild\nsource fact");
  app.cards.failNext("ARCHIVIST_ROLE_AUTH_REQUIRED");
  await expect(app.corpus.rebuild({ confirmed: true })).resolves.toMatchObject({ outcome: "rebuilt" });
  expect(await app.registry.getActive(rebuilt.documentId)).toBeDefined();
  expect(await app.registry.getReadyCard(rebuilt.activeVersionId)).toBeUndefined();
});
```

- [ ] **Step 2: Run focused cleanup tests to verify they fail**

Run: `npm test -- test/documents/document-card-cleanup.test.ts test/documents/durable-import.test.ts test/documents/corpus-admin.test.ts`

Expected: FAIL because raw cleanup/rebuild does not yet delete cards or keep optional card failures separate from raw success.

- [ ] **Step 3: Integrate idempotent card cleanup with every raw lifecycle path**

Create `CardCleanupService` with the exact method below. It must attempt both operations even when the first reports an ordinary absence, aggregate only stable failures, and never invoke a role or embedding provider.

```ts
export class CardCleanupService {
  constructor(
    private readonly registry: Pick<CorpusRegistry, "deleteCard">,
    private readonly cardIndex: Pick<DocumentCardIndex, "deleteCards">,
  ) {}

  async deleteVersion(versionId: VersionId): Promise<void> {
    await this.cardIndex.deleteCards(versionId);
    await this.registry.deleteCard(versionId);
  }
}
```

Call it from `CleanupService.run` after raw Lance chunk deletion and before a cleanup record becomes completed. A deletion that finds no card rows/metadata is successful. If card deletion fails, do not mark the cleanup record complete; startup recovery retries the existing durable cleanup record. This means an interrupted superseded-version cleanup may temporarily keep old card rows, but raw active-version/card-state authorization prevents them from being issued as evidence.

For confirmed removal, clear the active pointer as Layer 2 already requires, then call the same cleanup path. For a failed pre-activation raw version, use the same card cleanup even if card work never started. Do not create a new cleanup kind.

For a confirmed rebuild: persist and begin the existing raw rebuild operation; delete every active version’s old card rows/metadata before deleting/replacing raw vectors; complete the raw re-chunk/embed/index/verify/profile-update sequence exactly as Layer 2 requires; mark the raw rebuild completed only after raw verification succeeds; then iterate active versions in stable document-ID order and call `generateAfterRawReady`. Record every card failure in its own card state and trace, but return `{ outcome: "rebuilt" }` when raw rebuild succeeded. Never resume card generation automatically during startup recovery; an operator can explicitly rebuild again to retry it.

Ensure replacement calls card generation only for the new active version after raw activation. The superseded-version cleanup removes the old card. If generation for the new version fails, the new raw version remains active and the old card is never retained as a substitute.

- [ ] **Step 4: Run cleanup tests and complete offline verification**

Run: `npm test -- test/documents/document-card-cleanup.test.ts test/documents/durable-import.test.ts test/documents/corpus-admin.test.ts && npm test && npm run typecheck`

Expected: replacement/removal/delete retries remove stale card rows and metadata idempotently; a successful raw rebuild remains successful when all post-rebuild card attempts fail; startup retains no issuable stale card evidence.

- [ ] **Step 5: Commit durable card cleanup policy**

```bash
git add src/documents/recovery-service.ts src/documents/corpus-admin-service.ts src/documents/import-service.ts src/app/container.ts test/documents/document-card-cleanup.test.ts test/documents/durable-import.test.ts test/documents/corpus-admin.test.ts test/helpers.ts
git commit -m "feat: clean document cards with raw versions"
```

### Task 7: Add privacy-safe traces, offline E2E proof, and Layer 7 operator documentation

**Files:**

- Modify: `src/trace/trace.ts`
- Create: `test/trace/document-cards.test.ts`
- Create: `test/e2e/document-cards.test.ts`
- Modify: `package.json`
- Modify: `README.md`
- Create: `docs/layer-7.md`

**Interfaces:**

- Consumes: card service reports, role usage, card retrieval branch results, card cleanup results, existing trace renderer, and the completed offline container.
- Produces: validated Layer 7 trace events, `npm run e2e:layer7`, a complete no-network demonstration, and operator documentation.

- [ ] **Step 1: Write failing trace-redaction and end-to-end tests**

```ts
import { expect, it } from "vitest";
import { makeOfflineContainer, importGuide } from "../helpers.js";

it("traces card lifecycle and summary authorization without card text or source quotes", async () => {
  const app = await makeOfflineContainer();
  await importGuide(app, "# Guide\nprivate exact source quote");
  const result = await app.search.search("private question", { mode: "hybrid" });
  const trace = app.traces.get(result.queryRunId)!;
  expect(trace.events.map((event) => event.type)).toEqual(expect.arrayContaining([
    "document_card_generation_started", "document_card_generation_completed",
    "document_card_indexed", "document_card_search_completed",
    "document_card_hit_authorized", "document_card_branch_completed",
  ]));
  const rendered = app.traces.render(result.queryRunId);
  expect(rendered).not.toContain("private question");
  expect(rendered).not.toContain("private exact source quote");
});
```

```ts
import { expect, it } from "vitest";
import { makeOfflineContainer, importGuide } from "../helpers.js";

it("demonstrates raw, summary, hybrid, repair, fallback, cleanup, and raw-only citations offline", async () => {
  const app = await makeOfflineContainer({
    cardRoleScript: [
      { summary: { text: "Bad", sources: [{ chunkId: "fixture_chunk", quote: "absent" }] }, claims: [{ text: "Bad claim", sources: [{ chunkId: "fixture_chunk", quote: "absent" }] }] },
      { summary: { text: "The guide contains evidence rules.", sources: [{ chunkId: "fixture_chunk", quote: "exact evidence quote" }] }, claims: [{ text: "Claims need an exact evidence quote.", sources: [{ chunkId: "fixture_chunk", quote: "Claims need an exact evidence quote" }] }] },
    ],
  });
  await importGuide(app, "# Guide\nClaims need an exact evidence quote.");
  const raw = await app.search.search("exact evidence quote", { mode: "raw" });
  const summary = await app.search.search("exact evidence quote", { mode: "summary" });
  const hybrid = await app.search.search("exact evidence quote", { mode: "hybrid" });
  expect(raw.results[0]).toMatchObject({ provenance: "raw" });
  expect(summary.results[0]).toMatchObject({ provenance: "summary" });
  expect(hybrid.results[0]).toMatchObject({ provenance: "mixed" });
  const evidence = await app.evidence.read(summary.queryRunId, summary.results[0]!.evidenceId);
  const published = await app.answers.submit({ queryRunId: summary.queryRunId, answer: {
    status: "grounded", limitations: [], sections: [{ heading: "Answer", claims: [{
      text: "Claims need an exact evidence quote.",
      citations: [{ evidenceId: evidence.evidenceId, quote: "Claims need an exact evidence quote." }],
    }] }],
  } });
  expect(published.rendered).toContain("Source: guide.md, lines 1-2");
  expect(published.rendered).not.toContain("document card");
});
```

- [ ] **Step 2: Run the focused tests to verify they fail**

Run: `npm test -- test/trace/document-cards.test.ts test/e2e/document-cards.test.ts`

Expected: FAIL because Layer 7 events, E2E script coverage, and operator documentation do not exist.

- [ ] **Step 3: Add typed traces, script, and exact documentation**

Add TypeBox-validated trace event variants named `document_card_generation_started`, `document_card_generation_completed`, `document_card_generation_failed`, `document_card_repair_started`, `document_card_repair_completed`, `document_card_indexed`, `document_card_index_failed`, `document_card_search_completed`, `document_card_search_failed`, `document_card_hit_authorized`, `document_card_hit_discarded`, `document_card_branch_completed`, `document_card_raw_fallback`, and `document_card_cleanup_completed`. Each event includes only opaque document/version/card IDs where necessary, requested/effective mode, counts, schema/search-text version, role provider/model/thinking level, attempts, elapsed milliseconds, and a stable code when applicable. The renderer must format those fields individually and never stringify a card object, input, output, source reference, query, or error cause.

Add this exact package script without changing existing E2E scripts:

```json
"e2e:layer7": "vitest --run test/e2e/document-cards.test.ts"
```

Write `docs/layer-7.md` with these exact sections:

1. **What Layer 7 adds:** optional `document-card-v1` structured summaries and claims, separate `document_cards` LanceDB storage, and `raw`, `summary`, and `hybrid` retrieval.
2. **Boundaries and authorization:** cards are search metadata, never citations; every summary hit is resolved against active ready raw chunks; final output cites only raw managed-source line ranges; stale/malformed card rows are discarded.
3. **Bounds:** list all exact values in `DOCUMENT_CARD_LIMITS`, the 30-second per-role deadline, two generation attempts, one repair invocation, and existing Layer 1–6 retrieval/evidence deadlines and budgets.
4. **Failure and fallback:** generation/repair/index failure does not roll back raw indexing; summary failure/no authorized card chunk falls back to raw; hybrid preserves raw candidates on card failure; raw retrieval infrastructure failures remain `retrieval_error`.
5. **Ownership and cleanup:** explain the raw/card fingerprint relationship, active-version check, replacement/removal/failed-version cleanup, explicit rebuild clearing and post-rebuild best-effort generation, and no automatic startup card regeneration.
6. **Verification:** include these commands and outcomes:

```bash
npm test
npm run e2e
npm run e2e:layer7
npm run typecheck
npm run build
```

State that all five commands use fakes/offline fixtures except the normal application’s configured providers when a user later runs the interactive command; none of these verification commands contacts a provider. State that `npm run e2e:layer7` proves generation repair, all three retrieval modes, summary-to-raw authorization, card failure fallback, stale-card cleanup, trace redaction, and raw-only rendered citations.

Update `README.md` to link `docs/layer-7.md`, show `npm run e2e:layer7`, and state: “Document cards are optional retrieval metadata. They never become a citation source; Archivist cites only active raw chunks.” State these remaining omissions exactly: “Layer 7 does not persist query history, suggest prompts, explain past traces, extract PDFs, support multiple corpus profiles, or enable general-knowledge answers.”

- [ ] **Step 4: Run release-level offline verification**

Run: `npm run typecheck && npm test && npm run e2e && npm run e2e:layer7 && npm run build && npm pack --dry-run && node dist/bin/archivist.js --check`

Expected: strict typecheck, all ordinary tests, existing E2E tests, the Layer 7 E2E test, build, package dry run, and redacted startup check pass without provider access. The package listing contains `dist/resources/roles/document-card-generation-v1.md`, `dist/resources/roles/document-card-repair-v1.md`, and `docs/layer-7.md`.

- [ ] **Step 5: Commit traces, E2E, and documentation**

```bash
git add src/trace/trace.ts test/trace/document-cards.test.ts test/e2e/document-cards.test.ts package.json README.md docs/layer-7.md
git commit -m "docs: demonstrate layer seven document cards"
```

## Plan Self-Review

- **Spec coverage:** Task 1 defines bounded structured card schemas, two role routes, retrieval modes, and raw-bound card fingerprints. Task 2 gives cards their own LanceDB table/metadata and SQLite version ownership. Task 3 makes generation and repair separate isolated roles with exact-quote source validation. Task 4 runs best-effort generation only after raw activation and prevents every card error from rolling back raw data. Task 5 implements raw/summary/hybrid search, full-identity merge, safe fallback, and summary-hit authorization through active raw chunks only. Task 6 removes cards with every raw-version cleanup path and regenerates them only after a successful raw rebuild. Task 7 adds redacted traces, offline E2E proof, commands, and operator documentation.
- **Layer boundary check:** The plan preserves the completed Layer 1–6 lifecycle, retrieval, ranking, synthesis, grounding, and publication contracts. It adds no Layer 8 history, prompt, trace-explanation, profile, format, or general-knowledge capability.
- **Failure-policy check:** Required raw retrieval remains fail-closed. Every optional card failure is recorded, discarded, or falls back to valid raw retrieval; no card text can be issued as evidence or cited.
- **Placeholder scan:** Every task names exact files, interfaces, bounds, test cases, commands, expected results, and commits. No implementation detail, policy limit, cleanup path, or fallback outcome is unspecified.
- **Type consistency:** `StructuredDocumentCard`, `CardSourceReference`, `CardFingerprint`, `DocumentCardPart`, `DocumentCardIndex`, `CardGenerationReport`, `RetrievalMode`, and `RetrievalSource` are declared before tasks consume them. All tasks use `document-card-v1`, `card-search-v1`, application schema version `7`, and the same card limits.

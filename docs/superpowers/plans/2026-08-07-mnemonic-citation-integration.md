# Mnemonic Citation Integration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Persist mnemonic version identities, expose them through public tools and evidence, and publish one normal assistant answer with validated compact mnemonic citations.

**Architecture:** Keep mnemonic generation in the existing identity module, store one mnemonic on each registry version, and pass the trusted mnemonic through active document summaries into run-scoped evidence. A small current-request publication scope collects every search run, the restored `submit_grounded_answer` validates structured claims against that scope, and a bundled Pi message-finalization guard turns the validated rendering into the one visible assistant response.

**Tech Stack:** TypeScript, Node.js 22, SQLite, TypeBox, Vitest, `@earendil-works/pi-coding-agent` 0.84.1.

## Global Constraints

- Public mnemonics have exactly `word-word-word-0000` form and never use an `mn1:` prefix.
- Keep internal document, version, chunk, query-run, and evidence IDs for integrity; do not expose them as normal public document references.
- Derive mnemonics only from the existing lowercase SHA-256 managed-source hash.
- The full content hash remains authoritative for duplicate and collision checks.
- Public mnemonic input is trimmed before strict validation.
- Do not migrate an existing corpus; registry schema versions below the new version fail closed.
- All searches started during the current user request may contribute evidence to one answer.
- Evidence from previous requests or sessions is invalid for publication.
- The model never supplies a mnemonic in `submit_grounded_answer`; Archivist resolves it from trusted evidence.
- Display each mnemonic at most once per claim while preserving every hidden exact evidence binding.
- Do not restore the old synthetic-user correction flow.
- A corpus answer must appear as one normal assistant message, not only as a tool result.
- Administrative tools retain their current terminal/non-terminal behavior.
- Preserve the frozen word-list bytes, order, count, and SHA-256 unchanged.
- Preserve unrelated user changes.
- Every production change follows test-driven development: add the focused failing test, observe RED, implement the minimum, then observe GREEN.

## Execution Preflight

The working tree currently contains the user-owned Pi update in `package.json` and `package-lock.json`. Before creating an implementation worktree, verify and commit only those two files so the worktree includes Pi 0.84.1:

```bash
node -e "const p=require('./package.json'); if (p.dependencies['@earendil-works/pi-coding-agent'] !== '0.84.1') process.exit(1)"
npm run check
git add package.json package-lock.json
git commit -m "chore: update embedded Pi to 0.84.1"
```

Then create the isolated execution worktree using `superpowers:using-git-worktrees`.

## File Structure

| File | Responsibility |
| --- | --- |
| `src/domain/contracts.ts` | Add mnemonic fields and public mnemonic request shapes. |
| `src/storage/registry.ts` | Create schema v3, enforce hash/mnemonic uniqueness, and resolve active versions by hash or mnemonic. |
| `src/documents/import-service.ts` | Generate mnemonics, skip duplicate content, and verify identity before activation. |
| `src/documents/recovery-service.ts` | Recheck incomplete-version mnemonics against managed sources. |
| `src/documents/corpus-admin-service.ts` | Resolve public mnemonic removal requests and verify mnemonics during rebuild. |
| `src/app/container.ts` | Load one frozen `MnemonicIdentity` and compose the updated services. |
| `src/retrieval/search-service.ts` | Attach active-version mnemonics to search results. |
| `src/evidence/run-store.ts` | Retain mnemonics in issued evidence and resolve evidence across an allowed run set. |
| `src/evidence/citations.ts` | Validate citations across all searches in one current-request scope. |
| `src/evidence/publication.ts` | Validate and render a scope-owned structured answer without the dormant single-trace restriction. |
| `src/evidence/render.ts` | Render compact, per-claim deduplicated mnemonic labels. |
| `src/pi/publication-turn.ts` | Own the current request's trusted searches and pending validated rendering. |
| `src/pi/publication-guard.ts` | Provide the bundled Pi finalized-message guard. |
| `src/pi/resources.ts` | Load only the bundled policy and bundled guard extension. |
| `src/pi/tools.ts` | Display/accept mnemonics and restore `submit_grounded_answer`. |
| `src/pi/runtime.ts` | Share and reset one publication turn across tools and the guard. |
| `resources/main-agent/AGENTS.md` | Require search/evidence/submission/presentation without duplicate prose. |
| `test/**` | Focused storage, lifecycle, evidence, tool, runtime, and end-to-end coverage. |

---

### Task 1: Persist mnemonics through the first import

**Files:**

- Modify: `src/domain/contracts.ts`
- Modify: `src/storage/registry.ts`
- Modify: `src/documents/import-service.ts`
- Modify: `src/app/container.ts`
- Modify: `test/storage/registry.test.ts`
- Modify: `test/storage/registry-lifecycle.test.ts`
- Modify: `test/documents/import-service.test.ts`
- Modify: `test/app/container.test.ts`
- Modify: `test/domain/contracts.test.ts`
- Modify: `test/helpers.ts`

**Interfaces:**

- Produces: `NewDocumentVersion.mnemonic: DocumentMnemonic` inherited by pending and ready versions.
- Produces: `DocumentSummary.mnemonic: DocumentMnemonic` and `IncompleteVersion.mnemonic: DocumentMnemonic`.
- Produces: `ImportServiceDependencies.mnemonics`, `ArchivistContainer.mnemonics: MnemonicIdentity`, and `ImportItem.mnemonic: DocumentMnemonic` on every imported or skipped outcome.
- Storage schema: registry schema version `3`; `document_versions.mnemonic TEXT NOT NULL UNIQUE`; `document_versions.content_hash TEXT NOT NULL UNIQUE`.

- [ ] **Step 1: Add failing contract and fresh-schema tests**

Add assertions that mnemonic fields survive schema validation and registry reads, and that a fresh database has schema version 3 plus unique `mnemonic` and `content_hash` columns:

```ts
const input: NewDocumentVersion = {
  documentId: "doc_a",
  versionId: "ver_a",
  mnemonic: "senso-udell-coarb-3389",
  normalizedName: "a.md",
  displayName: "a.md",
  contentHash: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  mediaType: "text/markdown",
  expectedChunkCount: 1,
  indexFingerprint: layout.fingerprint.value,
};

expect((await registry.createPending(input)).mnemonic).toBe(input.mnemonic);
expect(database.prepare("SELECT version FROM schema_meta WHERE id = 1").get()).toEqual({ version: 3 });
expect(await imports.import({ paths: [firstPath], confirmReplacement: false })).toMatchObject({
  items: [{ outcome: "imported", mnemonic: "senso-udell-coarb-3389" }],
});
```

- [ ] **Step 2: Run the storage and import tests and confirm RED**

Run:

```bash
npm test -- test/domain/contracts.test.ts test/storage/registry.test.ts test/storage/registry-lifecycle.test.ts test/documents/import-service.test.ts test/app/container.test.ts
```

Expected: typecheck/test failures because mnemonic fields and schema v3 do not exist.

- [ ] **Step 3: Add the mnemonic fields and fresh schema**

Update the contracts exactly as follows:

```ts
export interface NewDocumentVersion {
  documentId: DocumentId;
  versionId: VersionId;
  mnemonic: DocumentMnemonic;
  normalizedName: string;
  displayName: string;
  contentHash: string;
  mediaType: "text/markdown" | "text/plain";
  expectedChunkCount: number;
  indexFingerprint: string;
  expectedActiveVersionId?: VersionId;
}

export interface IncompleteVersion {
  readonly documentId: DocumentId;
  readonly versionId: VersionId;
  readonly mnemonic: DocumentMnemonic;
  readonly state: Exclude<DocumentVersionState, "ready" | "failed">;
  readonly contentHash: string;
  readonly fingerprint?: IndexFingerprint;
  readonly expected?: readonly ExpectedChunkIdentity[];
  readonly actualChunkCount?: number;
  readonly verificationCompleted: boolean;
}
```

Add `mnemonic` to `DocumentSummarySchema`, `DocumentSummary`, every imported or skipped `ImportItem` variant, all registry row readers, active summary SQL, incomplete rows, and managed active version rows.

Add `mnemonics: MnemonicIdentity` to `ImportServiceDependencies`. After staging computes the authoritative hash, derive the candidate, pass it to `createPending`, and return it on imported outcomes:

```ts
const mnemonic = this.dependencies.mnemonics.fromContentHash(copy.contentHash);
const created = await this.dependencies.registry.createPending({
  ...identity,
  mnemonic,
  normalizedName: summary?.normalizedName ?? file.normalizedName,
  displayName: summary?.displayName ?? file.displayName,
  contentHash: copy.contentHash,
  mediaType: copy.mediaType,
  expectedChunkCount: 0,
  indexFingerprint: this.dependencies.fingerprint.value,
  ...(expectedActiveVersionId === undefined ? {} : { expectedActiveVersionId }),
});
```

Return the trusted mnemonic on imported, skipped, and imported-with-cleanup-pending outcomes. Load the bundled identity once in `createArchivistContainer`, expose it as `container.mnemonics`, and pass that same object to the import service. Create fresh registries directly at schema version 3 with all existing v2 tables plus the mnemonic column. Remove automatic v1-to-v2 migration. Return this stable public error for any existing non-v3 schema:

```ts
{
  code: "ARCHIVIST_REGISTRY_SCHEMA_INCOMPATIBLE",
  message: "The corpus registry schema is incompatible; create a fresh corpus.",
}
```

- [ ] **Step 4: Add the incompatible-schema test**

Create a schema-version-2 fixture and assert that opening it fails with `ARCHIVIST_REGISTRY_SCHEMA_INCOMPATIBLE` without modifying its schema version. Also assert a fresh schema reports version 3 and persists the mnemonic through pending, indexed, and ready states.

- [ ] **Step 5: Run focused storage validation**

Run:

```bash
npm test -- test/domain/contracts.test.ts test/storage/registry.test.ts test/storage/registry-lifecycle.test.ts test/documents/import-service.test.ts test/app/container.test.ts
npm run typecheck
```

Expected: all focused tests and typecheck pass.

- [ ] **Step 6: Commit**

```bash
git add src/domain/contracts.ts src/storage/registry.ts src/documents/import-service.ts src/app/container.ts test/domain/contracts.test.ts test/storage/registry.test.ts test/storage/registry-lifecycle.test.ts test/documents/import-service.test.ts test/app/container.test.ts test/helpers.ts
git commit -m "feat(storage): persist document mnemonics"
```

---

### Task 2: Enforce registry uniqueness and mnemonic integrity

**Files:**

- Modify: `src/storage/registry.ts`
- Modify: `src/app/container.ts`
- Modify: `test/storage/registry.test.ts`
- Modify: `test/storage/registry-lifecycle.test.ts`
- Modify: `test/app/container.test.ts`
- Modify: `test/documents/recovery.test.ts`
- Modify: `test/helpers.ts`

**Interfaces:**

- Consumes: the Task 1 schema and mnemonic-bearing row contracts.
- Produces: `CorpusRegistry.findActiveByContentHash(contentHash: string): Promise<ReadyDocumentVersion | undefined>`.
- Produces: `CorpusRegistry.findActiveByMnemonic(mnemonic: DocumentMnemonic): Promise<ReadyDocumentVersion | undefined>`.
- Changes: `SqliteCorpusRegistry.open(path: string, mnemonics: MnemonicIdentity, initialFingerprint?: IndexFingerprint)` receives the frozen identity and verifies every read mnemonic against its row's full content hash.
- Consumes: the Task 1 `ArchivistContainer.mnemonics`, already loaded once for import.

- [ ] **Step 1: Write failing uniqueness, lookup, and integrity tests**

Cover these exact cases:

```ts
await expect(registry.createPending({ ...second, contentHash: first.contentHash }))
  .rejects.toMatchObject({ code: "ARCHIVIST_DOCUMENT_DUPLICATE" });

await expect(registry.createPending({ ...second, mnemonic: first.mnemonic }))
  .rejects.toMatchObject({ code: "ARCHIVIST_MNEMONIC_COLLISION" });

expect(await registry.findActiveByContentHash(first.contentHash)).toMatchObject({ mnemonic: first.mnemonic });
expect(await registry.findActiveByMnemonic(first.mnemonic)).toMatchObject({ contentHash: first.contentHash });
```

Replace one active row's mnemonic with a different checksum-valid mnemonic using direct SQLite. Query that corrupted value through `listActive`, `findActiveByMnemonic`, and `findActiveByContentHash`; each call must fail with `ARCHIVIST_MNEMONIC_INTEGRITY_ERROR` rather than returning the row.

- [ ] **Step 2: Run focused tests and confirm RED**

Run:

```bash
npm test -- test/storage/registry.test.ts test/storage/registry-lifecycle.test.ts test/app/container.test.ts test/documents/recovery.test.ts
```

Expected: failures because uniqueness errors, lookup methods, and read-time identity checks do not exist.

- [ ] **Step 3: Add uniqueness and lookup behavior**

Before inserting a pending version inside the existing `BEGIN IMMEDIATE` transaction, reject duplicate hashes and conflicting mnemonics with:

```ts
const duplicate = {
  code: "ARCHIVIST_DOCUMENT_DUPLICATE",
  message: "The document content is already registered.",
};
const collision = {
  code: "ARCHIVIST_MNEMONIC_COLLISION",
  message: "The document mnemonic collides with different content.",
};
```

Add the two lookup methods to `CorpusRegistry` and `SqliteCorpusRegistry`. They return only active ready versions.

- [ ] **Step 4: Verify identity on active registry reads**

Pass a `MnemonicIdentity` into `SqliteCorpusRegistry.open` and store it on the registry. Every ready-version, active-summary, and active-inspection row reader must compare:

```ts
if (mnemonics.fromContentHash(contentHash) !== mnemonic) {
  throw {
    code: "ARCHIVIST_MNEMONIC_INTEGRITY_ERROR",
    message: "The document mnemonic could not be verified.",
  };
}
```

Select `content_hash` in summary queries for this check but do not return it from `DocumentSummary`. Pending and incomplete rows remain available to the recovery service, which performs its own check in Task 4 before activation. Pass the existing `container.mnemonics` identity into `SqliteCorpusRegistry.open`; do not load it again.

- [ ] **Step 5: Run focused validation**

Run:

```bash
npm test -- test/storage/registry.test.ts test/storage/registry-lifecycle.test.ts test/app/container.test.ts test/documents/recovery.test.ts
npm run typecheck
```

Expected: all focused tests and typecheck pass.

- [ ] **Step 6: Commit**

```bash
git add src/storage/registry.ts src/app/container.ts test/storage/registry.test.ts test/storage/registry-lifecycle.test.ts test/app/container.test.ts test/documents/recovery.test.ts test/helpers.ts
git commit -m "feat(storage): enforce mnemonic identity"
```

---

### Task 3: Integrate mnemonics with document import

**Files:**

- Modify: `src/documents/import-service.ts`
- Modify: `test/documents/import-service.test.ts`
- Modify: `test/documents/durable-import.test.ts`
- Modify: `test/helpers.ts`

**Interfaces:**

- Consumes: the Task 1 `ImportServiceDependencies.mnemonics` and Task 2 registry lookup methods.
- Produces: globally duplicated content as a skipped item carrying the already registered mnemonic.
- Produces: stable collision and integrity failures with complete staged-source cleanup.

- [ ] **Step 1: Write failing duplicate and collision tests**

Use the real mnemonic identity for duplicate behavior and an injected identity for a forced collision:

```ts
expect(await imports.import({ paths: [firstPath], confirmReplacement: false })).toMatchObject({
  items: [{ outcome: "imported", mnemonic: "senso-udell-coarb-3389" }],
});
expect(await imports.import({ paths: [secondPathWithSameBytes], confirmReplacement: false })).toMatchObject({
  items: [{ outcome: "skipped", mnemonic: "senso-udell-coarb-3389" }],
});

const collidingIdentity: MnemonicIdentity = {
  fromContentHash: () => "senso-udell-coarb-3389",
  normalize: (value) => value.trim() as DocumentMnemonic,
};
```

Use `collidingIdentity` for both the registry and import service while importing two files with different bytes. Assert the second result has `ARCHIVIST_MNEMONIC_COLLISION` and does not activate, index, or retain the failed source.

- [ ] **Step 2: Run the import tests and confirm RED**

Run:

```bash
npm test -- test/documents/import-service.test.ts test/documents/durable-import.test.ts
```

Expected: duplicate content is not skipped globally and collision failures are not yet explicit.

- [ ] **Step 3: Skip duplicate content before pending creation**

After staging computes `copy.contentHash`, check `findActiveByContentHash` and skip globally duplicated active content before creating a pending row:

```ts
const duplicate = await this.dependencies.registry.findActiveByContentHash(copy.contentHash);
if (duplicate !== undefined) {
  await this.discardStaged(identity);
  staged = false;
  return {
    normalizedName: file.normalizedName,
    outcome: "skipped",
    mnemonic: duplicate.mnemonic,
  };
}
```

Task 1 already passes `mnemonic` to `createPending`. After staging and before activation, require all three values to agree:

```ts
assertHash(finalBytes, created.contentHash);
if (this.dependencies.mnemonics.fromContentHash(created.contentHash) !== created.mnemonic) {
  throw new ImportServiceError({
    code: "ARCHIVIST_MNEMONIC_INTEGRITY_ERROR",
    message: "The document mnemonic could not be verified.",
  });
}
```

The duplicate branch returns the mnemonic from the already registered ready version; it never trusts the newly generated candidate as the public identity.

- [ ] **Step 4: Fail closed and clean collision artifacts**

Add `ARCHIVIST_DOCUMENT_DUPLICATE`, `ARCHIVIST_MNEMONIC_COLLISION`, and `ARCHIVIST_MNEMONIC_INTEGRITY_ERROR` to `publicImportFailures`. Preserve failed-outcome redaction, and assert the existing `failAndClean` or `discardStaged` path removes all source and index artifacts after a collision.

- [ ] **Step 5: Run focused import validation**

Run:

```bash
npm test -- test/documents/import-service.test.ts test/documents/durable-import.test.ts
npm run typecheck
```

Expected: all focused tests and typecheck pass.

- [ ] **Step 6: Commit**

```bash
git add src/documents/import-service.ts test/documents/import-service.test.ts test/documents/durable-import.test.ts test/helpers.ts
git commit -m "feat(documents): assign mnemonics during import"
```

---

### Task 4: Verify mnemonics during recovery

**Files:**

- Modify: `src/documents/recovery-service.ts`
- Modify: `src/app/container.ts`
- Modify: `test/documents/recovery.test.ts`
- Modify: `test/app/container.test.ts`
- Modify: `test/helpers.ts`

**Interfaces:**

- Consumes: mnemonic-bearing incomplete versions from Tasks 1–2.
- Consumes: the shared `ArchivistContainer.mnemonics` identity from Task 2.
- Produces: `RecoveryServiceDependencies.mnemonics`.

- [ ] **Step 1: Write the failing recovery test**

Replace a pending row's mnemonic with a different checksum-valid mnemonic, run recovery, and assert the mismatched version is failed and its staged source and index rows are cleaned.

- [ ] **Step 2: Run focused tests and confirm RED**

Run:

```bash
npm test -- test/documents/recovery.test.ts test/app/container.test.ts
```

Expected: recovery does not yet receive or verify the shared identity.

- [ ] **Step 3: Verify the mnemonic before recovery activation**

Inject `MnemonicIdentity` into recovery. Immediately after the managed-source hash check, add:

```ts
if (mnemonics.fromContentHash(version.contentHash) !== version.mnemonic) {
  throw {
    code: "ARCHIVIST_MNEMONIC_INTEGRITY_ERROR",
    message: "The document mnemonic could not be verified.",
  };
}
```

The existing recovery failure path must mark and clean the incomplete version.

- [ ] **Step 4: Wire the shared identity into recovery**

Pass `container.mnemonics` to the recovery constructor and update direct test construction through `test/helpers.ts`. Do not construct another identity.

- [ ] **Step 5: Run focused recovery validation**

Run:

```bash
npm test -- test/documents/recovery.test.ts test/app/container.test.ts
npm run typecheck
```

Expected: focused tests and typecheck pass.

- [ ] **Step 6: Commit**

```bash
git add src/documents/recovery-service.ts src/app/container.ts test/documents/recovery.test.ts test/app/container.test.ts test/helpers.ts
git commit -m "feat(documents): verify mnemonics during recovery"
```

---

### Task 5: Verify mnemonics during rebuild

**Files:**

- Modify: `src/documents/corpus-admin-service.ts`
- Modify: `src/app/container.ts`
- Modify: `test/documents/corpus-admin.test.ts`
- Modify: `test/app/container.test.ts`
- Modify: `test/helpers.ts`

**Interfaces:**

- Consumes: mnemonic-bearing active versions and `ArchivistContainer.mnemonics` from Tasks 1–2.
- Produces: `CorpusAdminServiceDependencies.mnemonics`.

- [ ] **Step 1: Write the failing rebuild test**

Use a registry test double whose `listManagedActiveVersions()` returns one ready version with a mismatched mnemonic. Assert rebuild fails before replacing index rows:

```ts
const report = await administration.rebuild({ confirmed: true });
expect(report).toMatchObject({
  outcome: "failed",
  errors: [{ code: "ARCHIVIST_REBUILD_FAILED" }],
});
expect(await index.countByVersion(active.versionId)).toBe(originalChunkCount);
```

- [ ] **Step 2: Run focused tests and confirm RED**

Run:

```bash
npm test -- test/documents/corpus-admin.test.ts test/app/container.test.ts
```

Expected: rebuild does not yet receive or verify the shared identity.

- [ ] **Step 3: Verify every active version before index replacement**

Inject `MnemonicIdentity` into corpus administration. Immediately after the first managed-source hash check and before `resetForConfirmedRebuild`, add:

```ts
if (mnemonics.fromContentHash(version.contentHash) !== version.mnemonic) {
  throw {
    code: "ARCHIVIST_MNEMONIC_INTEGRITY_ERROR",
    message: "The document mnemonic could not be verified.",
  };
}
```

Retain the same check after rereading the source during indexing. A mismatch follows the existing redacted `ARCHIVIST_REBUILD_FAILED` report path.

- [ ] **Step 4: Wire the shared identity into corpus administration**

Pass `container.mnemonics` to the corpus administration constructor and update direct test construction through `test/helpers.ts`.

- [ ] **Step 5: Run focused rebuild validation**

Run:

```bash
npm test -- test/documents/corpus-admin.test.ts test/app/container.test.ts
npm run typecheck
```

Expected: focused tests and typecheck pass.

- [ ] **Step 6: Commit**

```bash
git add src/documents/corpus-admin-service.ts src/app/container.ts test/documents/corpus-admin.test.ts test/app/container.test.ts test/helpers.ts
git commit -m "feat(documents): verify mnemonics during rebuild"
```

---

### Task 6: Make mnemonics the public document reference

**Files:**

- Modify: `src/domain/contracts.ts`
- Modify: `src/documents/corpus-admin-service.ts`
- Modify: `src/pi/tools.ts`
- Modify: `test/domain/contracts.test.ts`
- Modify: `test/documents/corpus-admin.test.ts`
- Modify: `test/pi/tools.test.ts`

**Interfaces:**

- Consumes: `ArchivistContainer.mnemonics` and `CorpusRegistry.findActiveByMnemonic()`.
- Changes: `RemovalRequest` from `{ documentIds, confirmed }` to `{ mnemonics, confirmed }`.
- Changes: `RemovalReport` to include `mnemonics: readonly DocumentMnemonic[]` alongside display names.
- Changes: `inspect_document` input to `{ mnemonic: string }`.
- Public tool details expose `mnemonic`, never `documentId` or `activeVersionId`.

- [ ] **Step 1: Write failing public-tool redaction tests**

Add tests that import one fixture and assert:

```ts
expect(listed.details).toMatchObject({
  documents: [{ mnemonic: expect.any(String), displayName: "fixture.md" }],
});
expect(JSON.stringify(listed.details)).not.toMatch(/documentId|versionId|activeVersionId|contentHash/);
expect(listed.content[0]?.text).toContain(`[${mnemonic}] fixture.md`);

await executeTool(tools, "inspect_document", { mnemonic: `  ${mnemonic}\n` });
await executeTool(tools, "remove_documents", { mnemonics: [mnemonic], confirmed: false });
```

Assert invalid-checksum and unknown mnemonics return safe stable codes and no internal IDs.

- [ ] **Step 2: Run focused tests and confirm RED**

Run:

```bash
npm test -- test/domain/contracts.test.ts test/documents/corpus-admin.test.ts test/pi/tools.test.ts
```

Expected: schema and tool failures because public operations still use document IDs.

- [ ] **Step 3: Change public request and report contracts**

Define the removal schema with public strings; checksum validation remains in the service because it needs the frozen identity:

```ts
export const RemovalRequestSchema = Type.Object({
  mnemonics: Type.Immutable(Type.Array(Type.String({ minLength: 1 }), {
    minItems: 1,
    maxItems: 50,
    uniqueItems: true,
  })),
  confirmed: Type.Boolean(),
}, { additionalProperties: false });
```

Add `mnemonics` to `RemovalReportSchema` and every report branch.

- [ ] **Step 4: Resolve public mnemonics inside corpus administration**

For each requested string, call `mnemonics.normalize`, then `registry.findActiveByMnemonic`. Convert resolved versions to internal document IDs only inside the service before calling `deactivateDocuments`. Return normalized mnemonics in preview, success, and cleanup-pending results. Invalid, duplicate-after-normalization, or unknown inputs return the existing redacted administration failure shape.

- [ ] **Step 5: Update public tool rendering**

Change tool behavior as follows:

```ts
// list_documents details
{ mnemonic, displayName, normalizedName, mediaType, chunkCount }

// inspect_document input/details
{ mnemonic: string }
{ mnemonic, displayName, normalizedName, mediaType, chunkCount, state }

// ingest_documents detail items
{ normalizedName, outcome, mnemonic }

// remove_documents details
{ outcome, documentCount, mnemonics, displayNames, codes }
```

Use `container.mnemonics.normalize(params.mnemonic)` before lookup. Put the same safe public fields in model-visible tool text, for example:

```text
[senso-udell-coarb-3389] fixture.md — text/markdown — 3 chunks
```

Import summaries include the mnemonic beside every imported or skipped file; inspect and removal text include the normalized mnemonic beside the display name. Do not include internal IDs in text or details.

- [ ] **Step 6: Run focused public-surface validation**

Run:

```bash
npm test -- test/domain/contracts.test.ts test/documents/corpus-admin.test.ts test/pi/tools.test.ts
npm run typecheck
```

Expected: all focused tests and typecheck pass.

- [ ] **Step 7: Commit**

```bash
git add src/domain/contracts.ts src/documents/corpus-admin-service.ts src/pi/tools.ts test/domain/contracts.test.ts test/documents/corpus-admin.test.ts test/pi/tools.test.ts
git commit -m "feat(tools): use public mnemonic references"
```

---

### Task 7: Carry mnemonics into search evidence

**Files:**

- Modify: `src/retrieval/search-service.ts`
- Modify: `src/evidence/run-store.ts`
- Modify: `test/retrieval/search-service.test.ts`
- Modify: `test/evidence/run-store.test.ts`

**Interfaces:**

- Consumes: active `DocumentSummary.mnemonic` values from Task 1.
- Produces: `SearchResult.mnemonic`, `IssuedEvidence.mnemonic`, and `TrustedIssuedEvidence.mnemonic`.
- Produces: `RunEvidenceStore.getIssuedFromRuns(queryRunIds, evidenceId)` returning the owning run and trusted evidence only when allowed.

- [ ] **Step 1: Write failing search and run-store tests**

Import one document, search it, and assert the trusted mnemonic appears on both the public result and private issued evidence:

```ts
expect(search.results[0]).toMatchObject({ mnemonic });
expect(runs.getIssued(search.queryRunId, search.results[0].evidenceId)).toMatchObject({
  mnemonic,
});
```

Create two runs and assert `getIssuedFromRuns(new Set([firstRun]), secondEvidenceId)` returns `undefined`, while allowing both run IDs returns the second evidence with its owning run.

- [ ] **Step 2: Run search-evidence tests and confirm RED**

Run:

```bash
npm test -- test/retrieval/search-service.test.ts test/evidence/run-store.test.ts
```

Expected: failures because search evidence lacks mnemonics and the run-set lookup does not exist.

- [ ] **Step 3: Carry trusted mnemonics into issued evidence**

Change active-version lookup in `SearchService` to map each active version ID to both display name and mnemonic. Include mnemonic in `SearchResult`, `IssuedEvidence`, and `TrustedIssuedEvidence`:

```ts
return {
  evidenceId: issued.evidenceId,
  mnemonic: issued.mnemonic,
  text: issued.text,
  displayName: issued.displayName,
  heading: issued.headingPath.join(" > "),
};
```

Add:

```ts
getIssuedFromRuns(
  queryRunIds: ReadonlySet<QueryRunId>,
  evidenceId: EvidenceId,
): { readonly queryRunId: QueryRunId; readonly evidence: TrustedIssuedEvidence } | undefined
```

It must consult the private owner map and return a defensive copy only when the owner belongs to the supplied set.

- [ ] **Step 4: Run focused search-evidence validation**

Run:

```bash
npm test -- test/retrieval/search-service.test.ts test/evidence/run-store.test.ts
npm run typecheck
```

Expected: all focused tests and typecheck pass.

- [ ] **Step 5: Commit**

```bash
git add src/retrieval/search-service.ts src/evidence/run-store.ts test/retrieval/search-service.test.ts test/evidence/run-store.test.ts
git commit -m "feat(evidence): bind mnemonics to search evidence"
```

---

### Task 8: Validate evidence across multiple searches

**Files:**

- Modify: `src/evidence/citations.ts`
- Modify: `src/evidence/publication.ts`
- Modify: `src/app/container.ts`
- Modify: `test/evidence/citations.test.ts`
- Modify: `test/evidence/publication.test.ts`

**Interfaces:**

- Consumes: the Task 7 trusted mnemonic evidence and `RunEvidenceStore.getIssuedFromRuns()`.
- Changes: `CitationEvidence` and `ResolvedCitation` gain `mnemonic: DocumentMnemonic`.
- Changes: `CitationValidationRun` becomes `{ searches: readonly SearchResponse[]; evidence: ReadonlyMap<EvidenceId, CitationEvidence> }`.
- Changes: `AnswerSubmission` becomes `{ searches: readonly SearchResponse[]; answer: unknown }`; searches are supplied by application state, never model input.

- [ ] **Step 1: Write failing multi-search validation tests**

Create two successful search responses with different query runs and submit one answer citing both:

```ts
const answer: GroundedAnswer = {
  status: "grounded",
  sections: [{
    heading: "Answer",
    claims: [{
      text: "Both searches support this claim.",
      citations: [
        { evidenceId: first.evidenceId, quote: first.text },
        { evidenceId: second.evidenceId, quote: second.text },
      ],
    }],
  }],
  limitations: [],
};
const published = await answers.submit({ searches: [firstSearch, secondSearch], answer });
expect(published.status).toBe("grounded");
```

Add a negative test where the second evidence ID belongs to a run omitted from `searches`; expect `ARCHIVIST_CITATION_EVIDENCE_INVALID`. In the citation-unit test, assert both resolved citations retain their trusted mnemonics.

- [ ] **Step 2: Run focused tests and confirm RED**

Run:

```bash
npm test -- test/evidence/citations.test.ts test/evidence/publication.test.ts
```

Expected: failures because citation validation and publication accept only one run.

- [ ] **Step 3: Validate the union of current-request searches**

Refactor citation validation to accept `searches`. A cited evidence ID is valid when one successful search contains the same evidence ID, text, display name, and mnemonic as the trusted evidence map.

Apply these status rules:

```ts
const successes = searches.filter((search) => search.kind === "success");
// no successful searches -> only retrieval_error is claim-free and valid
// at least one successful search -> retrieval_error is invalid
// no_evidence -> every successful search must have zero results
// factual statuses -> every citation must resolve through a successful search
```

- [ ] **Step 4: Publish from the trusted search set**

Remove the dormant single-query trace requirement from `AnswerPublicationService`. Validate the answer schema, build the allowed run set from `input.searches`, resolve every citation with `getIssuedFromRuns`, and call the multi-search citation validator. Keep deadline checks for the owning run of each cited evidence. Do not accept query-run IDs from model-controlled tool parameters.

- [ ] **Step 5: Run focused validation**

Run:

```bash
npm test -- test/evidence/citations.test.ts test/evidence/publication.test.ts
npm run typecheck
```

Expected: focused tests and typecheck pass.

- [ ] **Step 6: Commit**

```bash
git add src/evidence/citations.ts src/evidence/publication.ts src/app/container.ts test/evidence/citations.test.ts test/evidence/publication.test.ts
git commit -m "feat(evidence): validate citations across searches"
```

---

### Task 9: Render compact mnemonic citations

**Files:**

- Modify: `src/evidence/render.ts`
- Modify: `test/evidence/render.test.ts`
- Modify: `test/evidence/publication.test.ts`

**Interfaces:**

- Consumes: mnemonic-bearing `ResolvedCitation` values from Task 8.
- Produces: compact `[mnemonic]` labels with each mnemonic shown once per claim.

- [ ] **Step 1: Write the failing compact-rendering tests**

Publish one claim with evidence from two documents and assert both labels appear. Then publish a claim with two distinct evidence bindings from one document and assert its label appears exactly once while both validated citations remain in the structured answer.

```ts
expect(rendered).toContain(`[${firstMnemonic}]`);
expect(rendered).toContain(`[${secondMnemonic}]`);
expect(rendered.match(new RegExp(`\\[${sharedMnemonic}\\]`, "g"))).toHaveLength(1);
expect(rendered).not.toContain("Source:");
```

- [ ] **Step 2: Run rendering tests and confirm RED**

Run:

```bash
npm test -- test/evidence/render.test.ts test/evidence/publication.test.ts
```

Expected: rendering still emits verbose `Source:` lines and repeats same-document labels.

- [ ] **Step 3: Render one compact label per mnemonic per claim**

Keep hidden line coordinates and exact bindings on `ResolvedCitation`, but replace visible source lines with:

```ts
const labels = [...new Set(
  claim.citations.map((citation) => `[${citation.resolved.mnemonic}]`),
)];
lines.push([claim.text, ...labels].join(" "));
```

Retain existing fixed limitation text and section formatting.

- [ ] **Step 4: Run focused rendering validation**

Run:

```bash
npm test -- test/evidence/render.test.ts test/evidence/publication.test.ts
npm run typecheck
```

Expected: focused tests and typecheck pass.

- [ ] **Step 5: Commit**

```bash
git add src/evidence/render.ts test/evidence/render.test.ts test/evidence/publication.test.ts
git commit -m "feat(evidence): render compact mnemonic citations"
```

---

### Task 10: Own current-request publication state in runtime

**Files:**

- Create: `src/pi/publication-turn.ts`
- Create: `test/pi/publication-turn.test.ts`
- Modify: `src/pi/runtime.ts`
- Modify: `test/pi/runtime.test.ts`

**Interfaces:**

- Produces: `PublicationTurn.reset()`, `recordSearch(search)`, `searches()`, `hasSearches()`, `accept(rendered)`, `pendingRendering()`, and `complete()`.
- Produces: one `PublicationTurn` owned by each Archivist runtime and exposed as `runtime.services.publicationTurn`.

- [ ] **Step 1: Write failing publication-turn tests**

Test reset, defensive search snapshots, and one pending rendering:

```ts
const turn = new PublicationTurn();
turn.recordSearch(firstSearch);
turn.recordSearch(secondSearch);
expect(turn.hasSearches()).toBe(true);
expect(turn.searches().map((search) => search.queryRunId)).toEqual([firstRun, secondRun]);
turn.accept("Validated answer. [senso-udell-coarb-3389]");
expect(turn.pendingRendering()).toBe("Validated answer. [senso-udell-coarb-3389]");
turn.complete();
expect(turn.pendingRendering()).toBeUndefined();
turn.reset();
expect(turn.searches()).toEqual([]);
```

- [ ] **Step 2: Run the state tests and confirm RED**

Run:

```bash
npm test -- test/pi/publication-turn.test.ts test/pi/runtime.test.ts
```

Expected: `PublicationTurn` and runtime-owned publication state do not exist.

- [ ] **Step 3: Implement the state object**

Store only the current request's trusted `SearchResponse[]` and optional validated rendering. Return copied arrays and reject a second `accept()` until `complete()` or `reset()`.

- [ ] **Step 4: Own and reset the state in runtime**

Create one `PublicationTurn` per Archivist runtime, expose it as `runtime.services.publicationTurn`, and reset it beside the existing search gate on session replacement. Record one search in the runtime test, call `runtime.newSession()`, and assert `runtime.services.publicationTurn.searches()` is empty.

- [ ] **Step 5: Run focused state validation**

Run:

```bash
npm test -- test/pi/publication-turn.test.ts test/pi/runtime.test.ts
npm run typecheck
```

Expected: focused tests and typecheck pass.

- [ ] **Step 6: Commit**

```bash
git add src/pi/publication-turn.ts test/pi/publication-turn.test.ts src/pi/runtime.ts test/pi/runtime.test.ts
git commit -m "feat(pi): scope publication state to user requests"
```

---

### Task 11: Restore `submit_grounded_answer`

**Files:**

- Modify: `src/pi/tools.ts`
- Modify: `src/pi/runtime.ts`
- Modify: `test/pi/tools.test.ts`
- Modify: `test/pi/runtime.test.ts`

**Interfaces:**

- Consumes: the Task 10 runtime-owned `PublicationTurn`.
- Changes: `createArchivistTools(container, searchGate, publicationTurn)`.
- Produces: active `submit_grounded_answer` using `AnswerSchema` directly as its model-controlled parameters.
- Runtime active tool count increases from 12 to 13.

- [ ] **Step 1: Write failing tool-flow tests**

Assert that each actual `search_corpus` response is recorded. Submit one answer using evidence from two recorded searches and assert the result is non-terminal and compact:

```ts
expect(result.content).toEqual([
  { type: "text", text: "Answer validated. Present the validated answer now." },
]);
expect(result.details).toEqual({ kind: "validated_final", status: "grounded" });
expect(result.terminate).not.toBe(true);
expect(turn.pendingRendering()).toContain(`[${mnemonic}]`);
```

Assert the model-facing schema has `status`, `sections`, and `limitations`, but no `queryRunId`, `queryRunIds`, or `mnemonic` property.

- [ ] **Step 2: Run tool tests and confirm RED**

Run:

```bash
npm test -- test/pi/tools.test.ts test/pi/runtime.test.ts
```

Expected: the historical tool is absent and searches are not recorded in publication state.

- [ ] **Step 3: Record searches and restore the tool**

Pass `runtime.services.publicationTurn` to `createArchivistTools`. After every actual search response, call `publicationTurn.recordSearch(searched)`. Restore `submit_grounded_answer` with `AnswerSchema` parameters:

```ts
const published = await container.answers.submit({
  searches: publicationTurn.searches(),
  answer: params,
});
publicationTurn.accept(published.rendered);
return result(
  "Answer validated. Present the validated answer now.",
  { kind: "validated_final" as const, status: published.status },
);
```

Validation errors remain redacted and do not set pending rendering. The successful result is not terminating. Update `search_corpus` and `read_evidence` text/details to include `Citation: [${mnemonic}]` before the evidence ID.

- [ ] **Step 4: Run focused tool validation**

Run:

```bash
npm test -- test/pi/tools.test.ts test/pi/runtime.test.ts
npm run typecheck
```

Expected: focused tests and typecheck pass.

- [ ] **Step 5: Commit**

```bash
git add src/pi/tools.ts src/pi/runtime.ts test/pi/tools.test.ts test/pi/runtime.test.ts
git commit -m "feat(pi): restore grounded answer submission"
```

---

### Task 12: Implement the publication guard

**Files:**

- Create: `src/pi/publication-guard.ts`
- Create: `test/pi/publication-guard.test.ts`

**Interfaces:**

- Consumes: the Task 10 `PublicationTurn` shared with tools.
- Produces: `finalizePublicationMessage(turn, message)` as a pure finalized-assistant transformation.
- Produces: `createPublicationGuard(turn): InlineExtension` using Pi's supported `message_end` replacement hook.

- [ ] **Step 1: Write failing pure guard tests**

Cover three finalized assistant messages:

```ts
// A submission call with draft prose retains the tool call and removes text.
expect(finalizePublicationMessage(turn, submissionMessageWithText)).toEqual(
  submissionMessageWithoutText,
);

// A pending validated rendering replaces the next assistant response exactly.
turn.accept("Canonical answer. [senso-udell-coarb-3389]");
expect(finalizePublicationMessage(turn, arbitraryAssistantText).content).toEqual([
  { type: "text", text: "Canonical answer. [senso-udell-coarb-3389]" },
]);

// Direct prose after a recorded search becomes one safe failure.
expect(finalizePublicationMessage(turn, directUnsubmittedAnswer).content).toEqual([
  { type: "text", text: "Archivist could not publish a validated answer." },
]);
```

Also assert that assistant messages containing ordinary tool calls remain unchanged, and user messages reset the turn.

- [ ] **Step 2: Run the guard test and confirm RED**

Run:

```bash
npm test -- test/pi/publication-guard.test.ts
```

Expected: failure because the publication guard does not exist.

- [ ] **Step 3: Implement the guard as one trusted inline extension**

Implement the five rules below in the pure `finalizePublicationMessage` function. Create an `InlineExtension` named `archivist-publication-guard` with `hidden: true`; its `message_end` handler delegates to that function.

1. ignore non-assistant messages;
2. when `pendingRendering()` exists, replace the entire assistant content with that rendering and call `complete()`;
3. when the assistant contains `submit_grounded_answer`, remove text blocks but retain that tool call;
4. leave other tool-calling assistant messages unchanged;
5. when searches exist and a tool-free assistant response appears without publication, replace it with the fixed safe failure.

Use `message_start` for user messages and `session_start` to call `turn.reset()`.

- [ ] **Step 4: Run focused guard validation**

Run:

```bash
npm test -- test/pi/publication-guard.test.ts
npm run typecheck
```

Expected: guard tests and typecheck pass.

- [ ] **Step 5: Commit**

```bash
git add src/pi/publication-guard.ts test/pi/publication-guard.test.ts
git commit -m "feat(pi): guard validated answer publication"
```

---

### Task 13: Allow one trusted guard in the isolated resource loader

**Files:**

- Modify: `src/pi/resources.ts`
- Modify: `test/pi/resources.test.ts`

**Interfaces:**

- Consumes: `createPublicationGuard(turn)` from Task 12.
- Changes: `createArchivistResourceLoader` accepts `trustedExtensions: readonly InlineExtension[] = []` while all ambient resource categories remain disabled.

- [ ] **Step 1: Write the failing resource-isolation test**

Create a turn and pass `[createPublicationGuard(turn)]` to the resource loader. Assert that exactly that hidden guard loads while ambient extensions, skills, prompts, themes, and context files remain absent.

- [ ] **Step 2: Run the resource test and confirm RED**

Run:

```bash
npm test -- test/pi/resources.test.ts
```

Expected: the current hand-built loader cannot accept the trusted guard.

- [ ] **Step 3: Support explicit trusted inline extensions**

Replace the hand-built empty extension runtime with `DefaultResourceLoader` configured as:

```ts
const loader = new DefaultResourceLoader({
  cwd,
  agentDir,
  settingsManager,
  noExtensions: true,
  noSkills: true,
  noPromptTemplates: true,
  noThemes: true,
  noContextFiles: true,
  extensionFactories: trustedExtensions,
  agentsFilesOverride: () => ({
    agentsFiles: [{ path: policyPath, content: policy }],
  }),
  systemPromptOverride: () => undefined,
  appendSystemPromptOverride: () => [],
});
await loader.reload();
```

Keep the secure, no-follow bundled-policy read. The default empty array preserves current runtime behavior until Task 14 explicitly supplies the guard.

- [ ] **Step 4: Run focused resource validation**

Run:

```bash
npm test -- test/pi/resources.test.ts
npm run typecheck
```

Expected: focused tests and typecheck pass; no ambient resource appears.

- [ ] **Step 5: Commit**

```bash
git add src/pi/resources.ts test/pi/resources.test.ts
git commit -m "feat(pi): allow trusted bundled extensions"
```

---

### Task 14: Wire the guard into runtime and policy

**Files:**

- Modify: `src/pi/runtime.ts`
- Modify: `resources/main-agent/AGENTS.md`
- Modify: `test/pi/runtime.test.ts`
- Modify: `test/pi/session-compat.test.ts`

**Interfaces:**

- Consumes: the Task 10 runtime-owned `PublicationTurn`, Task 11 submission tool, Task 12 guard, and Task 13 trusted-extension loader parameter.
- Produces: one shared turn used by tools and the bundled publication guard.

- [ ] **Step 1: Write failing runtime and policy tests**

Assert runtime loads exactly the hidden bundled guard and exposes exactly 13 tools, including `submit_grounded_answer`:

```ts
expect(runtime.session.getActiveToolNames()).toContain("submit_grounded_answer");
expect(runtime.session.getActiveToolNames()).toHaveLength(13);
const loadedExtensions = runtime.session.resourceLoader.getExtensions().extensions;
expect(loadedExtensions).toHaveLength(1);
expect(loadedExtensions[0]?.hidden).toBe(true);
expect(loadedExtensions[0]?.handlers.get("message_end")).toHaveLength(1);
```

Keep the historical-session fixture and assert it loads an older submission call without rewriting stored history.

- [ ] **Step 2: Run focused integration tests and confirm RED**

Run:

```bash
npm test -- test/pi/runtime.test.ts test/pi/session-compat.test.ts
```

Expected: runtime does not yet pass the bundled guard to the loader and policy does not list the tool.

- [ ] **Step 3: Share the runtime-owned turn with the guard**

Pass the Task 10 local `publicationTurn` to `createPublicationGuard(publicationTurn)`, supply the result through Task 13's `trustedExtensions` argument, and expose that same object as `runtime.services.publicationTurn`. Keep the Task 10 reset beside the search-gate reset on session replacement.

- [ ] **Step 4: Update the bundled operating policy**

List `submit_grounded_answer` as the thirteenth allowed tool and add:

```md
For a corpus question, search and read evidence as needed, then call
`submit_grounded_answer` with structured claims and exact issued evidence
quotes. Do not write answer prose before that call. After validation, present
only the validated answer supplied by Archivist. Evidence from earlier user
requests is not valid for the current answer.
```

Do not restore the old synthetic correction text.

- [ ] **Step 5: Run focused runtime validation**

Run:

```bash
npm test -- test/pi/runtime.test.ts test/pi/session-compat.test.ts
npm run typecheck
```

Expected: focused tests and typecheck pass.

- [ ] **Step 6: Commit**

```bash
git add src/pi/runtime.ts resources/main-agent/AGENTS.md test/pi/runtime.test.ts test/pi/session-compat.test.ts
git commit -m "feat(pi): wire validated answer guard"
```

---

### Task 15: Complete end-to-end and public documentation coverage

**Files:**

- Modify: `test/e2e/secure-vertical-slice.test.ts`
- Modify: `test/release/layer-1-contract.test.ts`
- Modify: `README.md`
- Modify: `docs/layer-1.md`
- Modify: `docs/layer-2.md`

**Interfaces:**

- Consumes: all completed storage, lifecycle, evidence, tool, and runtime interfaces.
- Produces: one offline fresh-corpus acceptance test and updated public contract documentation.

- [ ] **Step 1: Add the failing end-to-end acceptance case**

Build a fresh offline corpus with two documents, perform two searches in one `PublicationTurn`, submit claims citing evidence from both, and run the publication guard's finalization path. Assert:

```ts
expect(finalAssistant.role).toBe("assistant");
expect(finalText).toContain(`[${firstMnemonic}]`);
expect(finalText).toContain(`[${secondMnemonic}]`);
expect(finalText).not.toMatch(/ev_|run_|doc_|ver_|Source:/);
expect(visibleAssistantAnswers).toHaveLength(1);
```

Also assert that the tool result text is only `Answer validated. Present the validated answer now.` and not the full rendered answer.

- [ ] **Step 2: Run the acceptance and release tests and confirm RED**

Run:

```bash
npm test -- test/e2e/secure-vertical-slice.test.ts test/release/layer-1-contract.test.ts
```

Expected: release-document assertions fail until documentation names the mnemonic surfaces and restored tool.

- [ ] **Step 3: Update public documentation minimally**

Document only these user-visible facts:

- document versions use three-word/four-digit mnemonic references;
- public tools accept/display mnemonics instead of internal IDs;
- search results provide mnemonic citation labels;
- corpus answers are validated through `submit_grounded_answer` and appear once as a normal assistant response;
- a schema-v2 corpus requires manual deletion and fresh ingestion.

Remove statements that `submit_grounded_answer` is inactive or that normal prose after retrieval is the publication path. Keep historical superpowers documents unchanged.

- [ ] **Step 4: Run focused acceptance validation**

Run:

```bash
npm test -- test/e2e/secure-vertical-slice.test.ts test/release/layer-1-contract.test.ts
```

Expected: both files pass.

- [ ] **Step 5: Run proactive diagnostics**

Run LSP diagnostics on every changed TypeScript file and fix all errors before the full suite.

- [ ] **Step 6: Run full verification**

Run:

```bash
npm run check
```

Expected: typecheck, all offline tests, and build pass. Only the existing Node SQLite experimental warnings may appear.

- [ ] **Step 7: Review the final diff for public-ID leaks**

Run:

```bash
rg -n 'documentId|versionId|activeVersionId|contentHash' src/pi/resources.ts src/pi/tools.ts resources/main-agent/AGENTS.md README.md docs/layer-1.md docs/layer-2.md
git diff --check
git status --short
```

Expected: no public tool text/details or documentation exposes internal IDs; any implementation-only matches are reviewed and justified.

- [ ] **Step 8: Commit**

```bash
git add test/e2e/secure-vertical-slice.test.ts test/release/layer-1-contract.test.ts README.md docs/layer-1.md docs/layer-2.md
git commit -m "docs: publish mnemonic citation workflow"
```

- [ ] **Step 9: Request final code review**

Use the `code-reviewer` profile to review the complete implementation against `docs/superpowers/specs/2026-08-06-mnemonic-citation-system-design.md`. Resolve all material findings, rerun `npm run check`, and record the final evidence before merging.

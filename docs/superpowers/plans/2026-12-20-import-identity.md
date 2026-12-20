# Import Identity and Batch Labels Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. The user chose **subagent-driven development**.

**Goal:** Import independent documents even when filenames match, label batches, and replace only the exact active version and input the user previewed.

**Architecture:** Schema 4 is fresh-corpus-only: SQLite tracks versions, labels and lifecycle; LanceDB remains the index; ordinary files remain under stable document directories. Reuse durable cleanup and verified activation, with the active-version precondition stored with the pending version and checked by the registry in the activation transaction.

**Tech Stack:** TypeScript, Node `>=22.19.0`, `node:sqlite`, LanceDB, TypeBox, Vitest, Pi `0.84.1`, Docling, deterministic fake embeddings.

**Spec:** `docs/superpowers/specs/2026-12-20-import-identity-design.md`; read with `docs/superpowers/specs/2026-12-20-cross-platform-file-storage-design.md` (storage contract and Follow-on) and the approved Windows limits in `docs/superpowers/plans/2026-12-20-file-publication-recovery-progress.md`.

## Global Constraints

- Product baseline: local `main` at `91957a2`; the approved design-only descendant `069bd73` carries the import spec. Use an isolated checkout of that product baseline plus the approved docs. Never open an installed, real, or shared corpus. Use separate checkout/dependency/temp directories on native Windows and Debian WSL (WSL-native filesystem, not `/mnt/c`).
- “Reject prior, future, or invalid existing registries safely before making corpus changes; never initialize over them.” No migration, deletion, automatic rebuild, schema downgrade, new dependencies, or index/profile version bumps. An old *profile* fixture in a fresh schema-4 registry is not an old registry.
- “Keep no-overwrite publication, identity checks, file flush, Linux directory flush, occupied-destination protection, and fail-closed evidence verification.” Keep existing Windows regular-file flush; process termination does not demonstrate equivalent power-loss durability. Recovery and cleanup remain bounded to 25 each; reopen only after the writer has stopped, as in the existing recovery contract. No version archive or reservation of retired citation IDs.
- Keep batch confirmation separate: more than 10 selected files, up to 250 files and 100 MiB. Keep existing text/Markdown inputs and general-purpose Pi tools. No raw-file tool, private paths or internal document/version IDs in public results. Preview is an application confirmation, not same-OS-user authorization.
- “Use disposable data, Pi `0.84.1`, fake embeddings and offline Docling as applicable.” No live credentials, provider charges, push, install into the user's environment, or wider release work.

## Review Focus

- Task 1: a WAL-mode prior registry with a missing profile must not acquire or change a sidecar, mode, or corpus artifact during refusal.
- Task 3: a second replacement may reach activation first; even an indexed loser reopened later must not retire the winner.
- Task 4: equal, long, or Windows-reserved display names must not collide or alter cleanup's ability to find one version without touching its sibling.
- Task 10: a citation ID can recur and a different path can contain identical candidate bytes; neither makes a prior confirmation valid.
- Task 5: a generated label must not reuse a retained failed/superseded version's label, and a skip-only batch must not consume the next suffix.

---

## File map and execution contract

| Files | Responsibility |
|---|---|
| `src/config/layout.ts`, `src/config/profile.ts`, `src/app/container.ts`, `src/storage/registry.ts` | Resolve and refuse before mutations, guard fresh startup, own SQLite lifecycle transactions. |
| `src/domain/contracts.ts`, `src/documents/import-request.ts`, `src/documents/import-service.ts` | Durable metadata and tool shape, input selection, batch handling, verified adds and replacement preview/confirmation. |
| `src/documents/managed-source.ts`, `src/documents/cleanup-service.ts`, `src/documents/recovery-service.ts` | Deterministic source locator, staging handoff, bounded recovery. Keep read/rebuild/search callers using the same two-ID source interfaces. |
| `src/pi/tools.ts`, `resources/main-agent/AGENTS.md`, `README.md`, `docs/layer-2.md` | Public workflow, terminal tool behavior, fresh-corpus/no-migration notice. |
| `src/evaluation/scifact-setup.ts` | Keep exact manifest matching; no name lookup that picks one arbitrary active document. |
| `test/helpers.ts`, task-local tests below, `test/fixtures/interrupted-replacement.ts` | Disposable fixture schema/metadata, real storage and deterministic failure boundaries. |

**Recorded Windows baseline (fresh worktree, Node `22.24.0`):** `npm ci --offline --no-audit --no-fund` passed. `npm test -- test/documents/import-request.test.ts test/documents/durable-import.test.ts test/documents/recovery.test.ts test/storage/registry-lifecycle.test.ts test/e2e/durable-ingestion.test.ts --maxWorkers=1` passed: **107 passed, 3 skipped**. Reuse this evidence; do not rerun these baseline commands. Shared Git attributes already keep `resources/random-words-v2.txt` at LF; no attributes or wordlist change is needed.

- [ ] Reuse the existing isolated `feature/import-identity` worktree; use a separate Debian snapshot as in the [baseline ledger](2026-12-20-import-identity-progress.md). Run `npm ci` only where dependencies are missing.
- [ ] Verify `git status --short`, `git diff --name-status 91957a2 HEAD`, `node --version`, `npm --version`, `uv --version`, and `npm ls @earendil-works/pi-coding-agent --depth=0` separately on each OS.
- [ ] Record the product base, actual execution-base SHA (including approved docs), runtime/tool versions, the supplied Windows evidence above and remaining baseline results in `docs/superpowers/plans/2026-12-20-import-identity-progress.md`.
- [ ] Provision the locked Docling environment/cache separately, without provider credentials or installed-app changes.

The controller gives one task at a time to a fresh implementer and then fresh spec and code-quality reviewers. Use the latest available stable `openai-codex` family per project policy (Sol for final/risky review). Run RED then GREEN where listed; record commands, failure assertion, counts/skips, task SHA(s), reviewer verdict and dispositions per task in the ledger. Stage only task-owned files (`git add -- <paths from Files and amended callers>`); verify `git status --short` before handoff. Task commits are instructions for later execution, not for the plan author.

**Cutover invariant:** Through Task 9, `documents.normalized_name` stays unique and no new replacement route is exposed. Task 10 removes basename authority and makes explicit confirmation the only replacement route. Until Task 11 drops name uniqueness, independent same-name adds fail closed at the existing constraint; this is a private, non-release checkpoint. Never enable nonunique names while basename-driven replacement remains reachable. Tasks 3, 5 and 11 update both DDL and Task 1's format gate. Intermediate schema-4 fixtures are disposable, not compatible trial releases.

### Task 1: Refuse existing incompatible or invalid registries without writes

**Files:** Modify `src/config/layout.ts`, `src/app/container.ts`, `src/storage/registry.ts`; test `test/config/layout.test.ts`, `test/app/container.test.ts`, `test/storage/registry.test.ts`, `test/storage/registry-lifecycle.test.ts`; fixture `test/helpers.ts` if shared.

**Interfaces:** `resolveLayout(home: string): ArchivistLayout` (no writes); existing `createLayout(home: string): Promise<ArchivistLayout>`; `SqliteCorpusRegistry.preflight(path: string): Promise<"absent" | "current">`; existing `SqliteCorpusRegistry.open(path: string, mnemonics: MnemonicIdentity, initialFingerprint?: IndexFingerprint): Promise<SqliteCorpusRegistry>`.

- [ ] Write `refuses existing registry without mutating the corpus` in `test/app/container.test.ts` (`it.each`: schema 3 with `normalized_name UNIQUE`, future 5, empty file, garbage, SQLite missing `schema_meta`, current marker missing a required table, and absent main with a sidecar; vary absent/present profile). Use raw `DatabaseSync` in temp paths, source/index sentinels, an omitted managed directory, and a Debian mode the old opener would repair. Include schema-3 WAL with `wal_autocheckpoint=0` and the writer connected but idle through comparison. Assert recursive bytes, entries and POSIX modes (not atime), no layout writes/Lance open/recovery, `ARCHIVIST_REGISTRY_SCHEMA_INCOMPATIBLE` for prior/future and `ARCHIVIST_REGISTRY_ERROR` for invalid. Assert direct `open(..., initialFingerprint)` refuses without touching DB/sidecars; update corrupt/no-profile spy to expect no `open` call. Keep a valid WAL reopen control and assert `version: 4` in `test/storage/registry.test.ts`.
- [ ] **RED:** `npm test -- test/app/container.test.ts -t "refuses existing registry without mutating the corpus"` → old opener accepts schema 3, initializes an invalid file, or mutates corpus state.
- [ ] Capture a snapshot for registry preflight. Refuse absent main with sidecars. Copy verified regular main/WAL/rollback journal under SQLite names into private `mkdtemp` outside the corpus; omit `-shm`. Bracket the copy with bigint identity/size/mtime/ctime and sidecar-presence checks; retry a changing snapshot at most once and reject unsafe entries. `readOnly` is not a WAL `-shm` guarantee and `immutable=1` can ignore committed WAL state.
- [ ] Validate format only in scratch: allow SQLite replay there and check the single schema marker, required objects/columns/constraints, and fingerprint singleton. Schema 4 initially retains the current layout shape. Close the scratch DB and remove only that temporary directory. No writable `DatabaseSync`, chmod, `journal_mode`, DDL or sidecar repair in the corpus on refusal.
- [ ] Guard standalone `open` with preflight unless it already has still-matching validated file-set identity. Accepted registries keep existing permissions, containment and WAL without repair DDL.
- [ ] Wire container refusal before `createLayout`, config/profile, Lance and recovery. Extract `resolveLayout` with existing containment checks including registry parents; reuse preflight evidence only while identity matches, not a second whole snapshot. Keep errors stable and redacted.
- [ ] Check fresh-start convergence with the existing `test/storage/registry-lifecycle.test.ts` and `test/app/container.test.ts` controls.
- [ ] If empty-file refusal introduces a convergence race, publish an initialized same-directory temp DB without overwrite and accept the validated winner (Task 2 owns the wider fresh-start rules).
- [ ] **GREEN:** `npm test -- test/config/layout.test.ts test/app/container.test.ts test/storage/registry.test.ts test/storage/registry-lifecycle.test.ts` → refusals, valid opens and concurrent fresh convergence pass.
- [ ] Measure snapshot overhead on a disposable fixture; surface substantial startup I/O or infrastructure before proceeding.
- [ ] Run `npm run typecheck` → exit 0.
- [ ] Commit `refuse incompatible registries before corpus writes`.

### Task 2: Guard fresh startup with or without an existing profile

**Files:** Modify `src/config/profile.ts` and `src/app/container.ts` as needed; test `test/config/profile.test.ts`, `test/app/container.test.ts`, `test/storage/registry-lifecycle.test.ts`.

**Interfaces:** Use Task 1's layout and registry preflight; keep the existing profile and open signatures.

- [ ] Test no-registry startup with a present profile and a nonempty source tree or index tree: refuse without touching existing state or initializing. Keep no-profile refusal controls for both trees; verify a valid profile with both trees empty can complete fresh bootstrap, including concurrent fresh open and normal ready/blocked profile cases.
- [ ] **RED:** `npm test -- test/config/profile.test.ts test/app/container.test.ts` → the present-profile guard admits a nonempty tree.
- [ ] Extend the existing profile freshness guard to enforce the no-init rule for both source/index trees even when the profile already exists. Preserve valid empty bootstrap and Task 1's ordering; do not treat an existing empty DB as fresh.
- [ ] **GREEN:** `npm test -- test/config/layout.test.ts test/config/profile.test.ts test/app/container.test.ts test/storage/registry.test.ts test/storage/registry-lifecycle.test.ts` → refusal, fresh/concurrent fresh and ready/blocked profile cases pass.
- [ ] Run `npm run typecheck` → exit 0.
- [ ] Commit `guard fresh corpus bootstrap with existing profiles`.

### Task 3: Persist and enforce the replacement activation precondition

**Files:** Modify `src/storage/registry.ts`, `src/domain/contracts.ts`, `src/documents/import-service.ts`; test `test/storage/registry-lifecycle.test.ts`, `test/documents/recovery.test.ts`, `test/helpers.ts`.

**Interfaces:** Existing `NewDocumentVersion.expectedActiveVersionId?: VersionId`, `CorpusRegistry.createPending(input: NewDocumentVersion): Promise<PendingDocumentVersion>`, `activateReady(versionId: VersionId): Promise<ActivationResult>`; `ARCHIVIST_REPLACEMENT_STALE` = `The replacement preview is stale; choose the current citation ID and preview again.`

- [ ] Add `rejects a verified indexed replacement after a competing activation and reopen` in registry lifecycle: verify two pending replacements for the same expected active version, activate one, reopen and require `activateReady(loser.versionId)` to reject with `ARCHIVIST_REPLACEMENT_STALE`, winner still active, no cleanup record for winner. Assert stale pending creation doesn't change existing names. In recovery seed a valid indexed loser and expect `listActiveVersionIds()` to equal `[winner.versionId]`, counts `{ incompleteVersionCount: 0, pendingCleanupCount: 0 }` and `embeddingProvider.calls` to be `0` before searching. Do not require the retired expected row to exist.
- [ ] **RED:** `npm test -- test/storage/registry-lifecycle.test.ts -t "rejects a verified indexed replacement after a competing activation and reopen"` → stale candidate activates.
- [ ] Implement nullable `document_versions.expected_active_version_id` (no FK; NULL expects no active version). Keep creation-time check; compare the document's pointer inside `activateReady`'s `BEGIN IMMEDIATE`, before ready/pointer/retirement changes. Keep verification, fingerprint, profile and expected-chunk formats. Route stale failures through existing import/recovery cleanup, never retarget. Leave filename uniqueness and lookup intact for Task 10.
- [ ] **GREEN:** `npm test -- test/storage/registry.test.ts test/storage/registry-lifecycle.test.ts test/documents/recovery.test.ts test/documents/durable-import.test.ts` → no activation for stale/invalid work.
- [ ] Run `npm run typecheck` → exit 0.
- [ ] Commit `persist and enforce the replacement activation precondition`.

### Task 4: Retain recognizable, portable names without changing cleanup

**Files:** Modify `src/documents/managed-source.ts`, `src/documents/import-service.ts`; test `test/documents/managed-source.test.ts`, `test/documents/durable-import.test.ts`.

**Interfaces:** `newManagedVersionId(displayName: string): VersionId` exported from `src/documents/managed-source.ts`. `ManagedSourceStore` and `CorpusRegistry.createPending` signatures stay unchanged here.

- [ ] In `creates recognizable portable version IDs`, assert `Notes.md` → `Notes--<uuid>`, distinct after case folding, `CON.md` → `CON--<uuid>`, `bad<>:name .md` → `bad_name--<uuid>`, unrepresentable stem → `document--<uuid>`, and long stems at most 48 ASCII characters before `--`. Stage/finalize/read/discard with a sibling and occupied destination, both preserved by cleanup. In durable import assert a real managed basename starts with `Notes--`.
- [ ] **RED:** `npm test -- test/documents/managed-source.test.ts -t "creates recognizable portable version IDs"` → missing generator.
- [ ] Implement the version ID: strip display basename's final extension, normalize NFC, replace runs outside `[A-Za-z0-9_-]` with `_`, trim leading/trailing `_`/`-`, cap at 48 and trim again, fallback `document`, append `--${randomUUID()}`. Keep UUID document folders; verify ID/path validators; use target display name on replacement and actual source media type for extension. Preserve existing two-ID bounded extension probes, including scheduled orphan-stage cleanup, no-clobber/flush and collision-record boundary. No pre-pending journaling, scans, new recovery windows or second naming schema.
- [ ] **GREEN:** `npm test -- test/documents/managed-source.test.ts test/documents/durable-import.test.ts test/documents/recovery.test.ts test/e2e/durable-ingestion.test.ts --maxWorkers=1` → passes with applicable platform skips.
- [ ] Run `npm run typecheck` → exit 0.
- [ ] Commit `retain recognizable names for managed files`.

### Task 5: Allocate one durable label per importing batch

**Files:** Modify `src/domain/contracts.ts`, `src/storage/registry.ts`, `src/documents/import-service.ts`; test `test/storage/registry-lifecycle.test.ts`, `test/documents/durable-import.test.ts`, `test/domain/contracts.test.ts`, `test/helpers.ts`, and typed fixture callers found by `git grep -n -E 'createPending\(|DocumentSummary|ReadyDocumentVersion' -- test`.

**Interfaces:** `ImportRequestSchema.batchLabel?: string` (nonempty; preserve exact string). `ImportBatchLabel = { readonly kind: "supplied"; readonly label: string } | { readonly kind: "generated"; readonly batchId: string; readonly base: string; readonly allocatedLabel?: string }`; required `NewDocumentVersion.batch: ImportBatchLabel`. `PendingDocumentVersion extends Omit<NewDocumentVersion, "batch">` with `state` and `batchLabel: string`; `ReadyDocumentVersion` inherits it. Keep `createPending` signature.

- [ ] Add `allocates generated labels transactionally across connections and reopen` in registry lifecycle: fixed base `Import 2026-12-20T12:00:00.000Z` with a retained explicit base label, two pre-opened connections (child/barrier if needed for busy writer), labels `base + " (2)"` and `base + " (3)"` as a set. Same batch keeps its label even if an earlier suffix frees up; failed/superseded rows block reuse until cleanup; reopen/allocate and demonstrate reuse after removal. Two supplied `"  Q4 Notes  "` labels persist verbatim. If all earlier batch rows are gone, test reuse when free and `ARCHIVIST_IMPORT_FAILED` if a different batch claims that label.
- [ ] Test batch allocation in durable import: freeze `Date.now`; mixed skip/add and multiple adds share one label for new versions, skips unchanged; skip-only call burns no suffix. Concurrent imports via `Promise.all` on the same runtime get distinct labels; after reopen another import cannot reuse either retained label.
- [ ] **RED:** `npm test -- test/storage/registry-lifecycle.test.ts -t "allocates generated labels transactionally across connections and reopen"` → no effective stored labels.
- [ ] Implement transactional storage. Add `batch_label TEXT NOT NULL`, nullable `generated_batch_id`, label and batch-ID indexes, and bounded busy timeout on validated live connections (e.g. `PRAGMA busy_timeout = 5000`). Within existing `BEGIN IMMEDIATE` after duplicate/active checks, choose first free exact label across all retained rows (`base`, ` (2)`, ` (3)`, ...), or store supplied verbatim. Use `generated_batch_id` to validate reuse of assigned labels; if all earlier rows are removed, reuse if free or fail that item, never split or reserve permanently. Return durable labels from version readers; use `{ kind: "supplied", label: "Fixture" }` in low-level fixtures. No global labels table or extra retirement.
- [ ] Wire batch allocation into import: one UUID and `new Date(Date.now()).toISOString()` base per call, carry the first assigned label forward, and don't allocate for selection, preview or skip.
- [ ] **GREEN:** `npm test -- test/storage/registry.test.ts test/storage/registry-lifecycle.test.ts test/documents/durable-import.test.ts test/domain/contracts.test.ts` → labels survive retention/reopen and skips preserve metadata.
- [ ] Run `npm run typecheck` → exit 0.
- [ ] Commit `allocate durable import batch labels`.

### Task 6: Present durable labels in document summaries and listing

**Files:** Modify `src/domain/contracts.ts`, `src/storage/registry.ts`, `src/pi/tools.ts`; test `test/pi/tools.test.ts`, `test/domain/contracts.test.ts`, `test/storage/registry.test.ts`, and typed summary fixtures from Task 5's caller search.

**Interfaces:** Required `batchLabel` on `DocumentSummarySchema` (and hence `DocumentInspection`); consume Task 5's durable `batch_label`.

- [ ] Test exact `batchLabel` in `list_documents` text/details with no source path, internal version ID or hash; pin the durable value in summary/inspection tests.
- [ ] **RED:** `npm test -- test/pi/tools.test.ts test/storage/registry.test.ts` → listing and summaries omit the stored label.
- [ ] Project the durable label from registry summary readers including `inspect`'s summary query.
- [ ] Render `[${mnemonic}] ${displayName} — ${batchLabel} — ${mediaType} — ${chunkCount} chunks` in `list_documents`, retaining existing public metadata fields.
- [ ] **GREEN:** `npm test -- test/storage/registry.test.ts test/storage/registry-lifecycle.test.ts test/documents/durable-import.test.ts test/pi/tools.test.ts test/domain/contracts.test.ts` → persisted label and privacy assertions pass.
- [ ] Run `npm run typecheck` → exit 0.
- [ ] Commit `show durable batch labels in document listings`.

### Task 7: Bind staging to the selected source handle

**Files:** Modify `src/documents/import-request.ts`, `src/documents/managed-source.ts`, `src/documents/import-service.ts`; test `test/documents/import-request.test.ts`, `test/documents/managed-source.test.ts`, `test/documents/durable-import.test.ts` and typed fixtures if needed.

**Interfaces:** `selectImportFiles(request: unknown): Promise<readonly SelectedImportFile[]>` unchanged; add `SelectedImportFile.sourceIdentity: SourceFileIdentity` and optional `StageManagedSourceInput.expectedSourceIdentity?: SourceFileIdentity`, with `SourceFileIdentity = { readonly dev: bigint; readonly ino: bigint }` exported from `src/documents/managed-source.ts`.

- [ ] Test a between-selection-and-stage source change (same length/different hash, and new inode with identical bytes). Assert no activation or embedding of wrong bytes, and reject identical bytes from a different file identity before copying.
- [ ] **RED:** `npm test -- test/documents/import-request.test.ts test/documents/managed-source.test.ts test/documents/durable-import.test.ts` → identical-byte inode swap is not rejected by the old staging boundary.
- [ ] Capture selection identity from the handle that produced the hash, using bigint stats in existing lstat/open/recheck, not a separately sampled path.
- [ ] Enforce that identity at the staging boundary: pass it from import, check against existing lstat/open identity checks before copying, and retain staged length/hash comparison against selection.
- [ ] **GREEN:** `npm test -- test/documents/import-request.test.ts test/documents/managed-source.test.ts test/documents/durable-import.test.ts` → source identity and content checks pass.
- [ ] Run `npm run typecheck` → exit 0.
- [ ] Commit `bind staging to the selected source identity`.

### Task 8: Verify the staged bytes actually used for chunking

**Files:** Modify `src/documents/import-service.ts`; test `test/documents/durable-import.test.ts`.

**Interfaces:** Existing `readStaged(documentId: DocumentId, versionId: VersionId): Promise<Uint8Array>` and final/index checks unchanged.

- [ ] Test mutated bytes returned by `readStaged` before chunking; assert no activation or embedding of wrong bytes.
- [ ] **RED:** `npm test -- test/documents/durable-import.test.ts` → a corrupted read can reach chunking/embedding.
- [ ] Hash the actual staged bytes read for chunking before normalization, against the selected content hash. Retain final-byte and index verification before activation.
- [ ] **GREEN:** `npm test -- test/documents/durable-import.test.ts test/documents/recovery.test.ts` → corrupt staged read fails closed and recovery still passes.
- [ ] Run `npm run typecheck` → exit 0.
- [ ] Commit `verify staged input before chunking`.

### Task 9: Skip only verified active content

**Files:** Modify `src/documents/import-service.ts`; test `test/documents/import-service.test.ts`, `test/documents/durable-import.test.ts`.

**Interfaces:** Use existing `findActiveByContentHash` and active-version/expected-chunk readers. `ImportService.import(request: ImportRequest): Promise<ImportReport>` unchanged.

- [ ] Test known duplicates (including a different-name alias): identical bytes skip with no staging/cleanup or metadata/label changes. Damaged or missing active copy or damaged Lance payload fails, not skip or add. Exercise a pending-insert duplicate race: existing staged cleanup still runs and only a fresh, verified active match yields a skip.
- [ ] **RED:** `npm test -- test/documents/import-service.test.ts test/documents/durable-import.test.ts` → known cross-name duplicate stages unnecessarily or a pending-insert race doesn't yield verified skip.
- [ ] Implement verified content skip: for eligible writes, look up active hash before staging, verify managed bytes and expected Lance rows, then recheck the active pointer. On a duplicate race detected after staging (including pending insertion), use existing staged-source cleanup and apply the same checks to a fresh active match; otherwise fail. Keep the legacy confirmation decision for distinct same-name files unchanged and keep the name constraint. Task 10 reuses these checks only *after* validating explicit confirmation for replacement, and rechecks its target if separate.
- [ ] **GREEN:** `npm test -- test/documents/import-service.test.ts test/documents/durable-import.test.ts test/storage/registry-lifecycle.test.ts` → verified skip, damage and cleanup cases pass.
- [ ] Run `npm run typecheck` → exit 0.
- [ ] Commit `skip only verified active import content`.

### Task 10: Make exact confirmation the only replacement route

**Files:** Modify `src/domain/contracts.ts`, `src/documents/import-request.ts`, `src/documents/import-service.ts`, `src/storage/registry.ts`, `src/pi/tools.ts`, `resources/main-agent/AGENTS.md`, `src/evaluation/scifact-setup.ts`; test `test/documents/import-request.test.ts`, `test/documents/import-service.test.ts`, `test/documents/durable-import.test.ts`, `test/domain/contracts.test.ts`, `test/storage/registry-lifecycle.test.ts`, `test/pi/tools.test.ts`, `test/e2e/durable-ingestion.test.ts`, `test/evaluation/scifact-setup.test.ts`, `test/fixtures/interrupted-replacement.ts`, `test/helpers.ts`. Include actual callers/fixtures found by `git grep -n -E 'confirmReplacement|decideImport|findByNormalizedName' -- src test scripts resources README.md docs/layer-2.md`. The required confirmation instructions belong in this commit; broader usage documentation belongs to Task 12.

**Interfaces:** `ImportRequest = { paths: string[]; confirmBatch?: boolean; batchLabel?: string; replacement?: { mnemonic: DocumentMnemonic; previewRef?: string } }` (TypeBox strict at both levels, `previewRef` UUID; delete `confirmReplacement`). `ImportService.import(request: ImportRequest): Promise<ImportReport>` unchanged. Preview item: `{ normalizedName: string; displayName: string; mnemonic: DocumentMnemonic; outcome: "replacement_confirmation_required"; previewRef: string }`. Missing target at preview: `ARCHIVIST_DOCUMENT_UNKNOWN`; confirmation mismatch: Task 3's `ARCHIVIST_REPLACEMENT_STALE`. Existing outcomes and terminal rules otherwise unchanged.

- [ ] Write `rejects directory expansion and multiple paths for replacement` in import-request tests: reject even a one-file directory, invalid symlink, unsupported or relative file, and legacy boolean. Keep existing path/size/batch tests.
- [ ] Test that a same-name add without a target does not change the active version even though the interim name constraint still blocks the add. Also test that an explicit replacement with candidate content active under another name verifies the duplicate, then skips without changing the target.
- [ ] Write `consumes a preview bound to the target version and selected input` in durable import: preview has no source/registry/index writes or embeddings; different path with identical bytes, same-path changed bytes, same-path identical-byte new inode, another target, mismatched label, unknown ref, replay and reopen cannot write or add. Omitted ref can only request a fresh preview, not confirm. Preview against A, replace A→B→A with legitimate fresh previews (test-only independent service or retain stale ref in still-open service), assert recycled citation but different version, and reject old ref.
- [ ] Test the tool boundary in `test/pi/tools.test.ts`: preview contains current citation, display name and opaque ref, no internal IDs/hash/paths, and ends the existing tool turn; stale asks for fresh preview. Assert old basename confirmation cannot replace anything.
- [ ] **RED (selection):** `npm test -- test/documents/import-request.test.ts -t "rejects directory expansion and multiple paths for replacement"` → old schema/selection doesn't support the exact-file workflow.
- [ ] **RED (behavior):** `npm test -- test/documents/durable-import.test.ts -t "consumes a preview bound to the target version and selected input"` → old basename behavior/schema fails.
- [ ] Implement strict replacement request/selection: one explicitly supplied supported regular absolute file before expansion; consume Task 7's handle identity. Remove `confirmReplacement` from the schema.
- [ ] Implement preview: normalize citation via existing mnemonic service; use `findActiveByMnemonic` only here; verify target source plus index and recheck pointer. Store at most the latest preview in the service under `randomUUID`: normalized mnemonic, exact document and version IDs, resolved source path, bigint identity, length, hash, media type, and supplied label or absence. Supersede on fresh preview; no encoded paths or hashes in refs.
- [ ] Implement confirmation: consume the ref on attempt; check every bound field and current pointer before skip or staging. Reopen requires a new preview. After Task 9's skip verification, recheck the confirmed target if separate. Use the originally bound version ID at creation and Task 3's CAS; never retarget via recycled mnemonic or fall back to add.
- [ ] Switch the write path to default add with an independent UUID document ID, or replacement of the confirmed target preserving its names. Remove `decideImport` and stop using the basename lookup, retaining normalization for sorting/SciFact. Start Docling only on a genuine write path; preserve old searchable evidence during processing.
- [ ] In registry writes, insert `documents` only for adds so a replacement cannot rename its target. Remove the unused basename lookup. Leave the unique name constraint untouched for this checkpoint.
- [ ] Wire public projection and `publicCode` allowlist in the existing tool so exact confirmation is usable and redacted at this commit, with stale requiring a fresh preview and terminal behavior unchanged.
- [ ] Update `resources/main-agent/AGENTS.md` to require showing the preview, waiting for the user's confirmation, and resending the same inputs and `replacement.previewRef`; ask for a fresh choice if stale.
- [ ] Convert ordinary add callers and fixtures by dropping `confirmReplacement: false`. Keep `setupSciFactCorpus` on default add with `confirmBatch: true`; adjust its exact-request assertion and include `displayName`/`previewRef` in the typed fake preview.
- [ ] Convert intentional replacements to preview+confirm on the same service, preserving outcome and evidence assertions. Pass target mnemonic to the interrupted child and obtain preview inside the child, not a parent-process ref.
- [ ] Replace fixtures' removed basename queries with identity-based assertions; keep collision, failed-import and sibling checks intact.
- [ ] **GREEN:** `npm test -- test/domain/contracts.test.ts test/documents/import-request.test.ts test/documents/import-service.test.ts test/documents/durable-import.test.ts test/storage/registry-lifecycle.test.ts test/pi test/e2e test/evaluation/scifact-setup.test.ts` → new cases and ordinary storage/tool behavior pass. Record and baseline-reproduce any unrelated existing Pi failures.
- [ ] Verify amended caller suites outside that gate: `npm test -- test/app/container.test.ts test/documents/corpus-admin.test.ts test/evidence/publication.test.ts test/retrieval/integrity-fence.test.ts test/retrieval/search-service.test.ts test/storage/registry.test.ts` (include any other amended caller suites).
- [ ] Run `npm run typecheck` → exit 0.
- [ ] Commit the replacement cutover: `require exact preview confirmation for replacement`.

### Task 11: Allow independent documents to share a filename

**Files:** Modify `src/storage/registry.ts`; test `test/storage/registry-lifecycle.test.ts` and `test/documents/durable-import.test.ts`.

**Interfaces:** Task 10's add/replace contract and the existing registry APIs stay unchanged.

- [ ] At registry level, assert that distinct document IDs with `normalizedName: "notes.md"` can both activate.
- [ ] Add `imports distinct content with the same filename` to durable import: both same-batch and across-batch adds get different document/version/citation IDs. Neither updates an existing row with the same name.
- [ ] **RED:** `npm test -- test/documents/durable-import.test.ts -t "imports distinct content with the same filename"` → blocked by the name constraint, with the existing document unchanged.
- [ ] Drop `UNIQUE` from `documents.normalized_name` in the schema initializer and Task 1's format gate. Preserve deterministic `normalized_name, document_id` ordering and content/identity constraints. Do not change public replacement or file handling.
- [ ] **GREEN:** `npm test -- test/storage/registry.test.ts test/storage/registry-lifecycle.test.ts test/documents/durable-import.test.ts --maxWorkers=1`.
- [ ] Run `npm run typecheck` → exit 0.
- [ ] Commit `allow independent imports to share a display filename`.

### Task 12: Explain the import workflow and fresh-corpus limits

**Files:** Modify `src/pi/tools.ts`, `README.md`, `docs/layer-2.md`; verify `test/pi/tools.test.ts`.

**Interfaces:** Task 10's `ingest_documents` request, public preview and stale response; no new behavior or general-purpose tool changes.

- [ ] Describe the add/preview/confirm workflow in the existing tool description.
- [ ] Document fresh-corpus refusal/no migration and that managed copies are for browsing/copying, not editing in place, in `README.md` and `docs/layer-2.md`.
- [ ] Verify `npm test -- test/pi/tools.test.ts` → Task 10's terminal and privacy assertions still pass.
- [ ] Commit `document exact replacement and fresh corpus limits`.

### Task 13: Exercise import identity and recovery end to end

**Files:** Create `test/e2e/import-identity.test.ts`; modify `test/e2e/durable-ingestion.test.ts`, `test/fixtures/interrupted-replacement.ts` as needed.

**Interfaces:** Use Task 10's preview/confirm and child protocol; reuse `makeOfflineContainer`, `CountingFakeEmbeddingProvider`, `FixedDocumentChunker`, `writeFixture`, `executeTool`, and `createArchivistContainer` with real `DoclingWorkerChunker` when opted in.

- [ ] Write `keeps two Notes.md entries independent across import, explicit replacement and reopen`. Import `one/Notes.md` and `two/Notes.md` under `First` and `Second`: same case-preserved display name, different current citations, independent managed copies. Replace first with `changed/Other.txt`, label `Revision`: first document ID/name preserved and citation/label changed; second row deep-equal and separate evidence present. Dispose/reopen: search finds new and untouched evidence, not retired text; cleanup complete and old citation absent.
- [ ] Add `real offline Docling preserves import identity across reopen` for the same scenario, `it.skipIf(process.env.ARCHIVIST_TEST_OFFLINE_DOCLING !== "1")`, fake embeddings, default real worker, explicit temp homes and 120-second timeout.
- [ ] Strengthen existing durable-ingestion `embedding`, `indexed` and damaged checkpoint assertions. With child paused, use the already-open observer (never run reopen recovery on a live child) to read old active/source/index. After stopped-child reopen, assert zero embedding calls, correct label/pointer, cleanup and evidence. Assert `${versionId}.md[.staged]` names without duplicating the sanitizer.
- [ ] Run `npm test -- test/e2e/import-identity.test.ts test/e2e/durable-ingestion.test.ts test/retrieval/integrity-fence.test.ts` → passes, real Docling opt-in skipped. These are acceptance checks, not artificial REDs; reproduce a product gap with a focused failing test before a minimal fix and rerun.
- [ ] Commit `verify import identity and recovery end to end`.

### Task 14: Verify exact SciFact admission with nonunique names

**Files:** Modify `test/evaluation/scifact-setup.test.ts`; modify `src/evaluation/scifact-setup.ts` only if an assertion exposes a gap.

**Interfaces:** `matchSciFactCorpus(source: SciFactCorpusSource, active: readonly ReadyDocumentVersion[], requireComplete: boolean): SciFactCorpusMatch`; `setupSciFactCorpus(input)` unchanged, using Task 10's default add request.

- [ ] Add `rejects ambiguous same-name imports before SciFact setup`. Use existing `sourceFixture()` (`1.md`, `2.md`) with manifest hashes derived from real file bytes; import `1.md` and different `other/1.md` into a disposable `makeOfflineContainer()`. Spy after seeding and call `setupSciFactCorpus({ source, app, home: app.layout.home, env: {}, confirmProviderCost: true })`; reject with `SciFact corpus has conflicting content for: 1.md.` and `expect(importSpy).not.toHaveBeenCalled()`.
- [ ] Pin matcher outcomes: repeated matched `1.md` row → `SciFact corpus has duplicate active document: 1.md.`; distinct `unexpected.md` → `SciFact corpus has an unrelated active document: unexpected.md.`; exact prepared pair → `expect(matchSciFactCorpus(source, [first, second], true)).toEqual({ missingPaths: [], sourceIdByVersionId: new Map([[first.versionId, "1"], [second.versionId, "2"]]) })`. Keep existing synthetic hash fixtures; never weaken exact fingerprint/name/hash admission or use the real benchmark corpus.
- [ ] Run `npm test -- test/evaluation/scifact-setup.test.ts test/scripts/setup-scifact-eval.test.ts` → passes subject to Task 15's Windows baseline disposition. These are acceptance checks; if a product gap appears, reproduce with a focused failing test before fixing and rerunning.
- [ ] Commit `verify exact SciFact admission with same-name imports`.

### Task 15: Collect both-platform verification evidence

**Files:** `docs/superpowers/plans/2026-12-20-import-identity-progress.md` (implementation ledger); no new behavior.

Run on native Windows and Debian WSL. Record exact commands, exit codes and counts/skips. No real provider gates. No new failures or hiding regressions behind baseline counts.

- [ ] Run `npm run typecheck` on both OSes.
- [ ] Run `npm run build` on both OSes.
- [ ] Run the focused product GREEN gates from Tasks 1–11, Task 10's amended caller suites and the Task 12 tool check on both OSes (shared commands need only run once per OS at this tip).
- [ ] Run the acceptance commands from Tasks 13 and 14 on both OSes.
- [ ] Run `npm test -- --shard=1/4 --maxWorkers=2`, `npm test -- --shard=2/4 --maxWorkers=2`, `npm test -- --shard=3/4 --maxWorkers=2`, and `npm test -- --shard=4/4 --maxWorkers=2` on both OSes.
- [ ] Reproduce uncovered failures on unchanged baseline with `npm test -- <exact failing file paths> --maxWorkers=2`; record normalized failure titles and leading errors, without repeating the supplied Windows baseline run. On Windows without symlink privileges, report `rejects symlink aliases of default and configured personal homes` from `test/evaluation/scifact-setup.test.ts` separately if fixture creation fails for that reason; still report SciFact import/matching assertions and verify the symlink case on Debian WSL. Do not add privileges or suppress other failures. Obtain approval for any residual baseline failures before advancing.
- [ ] Run the real offline worker smoke on Windows with the locked local cache: `$env:HF_HUB_OFFLINE='1'; $env:TRANSFORMERS_OFFLINE='1'; $env:UV_OFFLINE='1'; $env:ARCHIVIST_TEST_OFFLINE_DOCLING='1'; npm test -- test/e2e/import-identity.test.ts -t 'real offline Docling'`. Clear these PowerShell variables after the smoke before subsequent ordinary runs.
- [ ] Run the same smoke on WSL: `HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 UV_OFFLINE=1 ARCHIVIST_TEST_OFFLINE_DOCLING=1 npm test -- test/e2e/import-identity.test.ts -t 'real offline Docling'`.
- [ ] Record actual import/list/replace/search/reopen assertions on both OSes. A missing offline worker/cache blocks this gate; no pass by substitution.
- [ ] Commit the evidence ledger (`git add -- docs/superpowers/plans/2026-12-20-import-identity-progress.md`; `git commit -m "record import identity verification"`).

### Task 16: Independently review the exact committed range

**Files:** `docs/superpowers/plans/2026-12-20-import-identity-progress.md` for review dispositions; implementation fixes only for review findings.

**Consumes:** Task 15's committed evidence tip, both specs, the failure dispositions and approved Windows guarantees/limits.

- [ ] Establish the exact review range and check its state: `git rev-parse 91957a2`, `git rev-parse HEAD`, `git status --short`, `git log --oneline 91957a2..HEAD`, `git diff --stat 91957a2..HEAD`, `git diff --check 91957a2..HEAD`.
- [ ] Dispatch a fresh independent reviewer with the full SHA range and evidence package. Require review of refusal-before-writes, copy/index consistency, no-clobber and unchanged cleanup, CAS/reopen/ABA, generated labels, SciFact, public privacy and test evidence.
Findings loop back through focused RED/GREEN fix commits and affected-platform verification (Task 15), then renewed review of the updated exact committed range.

- [ ] Record the verdict and every finding/disposition before requesting integration.
- [ ] Verify any subsequent ledger-only verdict commit contains only dispositions; identify it as documentation-only outside the reviewed implementation/evidence tip.
- [ ] Obtain reviewer confirmation of any ledger-only delta before requesting integration. No local merge, push, installation or release without the user's approval.

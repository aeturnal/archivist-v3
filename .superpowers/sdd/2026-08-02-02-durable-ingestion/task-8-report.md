# Task 8 Report: Confirmed Corpus Administration

## Review Fixes

### Root causes

The rebuild transaction only rejected incomplete document versions, so it could begin while durable cleanup remained. It also deleted the rebuild singleton inside `completeRebuild()` before the profile/index/registry agreement reads, allowing a later failure to return `failed` without the durable fence.

Search had no shared in-memory coordination with rebuild. A search already past health preflight could read or verify the index while rebuild reset the only `chunks` table. Rebuild previews read counts before inspecting confirmation and preview read failures escaped as private exceptions.

### RED

Command:

```text
npm test -- test/documents/corpus-admin.test.ts test/storage/registry-lifecycle.test.ts
```

Result: exit `1`; 2 test files failed; 7 tests failed; 37 tests passed.

The failures proved that pending cleanup did not block `beginRebuild`; registry completion removed the operation early; preview read errors escaped; confirmed rebuild read a preview count before beginning; a failed post-completion agreement had no retained operation; and a paused search could race reset.

Command:

```text
npm test -- test/documents/corpus-admin.test.ts
```

Result: exit `1`; 1 test file failed; 1 test failed; 17 tests passed.

The new agreement regression supplied structurally different metadata with the same fingerprint value. Rebuild incorrectly returned `rebuilt`, proving that value-only agreement was insufficient.

Command:

```text
npm test -- test/documents/corpus-admin.test.ts
```

Result: exit `1`; 1 test file failed; 2 tests failed; 27 tests passed.

The chunking and profile-replacement failure seams were ignored, so both rebuilds incorrectly returned `rebuilt` instead of retaining a failed durable operation.

### GREEN

- `beginRebuild()` now rejects both incomplete versions and all pending cleanup records in the same SQLite immediate transaction.
- `completeRebuild()` retains the running singleton. New `finishRebuild()` is the final transaction and rechecks operation ownership, target fingerprint metadata, clean counts, and every active-ready version’s verification metadata before removing it.
- Rebuild holds a small in-memory read/rebuild gate from before `beginRebuild()` until it returns. Search acquires a read permission before health/index work and releases it in `finally`; confirmed rebuild takes exclusive permission before durable begin/reset. The gate is container-local and has no durable leases.
- Confirmed rebuild no longer reads a preview count. Preview count and removal-preview reads are caught and return stable redacted reports.
- Rebuild uses structural fingerprint agreement, not only the digest value, before final fence removal.
- Focused failure seams cover begin, reset, hash/source read, chunking, embedding, index write, verification, profile replacement, registry completion, and final agreement. They assert retained managed sources, failed durable state, and blocked health. Coverage also includes an empty rebuild, a fresh operation ID after failure, 32-item embedding batches, truthful cleanup-pending removal, startup’s interrupted-rebuild behavior, and deterministic paused search plus import/removal races.

Command:

```text
npm test -- test/documents/corpus-admin.test.ts test/storage/registry-lifecycle.test.ts
```

Result: exit `0`; 2 test files passed; 57 tests passed; 0 failed. Node emitted its existing SQLite experimental warnings.

Command:

```text
npm test -- test/documents/corpus-admin.test.ts test/documents/recovery.test.ts test/retrieval/search-service.test.ts test/retrieval/integrity-fence.test.ts test/app/container.test.ts test/storage/registry-lifecycle.test.ts
```

Result: exit `0`; 6 test files passed; 144 tests passed; 0 failed. Node emitted its existing SQLite experimental warnings.

Command:

```text
npm run typecheck
```

Result: exit `0`; `tsc -p tsconfig.json --noEmit` completed with no diagnostics.

## Scope

Changed only Task 8 administration, registry completion, container-local search/rebuild coordination, and focused tests. No dependencies or durable lock/lease state were added.

## Concerns

None.

## Re-review Fix

### Root cause

Rebuild checked only its three final fingerprints before removing the durable rebuild fence. A separate corpus-health blocker could therefore remain while rebuild incorrectly returned `rebuilt`.

### RED

```text
npm test -- test/documents/corpus-admin.test.ts
```

Result: exit `1`; the new regression failed because rebuild returned `rebuilt` while a separate health integrity blocker remained despite the profile, registry, and index agreeing on v2.

### GREEN

- Added a pre-finalization health readiness assertion that ignores only the current running rebuild operation.
- The assertion still checks fingerprint agreement, readable dependencies, recovery/cleanup counts, and every non-owned operation state.
- A repaired startup profile-integrity error is cleared only after all three stores agree exactly.
- Rebuild now marks the operation failed and returns `failed` before `finishRebuild()` if another blocker remains. `finishRebuild()` remains the final fallible success-path action.

```text
npm test -- --maxWorkers=1 test/documents/corpus-admin.test.ts test/documents/recovery.test.ts test/retrieval/search-service.test.ts test/retrieval/integrity-fence.test.ts test/app/container.test.ts test/storage/registry-lifecycle.test.ts
```

Result: exit `0`; 6 test files passed; 145 tests passed; 0 failed. Node emitted its existing SQLite experimental warnings.

```text
npm run typecheck
```

Result: exit `0`; `tsc -p tsconfig.json --noEmit` completed with no diagnostics.

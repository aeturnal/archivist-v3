# Layer 2 Task 3 Report — VectorIndex contract correction

## Status

DONE_WITH_CONCERNS

## Scope

This correction changes only the shared `VectorIndex` contract, as explicitly authorized. It adds the Task 3 plan-fixed methods and signatures required by the Lance implementation:

- `readFingerprint(): Promise<IndexFingerprint>`
- exact `verify(versionId, expected, fingerprint): Promise<VersionVerification>`, where `expected` accepts `ExpectedChunkIdentity` and legacy `ChunkId` values
- existing idempotent `deleteVersion(versionId)` remains part of the contract
- `resetForConfirmedRebuild(fingerprint: IndexFingerprintV2): Promise<void>`

## TDD evidence

A temporary TypeScript contract consumer was compiled before the edit. It failed for the intended omissions:

- `VectorIndex.readFingerprint` was absent.
- `verify` returned `Promise<void>` rather than `Promise<VersionVerification>`.
- `verify` did not accept `ExpectedChunkIdentity`.
- `VectorIndex.resetForConfirmedRebuild` was absent.

After the contract edit, the same isolated TypeScript consumer compiled with exit 0.

## Verification

```text
npx tsc --noEmit --strict --target ES2024 --module NodeNext --moduleResolution NodeNext --skipLibCheck /tmp/layer-2-task-3-vector-index-contract.ts
```

Result: exit 0 after the edit.

```text
npm test -- test/storage/lance-index.test.ts test/storage/lance-index-verification.test.ts
```

Result: exit 0; 1 test file passed and 22 tests passed. The repository currently has no `test/storage/lance-index-verification.test.ts`, so Vitest ran the existing Lance test file only. Node emitted its standard experimental SQLite warning.

```text
npm run typecheck
```

Result: exit 2. `LanceChunkIndex` has not yet implemented the newly required `readFingerprint` and `resetForConfirmedRebuild` methods, and its `verify` method still has the old `ChunkId[] -> Promise<void>` signature. The container assignment also consequently fails structural compatibility.

```text
git diff --check
```

Result: exit 0.

## Concerns

- The Task 3 Lance implementation and its new verification test file are absent in this worktree. Updating them is required for the repository typecheck to pass, but was explicitly out of scope for this contract-only correction.
- The focused test command passed only the existing legacy Lance test file; the Task 3 verification test file named by the brief does not exist.

## Completion — Lance implementation

### Status

DONE

### Scope completed

- Added validated Lance metadata reads, optional initial-index creation, exact row/chunk identity verification, exact unit-vector validation, repeated-delete verification, and confirmed v2 table reset.
- Added the required focused verification suite plus Lance fixtures that use raw LanceDB only for test corruption.
- Allowed `IndexedChunk.chunkingVersion` to carry either validated fingerprint version. This is required for v2 rows to satisfy the Task 3 index checks and source typecheck.
- Existing valid v1 metadata now opens unchanged when given v2; malformed metadata or schema is reported as `ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN` only when read, searched, or verified.

### TDD evidence

The focused command was run before the Lance implementation, after adding the Task 3 behavioral tests:

```text
npm test -- test/storage/lance-index.test.ts test/storage/lance-index-verification.test.ts
```

Result: exit 1. Thirteen tests failed for the intended missing behavior: v2 batch indexing was rejected, corrupt vectors returned the generic Lance error, valid v1 reopen was rejected as a fingerprint mismatch, reset was absent, malformed schema open failed eagerly, and `verify` returned `undefined` instead of `VersionVerification`.

After implementing the behavior, the same focused command initially exposed one legacy row-ID expectation that still used the compatibility chunk-ID form for a raw row. The test was corrected to provide its exact raw row identity; this preserves its original fingerprint-mismatch assertion under the new exact verification contract.

### Verification

```text
npm test -- test/storage/lance-index.test.ts test/storage/lance-index-verification.test.ts
```

Result: exit 0; 2 test files passed and 30 tests passed. Node emitted its standard experimental SQLite warning.

```text
npm run typecheck
```

Result: exit 0. The first post-implementation typecheck found the pre-existing `IndexedChunk.chunkingVersion` v1-only type incompatible with Task 3's accepted v2 rows. Updating that field to `ChunkingVersion` resolved the source type error; the command was rerun successfully.

```text
git diff --check
```

Result: exit 0 before commit.

### Concerns

None.

## Task 3 review correction — cosine query-vector validation

### Status

DONE

### Scope

- Preserved exact 1536-dimensional finite unit-norm validation for vectors that are indexed or read from storage.
- Made search input validation accept any 1536-dimensional finite, non-zero `Float32Array`, as cosine search is independent of query magnitude.
- Added one integration regression test using a query vector with norm 2.

### Strict TDD evidence

RED, before the implementation:

```text
npm test -- test/storage/lance-index.test.ts test/storage/lance-index-verification.test.ts
```

Result: exit 1. The new `accepts finite non-zero non-unit vectors for cosine search` test failed with `ARCHIVIST_INDEX_INPUT_INVALID`, reproducing the exact-unit validation regression.

GREEN, after the minimal search-only validator:

```text
npm test -- test/storage/lance-index.test.ts test/storage/lance-index-verification.test.ts
```

Result: exit 0; 2 test files passed and 31 tests passed. Node emitted its standard experimental SQLite warning.

```text
npm run typecheck
```

Result: exit 0.

```text
git diff --check
```

Result: exit 0.

### Concerns

None.

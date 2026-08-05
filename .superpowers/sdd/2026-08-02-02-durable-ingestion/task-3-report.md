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

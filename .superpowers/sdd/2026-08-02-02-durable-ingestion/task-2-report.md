# Layer 2 Task 2 Report — Durable Registry Lifecycle

## Status

Completed and committed.

## Commit

`13358f5 feat: persist durable corpus lifecycle state`

## RED proof

Ran before production implementation:

```text
npm test -- test/storage/registry.test.ts test/storage/registry-lifecycle.test.ts
```

The initial run failed because the new schema-1 fixture helper was missing its `DatabaseSync` import. After correcting that test-helper error, the required RED run failed for the intended missing behavior:

- Opening a schema-1 registry with a valid v2 initial fingerprint rejected with `ARCHIVIST_FINGERPRINT_MISMATCH`.
- New lifecycle calls such as `recordExpectedChunks`, `getActiveByVersionIds`, and `beginRebuild` were absent (`TypeError: ... is not a function`).
- A fresh registry persisted schema version `1`, while the updated behavioral test expected version `2`.

This established that schema migration, durable lifecycle APIs, and non-coercive opening behavior were absent before implementation.

## GREEN proof

Ran after implementation and again immediately before commit:

```text
npm test -- test/storage/registry.test.ts test/storage/registry-lifecycle.test.ts && npm run typecheck
```

Result:

```text
Test Files  2 passed (2)
Tests  34 passed (34)
tsc -p tsconfig.json --noEmit  (exit 0)
```

Also ran `git diff --check` successfully before commit.

## Changed files

- `src/domain/contracts.ts`
  - Added the fixed durable registry records and all additive `CorpusRegistry` methods required by Task 2. This was necessary because Task 1 did not contain the plan's additive storage interface definitions.
- `src/storage/registry.ts`
  - Migrates SQLite schema `1 -> 2` in an immediate transaction.
  - Persists canonical fingerprint JSON, expected chunk identities, verification timestamps, cleanup progress, active-pointer cleanup records, and singleton rebuild state.
  - Adds durable lifecycle, cleanup, removal, and rebuild methods with sanitized SQLite failures.
  - Opens existing valid registries without comparing their stored fingerprint to the optional creation fingerprint.
- `test/storage/registry.test.ts`
  - Updates the schema-version and non-coercive-open assertions and adapts activation to its durable result.
- `test/storage/registry-lifecycle.test.ts`
  - Adds migration, lifecycle validation, activation/removal transaction rollback, cleanup, bounded lookup, and rebuild lifecycle behavior tests.
- `test/helpers.ts`
  - Adds real schema-1 registry fixture and registry lifecycle seed helpers.

## Self-review

Reviewed the task requirements against the implementation and tests. The implementation keeps the seven lifecycle states, validates persisted fingerprints through the exact TypeBox union, checks rebuild gates within mutation transactions, and uses `BEGIN IMMEDIATE` transactions for migration, activation, cleanup metadata deletion, removal, and rebuild completion. The focused tests include trigger-induced rollback assertions for activation and multi-document removal.

## Concerns

- Node prints its standard experimental `node:sqlite` warning during tests; it is not a test failure.
- Only the requested focused registry tests and source typecheck were run. The full repository test suite and build were not run.
- The task brief's file list omitted `src/domain/contracts.ts`, but the brief and shared-interface plan require the additive `CorpusRegistry` signatures. It was included as the smallest necessary Task 2 interface update.

## Review-fix evidence

### RED

Ran before changing `src/storage/registry.ts`:

```text
npm test -- test/storage/registry-lifecycle.test.ts
```

Result: exit 1; 11 failures and 16 passes. The seven invalid cleanup pairs resolved instead of rejecting. Both malformed and extra-property fingerprints were accepted by `beginRebuild` and `completeRebuild` instead of rejecting without mutation.

### GREEN

Ran after the minimal fix:

```text
npm test -- test/storage/registry.test.ts test/storage/registry-lifecycle.test.ts && npm run typecheck
```

Result: exit 0; 2 test files passed, 46 tests passed, and `tsc -p tsconfig.json --noEmit` passed. Node emitted its standard experimental `node:sqlite` warning only.

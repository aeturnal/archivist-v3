# Task 2 report — Enforce registry uniqueness and mnemonic integrity

## Implementation

- Added active-version lookup methods by content hash and mnemonic to `CorpusRegistry` and `SqliteCorpusRegistry`.
- `createPending` now checks content hashes and mnemonic-to-different-content collisions inside its existing immediate transaction. It returns the required stable duplicate or collision errors before writing.
- `SqliteCorpusRegistry.open` now requires the frozen `MnemonicIdentity`. The container passes its already-loaded `mnemonics` instance; no second identity is loaded in production startup.
- Ready-version, active-summary, active-inspection, and related active-list readers verify the persisted mnemonic against `content_hash`. A mismatch or an invalid stored hash returns `ARCHIVIST_MNEMONIC_INTEGRITY_ERROR` without exposing the row.
- Summary queries select `content_hash` only for verification; `DocumentSummary` remains unchanged.
- Updated fixtures so rows activated by registry/recovery tests use valid content-hash-derived mnemonics.

## Files changed

- `src/app/container.ts`
- `src/domain/contracts.ts`
- `src/storage/registry.ts`
- `test/app/container.test.ts`
- `test/documents/recovery.test.ts`
- `test/helpers.ts`
- `test/storage/registry-lifecycle.test.ts`
- `test/storage/registry.test.ts`

## TDD evidence

### RED

Command:

```sh
npm test -- test/storage/registry.test.ts test/storage/registry-lifecycle.test.ts test/app/container.test.ts test/documents/recovery.test.ts
```

Result: exit 1. The new focused lifecycle test failed at the required duplicate-content assertion: expected `ARCHIVIST_DOCUMENT_DUPLICATE`, received `ARCHIVIST_REGISTRY_ERROR`. The run reported `1 failed | 114 passed` tests. This demonstrated that the required stable uniqueness error and subsequent lookup/integrity behavior were not implemented.

### GREEN

Command:

```sh
npm test -- test/storage/registry.test.ts test/storage/registry-lifecycle.test.ts test/app/container.test.ts test/documents/recovery.test.ts
```

Result: exit 0 — `4 passed` test files and `115 passed` tests.

## Verification

```sh
npm run typecheck
```

Result: exit 0.

```sh
npm test
```

Result: exit 0 — `42 passed | 1 skipped` test files and `816 passed | 3 skipped` tests.

The Node SQLite experimental warnings appeared during focused and full test runs. They are baseline noise specified in the task and did not cause failures.

## Self-review

- Confirmed duplicate and collision checks execute inside `BEGIN IMMEDIATE` before document/version inserts.
- Confirmed lookup SQL is limited to ready active versions.
- Confirmed all active summary consumers, inspection, ready-version reads, and active-ID reads pass through mnemonic verification.
- Confirmed pending and incomplete readers do not run this active-read verification.
- Confirmed active summary output does not expose `contentHash`.
- Ran `git diff --check`; no whitespace errors were reported.

## Concerns

None. The only observed warnings were the known SQLite experimental warnings.

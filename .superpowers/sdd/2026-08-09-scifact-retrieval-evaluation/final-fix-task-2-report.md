# Final review fix — Task 2 report

## Scope

Implemented only the shared active-corpus fingerprint check and the requested focused setup and retrieval tests. No batch-source validation, metrics process, CLI, documentation, real SciFact, or provider code changed.

## Root cause

`matchSciFactCorpus()` validated active versions by normalized name and content hash, but it did not compare `ReadyDocumentVersion.indexFingerprint` with the current Layer 2 fingerprint. Both setup and retrieval rely on this matcher, so a stale active version could pass validation and proceed to import or retrieval.

## TDD evidence

### RED

Added focused service tests for:

- setup rejection with an otherwise matching active version whose `indexFingerprint` is `stale-fingerprint`, asserting no import calls;
- retrieval rejection with an otherwise complete matching corpus containing one stale active version, asserting no dense calls, metric calls, or output directory.

Command:

```sh
npx vitest --run test/evaluation/scifact-setup.test.ts test/evaluation/scifact-retrieval.test.ts
```

Result: expected failure. The two new tests failed because setup resolved after importing and retrieval resolved as completed. The other 17 focused tests passed.

### GREEN

Added one shared check in `matchSciFactCorpus()` that rejects each active version whose `indexFingerprint` differs from `createLayer2Fingerprint().value`.

Command:

```sh
npx vitest --run test/evaluation/scifact-setup.test.ts test/evaluation/scifact-retrieval.test.ts
```

Result: passed — 2 test files, 19 tests.

## Verification

```sh
npm run typecheck
```

Result: passed (`tsc -p tsconfig.json --noEmit`).

```sh
git diff --check
```

Result: passed with no whitespace errors.

## Changed files

- `src/evaluation/scifact-setup.ts`
- `test/evaluation/scifact-setup.test.ts`
- `test/evaluation/scifact-retrieval.test.ts`
- `.superpowers/sdd/2026-08-09-scifact-retrieval-evaluation/final-fix-task-2-report.md`

## Self-review

- The comparison occurs in the shared matcher before setup imports and before retrieval's confirmation, dense retrieval, metrics, and output creation.
- Existing normalized-name, content-hash, duplicate, unrelated, missing, result-map, confirmation, and retrieval flows are unchanged.
- The tests use only existing fakes and temporary paths; no real SciFact data or provider is used.
- No concerns found in the scoped diff.

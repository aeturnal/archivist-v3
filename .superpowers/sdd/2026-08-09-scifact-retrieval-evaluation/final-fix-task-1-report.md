# Final review fix — Task 1 report

## Scope

Implemented only SciFact source batch preflight and its focused tests. No setup, metrics, retrieval, CLI, real SciFact data, or provider files changed.

## Change

`loadSciFactCorpus()` now validates `import-batches.json` before hashing corpus documents:

- `batch_size` must be a positive safe integer no greater than 250.
- The batch list and every batch group must be non-empty.
- Batch numbers must be safe integers contiguous from 1.
- Each group must not exceed its declared size or 250 paths.
- After the existing exact-path and coverage checks, each group is preflighted with source file byte lengths and rejected when its total is above 100 MiB.

The byte totals and limits remain private implementation details. Public source interfaces and successful corpus sorting, hashes, paths, and return values are unchanged.

## TDD evidence

### RED

1. Added focused tests for malformed/non-contiguous numbers, empty groups, invalid sizes, declared and 250-file limits, and total group bytes over 100 MiB. The first run was:

```text
$ npx vitest --run test/evaluation/scifact-source.test.ts
Test Files  1 failed (1)
Tests  10 failed | 14 passed (24)
Command exited with code 1
```

The new cases resolved instead of rejecting, proving the missing preflight behavior.

2. Added the empty batch-list case. Its RED run was:

```text
$ npx vitest --run test/evaluation/scifact-source.test.ts
FAIL  rejects an empty batch list
Expected: "Batches cannot be empty."
Received: "Batches do not cover every manifest document exactly once."
Tests  1 failed | 24 passed (25)
Command exited with code 1
```

### GREEN

After the minimal batch validation and byte-total preflight implementation:

```text
$ npx vitest --run test/evaluation/scifact-source.test.ts
Test Files  1 passed (1)
Tests  25 passed (25)
Command exited with code 0
```

The byte-limit test uses a temporary sparse file truncated to exactly 100 MiB. Its batch also contains the normal second source file, so the group total is above 100 MiB without reading real SciFact data or loading setup/import/provider code.

## Verification

```text
$ npm run typecheck
> archivist@0.1.0 typecheck
> tsc -p tsconfig.json --noEmit
Command exited with code 0

$ npx vitest --run test/evaluation/scifact-source.test.ts
Test Files  1 passed (1)
Tests  25 passed (25)
Command exited with code 0

$ git diff --check
(no output; exit 0)
```

Vitest emitted Node's existing SQLite experimental-feature warning. It did not cause test failures.

## Files

- `src/evaluation/scifact-source.ts`
- `test/evaluation/scifact-source.test.ts`
- `.superpowers/sdd/2026-08-09-scifact-retrieval-evaluation/final-fix-task-1-report.md`

## Self-review

- The preflight occurs before document `readFile` hashing and before `loadSciFactCorpus()` returns.
- Existing exact-key parsing, absolute/path equality checks, coverage checks, content hashing, document sorting, and returned batch paths are retained.
- The 250-file check is explicit even though the declared batch-size maximum independently constrains normal groups.
- The byte check uses per-file `stat().size` values and rejects only totals strictly greater than `100 * 1024 * 1024`; exactly 100 MiB remains permitted.
- Focused tests use only temporary fixtures. No provider or real SciFact access occurs.

## Concerns

None known. The byte preflight reads filesystem metadata, so an externally modified source file between preflight and later hashing could change after validation; source fixtures are expected to be stable during evaluation setup.

# Task 6 Report: Strict atomic checkpoint and publication

## RED

Created `test/evaluation/scifact-e2e-checkpoint.test.ts` before the module.

```text
$ npx vitest --run test/evaluation/scifact-e2e-checkpoint.test.ts
FAIL  test/evaluation/scifact-e2e-checkpoint.test.ts
Error: Cannot find module '/src/evaluation/scifact-e2e-checkpoint.js'
Test Files  1 failed (1)
Tests  no tests
```

## Files

- `src/evaluation/scifact-e2e-checkpoint.ts` — strict versioned checkpoint store with atomic writes, recovery, identity matching, immutable parsed result rows, and two-file publication.
- `test/evaluation/scifact-e2e-checkpoint.test.ts` — provider-free lifecycle, recovery, identity, malformed-input, path, atomicity, rollback, busy/closed, ordering, and defensive-copy tests.

## GREEN / verification

```text
$ npx vitest --run test/evaluation/scifact-e2e-checkpoint.test.ts
Test Files  1 passed (1)
Tests  5 passed (5)
```

```text
$ npm run typecheck
> tsc -p tsconfig.json --noEmit
(exit 0)
```

```text
$ git diff --check
(exit 0)
```

Vitest emitted Node's existing SQLite experimental warning only. Tests are local and provider-free.

## Self-review

- Checkpoint identity strictly binds manifest and bundled-policy digests, corpus fingerprint, provider/model/thinking, sorted question IDs, and evaluator version.
- The parser rejects unknown keys, malformed rows, stale identities, symlinks/non-files, and completed or unrelated directories.
- Saves use same-directory temporary files and rename; recovery only removes owned files on confirmed resume. Publication removes the checkpoint only after both final files write, and rolls final files back on failure.
- Publication has exactly `run.jsonl` and pretty `metrics.json`; rows are numeric-question ordered and parsed into fresh copies before retention.

## Concerns

None.

## Fix round 1

### RED

Added checkpoint-boundary regressions before changing production code:

```text
$ npx vitest --run test/evaluation/scifact-e2e-checkpoint.test.ts
Test Files  1 failed (1)
Tests  3 failed | 4 passed (7)
```

The failures proved three root causes: `publish()` accepted a partial private map, the public map was the live private map, and contradictory persisted answer/publication/failure fields were accepted.

### Fix

- `publish()` now checks that private result IDs exactly equal the identity IDs before any final-file write.
- The map is private; its getter returns a fresh `Map` of `structuredClone`d rows. Publication reads only private rows.
- Strict parsing now verifies publication status against its validated answer, requires an outer answer to equal the trace publication answer with rendered output, and rejects impossible missing-publication/success combinations. Comparison uses Node's strict deep equality.

### Verification

```text
$ npx vitest --run test/evaluation/scifact-e2e-checkpoint.test.ts
Test Files  1 passed (1)
Tests  7 passed (7)
```

```text
$ npm run typecheck
> tsc -p tsconfig.json --noEmit
(exit 0)
```

`git diff --check` exited 0. Vitest emitted only Node's existing SQLite experimental warning; tests remain provider-free.

### Concerns

None.

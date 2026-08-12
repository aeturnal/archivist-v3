# Task 7 Report: Cost-gated sequential orchestration

## RED

Created `test/evaluation/scifact-e2e.test.ts` before the orchestrator.

```text
$ npx vitest --run test/evaluation/scifact-e2e.test.ts
FAIL  test/evaluation/scifact-e2e.test.ts
Error: Cannot find module '../../src/evaluation/scifact-e2e.js'
Test Files  1 failed
Tests  no tests
```

## Files

- `src/evaluation/scifact-e2e.ts` — train-only, cost-gated E2E preview and sequential orchestration.
- `test/evaluation/scifact-e2e.test.ts` — provider-free preview, checkpoint/resume, sequential runner, local scoring, and path-safety coverage.
- `src/evaluation/scifact-e2e-checkpoint.ts` — fixes natural rows being rejected solely because they have no verification score.
- `evaluation/scifact-e2e-train.json` — numeric IDs required by Task 6's numeric checkpoint identity/order contract.
- `test/evaluation/scifact-e2e-manifest.test.ts` — updates the duplicate-ID mutation for numeric IDs.

## GREEN / verification

```text
$ npx vitest --run test/evaluation/scifact-e2e-manifest.test.ts test/evaluation/scifact-e2e-checkpoint.test.ts test/evaluation/scifact-e2e.test.ts
Test Files  3 passed (1 skipped)
Tests  12 passed (1 skipped)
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

Vitest emitted only Node's existing SQLite experimental warning. Tests are local and provider-free.

## Self-review

- Preview validates train split, dedicated matching home, complete current-fingerprint corpus, numeric 25-question balance, output containment, and existing checkpoint identity without credential checks, runner calls, embeddings, or output creation.
- Confirmed runs create/open the checkpoint before credentials, then await one fresh runner attempt at a time in numeric order. Provider errors stop without saving that attempt; stable invalid attempts save and resume exactly.
- The runner receives only public question text. Expected documents/rationales are joined locally after an attempt and only verification rows receive gold scoring. Publication uses checkpoint-owned complete rows and leaves exactly the checkpoint store's final pair.
- Output containment resolves the nearest existing ancestor and physical source/home paths, including symlinked output ancestors.

## Concerns

No provider run was made. The explicitly requested cost confirmation remains required for one.

## Fix round 1

### RED

Added regressions for checkpoint source provenance, issued-evidence scoring, `<sourceId>.md` normalization, natural aggregates, and overlap/symlink path rejection. Before the fixes, the checkpoint test failed with:

```text
Invalid SciFact E2E checkpoint identity keys.
```

The score regression failed because the old scorer consumed answer-derived citation objects rather than trusted issued evidence.

### Fix

- Bumped checkpoint/evaluator formats to v2 and bound corpus manifest, train queries, qrels, and verification digests in strict identity parsing and resume matching.
- Normalized display names to SciFact IDs only in local scoring. The stored trace remains public and unchanged.
- Local score input now reads `RunEvidenceStore.getIssued()` after the session for canonical text/document identity. Exact quote validation and rationale availability use that issued evidence, not answer citations. Checkpoint rows retain only existing public answer/trace plus booleans.
- Canonicalized source, home, and output paths through their nearest existing real ancestor and rejected every pairwise ancestor overlap.
- Published stored verification scores without recomputation and added natural-row aggregates for publication, retrieval, citation validity, search/evidence use, latency, usage, and cost.

### Verification

```text
$ npx vitest --run test/evaluation/scifact-e2e.test.ts test/evaluation/scifact-e2e-score.test.ts test/evaluation/scifact-e2e-session.test.ts test/evaluation/scifact-e2e-checkpoint.test.ts
Test Files  4 passed
Tests  38 passed
```

```text
$ npm run typecheck
> tsc -p tsconfig.json --noEmit
(exit 0)
```

### Concerns

No provider run was made.

## Fix round 2

### RED

Added regressions for default/configured personal-home symlink aliases, persisted natural flags, strict natural-row parsing, and resume after issued evidence is unavailable. Before implementation the natural checkpoint row was rejected as an invalid result row.

### Fix

- Added one shared nearest-existing-real-path helper. Dedicated-home checks now compare canonical candidate, default, and configured homes, so symlink aliases cannot select a personal home.
- Added passage-free natural flags to checkpoint rows and bumped checkpoint/evaluator format to v3. Flags are saved immediately after each natural session; `grounded` is the only successful publication status.
- Natural publication metrics aggregate stored flags only. Resume/publish does not consult the process-local issued-evidence store. Verification scoring is unchanged.

### Verification

```text
$ npx vitest --run test/evaluation/scifact-setup.test.ts test/evaluation/scifact-e2e.test.ts test/evaluation/scifact-e2e-checkpoint.test.ts test/evaluation/scifact-e2e-score.test.ts
Test Files  4 passed
Tests  43 passed
```

```text
$ npm run typecheck
> tsc -p tsconfig.json --noEmit
(exit 0)
```

### Concerns

No provider run was made.

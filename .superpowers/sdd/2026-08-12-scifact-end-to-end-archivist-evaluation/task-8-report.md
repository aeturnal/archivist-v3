# Task 8 Report: Source-checkout CLI

## RED

Created `test/scripts/evaluate-scifact-e2e.test.ts` before the CLI.

```text
$ npx vitest --run test/scripts/evaluate-scifact-e2e.test.ts
FAIL  test/scripts/evaluate-scifact-e2e.test.ts
Error: Cannot find module '../../scripts/evaluate-scifact-e2e.ts'
Test Files  1 failed (1)
Tests  no tests
```

## Files

- `scripts/evaluate-scifact-e2e.ts` — strict train-only source-checkout CLI and bounded JSON output.
- `test/scripts/evaluate-scifact-e2e.test.ts` — parser, no-work preview, cost gate, and packed-install guard tests.
- `package.json` — adds `eval:scifact:e2e`.
- `README.md` — operational command, safety, resume, and artifact guidance.

## GREEN / verification

```text
$ npx vitest --run test/scripts/evaluate-scifact-e2e.test.ts test/evaluation/scifact-e2e.test.ts test/evaluation/scifact-e2e-session.test.ts
Test Files  3 passed (3)
Tests  18 passed (18)
```

```text
$ npm run typecheck && npm run build && npm test && git diff --check
Test Files  72 passed | 1 skipped (73)
Tests  1239 passed | 4 skipped (1243)
(exit 0)
```

Vitest emitted Node's existing SQLite experimental warning only.

## Self-review

- The CLI requires unique explicit source, home, train split, and output flags; confirmation is a duplicate-rejected boolean.
- The source-checkout guard runs before all evaluation activity. Preview uses the existing evaluator path and returns one bounded JSON object without output creation, runner calls, provider calls, or embedding work.
- The selected isolated model is read through the existing runtime/container path, then the runtime and container are disposed on success or failure. The CLI does not stage, copy, or remove credentials.
- Confirmed output remains the evaluator's checkpoint/resume flow and final `run.jsonl` plus `metrics.json`; no report generator or dependency was added.

## Concerns

No paid provider run was made. A dedicated evaluation home and explicit `--confirm-provider-cost` remain required.

## Fix round 1: packed npm-script preflight

### RED

Added a real packed-install regression to `test/release/layer-1-contract.test.ts`. Before the fix:

```text
$ npx vitest --run test/release/layer-1-contract.test.ts
FAIL rejects the end-to-end command from a real packed installation before resolving tsx
Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/tmp/.../package/scripts/evaluate-scifact-e2e.ts'
```

The packed archive contains `package.json` but excludes `scripts/`; therefore npm reached `tsx` before the TypeScript CLI's own guard.

### Fix

- `package.json` now runs a Node-stdlib `existsSync` preflight in `eval:scifact:e2e`. It prints the stable source-checkout-only error and exits before resolving `tsx` when the source script is absent.
- The release regression packs, extracts, and executes the actual package command. No evaluator launcher, evaluator package files, or dependencies were added.

### Verification

```text
$ npx vitest --run test/scripts/evaluate-scifact-e2e.test.ts test/release/layer-1-contract.test.ts
Test Files  2 passed (2)
Tests  14 passed (14)
```

```text
$ npm run typecheck
> tsc -p tsconfig.json --noEmit
(exit 0)
```

### Concerns

No paid provider run was made.

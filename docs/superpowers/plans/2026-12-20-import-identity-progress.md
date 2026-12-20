# Import identity execution ledger

Product base: `91957a2` (local `main`). Approved design: `069bd73`. Execution worktree: `feature/import-identity`. Product implementation has not started.

## Focused baseline

Both runs used Node `22.24.0`, the pinned package lock (Pi `0.84.1`), disposable fixtures, and no provider calls.

- Windows: `npm ci --offline --no-audit --no-fund`, then `npm test -- test/documents/import-request.test.ts test/documents/durable-import.test.ts test/documents/recovery.test.ts test/storage/registry-lifecycle.test.ts test/e2e/durable-ingestion.test.ts --maxWorkers=1`. **107 passed, 3 skipped**, five files.
- Debian WSL: extracted `git archive --format=tar 069bd73` on the Linux filesystem and linked only the existing Debian `node_modules`, not source or fixtures. Verified Node reported `linux` and the snapshot cwd before running `node ./node_modules/vitest/vitest.mjs --run --root "$PWD" test/documents/import-request.test.ts test/documents/durable-import.test.ts test/documents/recovery.test.ts test/storage/registry-lifecycle.test.ts test/e2e/durable-ingestion.test.ts test/evaluation/scifact-setup.test.ts --maxWorkers=1`. **122 passed**, six files. An earlier invocation resolved Vitest to the Windows-mounted checkout and timed out; it is not baseline evidence.
- These are focused baselines, not full-suite passes. See [the integrated storage ledger](2026-12-20-file-publication-recovery-progress.md) for pre-existing broad failures.

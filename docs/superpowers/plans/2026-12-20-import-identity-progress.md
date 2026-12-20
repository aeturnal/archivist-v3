# Import identity execution ledger

Product base: `91957a2` (local `main`). Approved design: `069bd73`. Execution worktree: `feature/import-identity`. Task 14 verified product and test tip `b091af8c5051d57f262371c78fd4f240f8634c9d`. This evidence is not the independent branch review or authorization to integrate.

## Focused baseline

Both runs used Node `22.24.0`, the pinned package lock (Pi `0.84.1`), disposable fixtures, and no provider calls.

- Windows: `npm ci --offline --no-audit --no-fund`, then `npm test -- test/documents/import-request.test.ts test/documents/durable-import.test.ts test/documents/recovery.test.ts test/storage/registry-lifecycle.test.ts test/e2e/durable-ingestion.test.ts --maxWorkers=1`. **107 passed, 3 skipped**, five files.
- Debian WSL: extracted `git archive --format=tar 069bd73` on the Linux filesystem and linked only the existing Debian `node_modules`, not source or fixtures. Verified Node reported `linux` and the snapshot cwd before running `node ./node_modules/vitest/vitest.mjs --run --root "$PWD" test/documents/import-request.test.ts test/documents/durable-import.test.ts test/documents/recovery.test.ts test/storage/registry-lifecycle.test.ts test/e2e/durable-ingestion.test.ts test/evaluation/scifact-setup.test.ts --maxWorkers=1`. **122 passed**, six files. An earlier invocation resolved Vitest to the Windows-mounted checkout and timed out; it is not baseline evidence.
- These are focused baselines, not full-suite passes. See [the integrated storage ledger](2026-12-20-file-publication-recovery-progress.md) for pre-existing broad failures.

## Task 14 — cross-platform verification

### Verification corrections

The first run at `419eca6` exposed four outdated assertions on both platforms: one import test still expected the temporary unique-filename restriction, and three release-contract checks either expected the previous schema policy or caught an inadvertently dropped explanation of bounded evidence. `b091af8` corrects those tests and restores the evidence wording. It changes only tests and documentation. Independent scoped review found no material issues; this is not the Task 15 review. All final runs below use `b091af8` with Node `22.24.0`, npm `10.9.9`, pinned Pi `0.84.1` and disposable fixtures.

### Debian WSL

Extracted `git archive b091af8` to an ext4 directory and linked only Debian `node_modules`; `npm run typecheck` and `npm run build` each exited 0. Focused gates were combined to avoid duplicate execution (counts are passed / failed / skipped):

| Command | Exit | Counts |
|---|---:|---:|
| `npm test -- test/storage/registry.test.ts test/storage/registry-lifecycle.test.ts test/domain/contracts.test.ts test/documents/import-request.test.ts test/documents/managed-source.test.ts test/documents/import-service.test.ts test/documents/durable-import.test.ts test/documents/recovery.test.ts test/documents/corpus-admin.test.ts test/app/container.test.ts test/evidence/publication.test.ts test/retrieval/search-service.test.ts test/retrieval/integrity-fence.test.ts --maxWorkers=1` | 0 | 492 / 0 / 2 |
| `npm test -- test/pi test/e2e test/evaluation/scifact-setup.test.ts test/scripts/setup-scifact-eval.test.ts --maxWorkers=1` | 1 | 249 / 2 / 3 |
| `npm test -- --shard=1/4 --maxWorkers=2` | 0 | 245 / 0 / 1 |
| `npm test -- --shard=2/4 --maxWorkers=2` | 0 | 365 / 0 / 1 |
| `npm test -- --shard=3/4 --maxWorkers=2` | 1 | 337 / 2 / 4 |
| `npm test -- --shard=4/4 --maxWorkers=2` | 0 | 387 / 0 / 2 |

**Full Debian total: 1,334 passed, 2 failed, 8 skipped.** Both failures reproduced from an unchanged `git archive 91957a2` using `node ./node_modules/vitest/vitest.mjs --run --root "$PWD" test/pi/resources.test.ts test/pi/runtime.test.ts --maxWorkers=2` (75 passed, 2 failed). `contains the thirteen-tool closed-world answer-submission policy` and `isolates Pi managers and resources while using the launch directory and Archivist tools` both expect the old `For a corpus question, search and rea…` policy wording. The SciFact symlink test passed in the Debian acceptance group.

### Offline real Docling smoke

Run separately on Windows and Debian with `HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 UV_OFFLINE=1 ARCHIVIST_TEST_OFFLINE_DOCLING=1 npm test -- test/e2e/import-identity.test.ts -t 'real offline Docling' --maxWorkers=1`, environment limited to that command. On each platform: exit 0, **1 passed, 1 filtered**. Used the default real worker and locked local cache, fake embeddings, and disposable homes. The scenario imports two distinct `Notes.md` files, lists active metadata with separate labels and IDs, confirms replacement of one by citation ID, and checks its managed `.txt` file preserves the display name. Reopen uses zero recovery embedding calls, removes the retired citation and its index rows, and searches successfully for both revised and untouched evidence without returning retired text. The public `list_documents` projection is checked separately by the Pi suite. This is restart and file-integrity evidence, not a power-loss test.

### Native Windows

`npm run typecheck` and `npm run build` each exited 0. Final full suite (passed / failed / skipped):

| Command | Exit | Counts |
|---|---:|---:|
| `npm test -- --shard=1/4 --maxWorkers=2` | 1 | 231 / 4 / 10 |
| `npm test -- --shard=2/4 --maxWorkers=2` | 1 | 352 / 3 / 11 |
| `npm test -- --shard=3/4 --maxWorkers=2` | 1 | 313 / 17 / 13 |
| `npm test -- --shard=4/4 --maxWorkers=2` | 1 | 364 / 6 / 18 |

**Full Windows total: 1,260 passed, 30 failed, 52 skipped.** Compared all 32 failure-title/leading-error pairs (including secondary teardown errors) against the baseline groups below, normalizing absolute paths. Every candidate pair and its multiplicity was present on unchanged `91957a2`; no candidate-only pair. The baseline additionally timed out packing one fixture which passed on the final tip.

| Baseline command (all exit 1) | Counts |
|---|---:|
| `npm test -- test/app/container.test.ts test/evaluation/scifact-e2e.test.ts test/evaluation/scifact-setup.test.ts test/release/layer-1-contract.test.ts --maxWorkers=2` | 72 / 5 / 6 |
| `npm test -- test/config/layout.test.ts test/documents/import-service.test.ts test/evaluation/scifact-e2e-checkpoint.test.ts test/evaluation/scifact-retrieval-run.test.ts --maxWorkers=2` | 56 / 3 / 4 |
| `npm test -- test/pi/isolated-config.test.ts test/pi/private-json.test.ts test/pi/resources.test.ts test/pi/runtime.test.ts --maxWorkers=2` | 81 / 17 / 11 |
| `npm test -- test/embeddings/openai.test.ts test/scripts/evaluate-scifact-reasoning.test.ts test/storage/registry.test.ts --maxWorkers=2` | 56 / 6 / 2 |

The matching failures cover Windows symlink fixture `EPERM`, Unix-mode and Pi runtime assertions, two policy-text assertions, lexical `/tmp` handling, and SQLite teardown `EBUSY`. The SciFact setup symlink test fails when creating its fixture, not in matching or import; the same test passes on Debian. No privileges or test expectations were changed for these baseline cases. Raw Windows logs, including exact title/leading-error pairs, are in the ignored SDD workspace for this plan (`task-14-win-final-shard*.log`, `task-14-win-baseline-group*.log`); Debian and smoke logs are in the OS temp directory (`archivist-task14-22zIXf`).

Final Windows focused gates:

| Command | Exit | Counts |
|---|---:|---:|
| `npm test -- test/domain/contracts.test.ts test/documents/import-request.test.ts test/documents/import-service.test.ts test/documents/durable-import.test.ts test/documents/managed-source.test.ts test/documents/recovery.test.ts --maxWorkers=1` | 0 | 272 / 0 / 11 |
| `npm test -- test/storage/registry.test.ts test/storage/registry-lifecycle.test.ts test/app/container.test.ts test/documents/corpus-admin.test.ts test/evidence/publication.test.ts test/retrieval/integrity-fence.test.ts test/retrieval/search-service.test.ts --maxWorkers=1` | 1 | 195 / 3 / 11 |
| `npm test -- test/pi --maxWorkers=1` | 1 | 198 / 16 / 11 |
| `npm test -- test/e2e --maxWorkers=1` | 0 | 10 / 0 / 1 |
| `npm test -- test/evaluation/scifact-setup.test.ts test/scripts/setup-scifact-eval.test.ts --maxWorkers=1` | 1 | 17 / 1 / 0 |

Residual failures reproduced on the baseline; the suites are not green. Stop before Task 15 pending approval to carry those baseline failures into independent branch review. No merge, push, installation, live provider, migration, or release sign-off.

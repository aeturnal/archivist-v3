# Preserve Occupied Destination Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A final file that blocked publication survives failed-version cleanup and recovery even if the staged file is gone by the time cleanup runs.

**Architecture:** When finalization identifies an occupied destination, store that disposition in the existing failed version's SQLite error-code field in the same transaction that schedules cleanup. A failed-version cleanup with this disposition deletes only the staged copy, then completes its existing vector/source/registry steps. Keep the outward import/recovery error generic and path-free.

**Tech Stack:** TypeScript, Node.js SQLite, Vitest, native Windows and Debian WSL.

**Spec:** [Cross-platform storage design](../specs/2026-12-20-cross-platform-file-storage-design.md) and the user-approved scope for the reopened [publication and recovery task](2026-12-20-file-publication-recovery.md).

## Global Constraints

- No schema change, migration, installed-app changes, or provider calls. Work on `fix/preserve-occupied-destination`, not `main`.
- Preserve ordinary cleanup and hard-link verification. No promise about a collision that was never recorded, or about Windows power-loss durability.
- No push or integration on the basis of this plan alone. Record the fresh independent review before any integration decision.

## Review Focus

- A detected collision survives closing and reopening the registry, even without the staged filename.
- Startup recovery detects and records the same collision when it attempts finalization itself.
- A second failure transition for the same version cannot clear the disposition. Same-file hard-link retries and ordinary failed-version cleanup still work.
- Public errors disclose no private paths or new internal disposition.

### Task 1: Store the collision disposition and honor it on cleanup

**Files:** `src/documents/{managed-source,import-service,recovery-service,cleanup-service}.ts`, `src/domain/contracts.ts`, `src/storage/registry.ts`, `test/documents/{durable-import,recovery}.test.ts`, `test/storage/registry.test.ts`.

**Interfaces:** `ManagedSourceDestinationOccupiedError` identifies a distinct occupied final at `finalize`. An internal `MANAGED_SOURCE_DESTINATION_OCCUPIED` constant identifies that failure in the registry. `CleanupRecord.preserveFinal?: true` is set only for a failed version carrying that disposition; `CleanupService` uses `discardStaged` instead of `discard` for that record.

- [x] Add an import regression for the reviewed failure: create an occupied final, defer cleanup once, assert the import failed and the final remains, remove the staged name, then reopen. Assert the existing final bytes, no pending cleanup, and the old active version. Run on Windows and observe the existing final disappear.
- [x] Add a recovery case with an indexed staged version and unrelated final. Defer cleanup once so the failed version persists, remove the staged name, then run cleanup again. Assert the final remains and the pending version never activates. Add a registry case that verifies a second generic failure cannot clear an already recorded collision marker.
- [x] Throw the typed conflict for an occupied distinct final; thread its internal code through import and recovery failure recording without changing public output. Read the disposition alongside failed-version cleanup records; do not overwrite it on a later failure transition. Keep cleanup guarded by the existing active-version check and finish the same steps after discarding only the staged name.
- [x] Run the red regressions green and run the focused managed-source, durable import, recovery, registry and lifecycle tests, plus builds, on both platforms. See verification below for the reproduced Windows baseline failure.

- [x] Commit locally and package the committed range for one independent final review. Record the verdict, dispositions, and any unresolved test gate before integration or marking the task complete.

## Verification before review

All three new regressions failed before implementation on Windows: both retry paths deleted the occupied destination, and the registry lost the disposition after a second failure. Both builds passed. The six-file suite on Debian WSL passed all 125 tests. Windows passed 113 tests with 11 skips and one failure (`preserves the sanitized open error when failed-open close throws`); the same `EBUSY` cleanup error reproduced on unchanged local `main` at `d89da60`. The interrupted-writer checkpoint timed out in a parallel run but passed in the serial run, so verify the focused gate with one worker.

## Independent review and fix pass

- The reviewer inspected `d89da60..d9ca7bd` and found that a secondary handle-close failure could mask an already detected collision. Fault injection confirmed the finding separately for the staged handle and final handle. Finalization now retains the collision error when closing also fails.
- The wider Windows run uncovered an existing file-identity precision problem: two different files can have the same ID when Windows file IDs are read as JavaScript numbers. A deterministic regression reproduced the false match. Managed-source identity checks now use exact integer file IDs, including when checking collisions before cleanup.
- All three follow-up regressions went red-to-green. Both builds passed. Debian WSL: 128 passed in the six-file focus. Windows: 116 passed, 12 skipped, excluding the single reproduced baseline `EBUSY` test. A concurrent-finalization rejection also reproduced on unmodified `d89da60`; the focused serial run passed it. Neither issue is a full-suite sign-off.
- Post-fix full-suite gate: Debian WSL passed 1,288 tests, skipped 7, and failed the same two Pi tests previously reproduced on the baseline. The initial Windows full-suite rerun did not finish within 115 seconds; see the completed sharded run below. The reviewed branch stays separate from `main`.
- Deferred minor: add an explicit assertion that the staged name is deleted when it is still present after a recorded collision, and pin the whole public error object, not just its stable code. The retry regressions deliberately remove the staged name first.
- Ruling: the guarantee starts when the collision record commits. Loss before recording, Linux filesystems outside the tested environment, and Windows power-loss durability remain outside this verification. Do not push or merge based on these results alone.

## Windows full-suite follow-up

On `3b3a546`, all four `npm test -- --shard=N/4 --maxWorkers=2` runs finished in 23–34 seconds each. Across all 74 files: **1,214 passed, 30 failed, 51 skipped**. All managed-source, durable-import and recovery regressions passed. Re-running the 13 failing files on unchanged local `main` (`d89da60`) reproduced all 30 failed tests. The normalized test titles and leading error summaries matched, including cases where a failed test also reported a cleanup error. No patch-specific failures were observed in this run. The full suites are still not green; local integration remains a separate decision, and this is not release sign-off.

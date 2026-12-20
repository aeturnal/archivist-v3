# File Publication and Recovery Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Find and verify a Windows-compatible publication path for ordinary managed source files without weakening the existing Linux recovery contract.

**Architecture:** Keep the current filesystem backend, registry, index, and activation sequence. First prove the platform operation in isolation; only a supported solution graduates to a narrow publishing change. Keep existing corpora and the installed build outside the trial.

**Tech Stack:** Node.js, TypeScript, Vitest, native Windows, Debian WSL, Docling, fake embeddings, Pi 0.84.1.

**Spec:** `docs/superpowers/specs/2026-12-20-cross-platform-file-storage-design.md`, first milestone only.

## Global Constraints

- Use an isolated checkout from the Pi 0.84.1 baseline; no real corpora, credentials, provider charges, or migration.
- Preserve no-clobber publication, identity checks, activation verification, bounded recovery, and the existing Linux directory flush.
- No new labels, filename identity rules, macOS work, or Pi upgrade.
- Process termination checks do not demonstrate power-loss persistence. No silent fallback to skipping a required flush.

## Review Focus

- Task 2: unsupported or ambiguous Windows persistence behavior must stop the production change, not become a successful no-op.
- Tasks 3–4: a changed source identity and an already occupied destination must fail safely.
- Task 5: an incomplete, fully indexed, or damaged replacement must produce the correct recovery outcome without provider calls.
- Task 6: an already active version with a damaged source must not issue stale evidence.
- Task 7: unsupported profile repair must not reset the index.

### Task 1: Record the baseline (no product changes)

- [ ] Create an isolated checkout from the Pi 0.84.1 baseline.
- [ ] Run `npm test -- test/documents/managed-source.test.ts test/e2e/durable-ingestion.test.ts` on native Windows and Debian WSL.
- [ ] Record existing failures by platform. Distinguish Unix-only test assumptions from broken portable behavior; don't fix unrelated baseline failures in this plan.

### Task 2: Verify a Windows publication method (no product changes)

- [ ] Trace folder operations in `src/documents/managed-source.ts` for staging, finalizing, and cleanup. Record which durable transition follows each operation.
- [ ] Check documented Windows persistence guarantees for those operations. Treat the separate profile path as Task 7, not as part of this spike.
- [ ] Probe the candidate on disposable files: stop the writer immediately after publication and check the destination on reopen.
- [ ] Probe publication with the destination already occupied: the existing bytes must not change.
- [ ] Record which guarantees are documented and which were observed. **Stop before Task 3** if no method meets the required durability and no-overwrite contract. Never use process-stop results alone as proof of power-loss persistence.

### Task 3: Fix source staging only

- [ ] Run `npm test -- test/documents/managed-source.test.ts -t 'stages an opaque copy'` on Windows to reproduce the staging failure.
- [ ] Check that a staging-focused case exercises `stageFromOriginal` without requiring finalization. If the existing test also finalizes, add a staging-only case: assert `readStaged` returns the original bytes and no final entry exists. Verify that case fails before editing staging code.
- [ ] Change only staging's required Windows operations in `src/documents/managed-source.ts`. Preserve identity checks, file flushing, error redaction, and the Linux behavior.
- [ ] Run the staging case and existing staging identity cases on both platforms. Before moving on, just the staging tests need to pass; finalization belongs to Task 4.

### Task 4: Fix finalization and verify cleanup

- [ ] Run the existing finalization tests in `test/documents/managed-source.test.ts` on Windows with staging fixed. Confirm a normal finalize succeeds only when it can publish safely, and a different file already at the destination is not overwritten.
- [ ] Apply the verified method to finalization in `src/documents/managed-source.ts` if still needed. Keep the `finalize` interface and Linux behavior unchanged.
- [ ] Run the finalization tests on both platforms.
- [ ] Run the managed-source cleanup tests on Windows. If cleanup still fails, capture a cleanup-only failing case before modifying the applicable discard operation. Do not change cleanup ordering or registry behavior.
- [ ] Run `npm test -- test/documents/managed-source.test.ts` on both platforms. Report any remaining platform-specific test assumptions separately.

### Task 5: Test interrupted replacements (test-only unless a case exposes a bug)

- [ ] In `test/e2e/durable-ingestion.test.ts`, kill the writer before indexing completes. On reopening, assert that search returns the old text and cleanup removes the unfinished replacement.
- [ ] Add a separate case that kills the writer after indexing but before activation. On reopening, assert that verified local work becomes active and search returns the new text.
- [ ] Add a separate case with a damaged pending source at that second interruption point. Assert that reopening does not activate it and search still returns the old text.
- [ ] Assert zero embedding calls **during reopening** in each case. Run the tests on both platforms with fake embeddings. If a case exposes a new recovery defect, isolate it in its own test-first change rather than expanding the publishing patch.

### Task 6: Withhold evidence for a damaged active source

- [ ] In `test/e2e/secure-vertical-slice.test.ts`, change an already active managed copy and assert that search issues none of its stale text. Confirm the test fails before changing retrieval.
- [ ] Add a separate case for a missing active copy with the same expectation.
- [ ] Add the minimal managed-source integrity check before issuing candidate evidence. Keep startup recovery bounded; do not perform an unbounded startup scan or change citation rendering.
- [ ] Run the evidence checks and the normal successful-search test on both platforms.

### Task 7: Protect rebuild from unsupported profile repair

- [ ] In `test/documents/corpus-admin.test.ts`, simulate an unsupported required profile publication and assert that confirmed rebuild fails before index reset. Confirm the regression test fails before changing rebuild.
- [ ] Add a check before index reset for rebuilds that require a profile operation the platform cannot safely perform. In `src/documents/corpus-admin-service.ts` and `src/config/profile.ts`, preserve supported no-clobber repair and malformed-profile rejection; don't silently skip the directory flush.
- [ ] Run the focused rebuild case and the existing supported repair tests on both platforms. Verify ordinary same-profile rebuild still works separately from repair.

### Task 8: Verify and review (no new behavior)

- [ ] Run `npm run build` on native Windows and Debian WSL.
- [ ] Run the relevant managed-source, profile, rebuild, and end-to-end tests on both platforms. Check that completed replacement and confirmed removal still work.
- [ ] Run one real-Docling import and search with fake embeddings on each platform.
- [ ] Record exact results, known Windows limits, and whether the file backend is ready for wider use. Keep changes local unless separately authorized to push.

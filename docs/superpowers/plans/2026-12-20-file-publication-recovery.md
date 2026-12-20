# File Publication and Recovery Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Find and verify a Windows-compatible publication path for ordinary managed source files without weakening the existing Linux recovery contract.

**Architecture:** Keep the current filesystem backend, registry, index, and activation sequence. First prove the platform operation in isolation; only a supported solution graduates to a narrow publishing change. Keep existing corpora and the installed build outside the trial.

**Tech Stack:** Node.js, TypeScript, Vitest, native Windows, Debian WSL, Docling, fake embeddings, Pi 0.84.1.

**Spec:** `docs/superpowers/specs/2026-12-20-cross-platform-file-storage-design.md`, first milestone only.

## Closeout

The implementation was integrated into local `main` at `4575862` under the revised Windows contract, along with the separate Windows settings-lock fix. A subsequent independent review reopened Task 4. The [reviewed follow-up](2026-12-20-preserve-occupied-destination.md) was integrated at `403a643`: once a publication collision is recorded, cleanup preserves the occupied destination even if the staged entry disappears. See the [progress notes](2026-12-20-file-publication-recovery-progress.md) for evidence and release limits.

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

- [x] Create an isolated checkout from the Pi 0.84.1 baseline.
- [x] Run `npm test -- test/documents/managed-source.test.ts test/e2e/durable-ingestion.test.ts` on native Windows and Debian WSL.
- [x] Record existing failures by platform. Distinguish Unix-only test assumptions from broken portable behavior; don't fix unrelated baseline failures in this plan.

### Task 2: Verify a Windows publication method (no product changes)

- The implementation and review covered staging, finalization, and cleanup. The ledger records the platform probes and rulings, not a separate operation-by-operation transition trace.
- [x] Check documented Windows persistence guarantees; defer the profile path to Task 7.
- [x] Probe hard-link publication on disposable files by stopping the writer immediately after publication and checking the destination.
- [x] Verify that publication leaves an occupied destination unchanged.
- [x] Record the guarantees and stop before product changes when no equivalent Windows directory flush could be established. Work resumed only after the user approved no equivalent Windows power-loss guarantee, with file flushing, no-overwrite publication, and evidence verification retained.

### Task 3: Fix source staging only

- [x] Reproduce the Windows failure with the staging-only `reads the exact staged bytes` regression, then verify that it passes.
- [x] Guard unsupported Windows directory operations while preserving identity checks, file flushing, error redaction, and Linux behavior. The directory helper is shared with finalization and cleanup, so Tasks 3 and 4 were not shipped as separate patches.
- [x] Run the managed-source suite, including staging identity coverage, on both platforms.

### Task 4: Fix finalization and verify cleanup

- [x] Retain no-overwrite hard-link publication and verify finalization on both platforms using the shared directory helper from Task 3.
- [x] Reproduce and fix failed-import cleanup deleting an occupied destination. The regression exercises replacement and a recovery retry, rather than only calling the discard helper. Preserve cleanup ordering and registry behavior.
- [x] Run `test/documents/managed-source.test.ts` on both platforms and record the platform-specific skips.
- [x] Preserve an occupied destination when retrying cleanup after the staged entry disappears, once the collision has been recorded. See the [follow-up plan](2026-12-20-preserve-occupied-destination.md) for the Windows reproduction, fix, and cross-platform verification.

### Task 5: Test interrupted replacements (test-only unless a case exposes a bug)

- [x] In `test/e2e/durable-ingestion.test.ts`, kill the writer before indexing completes; verify old evidence and cleanup on reopen.
- [x] Kill the writer after indexing but before activation; verify intact work becomes active and search returns new evidence.
- [x] Damage the pending source at the second interruption point; verify it does not activate and search still returns old evidence.
- [x] Assert zero embedding calls during reopening in all three cases, and run them on both platforms with fake embeddings.

### Task 6: Withhold evidence for a damaged active source

- [x] Add changed-copy and missing-copy regressions in `test/e2e/secure-vertical-slice.test.ts`; confirm both fail before changing retrieval.
- [x] Verify managed-source integrity before issuing evidence without adding an unbounded startup scan or changing citation rendering.
- [x] Run the evidence regressions and the normal successful-search test on both platforms.

### Task 7: Protect rebuild from unsupported profile repair

- [x] Reproduce premature index reset on native Windows before the fix. Verify legacy and missing profile rejection without reset in `test/documents/corpus-admin.test.ts` rather than simulating an unsupported flush.
- [x] Reject unsupported profile changes before index reset; preserve Linux no-clobber repair and malformed-profile rejection.
- [x] Verify same-profile rebuild on both platforms, supported profile repair on Linux, and safe rejection on Windows.

### Task 8: Verify and review (no new behavior)

- [x] Run `npm run build` on native Windows and Debian WSL.
- [x] Run the focused storage, profile, rebuild, and end-to-end suites on both platforms, including completed replacement and confirmed removal.
- [x] Run a real-Docling import and search with fake embeddings on each platform.
- [x] Review the branch and record results and limits. The focused suites passed, and the reviewed Task 4 follow-up is integrated locally. The full suites are not green; this is not a release sign-off.

# Verified version activation design

Status: proposed for review.

## Goal

Give fresh import and startup recovery one deep module for promoting an indexed document version to the active searchable version, with the same verification, managed-file publication and atomic registry activation requirements on both paths.

This is the second architecture recommendation at `00453b7`. Implement after the [canonical document indexing design](2026-12-21-canonical-document-indexing-design.md), which owns index verification and expected-identity construction.

## Current friction

`ImportService.importFile` in `src/documents/import-service.ts` verifies an index, finalizes a staged source, checks final bytes and mnemonic, records verification and activates the ready version. `RecoveryService.resumeIndexed` in `src/documents/recovery-service.ts` reconstructs the expected identities, performs largely the same activation progression and handles a version whose source may already have been finalized.

`SqliteCorpusRegistry.activateReady` already deeply owns the atomic active-pointer change, expected-version precondition and durable retirement record. `ManagedSourceStore.finalize` already owns safe filesystem publication. Preserve these seams. Concentrate the remaining cross-store sequencing in one module so callers cannot accidentally omit a verification or advance the durable pointer too early.

## Proposed module

Place verified version activation in `src/documents/`. Its interface accepts the durable indexed version metadata, current fingerprint, ordered expected identities that the workflow has established from canonical material, and whether the source is staged or already final. It encapsulates the sequence below and returns the existing `ActivationResult` containing the ready version and any superseded-version cleanup ID.

Use the existing registry, vector index, managed source and mnemonic dependencies. Index verification uses the shared operation from the canonical document indexing module. Accept a staged/final source state explicitly from the caller, because fresh import has established a staged source and only recovery may select a verified final source after typed staged absence.

The workflow validates eligibility before invoking activation. Fresh import must already have persisted expectations and index state. Recovery must establish fingerprint agreement, an eligible indexed version, valid counts and an exact ordered match between reconstructed and persisted identities. Activation itself requires nonempty expectations and appropriate metadata and delegates durable state checks to the registry.

## Activation sequence

1. Verify the actual index rows against the ordered expected identities and fingerprint. Require version ID and expected/actual counts to agree.
2. Finalize a staged source through the existing managed source module. An already-final source selected by eligible recovery bypasses the publication operation.
3. Read the final managed bytes and verify the complete content hash. Verify that content derives the version's expected mnemonic.
4. Persist the confirmed actual chunk count through `recordVerification` only after both index and final source verification succeed.
5. Call `activateReady`. Let its SQLite transaction verify the durable state and fingerprint, compare the expected old active pointer, update the active pointer and schedule superseded-version cleanup atomically.
6. Return the committed outcome and cleanup ID to the caller. The caller owns immediate or bounded deferred cleanup and the appropriate report.

```mermaid
flowchart TD
    A[Indexed version] --> B[Verify expected index rows]
    B --> C{Source state}
    C -->|Staged| D[Finalize managed source]
    C -->|Already final| E[Read final bytes]
    D --> E
    E --> F[Verify content hash and mnemonic]
    F --> G[Record verification]
    G --> H[Atomic registry activation]
    H --> I[Ready version and cleanup ID]
```

Recovery retains its earlier source hash and mnemonic checks before canonical reconstruction. It may resume indexed work even when verification was recorded before process interruption; it must reverify the actual source and index. It makes no provider calls.

## Failure and interruption contract

The [cross-platform file storage design](2026-12-20-cross-platform-file-storage-design.md) and [import identity design](2026-12-20-import-identity-design.md) govern behavior.

| Failure or interruption | Required outcome |
| --- | --- |
| Index mismatch, invalid verification result or corrupt source | Activation fails before a pointer change. The previous active version remains searchable when its own integrity is valid. |
| Process exits after index write, before finalization | Eligible recovery can reconstruct and verify the indexed work locally and safely activate it. |
| Process exits after final hard link, before staged unlink | Existing managed-file publication resumes only a matching file identity. |
| Process exits after source finalization or recorded verification, before activation | Recovery verifies the finalized source and actual index again before activation. |
| Final destination occupied by a different file | Preserve the typed occupied-destination error for the caller's durable failure transition. Cleanup preserves the foreign destination across retries. |
| Target removed or replaced before activation | Registry rejects the stale expected active pointer. The failed version is cleaned without retiring a newer winner. |
| Activation committed, subsequent cleanup fails | The committed version remains active. Import reports success with pending cleanup; recovery retains durable cleanup work. |

Use the present managed source API for no-overwrite publication, identity checks, file flush and Linux directory flush. Recovery can fall back from staged to final only on the existing typed staged-absent result. Other source failures stay fail-closed. Windows process-interruption support and its documented power-loss limits remain as specified.

Failure reporting is the responsibility of each workflow. Preserve typed internal errors until `failAndScheduleCleanup` has the necessary collision evidence. Public exposure remains limited to the appropriate stable code and safe message. Reuse `CleanupService` and its durable step transitions, keeping the current independent 25-item recovery/cleanup bounds.

## Acceptance criteria

- Exercise the activation seam using disposable SQLite, LanceDB and managed files, with enough real index data to verify metadata and payload integrity. Tests use local fixtures and fake embeddings during preparation only.
- Verify staged and previously finalized versions, corrupt final bytes, corrupt expected metadata, mismatched verification responses and mnemonic mismatch. All invalid work is rejected before active-pointer changes.
- Inject failures before and after each durable transition where restart behavior matters. Verify the previous active version, exact new rows after success and retirement cleanup ownership.
- Retain occupied-destination and hard-link interruption coverage from `test/documents/recovery.test.ts`, and interruption, stale replacement and activation/cleanup coverage from `test/documents/durable-import.test.ts` and `test/e2e/durable-ingestion.test.ts`.
- Retain same-display-name independence, verified skips, exact replacement previews and batch labels through the existing import entry point. Reopening the corpus activates only an eligible indexed version.
- Run typecheck, focused document and registry tests, and offline integration tests. Exercise real managed-file publication on native Windows and Linux where the existing acceptance environments are available, recording any unverified platform separately.

## Scope

This module owns indexed-to-ready activation. Import admission, replacement confirmation, duplicate skip decisions, batch labels, Docling preparation, full-corpus rebuild sequencing and per-candidate search integrity remain in their current workflow owners. Use schema 4, the current managed-file backend, atomic registry activation and durable cleanup.

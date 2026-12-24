# Canonical document indexing design

Status: proposed for review.

## Goal

Deepen the canonical document indexing module so import, recovery and confirmed rebuild use one implementation of the rules that turn managed source bytes into canonical chunks, index rows and expected chunk identities. Give all three workflows the same verification contract while preserving their existing lifecycle and provider-spending rules.

This is the first recommendation from the architecture review at `00453b7`. It is foundational to the [verified version activation design](2026-12-21-verified-version-activation-design.md).

## Current friction

`src/documents/import-service.ts` and `src/documents/corpus-admin-service.ts` independently normalize bytes, request Docling chunks with a 1,024-token ceiling, project metadata into indexed rows and embed in batches of 32. Both compute expected identities after constructing rows. `src/documents/recovery-service.ts` independently reconstructs the non-vector payloads and expected identities without embedding.

The digest calculation in `src/storage/chunk-payload.ts` centralizes serialization and hashing. The three callers still have to know the exact input fields and how those fields are derived. A change in canonical text, coordinates, chunking or metadata requires synchronized edits across all three paths. Import also discards the result returned by `VectorIndex.verify`, while rebuild and recovery explicitly validate its version and counts.

The existing Docling and embedding interfaces already have real and fake adapters. The new depth comes from concentrating canonical indexing knowledge above these seams, using the existing adapters.

## Proposed module

Place the canonical document indexing module in `src/documents/`. It owns three related operations.

1. Prepare canonical index material from the verified source bytes, document/version metadata, target fingerprint and an existing Docling chunking session. The resulting material contains the canonical non-vector payloads, their ordered expected identities, and the corresponding transient embedding inputs.
2. Materialize indexed rows from prepared material using the injected embedding provider. Internally batch contextualized embedding inputs and pair each vector with its canonical payload; return the indexed rows and the expected identities derived from that same preparation.
3. Verify a version's expected identities against the vector index using the supplied fingerprint. Require the returned version ID and both counts to agree with the expectation. Report the confirmed count to the workflow.

The preparation result should make it difficult to associate embedding inputs with the wrong row or digest. Callers need the expected identities, count and rows at specific durable transition points. Keep row-field construction, ordering, digest preimage construction and vector pairing internal. Reuse `IndexedChunk`, `ExpectedChunkIdentity`, `VersionVerification`, `IndexFingerprintV2`, `DoclingChunkDraft` and the existing hash function where appropriate.

The module accepts an already-open chunking session so the import, recovery and rebuild workflows continue to own session reuse, lazy opening and closure. Preparation must be usable without an embedding provider. Embedding is a separate operation that only import and confirmed rebuild invoke. The verification operation may take existing expected identities for a previously indexed version.

```mermaid
flowchart TD
    I[Import] --> P[Prepare canonical index material]
    R[Recovery] --> P
    B[Confirmed rebuild] --> P
    P --> E[Ordered expected identities]
    P --> V[Embed prepared material]
    V --> W[Workflow writes indexed rows]
    E --> C[Verify version and counts]
    W --> C
```

The workflow modules retain persistence ordering. Preparing, embedding and verifying must remain independently callable at the existing durable transition points.

## Canonical contract

Preserve the [Docling Markdown and text ingestion design](2026-08-09-docling-markdown-text-ingestion-design.md) and the current schema-4 storage contract.

- Accept UTF-8 Markdown and text through the existing source-selection and integrity checks. Operate on the verified bytes supplied by the workflow.
- Use the existing newline normalization and pinned Docling worker. Use the current 1,024-token limit, media type and version ID.
- Preserve Docling's canonical `chunk.text` as indexed and citable text and contextualized `embeddingText` as transient embedding input.
- Preserve chunk IDs, heading paths and virtual canonical-stream character/line coordinates. Derive `rowId` using the current version/chunk identity rule.
- Derive the document ID, version ID, content hash, chunking version and index fingerprint consistently from the version and the supplied fingerprint. Rebuild uses its target fingerprint explicitly.
- Preserve the exact ordered `ExpectedChunkIdentity` representation and the SHA-256 digest of the canonical non-vector payload. Vectors, scores and distances remain outside that digest.
- Require at least one chunk for successful indexing or recovery. Reject mismatched embedding response counts or missing vectors before producing indexed rows.
- Use batches of at most 32 contextualized inputs. Preserve vector association and input ordering across batch boundaries.

This refactor deliberately keeps the existing chunking and fingerprint values. Equivalent source bytes, version metadata and fingerprint must yield identical canonical payloads and expected identities before and after the refactor.

## Workflow integration

| Workflow | Uses | Owns |
| --- | --- | --- |
| Import | Preparation, embedding, verification | Admission, staged-byte checks, registry state transitions, index write, activation and cleanup reporting |
| Startup recovery | Preparation, exact comparison with persisted expectations, verification | Eligibility, fingerprint agreement, staged/final source selection, provider-free resumption and bounded cleanup |
| Confirmed rebuild | Preparation, embedding, verification | Confirmation, search/rebuild gate, source preflight, reset ordering, profile repair rules and operation lifecycle |

Recovery must reproduce expected identities from actual managed source bytes and compare the entire ordered sequence, including the digest, with the persisted expectation. Merely reading persisted identities back would remove the independent reconstruction check. An inequality still fails recovery and leaves durable cleanup ownership with the existing workflow.

All callers map failures to their existing stable outcomes and redact private details. Preserve the zero-chunks distinction on import. Treat an adapter response with an inconsistent version ID or count as a verification failure, even if it did not throw. The real Lance implementation already checks the requested version and expected payloads.

## Acceptance criteria

- A focused provider-free test exercises preparation, embedding and verification through the deep module with the existing fixed chunker and fake embeddings. It verifies exact row metadata, stored versus embedded text, batch ordering, digest stability, zero chunks and malformed vector responses.
- Identical source and version inputs prepared by import and recovery produce the same ordered expected identities. Confirmed rebuild produces the same material for the same fingerprint and uses the target fingerprint when rebuilding a legacy corpus.
- Recovery produces expected identities and verifies already-indexed data with zero embedding calls. It retains the lazy shared Docling session and existing 25-item bound.
- A verification adapter returning a different version ID or either count cannot activate an import or complete a rebuild or recovery.
- Existing real disposable-corpus tests for exact citation payloads, corrupt index data, canonical Docling text, staged mutation, import/recovery and rebuild fences continue passing.
- `npm run typecheck`, the focused document/storage tests and the offline durable ingestion and secure vertical-slice tests pass. No paid provider call is needed for acceptance.

## Scope and sequencing

Implement this module before verified version activation. Keep existing registry state transitions, source publication and platform-specific filesystem behavior in their current owners during this milestone. Query ranking, chunk-size experiments, new document formats, schema changes, index rebuild policy and a corpus migration are outside this design.

The design succeeds when callers can use the module without reproducing canonical row fields, digest preparation, embedding batching or verification-response checks. The existing entry-point tests should continue to express workflow behavior, with shared canonical indexing cases exercised through the new interface.

# Layer 2 durable ingestion

Layer 2 adds durable corpus lifecycle management while keeping Layer 1 retrieval behavior unchanged.

## Docling ingestion operations

Run `npm run docling:sync` once to perform the one-time Docling sync. The runtime is offline. Stock Docling `chunk.text` is the canonical citable text/source for citations; canonical citations may normalize Markdown whitespace, links, and tables. Original files remain inspectable; managed copies are for browsing or copying, not editing in place. This schema-4 release is for fresh corpora: incompatible schemas receive the normal `ARCHIVIST_REGISTRY_SCHEMA_INCOMPATIBLE` rejection. There is no migration, automatic reset, or corpus deletion.

## Offline verification

All of these commands run offline:

```bash
npm test -- test/e2e/durable-ingestion.test.ts
npm run check
npm run e2e
```

The first command is the Layer 2 lifecycle demo. `npm run e2e` intentionally remains the Layer 1 secure vertical slice.

## Durable corpus rules

- New content uses `markdown-atomic-v2`: target chunks are 1,800 characters with overlap 0. Headings are retained, fenced code and tables are atomic, oversized atomic blocks remain whole, and normalization, identifiers, and coordinates are deterministic.
- The SQLite registry uses schema 4 and rejects other schema versions through the normal incompatible-schema error; no migration, automatic reset, or corpus deletion is performed. Each expected `{chunkId, rowId, payloadDigest}` identity also persists an exact lowercase SHA-256 digest of the canonical non-vector indexed chunk payload; for example, `payloadDigest: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"`. The covered fields are row/document/version/chunk IDs, content hash, chunking version, index fingerprint, heading path, complete text, and character/line start/end coordinates.
- Vectors, scores, and distances are excluded from that digest; no vector digest exists. The digest is internal and is recomputed before activation, recovery activation, rebuild completion, and candidate evidence issuance.
- Corrupted payload fails closed: candidate search issues zero evidence and returns `kind: "retrieval_error"`, `results: []`, and stable `ARCHIVIST_RETRIEVAL_FAILED`.
- Corpus health is `ready`, `blocked`, or `recovering`. Stable blocked codes include `ARCHIVIST_REBUILD_REQUIRED`, `ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN`, `ARCHIVIST_REBUILD_IN_PROGRESS`, `ARCHIVIST_REBUILD_INTERRUPTED`, and `ARCHIVIST_REBUILD_FAILED`; recovery and cleanup are reported with stable pending codes.
- Startup processes at most one 25-item bound independently for incomplete versions and cleanup records. There is no provider spending during recovery; it only verifies or finalizes safe local work.
- A valid v1 index/profile fingerprint in a schema-4 registry opens blocked. Import and search remain unavailable until a user gives confirmed rebuild approval from managed sources. On Linux, after target verification, a confirmed rebuild may repair a missing profile through exclusive no-clobber publication with file and parent-directory `fsync`. A malformed existing profile fails closed and remains untouched. On Linux only, manually move it aside, then start a fresh confirmed rebuild to repair the now-missing profile. Profile containment, no-follow, file-type, privacy-mode, and identity failures still block the rebuild. An interrupted rebuild or failed rebuild requires fresh confirmation after restart.
- Imports with different content create independent documents even when filenames match; filename alone does not select a replacement. Verified duplicate content is skipped without changing existing labels or consuming a generated batch-label suffix. Replacement first previews one explicit file against its current citation mnemonic. Confirmation must resubmit that same file and mnemonic, the same `batchLabel` (or omit it in both requests), and the returned `previewRef`. A matching `previewRef` is consumed by its first confirmation attempt, including rejected stale attempts. The old pointer remains searchable until the replacement is verified and activated. An immediate cleanup run occurs where possible and durable cleanup remains when it must continue later. If Archivist records that an existing destination blocked publication, cleanup removes only the staged copy and leaves the destination intact even on retry. If cleanup itself finds different staged and final files without that record, it leaves both intact for inspection.

## Windows file persistence

Archivist flushes managed source files and publishes them without overwriting existing files. Windows does not support the folder flush used by the Linux backend. Recovery after an app interruption is supported separately from power-loss durability: a sudden power loss may leave a missing or damaged managed copy. Search checks the managed copy for each candidate version and issues no evidence when that verification fails. Keep your originals backed up and do not edit managed copies in place.

On Windows, rebuilds can reuse an unchanged profile. A rebuild that would repair or replace the profile is rejected before resetting the index. Preserve the affected corpus and its files; don't delete the profile to try to bypass this restriction.

## Tools and boundaries

Archivist exposes thirteen tools: four standard tools (`read`, `bash`, `edit`, `write`) and nine corpus tools. `remove_documents` and `rebuild_corpus` first return a nonterminal confirmation preview. Confirmed removal or rebuild ends the turn with its real report, including a handled failure, even when cancellation arrives after work starts.

The standard-tool host access is available in the launch directory. Corpus answers remain closed-world: only issued evidence is usable. Tool contracts use redaction and never expose storage paths, hashes, vectors, scores, distances, or private failures.

Later query features, including expansion, reranking, synthesis, and durable answer history, are out of scope for Layer 2. No new CLI command is added.

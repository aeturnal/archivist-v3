# Mnemonic Citation System Design

**Date:** 2026-08-07
**Status:** Approved design; written review pending

## Goal

Add stable, readable mnemonic identities to Archivist document versions and use them consistently anywhere a document is shown or accepted as input. Keep existing internal document and version identifiers for database relationships and lifecycle management.

A visible mnemonic has this form:

```text
calm-lake-mint-1234
```

It contains three words and a four-digit typo-detection checksum. It has no version prefix anywhere in storage, APIs, parsing, or display.

## Scope

This work includes:

- a conservatively curated `random-words-v2.txt`;
- deterministic mnemonic generation and validation;
- durable mnemonic storage on every document version;
- mnemonic lookup for document operations;
- consistent mnemonic display in all corpus tools and assistant citations;
- compact citations backed by exact run-scoped evidence;
- collision, corruption, and invented-citation rejection;
- offline unit, integration, and end-to-end tests;
- documentation of the new identity and citation rules.

This work does not include:

- migration or backfilling of an existing corpus;
- automatic corpus deletion;
- replacing internal database identifiers;
- durable answer history;
- a desktop citation-review interface;
- configurable word lists or mnemonic algorithms;
- runtime support for the old word list.

The user will manually delete and rebuild the corpus. An incompatible old registry must fail with a clear schema error rather than being modified automatically.

## Identity model

Archivist keeps separate identities for separate purposes:

- `documentId` identifies a logical document internally.
- `versionId` identifies one imported document version internally.
- `chunkId` identifies a chunk within a version.
- `evidenceId` identifies evidence issued for one query run.
- `mnemonic` is the public, durable identity of one document version.

The mnemonic is derived from the managed source bytes used for that version. Reimporting changed content produces a new version and a new mnemonic. An import with content identical to an existing registered version is skipped and returns the existing public document reference rather than creating another document or version.

Every mnemonic resolution must also verify the full content hash and expected version relationship. The mnemonic is not a replacement for cryptographic integrity metadata.

## Mnemonic algorithm

The TypeScript implementation ports the old Archivist algorithm with these intentional changes:

- use `random-words-v2.txt`;
- emit no `mn1:` prefix;
- retain exactly three words;
- retain a four-digit checksum derived from the selected words.

Generation steps:

1. Reuse the existing lowercase SHA-256 content hash computed over the managed source bytes.
2. Decode the hash and interpret the digest as a big-endian integer.
3. Repeatedly use modulo and integer division by the frozen word-list size to select three ordered words.
4. Join the words with hyphens.
5. Hash the joined words and derive a zero-padded four-digit decimal checksum from the first eight digest bytes.
6. Return `word-word-word-0000`.

The checksum detects common transcription mistakes but adds no collision entropy.

The identity layer generates mnemonics from content hashes and validates public mnemonic input. Public input is trimmed before validation. The canonical value must contain exactly three lowercase words from the frozen list, exactly four checksum digits, no prefix, and a matching checksum.

The implementation must include fixed deterministic test vectors. Generation must be deterministic across platforms.

## Frozen word list v2

Before mnemonic identities are issued, `resources/random-words-v2.txt` is sorted once using lowercase ASCII byte order and then frozen. The final compatibility constants are:

- 11,939 unique entries;
- one lowercase ASCII word of four or five letters per line;
- SHA-256 `43d5aeacf03f5be9711300b17bd4e5ceda9df916c1dcbd1018019b0bdf6aaf67`.

The vocabulary allows obscure English words and otherwise-neutral proper names. Its completed curation policy is not a runtime concern.

The exact file bytes, words, and ordering are part of the mnemonic algorithm. Runtime loading must verify the frozen resource before using it. Tests must verify its count, format, uniqueness, sorted order, and SHA-256. After this freeze, the file cannot change in place.

## Storage and lifecycle

The registry schema requires a mnemonic for every document version. The mnemonic column must be non-null and uniquely indexed.

During ingestion:

1. Create the managed source and existing content hash.
2. Generate the candidate mnemonic from the managed source bytes.
3. Validate its format and checksum.
4. Check for an existing identical content hash. If found, skip the duplicate import and return its existing mnemonic.
5. Check registry uniqueness.
6. If the mnemonic exists with a different full content hash, stop with a stable collision error.
7. Persist the mnemonic with the pending version.
8. Reverify mnemonic, content hash, and version relationship before activation.

Replacement creates a new version and candidate mnemonic while the old version remains active until the replacement passes existing activation checks. Mnemonics are never silently reassigned, suffixed, or regenerated to avoid a collision.

Removal and cleanup follow existing lifecycle rules. Registry history must never associate an existing mnemonic with different content.

Rebuild must reproduce and verify each mnemonic from its managed source. A mismatch fails closed.

## Retrieval and evidence

Search continues to use internal IDs and existing integrity fences. When evidence is issued, Archivist attaches the registered public mnemonic for the exact document version.

A citation binding retains:

- mnemonic;
- query-run and evidence IDs;
- internal document, version, and chunk identities;
- exact quote and occurrence;
- line and character coordinates.

The model must not invent chunk identifiers, offsets, or unissued mnemonic references. Archivist validates every citation against evidence issued during the current query run.

Several citations may display the same mnemonic while resolving to different exact passages. The hidden structured binding, not the visible label alone, distinguishes them.

## Presentation and tool behavior

The compact visible citation is:

```text
[calm-lake-mint-1234]
```

Exact chunk, quote, occurrence, and coordinate details remain available through evidence or document inspection rather than appearing in ordinary answer prose.

The mnemonic appears consistently in:

- `ingest_documents`;
- `list_documents`;
- `inspect_document`;
- `search_corpus`;
- `read_evidence`;
- `remove_documents`;
- `rebuild_corpus`;
- assistant citations;
- document-specific status and recovery reports.

Document-oriented tools accept the mnemonic as their public document reference. Internal IDs are not normally exposed.

Tool results continue to obey existing redaction rules. Mnemonic support must not expose private paths, hashes, vectors, scores, distances, or internal failures.

## System boundaries

Mnemonic generation and validation belong in a small identity layer. Storage remains responsible for uniqueness, lookup, and full-hash integrity. Document services apply the identity during lifecycle operations. Evidence and citation services bind the public mnemonic to exact issued evidence. Public tools display and accept the mnemonic while keeping internal identities private.

The implementation must follow existing service and storage patterns and avoid unrelated refactoring.

## Error handling

Archivist must return stable, redacted failures for invalid or unknown public mnemonics, content collisions, stored identity corruption, unissued or stale citation evidence, an invalid packaged word list, and an incompatible registry schema.

All identity and citation integrity failures fail closed. No automatic fallback to internal IDs or source paths is allowed.

## Verification

Required test coverage includes:

- the frozen word list and deterministic generation;
- parsing, trimming, checksum validation, and malformed input;
- duplicate and collision handling;
- storage uniqueness and document lifecycle operations;
- mnemonic lookup, public display, and redaction;
- exact evidence binding and invented-citation rejection;
- compact rendering, including repeated labels for different passages;
- an end-to-end fresh-corpus flow.

All tests must run offline. Existing Layer 1 and Layer 2 checks must remain green.

## Delivery sequence

1. Curate and approve `random-words-v2.txt`.
2. Implement and test mnemonic identity primitives.
3. Add registry storage and lifecycle integration.
4. Add mnemonic lookup and tool presentation.
5. Add validated compact assistant citations.
6. Update documentation and run full verification.

Implementation planning should identify independent work that can be assigned to parallel subagents without overlapping files or shared mutable state. Word-list batch classification is the primary parallel task. Integration changes that share central contracts or registry code must remain sequential or use non-overlapping worktrees with controlled integration.

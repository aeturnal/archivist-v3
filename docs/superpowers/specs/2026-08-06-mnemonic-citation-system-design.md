# Mnemonic Citation System Design

**Date:** 2026-08-06
**Status:** Proposed for user review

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

1. Compute SHA-256 over the managed source bytes.
2. Interpret the digest as a big-endian integer.
3. Repeatedly use modulo and integer division by the frozen word-list size to select three ordered words.
4. Join the words with hyphens.
5. Hash the joined words and derive a zero-padded four-digit decimal checksum from the first eight digest bytes.
6. Return `word-word-word-0000`.

The checksum detects common transcription mistakes but adds no collision entropy.

The implementation must include fixed cross-language test vectors produced by the old Python algorithm adapted to the v2 word list. Generation must be deterministic across platforms.

## Word-list v2 curation

### Candidate reduction

Start from the old `config/random-words-v1.txt`, which contains 86,032 non-empty entries. Apply a deterministic filter that retains words containing at most five ASCII letters. The current source produces 14,987 candidates: 5,006 entries of four letters or fewer and 9,981 five-letter entries.

### Retention policy

Retain familiar, modern, neutral English words and otherwise-neutral proper names.

Conservatively remove:

- profanity and vulgar language;
- slurs and derogatory labels;
- sexual terms;
- anatomy and bodily-function terms;
- diseases, injuries, and disturbing medical terms;
- violence, weapons, torture, and death-related terms;
- illegal drugs and intoxication terms;
- religious identities, figures, practices, and disputes;
- political ideologies, parties, offices, and inflammatory political terms;
- insults and strongly negative character descriptions;
- frightening, gruesome, embarrassing, or awkward words;
- obscure and archaic terms whose meaning is unclear or potentially unsuitable;
- malformed words and unfamiliar non-English common words;
- ambiguous abbreviations.

Otherwise-neutral proper names are allowed regardless of origin, but the exclusion categories take precedence.

### Review process

Use read-only parallel subagents where possible.

1. Mechanically produce the 14,987-word candidate set.
2. Split it deterministically into batches of 1,000 words, with a smaller final batch.
3. Run a first independent Luna classification pass over every batch.
4. Run a second independent Luna review over retained candidates without revealing first-pass decisions.
5. Send disagreements and uncertain cases to Terra for adjudication.
6. Produce the final retained set without reordering retained source entries unless the implementation plan finds that stable sorting is required by an existing resource convention.
7. Mechanically prove that every output word came from v1 and passed the length constraint.
8. Validate lowercase ASCII format, uniqueness, non-empty lines, final count, and deterministic SHA-256.
9. Review samples of retained and removed words before adoption.

Each classification result must be structured and include the word, decision, category, and short reason. Rejected words and offensive terms do not need to be committed. A review artifact may record aggregate category counts and hashes without shipping a repository file full of rejected terms.

The target is at least 8,000 retained words. If fewer survive, stop for user review rather than weakening the policy automatically.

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

## Composition and likely code changes

Add:

- `src/identity/mnemonic.ts` for generation, parsing, and checksum validation;
- `resources/random-words-v2.txt` as the only runtime word list;
- a public document-reference resolver at the domain/storage boundary.

Change:

- `src/domain/contracts.ts` for `DocumentMnemonic`, citation schemas, limits, interfaces, and stable errors;
- `src/storage/registry.ts` for required storage, uniqueness, and mnemonic lookup;
- ingestion, replacement, rebuild, recovery, and activation services for generation and verification;
- `src/retrieval/search-service.ts` to attach registered mnemonics to evidence;
- `src/evidence/run-store.ts` to retain exact mnemonic-to-evidence bindings;
- `src/evidence/citations.ts` to reject unknown, stale, or invented mnemonic citations;
- `src/evidence/render.ts` for compact visible rendering;
- `src/pi/tools.ts` for consistent display and mnemonic input;
- `resources/main-agent/AGENTS.md` for compact citation behavior;
- `src/app/container.ts` for composition;
- README and layer contracts.

Exact file boundaries may be refined in the implementation plan after symbol-level inspection. The implementation must follow existing service and storage patterns and avoid unrelated refactoring.

## Error handling

Stable, redacted failures are required for:

- mnemonic collision with a different full content hash;
- malformed mnemonic or invalid checksum;
- unknown mnemonic input;
- mnemonic and stored-version mismatch;
- stale or inactive version evidence;
- assistant citation without matching issued evidence;
- packaged word-list hash mismatch;
- rebuild producing an unexpected mnemonic;
- incompatible pre-mnemonic registry schema.

All cases fail closed. No automatic fallback to internal IDs or source paths is allowed.

## Verification

Required test coverage includes:

- deterministic generation vectors;
- parser, checksum, and malformed-input cases;
- word-list count, format, uniqueness, provenance, and hash;
- collision handling using controlled test doubles;
- fresh registry creation and required uniqueness;
- duplicate imports being skipped and resolving to the existing mnemonic;
- ingestion, replacement, removal, rebuild, recovery, and activation;
- mnemonic lookup and public-tool redaction;
- exact evidence binding and invented-citation rejection;
- repeated visible mnemonic citations bound to different passages;
- compact citation rendering;
- consistent display in every corpus tool;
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

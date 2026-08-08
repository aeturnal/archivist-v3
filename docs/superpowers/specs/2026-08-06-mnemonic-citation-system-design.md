# Mnemonic Citation System Design

**Date:** 2026-08-07
**Status:** Approved design; written review pending

## Goal

Give every Archivist document version a stable public mnemonic such as:

```text
calm-lake-mint-1234
```

Use that mnemonic on every public document surface and in compact, evidence-backed assistant citations:

```text
Supported claim. [calm-lake-mint-1234]
```

Keep internal document, version, chunk, query-run, and evidence IDs for application integrity. Do not expose them as normal public document references.

## Scope

This design completes the mnemonic identity foundation by adding:

- durable mnemonic storage;
- duplicate and collision handling;
- lifecycle verification;
- mnemonic lookup and public tool presentation;
- current-request evidence scoping;
- validated mnemonic citations;
- one normal visible assistant answer.

The frozen word list and deterministic mnemonic generator already exist. This design does not replace their algorithm.

This work does not include legacy migration, automatic corpus deletion, durable answer history, configurable word lists, or replacing internal IDs.

## Identity rules

A mnemonic identifies one exact document version. It has three frozen vocabulary words and a four-digit checksum, with no prefix:

```text
word-word-word-0000
```

The mnemonic is derived deterministically from the existing lowercase SHA-256 hash of the managed source bytes. The full hash remains authoritative for integrity and collision checks.

Public mnemonic input is trimmed and then strictly validated. Archivist never silently changes, suffixes, or reassigns a mnemonic.

The frozen vocabulary remains exactly:

- 11,939 lowercase ASCII words;
- four or five letters per word;
- ASCII-alphabetical order;
- SHA-256 `43d5aeacf03f5be9711300b17bd4e5ceda9df916c1dcbd1018019b0bdf6aaf67`.

## Storage and lifecycle

The registry stores a non-null mnemonic on every document-version row and enforces mnemonic uniqueness.

The corpus schema version is bumped. Archivist does not migrate an older corpus automatically; it reports an incompatible schema and requires a fresh corpus.

During import Archivist:

1. creates the managed source and computes its full content hash;
2. derives and validates the mnemonic;
3. skips the import if the full hash already exists and returns the existing mnemonic;
4. rejects the import if the mnemonic belongs to a different full hash;
5. stores the mnemonic with the pending version;
6. reverifies the source hash and mnemonic before activation.

Replacement keeps the old version active until the new version passes the existing activation checks. Rebuild regenerates each mnemonic from its managed source and fails closed on any mismatch.

Internal IDs continue to own database relationships and lifecycle transitions. The mnemonic is the public reference.

## Public tools

Every public document surface uses mnemonics:

- `ingest_documents` returns the imported or existing mnemonic;
- `list_documents` displays mnemonics instead of internal IDs;
- `inspect_document` accepts and displays a mnemonic;
- `remove_documents` accepts mnemonics;
- `search_corpus` includes mnemonic citation labels;
- `read_evidence` includes mnemonic citation labels;
- rebuild and document-specific reports display mnemonics when identifying versions.

Search and evidence output gives the model both the visible citation and the temporary validation identity before answer composition:

```text
Citation: [calm-lake-mint-1234]
Evidence ID: ev_...
Document: guide.md
Heading: Storage
<complete evidence text>
```

Evidence IDs remain temporary and internal to citation validation. Public tools do not expose content hashes, filesystem paths, vectors, scores, distances, or internal document/version/chunk IDs.

## Current-request evidence scope

Each user request owns an in-memory publication scope.

Every `search_corpus` call made for that request adds its query run to the scope. The model may combine evidence from any or all searches in the scope.

Each issued evidence record retains its owning query run, exact internal document version and chunk, registered mnemonic, text, and managed coordinates. Archivist accepts a citation only when its evidence ID belongs to the current request's scope.

Evidence from an earlier request, another session, an unknown run, or an unissued result is rejected. The runtime supplies the allowed query-run set; the model cannot choose or expand it.

## Validated answer flow

Archivist restores the historical tool name:

```text
submit_grounded_answer
```

The implementation reuses the existing dormant grounded-answer schema, citation validator, publication service, and deterministic renderer rather than creating a second publication system. The bundled agent policy lists the restored tool and requires the search, evidence, submission, and presentation sequence below.

For a corpus question, the flow is:

1. The model searches and optionally reads evidence. Mnemonic labels are already present in those results.
2. The model's next response contains only a `submit_grounded_answer` call, not answer prose.
3. The tool receives structured answer claims with evidence IDs, exact quotes, and optional quote occurrences. The model does not submit mnemonic values.
4. Archivist validates every claim and citation against evidence from the current request scope.
5. Archivist resolves each citation's mnemonic from trusted registered evidence and renders the final text.
6. The non-terminal tool returns the validated rendering to Pi.
7. Pi performs its normal follow-up model turn. That turn presents the validated rendering as a normal assistant message.
8. Archivist requires the final assistant message to exactly match the validated rendering.

The application renderer places compact labels after each supported claim. If separate exact passages from the same document version support a claim, the visible mnemonic may repeat; the hidden evidence bindings remain distinct.

The tool block displays only a compact validation status. The complete answer appears as the normal assistant response.

## Runtime guard

A small runtime publication guard prevents the two problems from the old submission flow:

- Any prose emitted alongside the submission call is removed before display.
- The final assistant message is checked against the application-rendered answer.

The guard does not inject a synthetic user correction. It does not ask the model to compose a second answer. The first model turn creates the structured answer; the second turn only presents the validated rendering.

If publication does not produce a valid rendered answer, Archivist returns one safe failure response rather than uncited prose.

Administrative requests such as import, list, inspect, remove, rebuild, and status keep their normal tool-result behavior and do not require answer publication.

## Failure behavior

Archivist fails closed when:

- a stored mnemonic does not match its content;
- a mnemonic collides with different content;
- public mnemonic input is invalid or unknown;
- a citation is not backed by evidence from the current user request;
- a structured answer cannot be validated.

Failures expose only safe messages and stable error codes. Archivist never falls back to internal IDs, source paths, or uncited factual prose.

## Verification

The required verification is:

1. Storage, duplicate, collision, activation, and rebuild tests.
2. Public-tool tests proving mnemonics are used and internal IDs remain hidden.
3. Citation tests proving all current-request search evidence can be combined while older evidence is rejected.
4. Renderer tests for compact mnemonic citations, including repeated labels with distinct hidden evidence.
5. An offline end-to-end fresh-corpus test proving one normal assistant answer appears with validated mnemonic citations and no duplicate draft.

The frozen vocabulary and mnemonic identity tests remain unchanged. Existing Layer 1 and Layer 2 checks must remain green.

## Delivery order

1. Add registry storage, duplicate handling, and lifecycle verification.
2. Add mnemonic lookup and public-tool behavior.
3. Add mnemonics to issued evidence and current-request publication scope.
4. Restore `submit_grounded_answer`, compact rendering, and the one-answer runtime guard.
5. Update public documentation and run the offline end-to-end verification.

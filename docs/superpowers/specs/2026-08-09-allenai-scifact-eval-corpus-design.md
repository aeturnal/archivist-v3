# AllenAI SciFact evaluation corpus design

## Goal

Replace the NanoSciFact preparation tooling with one AllenAI SciFact corpus that supports:

- a stable 50-claim smoke suite;
- the complete training claims for debugging; and
- the complete development claims as the main held-out evaluation.

Generated data lives outside Git at `~/Documents/Archivist/scifact/`. The existing `~/Documents/Archivist/nanoscifact/` directory remains untouched.

## Source

Use the original archive referenced by `allenai/scifact` on Hugging Face and by the official AllenAI repository:

```text
https://scifact.s3-us-west-2.amazonaws.com/release/latest/data.tar.gz
```

Require this SHA-256 digest before extraction:

```text
11c621288d41ac144d29b13b0f8503b3820b7d6e8b1f6ff24dff335c196d76be
```

Record official repository revision:

```text
68b98a56d93e0f9da0d2aab4e6c3294699a0f72e
```

The direct archive is required because the Hugging Face loading script expands one original claim into multiple evidence-rationale rows. The setup must preserve each original claim as one record.

Expected source counts:

- 5,183 corpus documents;
- 809 training claims; and
- 300 development claims.

Do not prepare the unlabeled test claims.

## Repository changes

Evolve the existing preparation tool rather than rebuilding it independently. Rename `scripts/prepare-nanoscifact.mjs` to `scripts/prepare-scifact.mjs` with `git mv`, and similarly rename its test file so Git preserves their history.

Retain and adapt the proven no-clobber publication, owned temporary-directory cleanup, JSONL writing, manifest creation, import batching, byte-limit validation, README generation, and safety tests. Replace only the NanoSciFact-specific download, schema conversion, expected counts, evaluation outputs, and fixture data. Do not introduce a new shared abstraction solely for these two versions because the NanoSciFact command is being replaced.

Remove `hyparquet` and `hyparquet-compressors` if nothing else uses them. Add only the archive-reading dependency needed to process the official tarball without relying on a platform-specific shell command.

## External layout

```text
~/Documents/Archivist/scifact/
  README.md
  manifest.jsonl
  import-batches.json
  corpus/
    <document-id>.md
  eval/
    smoke/
      claim-ids.json
      queries.jsonl
      qrels.jsonl
      verification.jsonl
    train/
      queries.jsonl
      qrels.jsonl
      verification.jsonl
    dev/
      queries.jsonl
      qrels.jsonl
      verification.jsonl
```

All corpus documents remain in one directory. Import batching is logical only.

## Corpus conversion

Create one Markdown file for each corpus document. Use the decimal source document ID as the filename and reject duplicate or unsafe IDs.

Each file contains only genuine source content:

```markdown
# Original paper title

Original abstract sentences
```

Preserve abstract sentence order and sentence text. Do not add document IDs, labels, rationale numbers, or conversion metadata to corpus text.

`manifest.jsonl` maps each source document ID to its relative Markdown path.

## Evaluation records

For each train and development claim:

- `queries.jsonl` stores the claim ID and exact claim text;
- `qrels.jsonl` stores one claim-to-evidence-document pair for each annotated evidence document; and
- `verification.jsonl` stores the original claim, cited document IDs, and evidence grouped by document.

Each evidence-document record preserves:

- source document ID;
- source label (`SUPPORT` or `CONTRADICT`); and
- every rationale's source sentence indices and exact sentence text.

Claims without annotated evidence remain in queries and verification with an empty evidence list. They produce no qrel rows and are available for insufficient-evidence evaluation.

Validate every cited and evidence document ID against the corpus. Validate every rationale index against its source abstract and derive rationale text only from those indexed source sentences.

## Smoke suite

Derive the smoke suite only from training claims so repeated development checks do not expose the held-out development set.

Select exactly:

- 20 claims labeled `SUPPORT`;
- 15 claims labeled `CONTRADICT`; and
- 15 claims with no annotated evidence.

No source claim has mixed support and contradiction labels. Select deterministically within each group by sorting on SHA-256 of:

```text
archivist-scifact-smoke-v1:<claim-id>
```

`claim-ids.json` records the selected IDs and category counts. The smoke queries, qrels, and verification records use the same schemas as the full splits.

## Import preparation

Create deterministic absolute-path groups of at most 250 Markdown files in `import-batches.json`. Validate that every corpus file appears exactly once and that no group exceeds Archivist's 100 MiB operation limit. The 5,183-document corpus requires 21 groups.

The setup prepares files only. It does not ingest the corpus or spend embedding credits.

## Safety

Refuse to overwrite an existing `~/Documents/Archivist/scifact/` destination. Build in an operating-system-created unique temporary directory and clean up only that owned directory after failure. Publish the completed destination only after all validation succeeds.

Do not delete or modify `~/Documents/Archivist/nanoscifact/`.

## Licensing and provenance

The generated README records the archive URL, digest, official repository revision, source counts, preparation command, import instructions, and component-specific official licensing:

- claims and annotations: CC BY 4.0;
- corpus abstracts from S2ORC: ODC-By 1.0; and
- repository code: Apache 2.0.

It also notes that the Hugging Face card's single CC BY-NC 2.0 summary conflicts with the official component-specific license it links to. The conversion grants no new rights.

## Verification

Tests use small local fixtures and cover corpus conversion, evidence grouping, rationale validation, no-evidence claims, deterministic smoke selection, batch bounds, digest failure, no-clobber behavior, and owned temporary cleanup.

Final verification requires:

- exact source and generated record counts;
- unique document and claim IDs;
- valid evidence, cited-document, and rationale references;
- exact 20/15/15 smoke composition;
- one-time membership of all 5,183 corpus files in bounded import groups;
- valid UTF-8 Markdown files containing no generated metadata or labels; and
- passing focused tests, type checks, full tests, and build.

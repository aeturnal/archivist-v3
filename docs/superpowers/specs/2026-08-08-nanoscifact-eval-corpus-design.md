# NanoSciFact evaluation corpus design

## Goal

Raise Archivist's per-operation document ingestion limit from 50 to 250 and prepare the full NanoSciFact retrieval benchmark for use with Archivist.

The generated dataset will live outside the repository at `~/Documents/Archivist/nanoscifact/`. The repository will not contain or track generated corpus data.

## Archivist ingestion limit

Change the maximum number of selected files in one ingestion operation from 50 to 250.

The limit must remain consistent in:

- the public TypeBox tool schema;
- filesystem selection and recursive directory expansion;
- stable public error messages; and
- boundary tests.

The following behavior remains unchanged:

- imports containing more than 10 files require batch confirmation;
- one operation may contain at most 100 MiB;
- only UTF-8 Markdown and text files are accepted;
- source files are processed sequentially and durably; and
- an operation selecting more than 250 files fails before ingestion.

Tests must prove that exactly 250 files are accepted and 251 files are rejected, both for explicit path selection where relevant and recursive directory expansion.

## Dataset source and reproducibility

Download the full NanoSciFact configuration from the `sentence-transformers/NanoBEIR-en` dataset on Hugging Face. Preserve enough source metadata to reproduce the download, including:

- Hugging Face repository name;
- NanoSciFact configuration names used for corpus, queries, and qrels;
- resolved dataset revision or commit hash when available; and
- generation timestamp and conversion format version.

The setup must not depend on committing generated data to the Archivist repository.

## External directory layout

Use this layout:

```text
~/Documents/Archivist/nanoscifact/
  README.md
  dataset-metadata.json
  manifest.jsonl
  import-batches.json
  corpus/
    <source-document-id>.md
    ...
  eval/
    queries.jsonl
    qrels.jsonl
```

All corpus documents remain together in `corpus/`. Physical batch directories are not used.

## Corpus conversion

Create exactly one Markdown file for each NanoSciFact corpus document. Use a deterministic, filesystem-safe encoding of the source document ID as the filename. The conversion must detect and reject filename collisions.

Each Markdown file contains only the source document's readable content. Source IDs and conversion metadata must not appear in the document body because they could influence retrieval or appear in evidence. The expected shape is:

```markdown
# <title>

<document text>
```

If a source title is empty, omit the heading rather than creating an empty heading. Preserve the source text without adding generated factual material. The deterministic filename and `manifest.jsonl` provide the mapping back to the source document ID.

## Evaluation data

Keep evaluation inputs outside `corpus/` so they cannot be ingested accidentally.

`eval/queries.jsonl` contains the original query ID and query text. `eval/qrels.jsonl` contains the query ID, corpus document ID, and relevance score. Preserve source IDs as strings to avoid type conversion mismatches.

`manifest.jsonl` contains one record per corpus document with at least:

- source document ID;
- relative Markdown path;
- title; and
- content digest.

This manifest is the stable bridge between NanoSciFact IDs, filenames, local files, and later Archivist mnemonic identities. The source ID must not be duplicated inside the generated Markdown content.

## Logical import batches

`import-batches.json` contains deterministic groups of no more than 250 absolute Markdown paths. All paths point into the single `corpus/` directory.

Order documents deterministically by source ID before grouping them. The batch plan exists only to satisfy Archivist's per-operation limit; it does not change corpus organization.

The generated README explains that passing the whole `corpus/` directory to Archivist will fail because it expands beyond 250 files. An importer or operator must submit each path group separately with batch confirmation enabled.

## Validation

After conversion, validate all of the following:

1. Every corpus source ID is unique.
2. Every generated filename and relative path is unique.
3. Every qrel query ID exists in `queries.jsonl`.
4. Every qrel corpus ID exists in `manifest.jsonl`.
5. Every import batch contains between 1 and 250 files.
6. Every import batch is no larger than 100 MiB.
7. Every planned path exists, is a regular `.md` file, and appears exactly once.
8. Generated Markdown is valid UTF-8.
9. Record counts and validation results are written to `dataset-metadata.json` and summarized in the generated README.

A validation failure must stop setup with a clear error rather than leave a dataset presented as ready.

## Testing and verification

Follow test-driven development for the ingestion-limit behavior:

1. Change boundary tests to express the 250-file requirement.
2. Run them and observe failure under the existing 50-file implementation.
3. Make the minimum production changes.
4. Run focused tests, type checks, and the full project test suite.

For dataset setup, verify the downloaded source and generated artifacts using record counts, referential-integrity checks, file counts, byte limits, and deterministic regeneration checks where practical.

## Non-goals

This work does not:

- add a general bulk-ingestion command to Archivist;
- change the 100 MiB operation limit;
- parallelize embeddings or ingestion;
- run the NanoSciFact queries against Archivist;
- calculate retrieval metrics;
- store Archivist mnemonic mappings before ingestion; or
- commit the downloaded dataset to Git.

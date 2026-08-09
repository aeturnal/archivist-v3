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

Download the full NanoSciFact configuration from the `sentence-transformers/NanoBEIR-en` dataset on Hugging Face. Pin the download to repository revision `beb106fbcfaa599c508c667041bf8c85fd78736b` rather than reading a moving branch.

The prepared source must contain exactly:

- 2,919 corpus documents from the `corpus` configuration and `NanoSciFact` split;
- 50 queries from the `queries` configuration and `NanoSciFact` split; and
- 56 relevant query-document pairs from the `qrels` configuration and `NanoSciFact` split.

A mismatch is a validation failure. Preserve enough source metadata to reproduce the download, including:

- Hugging Face repository name;
- configuration and split names used for corpus, queries, and qrels;
- pinned repository revision;
- source artifact URLs and digests; and
- generation timestamp and conversion format version.

Add a committed preparation script at `scripts/prepare-nanoscifact.mjs`. It downloads, converts, and validates the pinned dataset, writing generated data only to `~/Documents/Archivist/nanoscifact/`. The generated README must document the exact command needed to reproduce the setup. Generated dataset files must not be committed to the Archivist repository.

The generated README and metadata must also record provenance and available licensing information. They must link to the selected NanoBEIR dataset and its upstream SciFact or BEIR sources, distinguish source-component terms where known, and state when the selected dataset metadata does not provide a clear license. The conversion must not claim to grant new rights.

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

The NanoSciFact corpus schema contains only string `_id` and `text` fields; it has no title field. Each Markdown file therefore contains only the original `text` value followed by one final newline:

```markdown
<document text>
```

Source IDs, headings, and conversion metadata must not be added to the document body because they could influence retrieval or appear in evidence. The deterministic filename and `manifest.jsonl` provide the mapping back to the source document ID.

## Evaluation data

Keep evaluation inputs outside `corpus/` so they cannot be ingested accidentally.

`eval/queries.jsonl` contains the original query ID and query text. `eval/qrels.jsonl` contains the original query ID and corpus document ID. NanoSciFact qrels do not include a relevance-score field, so the conversion must not invent one. Preserve all IDs as strings to avoid type conversion mismatches.

`manifest.jsonl` contains one record per corpus document with at least:

- source document ID;
- relative Markdown path; and
- content digest.

This manifest is the stable bridge between NanoSciFact IDs, filenames, local files, and later Archivist mnemonic identities. The source ID must not be duplicated inside the generated Markdown content.

## Logical import batches

`import-batches.json` contains 12 deterministic groups of no more than 250 absolute Markdown paths. All paths point into the single `corpus/` directory. With 2,919 documents, the first 11 groups contain 250 paths and the final group contains 169 paths.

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
9. Corpus, query, and qrel counts equal 2,919, 50, and 56 respectively.
10. The import plan has 12 groups: 11 groups of 250 files and one group of 169 files.
11. Downloaded source artifact digests match the values recorded in `dataset-metadata.json`.
12. Record counts, provenance, available licensing information, source digests, and validation results are written to `dataset-metadata.json` and summarized in the generated README.

A validation failure must stop setup with a clear error rather than leave a dataset presented as ready.

## Testing and verification

Follow test-driven development for the ingestion-limit behavior:

1. Change boundary tests to express the 250-file requirement.
2. Run them and observe failure under the existing 50-file implementation.
3. Make the minimum production changes.
4. Run focused tests, type checks, and the full project test suite.

For dataset setup, test the committed preparation script's conversion and validation logic with small local fixtures before using the network. Then verify the pinned downloaded source and generated artifacts using source digests, exact record counts, referential-integrity checks, file counts, byte limits, and deterministic regeneration checks where practical.

## Non-goals

This work does not:

- add a general bulk-ingestion command to Archivist;
- change the 100 MiB operation limit;
- parallelize embeddings or ingestion;
- run the NanoSciFact queries against Archivist;
- calculate retrieval metrics;
- store Archivist mnemonic mappings before ingestion; or
- commit the downloaded dataset to Git.

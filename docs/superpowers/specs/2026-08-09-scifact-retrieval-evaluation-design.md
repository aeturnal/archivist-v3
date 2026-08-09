# SciFact retrieval evaluation design

## Goal

Build a deterministic document-retrieval evaluator for the prepared AllenAI SciFact corpus.

The first evaluator measures whether Archivist's dense embeddings and chunks retrieve the correct paper. It does not run an agent, generate an answer, classify support or contradiction, or score citations. Its run artifacts are structured so later agent and answer evaluators can reuse them.

## Scope

The pipeline provides two separate commands:

- `eval:scifact:setup` creates or resumes a dedicated indexed SciFact corpus; and
- `eval:scifact:retrieval` evaluates one explicit SciFact split.

The evaluator supports `smoke`, `train`, and `dev`. There is no default split. Smoke and train are for development; development is the intentional held-out measurement.

Claims with no annotated evidence remain visible in counts and run records, but they are excluded from retrieval metrics and do not receive query embeddings. No score threshold or retrieval-abstention behavior is introduced.

## Dedicated evaluation corpus

Source data remains at an explicit SciFact source root such as:

```text
~/Documents/Archivist/scifact/
```

The indexed evaluation corpus uses a separate, explicit Archivist home. Evaluation commands refuse Archivist's normal default home. They never read, modify, or search a user's normal corpus.

Before setup or evaluation, the tooling validates the prepared source layout, manifest, import batches, selected queries, and qrels. Expected split sizes are 50 queries and 40 qrel rows for smoke, 809 queries and 564 qrel rows for train, and 300 queries and 209 qrel rows for development.

A dedicated home contains `scifact-eval-home.json` with exactly:

```json
{"schema_version":1,"dataset":"allenai-scifact","manifest_sha256":"<64 lowercase hex characters>"}
```

Confirmed setup creates the marker before the first import only when the home is absent or empty. Resume and retrieval require the marker to match the selected SciFact source. An unmarked, mismatched, or normal default Archivist home is rejected.

Active document names in the evaluation home must be an expected subset of the manifest during resumable setup and must exactly equal the 5,183-document manifest before retrieval evaluation. An unexpected document, changed source content, duplicate ID, unknown qrel document, or wrong index fingerprint is a hard failure.

## Setup command

`eval:scifact:setup` requires:

- an absolute SciFact source-root path;
- an absolute dedicated evaluation-home path; and
- `--confirm-provider-cost` before importing any missing document.

Without cost confirmation, setup performs read-only validation and reports the number of missing documents. It makes no embedding-provider call and does not create an absent evaluation home or marker.

With confirmation, setup uses Archivist's normal import service and the prepared 21 logical import batches. It imports only missing documents. Existing expected documents are skipped only after their normalized name and content hash match the prepared source. The command verifies all 5,183 documents are active when it finishes.

Setup is resumable after interruption. It never deletes or rebuilds the evaluation home and never replaces an active document automatically. The normal import service may clean only its own failed staged version. A wrong fingerprint, unexpected active document, or conflicting expected document stops setup and requires explicit operator action.

## Retrieval command

`eval:scifact:retrieval` requires:

- the SciFact source root;
- the dedicated evaluation home;
- `--split smoke|train|dev`;
- a new output-directory path; and
- `--confirm-provider-cost` before embedding eligible claims.

Without cost confirmation, the command validates inputs and reports eligible and excluded claim counts. It does not call the embedding provider or create a completed run.

The command evaluates the underlying dense retriever rather than the user-facing `SearchService`. This avoids agent budgets and the eight-evidence limit while preserving the same embedding provider, vector index, active-version filtering, and index-fingerprint checks.

For each claim with at least one qrel, the evaluator:

1. embeds the exact stored claim text once for that run;
2. requests the top 100 chunks from the vector index;
3. removes chunks whose document versions are not active;
4. maps each active document's normalized filename through the SciFact manifest;
5. groups chunks by source document ID;
6. gives each document the score of its highest-scoring chunk;
7. breaks equal-score ties by ascending canonical decimal document ID; and
8. writes the top 10 documents, or every available document when fewer than 10 remain.

The evaluator does not persist query vectors or maintain an embedding cache.

## Metrics

A separate locked Python environment pins:

```text
ir_measures==0.4.3
```

The adapter reads standard TREC qrels and run files and uses the documented `ir_measures` API. It calculates:

- Recall@1 (`R@1`);
- Recall@5 (`R@5`);
- Recall@10 (`R@10`);
- MRR@10 (`RR@10`); and
- nDCG@10.

Metrics are macro-aggregated over claims with one or more qrels. No-evidence claims are excluded before files reach `ir_measures`.

Per-claim latency starts immediately before query embedding and ends after top-10 document ranking; it excludes run-file serialization and aggregate metric calculation.

Node independently reports:

- total split claims;
- eligible claims;
- excluded no-evidence claims;
- failed claims;
- total ranked document rows;
- latency P50;
- latency P95; and
- maximum latency.

## Run artifacts

The retrieval command requires a nonexistent output directory. It builds in an operating-system-created owned temporary directory and publishes by no-clobber rename only after every query, file, and metric validates.

A successful run contains:

```text
run.jsonl
run.trec
qrels.tsv
metrics.json
run-manifest.json
```

### `run.jsonl`

There is one row for every claim in the selected split. A successfully published run contains no failure rows.

Evidence-bearing rows contain:

- claim ID;
- status `success`;
- latency in milliseconds; and
- ranked documents with source document ID, rank, score, and best chunk ID.

No-evidence rows contain status `excluded_no_evidence`, no ranked documents, and no latency from a provider call.

### `run.trec`

Eligible claim results use standard six-column TREC run format:

```text
<claim-id> Q0 <document-id> <rank> <score> archivist
```

### `qrels.tsv`

Eligible qrels use standard four-column format with binary relevance `1`:

```text
<claim-id> 0 <document-id> 1
```

### `metrics.json`

The file contains the five aggregate quality metrics, split counts, failure count, latency summary, candidate depth 100, document depth 10, source-manifest digest, and index fingerprint.

### `run-manifest.json`

The manifest records:

- split;
- source manifest, query, and qrel SHA-256 digests;
- prepared SciFact archive digest and repository revision;
- Archivist package version;
- index fingerprint;
- embedding provider and model;
- candidate and document depths;
- `ir_measures` version;
- command settings; and
- run timestamp.

It contains no credential or query vector.

## Failure handling

Any eligible-claim failure fails the entire run. This includes provider failure, malformed vector, index failure, inactive or unknown candidate document, invalid score, duplicate rank, metrics-process failure, malformed metrics output, count disagreement, and output-limit violation.

A failed run does not publish its requested output directory. Cleanup removes only the owned temporary directory. Existing output directories and evaluation homes are never deleted or overwritten.

Node rejects qrels or run input above 8 MiB before launching Python. The Python adapter is limited to 60 seconds, 1 MiB stdout, and 64 KiB stderr. Node validates its exact JSON response and confirms all requested metric names are present and finite.

## Testing

Tests use small local fixtures, fake embeddings, and a local vector index. They never call OpenAI or an agent.

Coverage includes:

- source, query, manifest, batch, and qrel validation;
- refusal to use the normal Archivist home;
- no provider calls without explicit confirmation;
- resumable setup and missing-only imports;
- rejection of wrong fingerprints, unrelated documents, and changed source content;
- explicit split selection and held-out development handling;
- no-evidence exclusion without embedding;
- top-100 chunk retrieval;
- active-version filtering;
- chunk grouping and best-score document selection;
- deterministic equal-score ordering;
- top-10 truncation;
- exact TREC and JSONL serialization;
- known fixture values from `ir_measures`;
- Python timeout, malformed output, and count disagreement;
- no-clobber atomic publication; and
- exact run-manifest fields.

Implementation and automated tests do not import the real corpus or make paid provider calls. Real setup and smoke, train, or development runs require separate explicit approval.

## Deferred evaluation

A later agent-retrieval evaluator may record whether the agent searched, the query it chose, and which documents reached its context. A later answer evaluator may combine those records with `verification.jsonl` to score support, contradiction, insufficient evidence, rationale sentences, and citations, and may adapt output to AllenAI's official evaluator.

The first implementation adds no agent runner, answer schema, plugin framework, score threshold, persistent query cache, or official SciFact answer-evaluator integration.

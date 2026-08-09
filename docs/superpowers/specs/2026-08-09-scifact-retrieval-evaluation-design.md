# SciFact retrieval evaluation design

## Goal

Measure whether Archivist's dense chunk retriever ranks the SciFact evidence paper highly.

This evaluator does not run an agent, rewrite queries, generate answers, classify claims, or score rationale sentences or citations. Its result records retain the IDs needed for those evaluations later.

## Commands and inputs

The pipeline provides two commands:

- `eval:scifact:setup` creates or resumes a dedicated indexed SciFact corpus.
- `eval:scifact:retrieval` evaluates one explicit split.

Both commands require an explicit SciFact source root and an explicit evaluation-home path. They refuse Archivist's normal default home, so evaluation never reads or modifies a user's normal corpus.

Retrieval requires `--split smoke|train|dev`; there is no default. Smoke and train are for development. Development is the held-out measurement.

Setup and retrieval each require `--confirm-provider-cost` before making embedding-provider calls. Without confirmation, they validate inputs and report the work that would be performed without calling the provider.

## Resumable setup

Setup uses Archivist's normal import service and the prepared import batches.

It validates the source manifest and compares the evaluation home with it. Existing documents are skipped only when their normalized names and content hashes match. Missing documents are imported. Unexpected or conflicting documents and wrong index fingerprints stop setup.

Setup is safe to resume after interruption. It never deletes or rebuilds the evaluation home and never replaces an active document automatically. Retrieval starts only when the active corpus exactly matches the source manifest.

## Retrieval

The evaluator uses Archivist's embedding provider, vector index, active-version filtering, and index-fingerprint checks directly. It does not use the user-facing `SearchService`, its agent budget, or its evidence limit.

Claims without qrels are recorded as excluded, receive no query embedding, and do not contribute to retrieval metrics.

For every claim with at least one qrel, the evaluator:

1. embeds the exact stored claim text once;
2. retrieves the top 100 chunks;
3. removes chunks from inactive document versions;
4. maps each remaining chunk to its SciFact document ID;
5. groups chunks by document;
6. keeps each document's highest-scoring chunk, breaking an equal-score tie by ascending chunk ID;
7. ranks documents by descending score, breaking an equal-score tie by ascending document ID; and
8. retains the top 10 documents.

Query embeddings remain in memory only for that run. There is no persistent embedding cache.

## Metrics

A thin Python adapter pins `ir_measures==0.4.3`. Node passes structured eligible qrels and ranked results to it and validates the returned finite metric values.

The adapter calculates macro-averaged:

- Recall@1;
- Recall@5;
- Recall@10;
- MRR@10; and
- nDCG@10.

Node reports total claims, eligible claims, excluded no-evidence claims, and latency P50, P95, and maximum. Per-claim latency covers query embedding through final document ranking.

## Outputs

Retrieval requires a new output directory and never overwrites an existing path. It completes all queries and metric calculation before creating that directory.

A successful run contains only:

```text
run.jsonl
metrics.json
```

### `run.jsonl`

There is one row per claim.

An eligible row contains:

- claim ID;
- status `success`;
- latency in milliseconds; and
- ranked document ID, rank, score, and best chunk ID.

A no-evidence row contains status `excluded_no_evidence` and no ranked documents.

### `metrics.json`

The summary contains:

- split and source-file SHA-256 digests;
- index fingerprint;
- embedding provider and model;
- candidate depth 100 and document depth 10;
- Archivist and `ir_measures` versions;
- the five quality metrics;
- claim counts; and
- latency statistics.

No credential, query vector, claim text, or document text is written to either file.

## Failures

Any setup conflict, eligible-query failure, malformed result, index error, provider error, or metrics error fails the command. A query or metrics failure occurs before the output directory is created.

## Testing

Automated tests use fixtures, fake embeddings, and a local index. They make no paid provider or agent calls.

Tests cover:

- explicit cost gates, split selection, and normal-home refusal;
- source validation, corpus isolation, and missing-only resumable setup;
- no-evidence exclusion without embedding;
- active filtering, document grouping, tie-breaking, and top-10 ranking;
- required result fields and latency;
- known `ir_measures` fixture values; and
- failure without a completed output.

Real corpus import and real smoke, train, or development runs require separate explicit approval.

## Deferred scope

Agent behavior, answer generation, support or contradiction classification, rationale and citation scoring, score thresholds, persistent query caching, and official SciFact answer-evaluator integration are deferred.

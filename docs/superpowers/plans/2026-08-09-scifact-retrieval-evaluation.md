# SciFact Retrieval Evaluation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add explicitly approved SciFact corpus setup and retrieval-only evaluation with document-level rankings and standard IR metrics.

**Architecture:** TypeScript loads and validates prepared SciFact data, resumes import into a dedicated Archivist home, and evaluates a container-exposed dense retrieval service. A pinned Python adapter calculates `ir_measures` metrics from structured qrels and rankings; successful runs write only `run.jsonl` and `metrics.json`.

**Tech Stack:** Node.js 22, TypeScript 5.9, Vitest, Python 3.12, uv, `ir_measures==0.4.3`.

## Global Constraints

- Do not run real setup or retrieval until Docling ingestion and the four-size chunk bake-off are complete and the paid run is explicitly approved.
- Refuse Archivist's normal default home and require `--confirm-provider-cost` before any import or query embedding.
- Require an explicit `smoke`, `train`, or `dev` split; do not default to development.
- Retrieve 100 chunks, collapse by document using its best chunk, and retain 10 documents.
- Exclude no-evidence claims from metrics and embedding calls, but include them in counts and `run.jsonl`.
- Calculate Recall@1/5/10, MRR@10, nDCG@10, and latency P50/P95/max.
- Write no claim text, document text, credentials, or query vectors.
- Add no agent execution, answer scoring, score threshold, or persistent embedding cache.
- Automated verification must not import the real SciFact corpus or call a paid provider.

---

## File Responsibility Map

- `src/evaluation/scifact-source.ts` — prepared-corpus, query, qrel, batch, hash, and ID validation.
- `src/evaluation/scifact-setup.ts` — dedicated-home guard, corpus comparison, and resumable missing-only import.
- `src/retrieval/dense-retrieval-service.ts` — container-owned query embedding and raw chunk search.
- `src/evaluation/scifact-ranking.ts` — pure active filtering and document-level ranking.
- `python/scifact-eval/` — locked `ir_measures` adapter and its fixture test.
- `src/evaluation/scifact-metrics.ts` — Node process boundary and metrics validation.
- `src/evaluation/scifact-retrieval.ts` — claim loop, latency, metrics, and two-file output.
- `scripts/setup-scifact-eval.ts` and `scripts/evaluate-scifact-retrieval.ts` — thin command-line entry points.
- Matching files under `test/evaluation/`, `test/retrieval/`, and `test/scripts/` — focused tests.

---

### Task 1: Load and validate prepared SciFact data

**Single unit:** Trusted in-memory corpus and split inputs.

**Files:**

- Create: `src/evaluation/scifact-source.ts`
- Create: `test/evaluation/scifact-source.test.ts`

**Produces:**

```ts
export type SciFactSplit = "smoke" | "train" | "dev";

export interface SciFactCorpusSource {
  readonly root: string;
  readonly documents: readonly {
    readonly sourceId: string;
    readonly normalizedName: string;
    readonly absolutePath: string;
    readonly contentHash: string;
  }[];
  readonly batches: readonly (readonly string[])[];
  readonly manifestSha256: string;
}

export interface SciFactSplitSource {
  readonly split: SciFactSplit;
  readonly queries: readonly {
    readonly queryId: string;
    readonly text: string;
    readonly relevantDocumentIds: readonly string[];
  }[];
  readonly queriesSha256: string;
  readonly qrelsSha256: string;
}

export function parseSciFactSplit(value: string): SciFactSplit;
export async function loadSciFactCorpus(root: string): Promise<SciFactCorpusSource>;
export async function loadSciFactSplit(
  corpus: SciFactCorpusSource,
  split: SciFactSplit,
): Promise<SciFactSplitSource>;
```

- [ ] **Step 1: Write failing tests**

Create a three-document fixture with one evidence-bearing query and one no-evidence query. Assert canonical decimal IDs, SHA-256 values, content hashes, batch coverage, qrel grouping, and rejection of duplicate IDs, unknown qrel references, malformed paths, and a batch that omits a manifest document.

```ts
const corpus = await loadSciFactCorpus(root);
const split = await loadSciFactSplit(corpus, "smoke");
expect(corpus.documents.map((document) => document.sourceId)).toEqual(["2", "10", "30"]);
expect(split.queries).toEqual([
  { queryId: "1", text: "Supported claim", relevantDocumentIds: ["10"] },
  { queryId: "2", text: "No evidence claim", relevantDocumentIds: [] },
]);
expect(() => parseSciFactSplit("development")).toThrow();
```

- [ ] **Step 2: Verify the tests fail**

Run: `npx vitest --run test/evaluation/scifact-source.test.ts`

Expected: FAIL because `scifact-source.ts` does not exist.

- [ ] **Step 3: Implement the loader**

Use exact object-key checks for these prepared rows:

```ts
type ManifestRow = { readonly source_id: string; readonly path: string };
type QueryRow = { readonly query_id: string; readonly text: string };
type QrelRow = { readonly query_id: string; readonly corpus_id: string };
type BatchFile = { readonly batch_size: number; readonly batches: readonly {
  readonly number: number;
  readonly paths: readonly string[];
}[] };
```

Accept IDs only when `/^(?:0|[1-9]\d*)$/u` matches and the numeric value is safe. Require each manifest path to equal `corpus/<source_id>.md`. Resolve each manifest path against the source root; require every absolute batch entry to equal one of those resolved paths and require batches to cover each exactly once. Return the validated resolved paths. Require unique queries and qrel pairs and require every qrel query and document to exist. Hash the exact manifest, query, and qrel bytes and each corpus file with SHA-256. Sort documents and relevant IDs numerically.

- [ ] **Step 4: Verify the loader**

Run: `npx vitest --run test/evaluation/scifact-source.test.ts && npm run typecheck`

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/evaluation/scifact-source.ts test/evaluation/scifact-source.test.ts
git commit -m "feat(eval): validate prepared SciFact data"
```

---

### Task 2: Add resumable SciFact corpus setup

**Single unit:** Cost-gated missing-only import into a validated evaluation corpus.

**Files:**

- Create: `src/evaluation/scifact-setup.ts`
- Create: `test/evaluation/scifact-setup.test.ts`

**Consumes:** `loadSciFactCorpus()` from Task 1 and `ArchivistContainer.registry/imports`.

**Produces:**

```ts
export interface SciFactCorpusMatch {
  readonly missingPaths: readonly string[];
  readonly sourceIdByVersionId: ReadonlyMap<VersionId, string>;
}

export function assertDedicatedEvaluationHome(
  home: string,
  env?: NodeJS.ProcessEnv,
): string;
export function matchSciFactCorpus(
  source: SciFactCorpusSource,
  active: readonly ReadyDocumentVersion[],
  requireComplete: boolean,
): SciFactCorpusMatch;
export async function setupSciFactCorpus(input: {
  readonly source: SciFactCorpusSource;
  readonly app: Pick<ArchivistContainer, "registry" | "imports">;
  readonly confirmProviderCost: boolean;
}): Promise<{ readonly missingBefore: number; readonly activeAfter: number }>;
```

- [ ] **Step 1: Write failing setup-service tests**

Assert that both `resolveHome({})` and an `ARCHIVIST_HOME` supplied through the injected environment are rejected. Assert an unconfirmed run makes zero import calls, a confirmed run imports only missing paths in prepared batch order, a second run imports nothing, and a conflicting name, content hash, or unrelated extra active document fails.

```ts
const preview = await setupSciFactCorpus({ source, app, confirmProviderCost: false });
expect(preview).toEqual({ missingBefore: 2, activeAfter: 1 });
expect(importRequests).toEqual([]);

await setupSciFactCorpus({ source, app, confirmProviderCost: true });
expect(importRequests).toEqual([
  { paths: [missingPath], confirmReplacement: false, confirmBatch: true },
]);
```

- [ ] **Step 2: Verify the service tests fail**

Run: `npx vitest --run test/evaluation/scifact-setup.test.ts`

Expected: FAIL because `scifact-setup.ts` does not exist.

- [ ] **Step 3: Implement corpus matching and setup**

Resolve the requested home and reject equality with both `resolveHome({})` and `resolveHome(env ?? process.env)`. Compare `source.documents` with `registry.listManagedActiveVersions()` by normalized name and content hash. Reject every active name absent from the manifest; when `requireComplete` is true, also reject every missing manifest document. Call `assertSameFingerprint(await registry.readFingerprint(), createLayer2Fingerprint())`. When confirmed, filter each prepared batch to missing paths and call:

```ts
await app.imports.import({
  paths: missingBatch,
  confirmReplacement: false,
  confirmBatch: true,
});
```

Accept only `imported` or `skipped` outcomes. Reload active versions and require a complete corpus after confirmed setup. Never invoke `imports.import()` without cost confirmation.

- [ ] **Step 4: Verify the setup service**

Run: `npx vitest --run test/evaluation/scifact-setup.test.ts && npm run typecheck`

Expected: PASS with no provider call.

- [ ] **Step 5: Commit**

```bash
git add src/evaluation/scifact-setup.ts test/evaluation/scifact-setup.test.ts
git commit -m "feat(eval): add resumable SciFact setup"
```

---

### Task 3: Add the SciFact setup CLI

**Single unit:** Operator-facing invocation of the tested setup service.

**Files:**

- Create: `scripts/setup-scifact-eval.ts`
- Create: `test/scripts/setup-scifact-eval.test.ts`
- Modify: `package.json`

**Consumes:** `assertDedicatedEvaluationHome()` and `setupSciFactCorpus()` from Task 2.

- [ ] **Step 1: Write failing CLI tests**

Call exported `main(argv, dependencies)`. Verify `--source` and `--home` are required, unknown arguments fail, and `--confirm-provider-cost` is passed only when present.

```ts
await main([
  "--source", sourceRoot,
  "--home", evaluationHome,
  "--confirm-provider-cost",
], dependencies);
expect(setupInput).toMatchObject({ confirmProviderCost: true });
```

- [ ] **Step 2: Verify the CLI tests fail**

Run: `npx vitest --run test/scripts/setup-scifact-eval.test.ts`

Expected: FAIL because `setup-scifact-eval.ts` does not exist.

- [ ] **Step 3: Implement the thin setup CLI**

Parse exactly:

```text
--source <path> --home <path> [--confirm-provider-cost]
```

Load the source, call `assertDedicatedEvaluationHome(home, process.env)`, and only then open `createArchivistContainer({ home })`. Always dispose the container, print only counts, and add:

```json
"eval:scifact:setup": "tsx scripts/setup-scifact-eval.ts"
```

- [ ] **Step 4: Verify the setup CLI**

Run: `npx vitest --run test/scripts/setup-scifact-eval.test.ts && npm run typecheck`

Expected: PASS with no provider call.

- [ ] **Step 5: Commit**

```bash
git add package.json scripts/setup-scifact-eval.ts test/scripts/setup-scifact-eval.test.ts
git commit -m "feat(eval): expose SciFact setup command"
```

---

### Task 4: Expose raw dense chunk retrieval

**Single unit:** A container-owned query-to-raw-hit service for evaluation.

**Files:**

- Create: `src/retrieval/dense-retrieval-service.ts`
- Create: `test/retrieval/dense-retrieval-service.test.ts`
- Modify: `src/app/container.ts`
- Modify: `test/app/container.test.ts`

**Produces:**

```ts
export class DenseRetrievalService {
  readonly provider: EmbeddingProvider["provider"];
  readonly model: string;
  readonly fingerprint: IndexFingerprint;

  constructor(dependencies: {
    readonly embeddings: EmbeddingProvider;
    readonly index: Pick<VectorIndex, "search">;
    readonly health: Pick<CorpusHealthServiceLike, "preflightSearch">;
    readonly fingerprint: IndexFingerprint;
  });

  search(text: string, limit: number): Promise<readonly VectorHit[]>;
}
```

`ArchivistContainer` gains `readonly denseRetrieval: DenseRetrievalService`.

- [ ] **Step 1: Write failing tests**

```ts
const hits = await service.search("exact claim text", 100);
expect(healthCalls).toBe(1);
expect(embeddedTexts).toEqual([["exact claim text"]]);
expect(searchLimits).toEqual([100]);
expect(hits).toBe(indexHits);
expect(service.model).toBe(embeddings.model);
```

Also assert empty text, a non-safe limit, or an embedding response other than one vector fails before index search. Add one container assertion that `denseRetrieval` is wired to the injected fake provider.

- [ ] **Step 2: Verify the tests fail**

Run: `npx vitest --run test/retrieval/dense-retrieval-service.test.ts test/app/container.test.ts`

Expected: FAIL because the service and container property do not exist.

- [ ] **Step 3: Implement and wire the service**

Call `health.preflightSearch()` before `embeddings.embed([text])`; require exactly one vector with `embeddings.dimensions`; then call `index.search(vector, limit)`. Return raw `VectorHit` records unchanged. Instantiate the service beside `SearchService`, pass it through `ComposedArchivistContainer`, and close no new resource.

- [ ] **Step 4: Verify raw retrieval**

Run: `npx vitest --run test/retrieval/dense-retrieval-service.test.ts test/app/container.test.ts && npm run typecheck`

Expected: PASS without changing `SearchService` behavior.

- [ ] **Step 5: Commit**

```bash
git add src/retrieval/dense-retrieval-service.ts src/app/container.ts test/retrieval/dense-retrieval-service.test.ts test/app/container.test.ts
git commit -m "feat(retrieval): expose raw dense chunk search"
```

---

### Task 5: Rank SciFact documents from chunk hits

**Single unit:** Pure deterministic document collapse and ranking.

**Files:**

- Create: `src/evaluation/scifact-ranking.ts`
- Create: `test/evaluation/scifact-ranking.test.ts`

**Produces:**

```ts
export interface RankedSciFactDocument {
  readonly documentId: string;
  readonly rank: number;
  readonly score: number;
  readonly bestChunkId: string;
}

export function rankSciFactDocuments(
  hits: readonly VectorHit[],
  sourceIdByVersionId: ReadonlyMap<VersionId, string>,
  documentLimit: number,
): readonly RankedSciFactDocument[];
```

- [ ] **Step 1: Write the failing ranking test**

Use hits containing an inactive version, repeated documents, equal chunk scores within one document, and equal document scores.

```ts
expect(rankSciFactDocuments(hits, active, 2)).toEqual([
  { documentId: "2", rank: 1, score: 0.9, bestChunkId: "chunk-a" },
  { documentId: "10", rank: 2, score: 0.9, bestChunkId: "chunk-b" },
]);
```

Assert inactive hits are absent, the smaller chunk ID wins an equal within-document score, and numeric document ID order breaks equal document scores.

- [ ] **Step 2: Verify the test fails**

Run: `npx vitest --run test/evaluation/scifact-ranking.test.ts`

Expected: FAIL because the ranker does not exist.

- [ ] **Step 3: Implement the ranker**

Reject non-finite scores and invalid limits. Filter by `sourceIdByVersionId`, retain one best hit per source document, sort by `score` descending then numeric document ID ascending, slice to `documentLimit`, and assign one-based ranks.

- [ ] **Step 4: Verify the ranker**

Run: `npx vitest --run test/evaluation/scifact-ranking.test.ts && npm run typecheck`

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/evaluation/scifact-ranking.ts test/evaluation/scifact-ranking.test.ts
git commit -m "feat(eval): rank SciFact documents"
```

---

### Task 6: Add the pinned Python `ir_measures` adapter

**Single unit:** Structured qrels and ranks to trusted aggregate metrics.

**Files:**

- Create: `python/scifact-eval/pyproject.toml`
- Create: `python/scifact-eval/uv.lock`
- Create: `python/scifact-eval/metrics.py`
- Create: `python/scifact-eval/test_metrics.py`
- Modify: `.gitignore`
- Modify: `package.json`

**Produces:** One JSON request/response protocol:

```json
{
  "qrels": [{ "queryId": "1", "documentId": "10" }],
  "run": [{ "queryId": "1", "documentId": "10", "rank": 1 }]
}
```

```json
{
  "recallAt1": 1.0,
  "recallAt5": 1.0,
  "recallAt10": 1.0,
  "mrrAt10": 1.0,
  "ndcgAt10": 1.0
}
```

- [ ] **Step 1: Create the Python project and failing fixture test**

Create this direct dependency set:

```toml
[project]
name = "archivist-scifact-eval"
version = "0.1.0"
requires-python = ">=3.12,<3.13"
dependencies = ["ir-measures==0.4.3"]
```

Use two queries in `test_metrics.py`: one relevant document at rank 1 and one at rank 2. Assert:

```python
self.assertEqual(result["recallAt1"], 0.5)
self.assertEqual(result["recallAt5"], 1.0)
self.assertEqual(result["recallAt10"], 1.0)
self.assertAlmostEqual(result["mrrAt10"], 0.75)
self.assertAlmostEqual(result["ndcgAt10"], 0.8154648767857288)
```

- [ ] **Step 2: Verify the Python test fails**

Run: `uv run --project python/scifact-eval python -m unittest discover -s python/scifact-eval -p 'test_*.py' -v`

Expected: FAIL because `metrics.py` does not exist.

- [ ] **Step 3: Implement the Python adapter**

`metrics.py` reads one JSON object from stdin, builds `ir_measures.Qrel` values, and builds each `ir_measures.ScoredDoc` with score `-rank` so deterministic TypeScript tie-breaking remains the evaluated order. It calls `calc_aggregate([R@1, R@5, R@10, RR@10, nDCG@10], qrels, run)` and writes one JSON object with the five exact keys above.

- [ ] **Step 4: Verify the adapter behavior**

Run: `uv run --project python/scifact-eval python -m unittest discover -s python/scifact-eval -p 'test_*.py' -v`

Expected: PASS.

- [ ] **Step 5: Lock the environment and add repository scripts**

Run `uv lock --project python/scifact-eval`. Add `python/scifact-eval/.venv/` to `.gitignore` and:

```json
"scifact-eval:sync": "uv sync --project python/scifact-eval --locked",
"test:scifact-metrics": "uv run --project python/scifact-eval --locked python -m unittest discover -s python/scifact-eval -p 'test_*.py' -v"
```

- [ ] **Step 6: Verify the locked adapter**

Run: `npm run scifact-eval:sync && npm run test:scifact-metrics`

Expected: PASS with `ir_measures==0.4.3` resolved by the lockfile.

- [ ] **Step 7: Commit**

```bash
git add .gitignore package.json python/scifact-eval
git commit -m "feat(eval): add pinned SciFact metrics adapter"
```

---

### Task 7: Add the TypeScript metrics process boundary

**Single unit:** Type-safe invocation and validation of the Python adapter.

**Files:**

- Create: `src/evaluation/scifact-metrics.ts`
- Create: `test/evaluation/scifact-metrics.test.ts`

**Consumes:** The JSON protocol and locked command from Task 6.

**Produces:**

```ts
export interface SciFactMetrics {
  readonly recallAt1: number;
  readonly recallAt5: number;
  readonly recallAt10: number;
  readonly mrrAt10: number;
  readonly ndcgAt10: number;
}

export interface SciFactMetricInput {
  readonly qrels: readonly { readonly queryId: string; readonly documentId: string }[];
  readonly run: readonly { readonly queryId: string; readonly documentId: string; readonly rank: number }[];
}

export type SciFactMetricsProcess = (request: string) => Promise<string>;
export const IR_MEASURES_VERSION = "0.4.3";
export function parseSciFactMetrics(input: unknown): SciFactMetrics;
export async function calculateSciFactMetrics(
  input: SciFactMetricInput,
  runProcess?: SciFactMetricsProcess,
): Promise<SciFactMetrics>;
```

- [ ] **Step 1: Write failing TypeScript boundary tests**

Assert `parseSciFactMetrics()` accepts the known response and rejects extra keys, missing keys, and non-finite values. Inject `SciFactMetricsProcess` to verify malformed JSON and a rejected Python process fail `calculateSciFactMetrics()`.

```ts
const metrics = await calculateSciFactMetrics(input, async () => JSON.stringify(expected));
expect(metrics).toEqual(expected);
```

- [ ] **Step 2: Verify the TypeScript tests fail**

Run: `npx vitest --run test/evaluation/scifact-metrics.test.ts`

Expected: FAIL because `scifact-metrics.ts` does not exist.

- [ ] **Step 3: Implement the TypeScript boundary**

The default `SciFactMetricsProcess` runs `uv run --project python/scifact-eval --locked python python/scifact-eval/metrics.py`, writes the structured request to stdin, and returns stdout. `calculateSciFactMetrics()` validates the exact finite response through `parseSciFactMetrics()`.

- [ ] **Step 4: Verify the TypeScript boundary**

Run: `npx vitest --run test/evaluation/scifact-metrics.test.ts && npm run typecheck`

Expected: PASS without invoking Python because the tests inject the process function.

- [ ] **Step 5: Commit**

```bash
git add src/evaluation/scifact-metrics.ts test/evaluation/scifact-metrics.test.ts
git commit -m "feat(eval): invoke SciFact metrics adapter"
```

---

### Task 8: Produce one retrieval run

**Single unit:** Cost-gated claim evaluation and the two required output files.

**Files:**

- Create: `src/evaluation/scifact-retrieval.ts`
- Create: `test/evaluation/scifact-retrieval.test.ts`

**Consumes:** Tasks 1–7.

**Produces:**

```ts
export async function runSciFactRetrieval(input: {
  readonly corpus: SciFactCorpusSource;
  readonly split: SciFactSplitSource;
  readonly app: Pick<ArchivistContainer, "registry" | "denseRetrieval">;
  readonly outputDirectory: string;
  readonly confirmProviderCost: boolean;
  readonly archivistVersion: string;
  readonly calculateMetrics?: typeof calculateSciFactMetrics;
  readonly now?: () => number;
}): Promise<
  | { readonly kind: "confirmation_required"; readonly eligible: number; readonly excluded: number }
  | { readonly kind: "completed"; readonly eligible: number; readonly excluded: number }
>;
```

- [ ] **Step 1: Write failing end-to-end service tests**

Use one eligible claim and one no-evidence claim. Assert a registry/dense fingerprint mismatch fails, and no dense or metric call occurs without confirmation. With confirmation, assert the exact claim text is searched with limit 100, inactive chunks are excluded, only 10 ranked documents are retained, and metrics receive only eligible qrels and ranked documents.

After completion, assert `run.jsonl` contains claim IDs, status, latency, document ID, rank, score, and best chunk ID; assert `metrics.json` contains source digests, index fingerprint, provider/model, depths, versions, counts, five metrics, and latency P50/P95/max. Assert neither file contains either claim text or corpus text.

- [ ] **Step 2: Add failure and no-clobber tests**

```ts
await expect(runSciFactRetrieval({ ...input, calculateMetrics: failingMetrics }))
  .rejects.toThrow("metrics failed");
await expect(stat(outputDirectory)).rejects.toMatchObject({ code: "ENOENT" });

await mkdir(outputDirectory);
await expect(runSciFactRetrieval(input)).rejects.toThrow(/already exists/u);
expect(denseCalls).toBe(0);
```

- [ ] **Step 3: Verify the retrieval tests fail**

Run: `npx vitest --run test/evaluation/scifact-retrieval.test.ts`

Expected: FAIL because `scifact-retrieval.ts` does not exist.

- [ ] **Step 4: Implement the claim loop and output**

Before embedding, require the output path not to exist, call `assertSameFingerprint(await registry.readFingerprint(), denseRetrieval.fingerprint)`, compare all active versions with `matchSciFactCorpus(..., true)`, and honor the confirmation gate. For eligible claims, measure from immediately before `denseRetrieval.search(query.text, 100)` through `rankSciFactDocuments(..., 10)`. Keep all rows in memory, calculate metrics, then create the output directory and write newline-terminated `run.jsonl` plus formatted `metrics.json`.

Calculate P50 and P95 with the nearest-rank index `Math.ceil(percentile * count) - 1` over sorted eligible latencies. Use `denseRetrieval.fingerprint.value`, provider, and model in the summary. Do not include query text or hit text in serialized objects.

- [ ] **Step 5: Verify retrieval output**

Run: `npx vitest --run test/evaluation/scifact-retrieval.test.ts && npm run typecheck`

Expected: PASS with fake embeddings and no provider calls.

- [ ] **Step 6: Commit**

```bash
git add src/evaluation/scifact-retrieval.ts test/evaluation/scifact-retrieval.test.ts
git commit -m "feat(eval): run SciFact retrieval evaluation"
```

---

### Task 9: Add the retrieval CLI and essential documentation

**Single unit:** Operator-facing invocation of the tested retrieval service.

**Files:**

- Create: `scripts/evaluate-scifact-retrieval.ts`
- Create: `test/scripts/evaluate-scifact-retrieval.test.ts`
- Modify: `package.json`
- Modify: `README.md`

**Consumes:** `runSciFactRetrieval()` from Task 8 plus source loading and the dedicated-home guard from Tasks 1–2.

- [ ] **Step 1: Write failing CLI tests**

Call exported `main(argv, dependencies)` and assert missing or invalid `--split` fails, an existing output path fails before container creation, no confirmation returns counts without retrieval, and confirmation passes the selected split and resolved paths to `runSciFactRetrieval`.

```ts
await main([
  "--source", sourceRoot,
  "--home", evalHome,
  "--split", "smoke",
  "--output", output,
  "--confirm-provider-cost",
], dependencies);
expect(runInput).toMatchObject({ confirmProviderCost: true });
```

- [ ] **Step 2: Verify the CLI test fails**

Run: `npx vitest --run test/scripts/evaluate-scifact-retrieval.test.ts`

Expected: FAIL because the script does not exist.

- [ ] **Step 3: Implement the thin retrieval CLI**

Parse exactly:

```text
--source <path> --home <path> --split <smoke|train|dev> --output <new-path> [--confirm-provider-cost]
```

Load corpus and split, call `assertDedicatedEvaluationHome(home, process.env)`, and reject an existing output path before opening a container. Then open `createArchivistContainer({ home })`, call `runSciFactRetrieval`, print counts only, and always dispose. Read Archivist's version from the repository `package.json`. Add:

```json
"eval:scifact:retrieval": "tsx scripts/evaluate-scifact-retrieval.ts"
```

- [ ] **Step 4: Document only required operations**

Add one concise README section with:

```sh
npm run scifact-eval:sync
npm run eval:scifact:setup -- --source <scifact-root> --home <eval-home>
npm run eval:scifact:setup -- --source <scifact-root> --home <eval-home> --confirm-provider-cost
npm run eval:scifact:retrieval -- --source <scifact-root> --home <eval-home> --split smoke --output <new-output-dir> --confirm-provider-cost
```

State that the evaluation home must be separate, development has no default, no-evidence claims are excluded from metrics, and real setup or evaluation spends embedding-provider credits.

- [ ] **Step 5: Verify CLI and documentation**

Run: `npx vitest --run test/scripts/evaluate-scifact-retrieval.test.ts && npm run typecheck`

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add package.json README.md scripts/evaluate-scifact-retrieval.ts test/scripts/evaluate-scifact-retrieval.test.ts
git commit -m "feat(eval): expose SciFact retrieval command"
```

---

## Final Verification

This is a project check, not an implementation task. It makes no source change.

- [ ] Run `npm run test:scifact-metrics`; expect all Python metric tests PASS.
- [ ] Run `npx vitest --run test/evaluation test/retrieval/dense-retrieval-service.test.ts test/scripts/setup-scifact-eval.test.ts test/scripts/evaluate-scifact-retrieval.test.ts`; expect all focused tests PASS.
- [ ] Run `npm run typecheck && npm test && npm run build`; expect all project checks PASS.
- [ ] Run `lsp_diagnostics` on `src/evaluation`, `src/retrieval/dense-retrieval-service.ts`, and both TypeScript scripts; expect no errors.
- [ ] Run `lens_diagnostics` with `mode=all`; expect no blocking diagnostics.
- [ ] Run `git status --short`; expect no uncommitted implementation files.

Do not run either command with `--confirm-provider-cost`, import SciFact, or create a real evaluation output during implementation verification.

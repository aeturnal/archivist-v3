# Docling Markdown and Text Ingestion Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace `markdown-atomic-v2` with a local, stock Docling `HybridChunker` path for Markdown and plain text, using canonical Docling chunk text for citations and contextualized text for embeddings.

**Architecture:** A pinned Python worker owns Docling conversion and chunking. A bounded Node JSON-lines client validates every response and turns candidates into existing Archivist chunk records. Import, rebuild, and recovery each reuse one lazy worker session; indexed `text` remains citable while only `embeddingText` is sent to the embedding provider.

**Tech Stack:** Node.js 22, TypeScript 5.9, TypeBox, Vitest, Python 3.12, uv, Docling 2.118.1, docling-core 2.91.0, tiktoken 0.12.0, semchunk 3.2.5.

## Global Constraints

- Support only `.md`, `.markdown`, and `.txt` through `text/markdown` and `text/plain`.
- Use stock Docling conversion, `HybridChunker`, and `chunker.contextualize`; do not add a custom serializer.
- Treat worker `chunk.text` as canonical citable text. Preserve the managed original, but do not map chunks to raw Markdown offsets.
- Do not persist a Docling JSON sidecar or change the Lance chunk schema.
- Keep `embeddingText`, Docling item references, and token count transient.
- Use `cl100k_base`, `merge_peers=True`, no overlap, and an initial production maximum of 1,024 contextualized tokens.
- Compare 512, 768, 1,024, and 1,536 tokens over all 5,183 SciFact documents before changing production ingestion.
- Keep the worker local and offline at runtime. It must not read supplied paths, access credentials, call embedding providers, or download model artifacts.
- Remove `markdown-atomic-v2` completely. Add no final fallback, migration, compatibility path, automatic rebuild, or mismatch repair.
- Do not import SciFact or call OpenAI while implementing or verifying this plan.
- Tasks 11–18 form one ordered transition. Do not release or deploy an intermediate commit from that sequence.

---

## File Responsibility Map

### Python worker

- `python/docling-worker/pyproject.toml` and `uv.lock` — exact Python environment.
- `python/docling-worker/docling_pipeline.py` — pure conversion and chunk-candidate generation.
- `python/docling-worker/worker.py` — bounded JSON-lines transport only.
- `python/docling-worker/test_environment.py`, `test_docling_pipeline.py`, and `test_worker.py` — separate environment, pipeline, and transport tests.

### Node chunking boundary

- `src/documents/docling-protocol.ts` — exact response schemas and validation.
- `src/documents/docling-chunks.ts` — deterministic candidate-to-draft assembly.
- `src/documents/docling-worker-client.ts` — lazy process session and process safety.
- `test/documents/docling-protocol.test.ts`, `docling-chunks.test.ts`, and `docling-worker-client.test.ts` — one test file per unit.

### Evaluation

- `scripts/scifact-chunk-metrics.ts` — pure report aggregation.
- `scripts/analyze-scifact-chunks.ts` — filesystem and worker orchestration.
- `test/scripts/scifact-chunk-metrics.test.ts` and `analyze-scifact-chunks.test.ts` — aggregation and CLI tests.
- `docs/superpowers/reports/2026-08-09-scifact-docling-chunks.json` — generated four-size dry-run report.

### Production integration

- `src/documents/import-service.ts` — Docling import session and contextualized embedding input.
- `src/documents/corpus-admin-service.ts` — Docling rebuild session.
- `src/documents/recovery-service.ts` — deterministic Docling recovery reconstruction.
- `src/app/container.ts` — one production chunker instance and test injection.
- `test/helpers.ts` — deterministic in-process `DocumentChunker` test double.

### Fingerprint and boundaries

- `src/domain/contracts.ts` and `src/config/fingerprint.ts` — exact current Docling fingerprint.
- `src/storage/registry.ts` — exact fingerprint JSON persistence.
- `src/storage/lance-index.ts` — current chunking-version row validation.
- `src/retrieval/search-service.ts` — current chunking-version hit validation.
- Their existing focused tests — exact contract checks without storage-schema changes.

### Removal and documentation

- Delete `src/documents/chunker.ts`, `test/documents/chunker.test.ts`, and `test/documents/chunker-atomic.test.ts`.
- Update `README.md`, `docs/layer-2.md`, `.gitignore`, and `package.json`.
- Add `test/release/docling-worker-package.test.ts` for the shipped worker file list.

---

## Task 1: Lock the Python worker environment

**Single unit:** Reproducible Python dependencies and runtime version.

**Files:**

- Create: `python/docling-worker/pyproject.toml`
- Create: `python/docling-worker/uv.lock`
- Create: `python/docling-worker/test_environment.py`
- Modify: `.gitignore`
- Modify: `package.json`

**Produces:** Python 3.12 with Docling 2.118.1, docling-core 2.91.0, tiktoken 0.12.0, and semchunk 3.2.5.

- [ ] Write `test_environment.py` asserting `sys.version_info[:2] == (3, 12)`, the four package versions, and `tiktoken.get_encoding("cl100k_base").name == "cl100k_base"`.
- [ ] Run `uv run --project python/docling-worker python -m unittest discover -s python/docling-worker -p 'test_environment.py' -v`; expect failure because the project is absent.
- [ ] Add this exact direct dependency set and run `uv lock --project python/docling-worker`:

```toml
[project]
name = "archivist-docling-worker"
version = "0.1.0"
requires-python = ">=3.12,<3.13"
dependencies = [
  "docling==2.118.1",
  "docling-core[chunking-openai]==2.91.0",
  "semchunk==3.2.5",
  "tiktoken==0.12.0",
]
```

- [ ] Add these scripts to `package.json`; add `python/docling-worker/.venv/` to `.gitignore`:

```json
"docling:sync": "uv sync --project python/docling-worker --locked",
"test:docling-environment": "uv run --project python/docling-worker --locked python -m unittest discover -s python/docling-worker -p 'test_environment.py' -v"
```

- [ ] Run `npm run docling:sync && npm run test:docling-environment`; expect PASS without model-weight downloads.
- [ ] Commit: `git add .gitignore package.json python/docling-worker && git commit -m "build(ingest): lock Docling worker environment"`.

---

## Task 2: Implement stock Docling candidate generation

**Single unit:** Convert one in-memory Markdown/plain-text document into stock Docling chunk candidates.

**Files:**

- Create: `python/docling-worker/docling_pipeline.py`
- Create: `python/docling-worker/test_docling_pipeline.py`

**Produces:**

```python
def chunk_document(source_text: str, media_type: str, max_tokens: int) -> list[dict[str, object]]
```

Each result has exactly `sourceText`, `embeddingText`, `headingPath`, `docItemRefs`, and `tokenCount`.

- [ ] Write failing tests for Markdown, plain text, Unicode, deterministic repetition, nested headings, stock inline normalization, lists, tables, fences, long semantic splitting, empty input, and the four allowed token maxima.
- [ ] Run `uv run --project python/docling-worker --locked python -m unittest discover -s python/docling-worker -p 'test_docling_pipeline.py' -v`; expect import failure.
- [ ] Implement one reusable `DocumentConverter(allowed_formats=[InputFormat.MD])`, route both media types through `InputFormat.MD`, and construct:

```python
HybridChunker(
    tokenizer=OpenAITokenizer(tokenizer=ENCODING, max_tokens=max_tokens),
    merge_peers=True,
    repeat_table_header=True,
    omit_header_on_overflow=False,
    always_emit_headings=False,
)
```

- [ ] Return stock `chunk.text`, stock `chunker.contextualize(chunk)`, headings, item refs, and the contextualized token count. Reject unsupported media types and token maxima outside `{512, 768, 1024, 1536}`.
- [ ] Run `uv run --project python/docling-worker --locked python -m unittest discover -s python/docling-worker -p 'test_docling_pipeline.py' -v && npm run test:docling-environment`; expect PASS.
- [ ] Commit: `git add python/docling-worker && git commit -m "feat(ingest): generate stock Docling chunks"`.

---

## Task 3: Add the bounded Python JSON-lines server

**Single unit:** Request/response framing around the already-tested pipeline.

**Files:**

- Create: `python/docling-worker/worker.py`
- Create: `python/docling-worker/test_worker.py`
- Modify: `package.json`

**Protocol request:**

```json
{"protocolVersion":"archivist-docling-v1","requestId":"req-1","mediaType":"text/markdown","sourceText":"# Title\n\nBody.","maxTokens":1024}
```

**Protocol response:** Exactly one `ok: true` candidate response or one `ok: false` response with code `DOCLING_REQUEST_FAILED`.

- [ ] Write tests for one request, two sequential requests, malformed JSON, wrong keys, invalid UTF-8, request overflow, pipeline failure, and stdout containing protocol JSON only. Expose `serve(input_stream, output_stream, *, max_request_bytes, max_response_bytes)` so overflow tests use small in-memory bounds without allocating 100 MiB.
- [ ] Run `uv run --project python/docling-worker --locked python -m unittest discover -s python/docling-worker -p 'test_worker.py' -v`; expect failure because `worker.py` is absent.
- [ ] Implement strict-key validation, `sys.stdin.buffer.readline(MAX_REQUEST_BYTES + 1)`, one response per line, a 128 MiB encoded-response bound, and stable errors that never echo source text.
- [ ] Add `"test:docling": "uv run --project python/docling-worker --locked python -m unittest discover -s python/docling-worker -p 'test_*.py' -v"` to `package.json`.
- [ ] Run `npm run test:docling`; expect all Python tests PASS.
- [ ] Commit: `git add package.json python/docling-worker && git commit -m "feat(ingest): expose bounded Docling worker protocol"`.

---

## Task 4: Validate worker responses in Node

**Single unit:** Pure TypeBox validation of one parsed worker response.

**Files:**

- Create: `src/documents/docling-protocol.ts`
- Create: `test/documents/docling-protocol.test.ts`

**Produces:**

```ts
export interface DoclingChunkCandidate {
  readonly sourceText: string;
  readonly embeddingText: string;
  readonly headingPath: readonly string[];
  readonly docItemRefs: readonly string[];
  readonly tokenCount: number;
}

export function parseWorkerResponse(input: unknown, requestId: string): readonly DoclingChunkCandidate[];
```

- [ ] Write failing tests for exact success, explicit worker error, extra keys, wrong protocol, wrong request ID, empty text, invalid refs, invalid token count, and contextual text that does not end with canonical source text.
- [ ] Run `npx vitest --run test/documents/docling-protocol.test.ts`; expect missing-module failure.
- [ ] Implement exact schemas with `additionalProperties: false`, protocol `archivist-docling-v1`, `^#/` item refs, positive integer counts, and `embeddingText === sourceText || embeddingText.endsWith("\n" + sourceText)`.
- [ ] Run `npx vitest --run test/documents/docling-protocol.test.ts && npm run typecheck`; expect PASS.
- [ ] Commit: `git add src/documents/docling-protocol.ts test/documents/docling-protocol.test.ts && git commit -m "feat(ingest): validate Docling worker responses"`.

---

## Task 5: Assemble canonical chunk drafts

**Single unit:** Deterministic identity and virtual canonical-stream coordinates.

**Files:**

- Create: `src/documents/docling-chunks.ts`
- Create: `test/documents/docling-chunks.test.ts`

**Produces:**

```ts
export interface DoclingChunkDraft {
  readonly chunkId: ChunkId;
  readonly versionId: VersionId;
  readonly text: string;
  readonly embeddingText: string;
  readonly headingPath: readonly string[];
  readonly characterStart: number;
  readonly characterEnd: number;
  readonly lineStart: number;
  readonly lineEnd: number;
}

export function buildChunkDrafts(
  candidates: readonly DoclingChunkCandidate[],
  versionId: VersionId,
  maxTokens: number,
): readonly DoclingChunkDraft[];
```

- [ ] Write failing tests for stable IDs, duplicate text at different ordinals, Unicode, multiline text, empty candidates, token overflow, and the exact stream `candidates.map(c => c.sourceText).join("\n\n")`.
- [ ] Run `npx vitest --run test/documents/docling-chunks.test.ts`; expect missing-module failure.
- [ ] Build IDs from SHA-256 of `${versionId}\0${ordinal}\0${sourceText}`, truncated to 32 hex characters.
- [ ] Assign offsets and lines in the virtual stream without adding separators to chunks; reject candidates above `maxTokens`.
- [ ] Run `npx vitest --run test/documents/docling-chunks.test.ts && npm run typecheck`; expect PASS.
- [ ] Commit: `git add src/documents/docling-chunks.ts test/documents/docling-chunks.test.ts && git commit -m "feat(ingest): assemble canonical Docling drafts"`.

---

## Task 6: Implement the lazy worker session happy path

**Single unit:** Start once, issue sequential requests, and close cleanly.

**Files:**

- Create: `src/documents/docling-worker-client.ts`
- Create: `test/documents/docling-worker-client.test.ts`

**Produces:**

```ts
export interface ChunkingInput {
  readonly text: string;
  readonly mediaType: "text/markdown" | "text/plain";
  readonly versionId: VersionId;
  readonly maxTokens: 512 | 768 | 1024 | 1536;
}
export interface ChunkingSession {
  chunk(input: ChunkingInput): Promise<readonly DoclingChunkDraft[]>;
  close(): Promise<void>;
}
export interface DocumentChunker { openSession(): ChunkingSession; }
export class DoclingWorkerChunker implements DocumentChunker { openSession(): ChunkingSession; }
```

- [ ] Write fake-child tests proving no spawn at `openSession()`, one spawn for two sequential calls, exact JSON request fields, matching candidate assembly, and clean idempotent close.
- [ ] Run `npx vitest --run test/documents/docling-worker-client.test.ts`; expect missing-module failure.
- [ ] Implement `spawn(..., { shell: false, stdio: ["pipe", "pipe", "pipe"] })`, generated request IDs, one outstanding request, line parsing, and lazy startup.
- [ ] Default to `uv run --project <package>/python/docling-worker --locked --offline python <worker.py>`; allow command and arguments injection in tests.
- [ ] Run `npx vitest --run test/documents/docling-worker-client.test.ts && npm run typecheck`; expect PASS.
- [ ] Commit: `git add src/documents/docling-worker-client.ts test/documents/docling-worker-client.test.ts && git commit -m "feat(ingest): add lazy Docling worker session"`.

---

## Task 7: Harden worker-session failures

**Single unit:** Deterministic failure and resource cleanup for an existing session.

**Files:**

- Modify: `src/documents/docling-worker-client.ts`
- Modify: `test/documents/docling-worker-client.test.ts`

- [ ] Add failing tests for malformed JSON, wrong request ID, protocol failure, response limit, stderr limit, timeout, early exit, truncated line, write failure, and a child that ignores graceful close.
- [ ] Inject small test bounds while production defaults remain 128 MiB response, 64 KiB stderr, 120-second request timeout, and five-second close timeout.
- [ ] Make process/protocol/timeout/bounds failures poison the session; later calls reject without respawn. Keep a well-formed `ok: false` response local to that request.
- [ ] Remove timers/listeners on every path; close stdin first and use `SIGKILL` only after the close timeout.
- [ ] Run `npx vitest --run test/documents/docling-worker-client.test.ts && npm run typecheck`; expect PASS with no Python or network use.
- [ ] Commit: `git add src/documents/docling-worker-client.ts test/documents/docling-worker-client.test.ts && git commit -m "fix(ingest): bound Docling worker failures"`.

---

## Task 8: Implement pure SciFact chunk metrics

**Single unit:** Aggregate already-produced document results.

**Files:**

- Create: `scripts/scifact-chunk-metrics.ts`
- Create: `test/scripts/scifact-chunk-metrics.test.ts`

**Produces:**

```ts
export type DocumentResult =
  | { readonly ok: true; readonly tokenCounts: readonly number[] }
  | { readonly ok: false };
export function summarizeChunkRun(
  maxTokens: 512 | 768 | 1024 | 1536,
  documents: readonly DocumentResult[],
): ChunkSizeSummary;
```

`ChunkSizeSummary` contains document count, worker failures, chunk count, single-chunk documents, token P50/P90/P99/max, and counts below 64 and 128 tokens.

- [ ] Write failing tests for empty input, percentile boundaries, failure counting, one-chunk counting, tiny chunks, and stable JSON property order.
- [ ] Run `npx vitest --run test/scripts/scifact-chunk-metrics.test.ts`; expect missing-module failure.
- [ ] Implement deterministic nearest-rank percentiles over sorted integer token counts.
- [ ] Run `npx vitest --run test/scripts/scifact-chunk-metrics.test.ts && npm run typecheck`; expect PASS.
- [ ] Commit: `git add scripts/scifact-chunk-metrics.ts test/scripts/scifact-chunk-metrics.test.ts && git commit -m "feat(eval): summarize Docling chunk sizes"`.

---

## Task 9: Implement the provider-free SciFact analysis CLI

**Single unit:** Orchestrate files and the worker; delegate statistics to Task 8.

**Files:**

- Create: `scripts/analyze-scifact-chunks.ts`
- Create: `test/scripts/analyze-scifact-chunks.test.ts`
- Modify: `package.json`

- [ ] Write failing CLI tests using an injected fake `DocumentChunker`: direct `.md` selection only, code-unit path sorting, expected-count rejection, four maxima, per-request failure counting, one shared session, `finally` close, and stable stdout JSON.
- [ ] Run `npx vitest --run test/scripts/analyze-scifact-chunks.test.ts`; expect missing-module failure.
- [ ] Implement required `--corpus` and `--expected-documents` arguments; normalize file text with existing `normalizeText` and never construct an `EmbeddingProvider`.
- [ ] Add `"analyze:scifact-chunks": "tsx scripts/analyze-scifact-chunks.ts"`.
- [ ] Run `npx vitest --run test/scripts/scifact-chunk-metrics.test.ts test/scripts/analyze-scifact-chunks.test.ts && npm run typecheck`; expect PASS.
- [ ] Commit: `git add package.json scripts test/scripts && git commit -m "feat(eval): add SciFact Docling analysis CLI"`.

---

## Task 10: Run the four-size SciFact selection gate

**Single unit:** Produce and review one immutable dry-run report; make no production-code change.

**Files:**

- Create: `docs/superpowers/reports/2026-08-09-scifact-docling-chunks.json`

- [ ] Record pre-run hashes with `find "$HOME/Documents/Archivist/scifact" "$HOME/Documents/Archivist/nanoscifact" -type f -print0 | sort -z | xargs -0 shasum -a 256 > /tmp/archivist-before.sha256`.
- [ ] Run:

```bash
mkdir -p docs/superpowers/reports
npm run analyze:scifact-chunks -- \
  --corpus "$HOME/Documents/Archivist/scifact/corpus" \
  --expected-documents 5183 \
  > docs/superpowers/reports/2026-08-09-scifact-docling-chunks.json
```

- [ ] Assert four summaries, 5,183 documents each, zero worker failures, and no observed token count above its maximum.
- [ ] Run `find "$HOME/Documents/Archivist/scifact" "$HOME/Documents/Archivist/nanoscifact" -type f -print0 | sort -z | xargs -0 shasum -a 256 > /tmp/archivist-after.sha256`, then run `cmp /tmp/archivist-before.sha256 /tmp/archivist-after.sha256`; expect exit 0.
- [ ] Approve 1,024 only if no more than 5% of its chunks are below 64 tokens. If the gate fails, stop before Task 11 and request a new design decision.
- [ ] Commit the report only: `git add docs/superpowers/reports/2026-08-09-scifact-docling-chunks.json && git commit -m "docs(eval): record SciFact Docling chunk bake-off"`.

---

## Task 11: Integrate Docling with import

**Single unit:** Replace import-time chunking and embedding input only.

**Files:**

- Modify: `src/documents/import-service.ts`
- Modify: `src/app/container.ts`
- Modify: `test/helpers.ts`
- Modify: `test/documents/import-service.test.ts`
- Modify: `test/documents/durable-import.test.ts`
- Modify: `test/app/container.test.ts`

- [ ] Add failing tests proving two imported files share one session, Markdown/text media types pass through, close occurs after success/failure, zero candidates fail before embedding, worker failure keeps current cleanup behavior, embeddings receive `embeddingText`, and Lance stores canonical `text`.
- [ ] Run `npx vitest --run test/documents/import-service.test.ts test/documents/durable-import.test.ts test/app/container.test.ts`; expect failures against the synchronous legacy chunker.
- [ ] Add `chunker: DocumentChunker` to import dependencies and `documentChunker?: DocumentChunker` to container options. Construct one production `DoclingWorkerChunker` and pass it to imports.
- [ ] Open one lazy session around the selected-file loop. Call it with normalized text, file media type, version ID, and 1,024 tokens. Set indexed `chunkingVersion` from the injected fingerprint, not from the draft.
- [ ] Embed `batch.map(chunk => chunk.embeddingText)` while storing `chunk.text`; preserve all existing batching, digest, verification, activation, and cleanup logic.
- [ ] Run `npx vitest --run test/documents/import-service.test.ts test/documents/durable-import.test.ts test/app/container.test.ts && npm run typecheck`; expect PASS.
- [ ] Commit: `git add src/documents/import-service.ts src/app/container.ts test/helpers.ts test/documents/import-service.test.ts test/documents/durable-import.test.ts test/app/container.test.ts && git commit -m "feat(ingest): use Docling during import"`.

---

## Task 12: Integrate Docling with confirmed rebuilds

**Single unit:** Replace rebuild-time chunk reconstruction only.

**Files:**

- Modify: `src/documents/corpus-admin-service.ts`
- Modify: `src/app/container.ts`
- Modify: `test/documents/corpus-admin.test.ts`
- Modify: `test/helpers.ts`

- [ ] Add failing tests proving one session per confirmed rebuild, no session for preview/removal, media type propagation, contextualized embedding input, canonical indexed text, close on failure, and unchanged rebuild failure fencing.
- [ ] Run `npx vitest --run test/documents/corpus-admin.test.ts`; expect failures against the injectable synchronous function.
- [ ] Replace the synchronous `chunk` dependency with `DocumentChunker`, pass the container's existing chunker, and open one lazy session inside confirmed rebuild.
- [ ] Use 1,024 tokens and set indexed `chunkingVersion` from the target fingerprint. Preserve source hashes, mnemonic checks, profile replacement, reset, verification, and rebuild state transitions.
- [ ] Run `npx vitest --run test/documents/corpus-admin.test.ts && npm run typecheck`; expect PASS.
- [ ] Commit: `git add src/documents/corpus-admin-service.ts src/app/container.ts test/documents/corpus-admin.test.ts test/helpers.ts && git commit -m "feat(ingest): use Docling during rebuild"`.

---

## Task 13: Integrate Docling with indexed recovery

**Single unit:** Replace recovery-time expected-payload reconstruction only.

**Files:**

- Modify: `src/documents/recovery-service.ts`
- Modify: `src/app/container.ts`
- Modify: `test/documents/recovery.test.ts`
- Modify: `test/helpers.ts`

- [ ] Add failing tests proving no worker spawn without resumable indexed versions, one lazy session for multiple recoveries, no embedding calls, canonical payload reproduction, media type propagation, close on all paths, and unchanged failure cleanup.
- [ ] Run `npx vitest --run test/documents/recovery.test.ts test/app/container.test.ts`; expect failures against `chunkMarkdownAtomicV2`.
- [ ] Add `DocumentChunker` to recovery dependencies, make expected reconstruction async, and pass the container's existing chunker.
- [ ] Use 1,024 tokens and set payload `chunkingVersion` from the agreed fingerprint; preserve source hash, mnemonic, expected identity, index verification, finalize, and activation checks.
- [ ] Run `npx vitest --run test/documents/recovery.test.ts test/app/container.test.ts && npm run typecheck`; expect PASS.
- [ ] Commit: `git add src/documents/recovery-service.ts src/app/container.ts test/documents/recovery.test.ts test/helpers.ts && git commit -m "feat(ingest): reproduce Docling chunks during recovery"`.

---

## Task 14: Remove the legacy chunker implementation

**Single unit:** Delete one dead production path and its direct tests.

**Files:**

- Delete: `src/documents/chunker.ts`
- Delete: `test/documents/chunker.test.ts`
- Delete: `test/documents/chunker-atomic.test.ts`
- Modify: `test/helpers.ts`

- [ ] Run `rg -n "chunkMarkdown|chunkMarkdownAtomicV2" src test`; expect only `src/documents/chunker.ts`, its two direct test files, and the fixed-fixture setup in `test/helpers.ts` after Tasks 11–13.
- [ ] Replace Layer 1 fixture construction in `test/helpers.ts` with fixed fixture chunks; do not move a legacy algorithm into tests.
- [ ] Delete the production file and its two direct test files.
- [ ] Repeat the search; expect no match. Run `npm run typecheck` and `npx vitest --run test/documents test/release/layer-1-contract.test.ts`; expect PASS.
- [ ] Commit all removals: `git add -A src/documents test && git commit -m "refactor(ingest): remove legacy Markdown chunkers"`.

---

## Task 15: Switch the current fingerprint to Docling

**Single unit:** Change the canonical in-memory fingerprint contract. Persistence consumers remain separate Tasks 16–18.

**Files:**

- Modify: `src/domain/contracts.ts`
- Modify: `src/config/fingerprint.ts`
- Modify: `test/config/fingerprint.test.ts`
- Modify: `test/config/profile.test.ts`
- Modify: `test/domain/contracts.test.ts`

**Required new Layer 2 value:** `606340c860d9b2f73a274d06eeeb911506bd2f60c448ff0eddaadfd9aed1c935`.

**Exact new fields:**

```ts
{
  provider: "openai",
  model: "text-embedding-3-small",
  dimensions: 1536,
  normalization: "l2-v1",
  metric: "cosine",
  embeddingImplementation: "openai-v1",
  chunkingVersion: "docling-hybrid-v1",
  workerProtocolVersion: "archivist-docling-v1",
  conversionVersion: "docling-markdown-v1",
  doclingVersion: "2.118.1",
  doclingCoreVersion: "2.91.0",
  tiktokenVersion: "0.12.0",
  semchunkVersion: "3.2.5",
  tokenizerEncoding: "cl100k_base",
  maxChunkTokens: 1024,
  mergePeers: true,
  repeatTableHeader: true,
  omitHeaderOnOverflow: false,
  alwaysEmitHeadings: false,
  overlapTokens: 0,
  contextualizationVersion: "docling-stock-contextualize-v1",
  canonicalStreamSeparator: "\n\n",
  schemaVersion: 2,
}
```

- [ ] Change focused tests first to assert the complete object, exact hash, Layer 1 stability, and rejection when any new field changes.
- [ ] Run `npx vitest --run test/config/fingerprint.test.ts test/config/profile.test.ts test/domain/contracts.test.ts`; expect failure against `markdown-atomic-v2`.
- [ ] Keep Layer 1 serialization unchanged. Replace only Layer 2 fields and serialize them in this exact order:

```ts
[
  "alwaysEmitHeadings", "canonicalStreamSeparator", "chunkingVersion",
  "contextualizationVersion", "conversionVersion", "dimensions",
  "doclingCoreVersion", "doclingVersion", "embeddingImplementation",
  "maxChunkTokens", "mergePeers", "metric", "model", "normalization",
  "omitHeaderOnOverflow", "overlapTokens", "provider", "repeatTableHeader",
  "schemaVersion", "semchunkVersion", "tiktokenVersion", "tokenizerEncoding",
  "workerProtocolVersion",
]
```

- [ ] Remove `targetChunkCharacters` and `overlapCharacters` only from Layer 2; accept no old Layer 2 fingerprint.
- [ ] Run `npx vitest --run test/config/fingerprint.test.ts test/config/profile.test.ts test/domain/contracts.test.ts && npm run typecheck`; expect PASS. Do not run persistence integration tests until Tasks 16–18 update their exact readers.
- [ ] Commit: `git add src/domain/contracts.ts src/config/fingerprint.ts test/config test/domain/contracts.test.ts && git commit -m "feat(config): fingerprint Docling ingestion"`.

---

## Task 16: Persist the Docling fingerprint in the registry

**Single unit:** Registry serialization and parsing of the new exact fingerprint.

**Files:**

- Modify: `src/storage/registry.ts`
- Modify: `test/storage/registry.test.ts`
- Modify: `test/storage/registry-lifecycle.test.ts`

- [ ] Change registry tests to round-trip the new fingerprint, reject missing/extra/changed fields, preserve Layer 1 reading, and reject the former Layer 2 JSON.
- [ ] Run `npx vitest --run test/storage/registry.test.ts test/storage/registry-lifecycle.test.ts`; expect failure from the old exact-key list.
- [ ] Replace the Layer 2 key list and TypeBox validation path without changing SQLite schema or adding migration logic.
- [ ] Run `npx vitest --run test/storage/registry.test.ts test/storage/registry-lifecycle.test.ts && npm run typecheck`; expect PASS.
- [ ] Commit: `git add src/storage/registry.ts test/storage/registry.test.ts test/storage/registry-lifecycle.test.ts && git commit -m "feat(storage): persist Docling fingerprint"`.

---

## Task 17: Validate Docling chunk rows in Lance

**Single unit:** Lance's stored-row chunking-version boundary.

**Files:**

- Modify: `src/storage/lance-index.ts`
- Modify: `test/storage/lance-index.test.ts`
- Modify: `test/storage/lance-index-verification.test.ts`
- Modify: `test/storage/chunk-payload.test.ts`

- [ ] Change focused tests to accept `docling-hybrid-v1`, retain Layer 1 where explicitly tested, reject `markdown-atomic-v2`, and keep payload digest field ordering unchanged.
- [ ] Run `npx vitest --run test/storage/lance-index.test.ts test/storage/lance-index-verification.test.ts test/storage/chunk-payload.test.ts`; expect failure from the old version check.
- [ ] Replace only row-version validation and literal fixtures; do not alter Arrow columns, vector checks, indexing, verification, or search.
- [ ] Run `npx vitest --run test/storage && npm run typecheck`; expect PASS.
- [ ] Commit: `git add src/storage/lance-index.ts test/storage && git commit -m "feat(storage): validate Docling chunk rows"`.

---

## Task 18: Validate Docling hits at retrieval

**Single unit:** Retrieval's accepted current chunking version.

**Files:**

- Modify: `src/retrieval/search-service.ts`
- Modify: `test/retrieval/search-service.test.ts`
- Modify: `test/release/layer-1-contract.test.ts`
- Modify: `test/app/container.test.ts`
- Modify: `test/helpers.ts`

- [ ] Change focused tests to accept current Docling hits without changing public results, reject former `markdown-atomic-v2` hits, and preserve explicit Layer 1 behavior.
- [ ] Run `npx vitest --run test/retrieval/search-service.test.ts test/release/layer-1-contract.test.ts test/app/container.test.ts`; expect failure from the old hit guard and fingerprint literals.
- [ ] Replace only the current-version guard and exact fixtures. Do not change ranking, evidence text, headings, scores, or public response shapes.
- [ ] Run `npx vitest --run test/retrieval/search-service.test.ts test/release/layer-1-contract.test.ts test/app/container.test.ts test/config && npm run typecheck`; expect PASS.
- [ ] Run `rg -n "markdown-atomic-v2" src test`; expect no match.
- [ ] Commit: `git add src/retrieval/search-service.ts test/retrieval/search-service.test.ts test/release/layer-1-contract.test.ts test/app/container.test.ts test/helpers.ts && git commit -m "feat(retrieval): accept canonical Docling evidence"`.

---

## Task 19: Package the worker runtime

**Single unit:** Shipped worker file list.

**Files:**

- Modify: `package.json`
- Modify: `.gitignore`
- Create: `test/release/docling-worker-package.test.ts`

- [ ] Write a failing test that reads `package.json#files`, requires `python/docling-worker/{pyproject.toml,uv.lock,docling_pipeline.py,worker.py}`, and rejects worker tests and `.venv` entries.
- [ ] Run `npx vitest --run test/release/docling-worker-package.test.ts`; expect failure because the worker is not packaged.
- [ ] Add exactly the four runtime worker files to `package.json#files`; keep `python/docling-worker/.venv/` ignored.
- [ ] Run `npx vitest --run test/release/docling-worker-package.test.ts && npm pack --dry-run`; expect worker runtime files and no `.venv`, Python tests, credentials, datasets, or model artifacts.
- [ ] Commit: `git add package.json .gitignore test/release/docling-worker-package.test.ts && git commit -m "build(ingest): package Docling worker runtime"`.

---

## Task 20: Document Docling ingestion operations

**Single unit:** User-facing setup and citation semantics.

**Files:**

- Modify: `README.md`
- Modify: `docs/layer-2.md`
- Modify: `test/release/layer-1-contract.test.ts`

- [ ] Add failing documentation assertions to `test/release/layer-1-contract.test.ts` for the setup command, offline runtime, canonical citation wording, original-file retention, and manual re-import requirement.
- [ ] Run `npx vitest --run test/release/layer-1-contract.test.ts`; expect failure because the documentation is absent.
- [ ] Document: run `npm run docling:sync` once; runtime is offline; canonical citations may normalize Markdown whitespace, links, and tables; originals remain inspectable; existing corpora require manual removal and re-import.
- [ ] Do not claim raw Markdown offsets, lossless round trips, automatic migration, or support beyond Markdown/plain text.
- [ ] Run `npx vitest --run test/release/layer-1-contract.test.ts`; expect PASS.
- [ ] Commit: `git add README.md docs/layer-2.md test/release/layer-1-contract.test.ts && git commit -m "docs(ingest): document Docling operations"`.

---

## Task 21: Run final verification

**Single unit:** Verify the completed implementation; make no behavior change.

**Files:** No planned source edits.

- [ ] Run `lsp_diagnostics` on `src`, `test`, and `scripts`; fix no unrelated findings.
- [ ] Run `npm run test:docling`; expect all Python tests PASS.
- [ ] Run `npm run typecheck && npm test && npm run build`; expect all checks PASS.
- [ ] Run `npm pack --dry-run`; verify worker files are present and `.venv`, credentials, SciFact, NanoSciFact, and model artifacts are absent.
- [ ] Run `rg -n "chunkMarkdown|markdown-atomic-v2" src test`; expect no match.
- [ ] Run `lens_diagnostics` with `mode=all`; expect no blocking diagnostics.
- [ ] Run `git status --short`; expect only the committed plan/report history and no uncommitted implementation files.

Do not import the corpus. Retrieval evaluation remains a separate follow-up.

# Docling Markdown and Text Ingestion Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace `markdown-atomic-v2` with a local, stock Docling `HybridChunker` path for Markdown and plain text, using canonical Docling chunk text for citations and contextualized text for embeddings.

**Architecture:** A pinned Python worker owns Docling conversion and chunking. A bounded Node JSON-lines client validates every response and turns candidates into existing Archivist chunk records. Import, rebuild, and recovery each reuse one lazy worker session for the operation; indexed `text` remains citable while only `embeddingText` is sent to the embedding provider.

**Tech Stack:** Node.js 22, TypeScript 5.9, TypeBox, Vitest, Python 3.12, uv, Docling 2.118.1, docling-core 2.91.0, tiktoken 0.12.0, semchunk 3.2.5.

## Global Constraints

- Support only `.md`, `.markdown`, and `.txt` through media types `text/markdown` and `text/plain`.
- Use stock Docling conversion, stock `HybridChunker`, and stock `chunker.contextualize`; do not add a custom serializer.
- Treat worker `chunk.text` as canonical citable text. Preserve the managed original, but do not map chunks to raw Markdown offsets.
- Do not persist a Docling JSON sidecar. The indexed chunk text and payload digest are the durable citation artifact.
- Keep `embeddingText`, Docling item references, and token count transient; do not change the Lance chunk schema.
- Use `text-embedding-3-small` tokenization through `cl100k_base`, `merge_peers=True`, no overlap, and an initial production maximum of 1,024 contextualized tokens.
- Compare 512, 768, 1,024, and 1,536 tokens over all 5,183 SciFact documents before approving ingestion.
- The worker must remain local and offline at runtime. It must not read supplied paths, access credentials, call embedding providers, or download model artifacts.
- Remove `markdown-atomic-v2` completely. Add no fallback, migration, compatibility shim, automatic rebuild, or mismatch repair.
- Do not import SciFact or call OpenAI while implementing or verifying this plan.

---

## File Responsibility Map

### Create

- `python/docling-worker/pyproject.toml` — exact Python runtime dependencies and Python version.
- `python/docling-worker/uv.lock` — complete reproducible Python dependency lock.
- `python/docling-worker/worker.py` — bounded JSON-lines server, Docling conversion, `HybridChunker`, and contextualization.
- `python/docling-worker/test_worker.py` — direct offline worker behavior and protocol tests.
- `src/documents/docling-protocol.ts` — TypeBox protocol schemas and independent response validation.
- `src/documents/docling-chunks.ts` — candidate-to-`DoclingChunkDraft` conversion and deterministic virtual-canonical-stream coordinates.
- `src/documents/docling-worker-client.ts` — lazy child-process session, limits, timeout, and orderly shutdown.
- `test/documents/docling-protocol.test.ts` — independent Node validation and canonical-coordinate tests.
- `test/documents/docling-worker-client.test.ts` — fake-process success and failure-boundary tests.
- `scripts/analyze-scifact-chunks.ts` — provider-free four-size SciFact chunk analysis.
- `test/scripts/analyze-scifact-chunks.test.ts` — deterministic report aggregation tests.
- `docs/superpowers/reports/2026-08-09-scifact-docling-chunks.json` — generated summary from the final dry run.

### Modify

- `package.json` — package the worker files and add worker setup, test, and analysis scripts.
- `.gitignore` — exclude the worker `.venv`.
- `src/domain/contracts.ts` — replace the current Layer 2 fingerprint literals with Docling settings while leaving the stored chunk shape unchanged.
- `src/config/fingerprint.ts` — hash the new Docling settings and remove character-target settings.
- `src/retrieval/search-service.ts` — accept only current or Layer 1 chunking-version values at the retrieval boundary.
- `src/storage/lance-index.ts` — accept the new current chunking version during row validation.
- `src/storage/registry.ts` — persist and parse the new Layer 2 fingerprint fields.
- `src/documents/import-service.ts` — use one session per import and embed `embeddingText` while indexing canonical `text`.
- `src/documents/corpus-admin-service.ts` — use one session per confirmed rebuild.
- `src/documents/recovery-service.ts` — reproduce canonical chunks asynchronously through a lazy session.
- `src/app/container.ts` — construct the production worker and permit test injection.
- `test/helpers.ts` — provide a deterministic in-process test chunker and new fingerprint fixtures.
- `test/config/fingerprint.test.ts`, `test/config/profile.test.ts`, `test/domain/contracts.test.ts` — assert the new exact fingerprint contract.
- `test/documents/import-service.test.ts`, `test/documents/durable-import.test.ts`, `test/documents/corpus-admin.test.ts`, `test/documents/recovery.test.ts` — cover session reuse, canonical evidence, contextual embeddings, and failure cleanup.
- `test/app/container.test.ts`, `test/release/layer-1-contract.test.ts`, `test/retrieval/search-service.test.ts`, and `test/storage/chunk-payload.test.ts` — update exact current fingerprint and chunking-version expectations.
- `README.md` and `docs/layer-2.md` — document worker setup, canonical citations, and the manual rebuild requirement.

### Delete

- `src/documents/chunker.ts` — both obsolete legacy algorithms.
- `test/documents/chunker-atomic.test.ts` — obsolete `markdown-atomic-v2` behavior.
- `test/documents/chunker.test.ts` — obsolete `heading-v1` implementation behavior.

---

### Task 1: Build the pinned stock Docling worker

**Files:**

- Create: `python/docling-worker/pyproject.toml`
- Create: `python/docling-worker/uv.lock`
- Create: `python/docling-worker/worker.py`
- Create: `python/docling-worker/test_worker.py`
- Modify: `.gitignore`
- Modify: `package.json`

**Interfaces:**

- Consumes one UTF-8 JSON object per line:

```json
{"protocolVersion":"archivist-docling-v1","requestId":"req-1","mediaType":"text/markdown","sourceText":"# Title\n\nBody.","maxTokens":1024}
```

- Produces exactly one response line with either `ok: true` and `candidates`, or `ok: false` and stable code `DOCLING_REQUEST_FAILED`.
- A successful candidate has exactly:

```json
{"sourceText":"Body.","embeddingText":"Title\nBody.","headingPath":["Title"],"docItemRefs":["#/texts/1"],"tokenCount":4}
```

- [ ] **Step 1: Write failing worker tests**

Create `test_worker.py` using `unittest`. Cover Markdown, plain text routed through `InputFormat.MD`, repeated deterministic conversion, Unicode, stock inline normalization, nested headings, lists, tables, fences, a semantically split long paragraph, empty input, and rejection of an unsupported media type or invalid token maximum.

```python
class WorkerTests(unittest.TestCase):
    def test_uses_stock_canonical_text_and_context(self) -> None:
        result = process_request({
            "protocolVersion": PROTOCOL_VERSION,
            "requestId": "req-1",
            "mediaType": "text/markdown",
            "sourceText": "# Alpha\n\nSentence one. Sentence two.\n",
            "maxTokens": 1024,
        })
        self.assertTrue(result["ok"])
        self.assertEqual(result["candidates"][0]["sourceText"], "Sentence one. Sentence two.")
        self.assertEqual(result["candidates"][0]["embeddingText"], "Alpha\nSentence one. Sentence two.")
        self.assertLessEqual(result["candidates"][0]["tokenCount"], 1024)
```

- [ ] **Step 2: Run the test to verify it fails**

Run:

```bash
uv run --project python/docling-worker python -m unittest discover -s python/docling-worker -p 'test_worker.py' -v
```

Expected: FAIL because `worker.py` and `process_request` do not exist.

- [ ] **Step 3: Add the exact Python project**

Use this direct dependency set in `pyproject.toml`; let `uv.lock` pin every transitive dependency:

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

Run:

```bash
uv lock --project python/docling-worker
```

Expected: `uv.lock` resolves without an unpinned direct dependency.

- [ ] **Step 4: Implement the minimal worker**

Use one `DocumentConverter(allowed_formats=[InputFormat.MD])`, `tiktoken.get_encoding("cl100k_base")`, `OpenAITokenizer`, and `HybridChunker(merge_peers=True, repeat_table_header=True, omit_header_on_overflow=False, always_emit_headings=False)`. Convert both supported media types as Markdown; plain text is valid Markdown without markup.

```python
PROTOCOL_VERSION = "archivist-docling-v1"
SUPPORTED_MEDIA_TYPES = {"text/markdown", "text/plain"}
MAX_REQUEST_BYTES = 100 * 1024 * 1024
MAX_RESPONSE_BYTES = 128 * 1024 * 1024
ALLOWED_MAX_TOKENS = {512, 768, 1024, 1536}


def process_request(request: dict[str, object]) -> dict[str, object]:
    # Validate exact keys and scalar types before conversion.
    document = CONVERTER.convert_string(
        request["sourceText"],
        format=InputFormat.MD,
        name="source.md" if request["mediaType"] == "text/markdown" else "source.txt",
    ).document
    tokenizer = OpenAITokenizer(tokenizer=ENCODING, max_tokens=request["maxTokens"])
    chunker = HybridChunker(
        tokenizer=tokenizer,
        merge_peers=True,
        repeat_table_header=True,
        omit_header_on_overflow=False,
        always_emit_headings=False,
    )
    candidates = []
    for chunk in chunker.chunk(dl_doc=document):
        embedding_text = chunker.contextualize(chunk=chunk)
        candidates.append({
            "sourceText": chunk.text,
            "embeddingText": embedding_text,
            "headingPath": list(chunk.meta.headings or []),
            "docItemRefs": [str(item.self_ref) for item in chunk.meta.doc_items],
            "tokenCount": tokenizer.count_tokens(text=embedding_text),
        })
    return {
        "protocolVersion": PROTOCOL_VERSION,
        "requestId": request["requestId"],
        "ok": True,
        "candidates": candidates,
    }
```

Read with `sys.stdin.buffer.readline(MAX_REQUEST_BYTES + 1)`. Encode each response once and reject it if it exceeds `MAX_RESPONSE_BYTES`. Write protocol responses only to stdout. Convert any request/conversion exception to the stable error response without echoing source text.

- [ ] **Step 5: Add package commands and ignore the environment**

Add:

```json
{
  "scripts": {
    "docling:sync": "uv sync --project python/docling-worker --locked",
    "test:docling": "uv run --project python/docling-worker --locked python -m unittest discover -s python/docling-worker -p 'test_worker.py' -v"
  },
  "files": [
    "dist",
    "resources",
    "python/docling-worker/pyproject.toml",
    "python/docling-worker/uv.lock",
    "python/docling-worker/worker.py",
    "README.md",
    "docs/layer-1.md",
    "docs/layer-2.md"
  ]
}
```

Add `python/docling-worker/.venv/` to `.gitignore`.

- [ ] **Step 6: Run worker tests**

Run:

```bash
npm run docling:sync
npm run test:docling
```

Expected: all worker tests PASS and no model file is downloaded or used.

- [ ] **Step 7: Commit**

```bash
git add .gitignore package.json python/docling-worker
git commit -m "feat(ingest): add pinned Docling worker"
```

---

### Task 2: Validate candidates and build stable canonical chunks

**Files:**

- Create: `src/documents/docling-protocol.ts`
- Create: `src/documents/docling-chunks.ts`
- Create: `test/documents/docling-protocol.test.ts`

**Interfaces:**

- Produces:

```ts
export interface DoclingChunkCandidate {
  readonly sourceText: string;
  readonly embeddingText: string;
  readonly headingPath: readonly string[];
  readonly docItemRefs: readonly string[];
  readonly tokenCount: number;
}

export interface DoclingChunkDraft {
  readonly chunkId: ChunkId;
  readonly versionId: VersionId;
  readonly chunkingVersion: "docling-hybrid-v1";
  readonly text: string;
  readonly embeddingText: string;
  readonly headingPath: readonly string[];
  readonly characterStart: number;
  readonly characterEnd: number;
  readonly lineStart: number;
  readonly lineEnd: number;
}

export function parseWorkerResponse(input: unknown, requestId: string): readonly DoclingChunkCandidate[];
export function buildChunkDrafts(candidates: readonly DoclingChunkCandidate[], versionId: VersionId, maxTokens: number): readonly DoclingChunkDraft[];
```

- The virtual canonical stream is exactly `candidates.map(c => c.sourceText).join("\n\n")`.

- [ ] **Step 1: Write failing TypeScript tests**

Cover exact schema rejection, request-ID mismatch, empty source or embedding text, token counts above the requested maximum, missing source text from contextualized text, deterministic IDs, duplicate candidate text, Unicode, and virtual-stream offsets.

```ts
it("assigns coordinates in the virtual canonical stream", () => {
  const drafts = buildChunkDrafts([candidate("Alpha"), candidate("Beta\nGamma")], versionId, 1024);
  expect(drafts.map(({ characterStart, characterEnd, lineStart, lineEnd }) =>
    [characterStart, characterEnd, lineStart, lineEnd]
  )).toEqual([[0, 5, 1, 1], [7, 17, 3, 4]]);
  expect(drafts.map((draft) => draft.text).join("\n\n")).toBe("Alpha\n\nBeta\nGamma");
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run:

```bash
npx vitest --run test/documents/docling-protocol.test.ts
```

Expected: FAIL because the protocol and new assembly functions do not exist.

- [ ] **Step 3: Implement exact response validation**

Use TypeBox with `additionalProperties: false`. Accept only protocol version `archivist-docling-v1`. Require `sourceText` and `embeddingText` to be non-empty, `docItemRefs` to match `^#/`, and `tokenCount` to be a positive integer. Require `embeddingText === sourceText || embeddingText.endsWith("\n" + sourceText)`.

Reject error responses and malformed success responses with one internal `DoclingProtocolError`; callers must not expose worker details as public errors.

- [ ] **Step 4: Implement isolated Docling chunk assembly**

Implement `docling-chunks.ts` without changing the legacy chunker yet, so this task leaves the repository buildable. Build IDs with:

```ts
createHash("sha256")
  .update(`${versionId}\0${ordinal}\0${sourceText}`, "utf8")
  .digest("hex")
  .slice(0, 32) as ChunkId;
```

Advance character and line coordinates by each `sourceText` plus the exact `\n\n` separator. Do not add the separator to either chunk. Reject candidates whose validated contextualized `tokenCount` exceeds `maxTokens`.

- [ ] **Step 5: Run focused tests and type diagnostics**

Run:

```bash
npx vitest --run test/documents/docling-protocol.test.ts
npm run typecheck
```

Expected: protocol tests PASS and typecheck reports no errors.

- [ ] **Step 6: Commit**

```bash
git add src/documents/docling-protocol.ts src/documents/docling-chunks.ts test/documents/docling-protocol.test.ts
git commit -m "feat(ingest): validate canonical Docling chunks"
```

---

### Task 3: Add the bounded lazy Node worker session

**Files:**

- Create: `src/documents/docling-worker-client.ts`
- Create: `test/documents/docling-worker-client.test.ts`

**Interfaces:**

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

export interface DocumentChunker {
  openSession(): ChunkingSession;
}

export class DoclingWorkerChunker implements DocumentChunker {
  constructor(options?: {
    readonly projectDirectory?: string;
    readonly command?: string;
    readonly arguments?: readonly string[];
    readonly requestTimeoutMs?: number;
    readonly maximumResponseBytes?: number;
    readonly maximumStderrBytes?: number;
  });
  openSession(): ChunkingSession;
}
```

- The default child command is `uv run --project <package>/python/docling-worker --locked --offline python <package>/python/docling-worker/worker.py`.
- `openSession()` is lazy: it does not spawn until the first `chunk()` call.

- [ ] **Step 1: Write failing process-boundary tests**

Create temporary fake Node workers inside the test. Cover one process reused for two requests, exact request serialization, malformed JSON, wrong request ID, explicit worker error, response and stderr limits using small injected test bounds, timeout using a shorter injected test timeout, early exit, truncated final line, and clean close.

```ts
it("reuses one lazy process for sequential chunks", async () => {
  const chunker = fakeWorkerChunker(successWorkerSource);
  const session = chunker.openSession();
  expect(await processCount()).toBe(0);
  await session.chunk(input("one"));
  await session.chunk(input("two"));
  expect(await processCount()).toBe(1);
  await session.close();
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run:

```bash
npx vitest --run test/documents/docling-worker-client.test.ts
```

Expected: FAIL because `DoclingWorkerChunker` does not exist.

- [ ] **Step 3: Implement the client**

Use `node:child_process.spawn` with pipes only, `shell: false`, no source path in arguments, and at most one outstanding request per session. Generate request IDs locally. Buffer one response line only up to `maximumResponseBytes`; terminate the child when any bound is crossed.

`close()` must close stdin, wait up to five seconds, then send `SIGKILL` if needed. All listeners and timers must be removed on success and failure. A process, protocol, timeout, or bounds failure poisons the session and rejects all later calls without spawning a replacement. A well-formed `ok: false` response rejects only that request and leaves the worker available.

- [ ] **Step 4: Run focused tests**

Run:

```bash
npx vitest --run test/documents/docling-worker-client.test.ts test/documents/docling-protocol.test.ts
```

Expected: all tests PASS with no Python process or network access because the boundary tests use fake Node workers.

- [ ] **Step 5: Commit**

```bash
git add src/documents/docling-worker-client.ts test/documents/docling-worker-client.test.ts
git commit -m "feat(ingest): add bounded Docling worker client"
```

---

### Task 4: Add the provider-free SciFact bake-off tool

**Files:**

- Create: `scripts/analyze-scifact-chunks.ts`
- Create: `test/scripts/analyze-scifact-chunks.test.ts`
- Create: `docs/superpowers/reports/2026-08-09-scifact-docling-chunks.json`
- Modify: `package.json`

**Interfaces:**

```ts
export interface ChunkSizeSummary {
  readonly maxTokens: 512 | 768 | 1024 | 1536;
  readonly documentCount: number;
  readonly workerFailures: number;
  readonly chunkCount: number;
  readonly singleChunkDocuments: number;
  readonly tokenP50: number;
  readonly tokenP90: number;
  readonly tokenP99: number;
  readonly maximumTokensObserved: number;
  readonly chunksBelow64Tokens: number;
  readonly chunksBelow128Tokens: number;
}

export type DocumentResult =
  | { readonly ok: true; readonly tokenCounts: readonly number[] }
  | { readonly ok: false };

export function summarizeChunkRun(maxTokens: ChunkingInput["maxTokens"], documents: readonly DocumentResult[]): ChunkSizeSummary;
```

- [ ] **Step 1: Write failing aggregation tests**

Test sorted percentile selection, tiny-chunk counts, single-chunk documents, worker failures, and stable JSON key order with a small synthetic result set.

- [ ] **Step 2: Run the test to verify it fails**

Run:

```bash
npx vitest --run test/scripts/analyze-scifact-chunks.test.ts
```

Expected: FAIL because the analyzer does not exist.

- [ ] **Step 3: Implement the analyzer**

The CLI must:

1. require `--corpus <directory>` and `--expected-documents <integer>`;
2. select only direct `.md` files and sort paths by code unit;
3. open one `DoclingWorkerChunker` session;
4. process every document at 512, 768, 1,024, and 1,536 tokens;
5. continue after a per-document worker failure while counting it;
6. close the session in `finally`;
7. print one bounded JSON document containing environment versions and four `ChunkSizeSummary` values; and
8. never construct or call an `EmbeddingProvider`.

Add:

```json
"analyze:scifact-chunks": "tsx scripts/analyze-scifact-chunks.ts"
```

- [ ] **Step 4: Run focused tests**

Run:

```bash
npx vitest --run test/scripts/analyze-scifact-chunks.test.ts
npm run typecheck
```

Expected: analyzer tests PASS and typecheck reports no errors.

- [ ] **Step 5: Run the complete SciFact bake-off without embeddings**

Run:

```bash
mkdir -p docs/superpowers/reports
npm run analyze:scifact-chunks -- \
  --corpus "$HOME/Documents/Archivist/scifact/corpus" \
  --expected-documents 5183 \
  > docs/superpowers/reports/2026-08-09-scifact-docling-chunks.json
```

Expected:

- exactly 5,183 documents for each candidate size;
- zero worker failures;
- `maximumTokensObserved` no greater than its candidate maximum;
- four summaries for 512, 768, 1,024, and 1,536;
- no OpenAI requests and no changes under `~/Documents/Archivist/scifact/` or `~/Documents/Archivist/nanoscifact/`.

Selection gate: approve 1,024 only if it has zero worker failures, no oversized chunks, and no more than 5% of chunks below 64 tokens. If this gate fails, stop here and revise the production maximum through a new reviewed design decision; do not implement Task 5 or ingest any document.

- [ ] **Step 6: Commit**

```bash
git add package.json scripts/analyze-scifact-chunks.ts test/scripts/analyze-scifact-chunks.test.ts docs/superpowers/reports/2026-08-09-scifact-docling-chunks.json
git commit -m "feat(eval): add SciFact Docling chunk analysis"
```

---

### Task 5: Replace the Layer 2 fingerprint contract

**Files:**

- Modify: `src/domain/contracts.ts: IndexFingerprintV2Schema, ChunkingVersion`
- Modify: `src/config/fingerprint.ts: structuralFields, canonicalFingerprint, createLayer2Fingerprint`
- Modify: `test/config/fingerprint.test.ts`
- Modify: `test/config/profile.test.ts`
- Modify: `test/domain/contracts.test.ts`
- Modify: `src/retrieval/search-service.ts`
- Modify: `src/storage/lance-index.ts`
- Modify: `src/storage/registry.ts`
- Modify: `test/app/container.test.ts`
- Modify: `test/release/layer-1-contract.test.ts`
- Modify: `test/retrieval/search-service.test.ts`
- Modify: `test/storage/chunk-payload.test.ts`
- Modify: `test/helpers.ts`

**Interfaces:**

- `createLayer2Fingerprint()` returns the current fingerprint with value `606340c860d9b2f73a274d06eeeb911506bd2f60c448ff0eddaadfd9aed1c935` and these exact structural fields:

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

- [ ] **Step 1: Change fingerprint tests first**

Assert the complete object above, hash stability, canonical validation, and rejection when any Docling version, protocol, tokenizer, token maximum, merge flag, table-header flag, overflow flag, heading flag, contextualization rule, or separator changes.

- [ ] **Step 2: Run fingerprint tests to verify they fail**

Run:

```bash
npx vitest --run test/config/fingerprint.test.ts test/config/profile.test.ts test/domain/contracts.test.ts
```

Expected: FAIL because the current schema still requires `markdown-atomic-v2` and character targets.

- [ ] **Step 3: Implement the exact schema and canonical hash order**

Remove `targetChunkCharacters` and `overlapCharacters` from Layer 2. Keep Layer 1's schema, field list, canonical serialization, and hash intact by using separate Layer 1 and Layer 2 field lists. Serialize Layer 2 in this exact order before hashing:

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

Do not accept the old Layer 2 hash as canonical and do not add a migration branch.

- [ ] **Step 4: Update storage and retrieval boundary checks**

Update the registry's exact fingerprint-key parser, Lance row validation, and search-hit validation to accept `docling-hybrid-v1` as current while retaining `heading-v1` only where Layer 1 compatibility is still explicitly supported. Update the exact test files listed above; do not alter chunk columns, payload digest ordering, ranking, or public search results.

Run:

```bash
npx vitest --run test/config test/domain/contracts.test.ts test/storage test/app test/retrieval/search-service.test.ts test/release/layer-1-contract.test.ts
```

Expected: all fingerprint consumers PASS using the new current value; legacy Layer 1 tests remain unchanged.

- [ ] **Step 5: Commit**

```bash
git add src/config/fingerprint.ts src/domain/contracts.ts src/retrieval/search-service.ts src/storage/lance-index.ts src/storage/registry.ts test/config test/domain/contracts.test.ts test/app/container.test.ts test/release/layer-1-contract.test.ts test/retrieval/search-service.test.ts test/storage/chunk-payload.test.ts test/helpers.ts
git commit -m "feat(config): fingerprint Docling ingestion"
```

---

### Task 6: Integrate sessions with import, rebuild, recovery, and embeddings

**Files:**

- Modify: `src/documents/import-service.ts`
- Modify: `src/documents/corpus-admin-service.ts`
- Modify: `src/documents/recovery-service.ts`
- Modify: `src/app/container.ts`
- Modify: `test/helpers.ts`
- Modify: `test/documents/import-service.test.ts`
- Modify: `test/documents/durable-import.test.ts`
- Modify: `test/documents/corpus-admin.test.ts`
- Modify: `test/documents/recovery.test.ts`
- Modify: `test/app/container.test.ts`

**Interfaces:**

- Add `readonly chunker: DocumentChunker` to import, corpus-admin, and recovery dependencies.
- Add `readonly documentChunker?: DocumentChunker` to `ContainerOptions`; production defaults to `new DoclingWorkerChunker()`.
- `ImportService`, confirmed rebuild, and recovery each call `openSession()` once per operation and `close()` in `finally`.
- Session startup remains lazy, so startup recovery and all-skipped imports do not spawn Python.

- [ ] **Step 1: Add failing service tests**

Use a deterministic fake `DocumentChunker` that records opens, calls, closes, media types, and texts. Add assertions that:

- two imported files share one session;
- a close occurs after success and failure;
- Markdown and text media types reach the worker;
- the embedding provider receives `embeddingText`;
- Lance stores canonical `text`, not heading-prefixed `embeddingText`;
- a zero-candidate result fails before embedding;
- worker failure follows existing import cleanup behavior;
- rebuild uses one session and embeds contextualized text;
- indexed recovery reproduces and compares canonical payloads asynchronously; and
- startup with no resumable indexed version does not spawn a worker.

```ts
expect(recordingEmbeddings.texts).toEqual(["Title\nCanonical body."]);
expect((await index.search(vector, 1))[0]?.text).toBe("Canonical body.");
```

- [ ] **Step 2: Run service tests to verify they fail**

Run:

```bash
npx vitest --run test/documents/import-service.test.ts test/documents/durable-import.test.ts test/documents/corpus-admin.test.ts test/documents/recovery.test.ts
```

Expected: FAIL because services still call `chunkMarkdownAtomicV2` synchronously and embed `chunk.text`.

- [ ] **Step 3: Integrate import**

Open a lazy session around the selected-file loop and pass it to `importFile`. Replace the direct chunk call with:

```ts
const chunks = await session.chunk({
  text: normalized,
  mediaType: file.mediaType,
  versionId: created.versionId,
  maxTokens: 1024,
});
```

In `embedChunks`, call the provider with `batch.map(chunk => chunk.embeddingText)`, but continue building `IndexedChunk.text` from `chunk.text`. Keep existing batch size, payload digest, verification, activation, and cleanup behavior unchanged.

- [ ] **Step 4: Integrate rebuild and recovery**

Replace the injectable synchronous rebuild function with `DocumentChunker`. Pass each stored version's media type. Make `expectedFromSource` async and derive expected payloads from the session result. Open and close exactly one lazy session around each confirmed rebuild or recovery run.

Do not invoke embeddings during recovery. Do not resume versions from another fingerprint. Preserve all current hash, mnemonic, expected-payload, index-verification, and managed-source checks.

- [ ] **Step 5: Wire production and offline tests**

Construct `options.documentChunker ?? new DoclingWorkerChunker()` once in `createArchivistContainer` and pass it to all three services. Update `makeOfflineImportService` and other test constructors to inject the deterministic fake so the normal Vitest suite never needs Python.

- [ ] **Step 6: Run service tests and diagnostics**

Run:

```bash
npx vitest --run test/documents test/app test/e2e/secure-vertical-slice.test.ts
npm run typecheck
```

Expected: all selected tests PASS and typecheck reports no errors.

- [ ] **Step 7: Commit**

```bash
git add src/app/container.ts src/documents/import-service.ts src/documents/corpus-admin-service.ts src/documents/recovery-service.ts test/helpers.ts test/documents test/app test/e2e
git commit -m "feat(ingest): use Docling chunks across document lifecycle"
```

---

### Task 7: Remove legacy code and document setup

**Files:**

- Delete: `src/documents/chunker.ts`
- Delete: `test/documents/chunker-atomic.test.ts`
- Delete: `test/documents/chunker.test.ts`
- Modify: `README.md`
- Modify: `docs/layer-2.md`

**Interfaces:**

- No exported `chunkMarkdown` or `chunkMarkdownAtomicV2` remains.
- No production or test literal `markdown-atomic-v2` remains.
- Setup is explicit: `npm run docling:sync`; runtime launch is offline.

- [ ] **Step 1: Remove legacy tests and references**

Run first:

```bash
rg -n "chunkMarkdown|markdown-atomic-v2" src test README.md docs/layer-2.md
rg -n "targetChunkCharacters|overlapCharacters" src test
```

Delete `src/documents/chunker.ts` and its two old tests after every service imports `DoclingChunkDraft` from `docling-chunks.ts`. Repeat the first search; expected result is no match. Repeat the second search; any remaining match must belong only to the intentionally retained Layer 1 fingerprint and its tests. Historical design and plan documents may retain historical names.

- [ ] **Step 2: Document the operational contract**

In `README.md` and `docs/layer-2.md`, state:

```text
Run `npm run docling:sync` once before importing Markdown or text. Archivist runs the pinned worker offline. Stored evidence quotes Docling's canonical chunk text, which may normalize Markdown whitespace, links, and tables. The original managed file is retained for inspection. Existing corpora must be removed and re-imported from source; Archivist does not convert them automatically.
```

Do not claim raw Markdown offsets or lossless Markdown round trips.

- [ ] **Step 3: Run proactive diagnostics**

Run `lsp_diagnostics` on `src`, `test`, and `scripts`, followed by:

```bash
npm run typecheck
```

Expected: no TypeScript errors.

- [ ] **Step 4: Run all local verification**

Run:

```bash
npm run test:docling
npm test
npm run build
npm pack --dry-run
```

Expected: Python tests, all Vitest tests, and build PASS. The package listing contains `python/docling-worker/{pyproject.toml,uv.lock,worker.py}` and does not contain `.venv`, credentials, SciFact data, or model artifacts.

- [ ] **Step 5: Verify repository cleanliness and diagnostics**

Run:

```bash
git status --short
rg -n "chunkMarkdown|markdown-atomic-v2" src test
```

Then run `lens_diagnostics` with `mode=all`.

Expected: only intended files are modified; the legacy search returns no matches; no blocking diagnostics remain.

- [ ] **Step 6: Commit**

```bash
git add README.md docs/layer-2.md package.json src test scripts python .gitignore
git commit -m "docs(ingest): finalize Docling ingestion rollout"
```

Do not import the corpus. Retrieval evaluation remains a separate follow-up.

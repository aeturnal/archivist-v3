# Secure Vertical Slice Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build an installable, isolated `archivist` application that imports Markdown/text documents and publishes only citation-validated corpus answers through a dedicated Pi SDK terminal session.

**Architecture:** Keep product policy in strict TypeScript modules and keep SQLite, LanceDB, OpenAI, and Pi behind narrow adapters. An import creates an opaque managed copy, a SQLite-backed ready document version, and a fingerprinted LanceDB chunk index. A query creates process-local, run-scoped evidence; the only publication path is a validated `submit_grounded_answer` tool that renders application-derived line citations.

**Tech Stack:** Node.js 22.19.0+, TypeScript 5.9.3 (strict ESM), Vitest 4.1.10, TypeBox 1.3.10, Node `node:sqlite`, LanceDB 0.33.0, OpenAI SDK 7.3.0, Pi SDK 0.83.0, `@iarna/toml` 2.2.5.

## Global Constraints

- Require Node.js `>=22.19.0`; reject startup before any storage or Pi runtime work on an older version.
- Use strict TypeScript ESM: `module` and `moduleResolution` are `NodeNext`, `strict` is `true`, `noUncheckedIndexedAccess` is `true`, and emitted JavaScript is ESM.
- Use `vitest --run` for ordinary tests; ordinary tests never contact OpenAI, Pi providers, or another network service.
- Make TypeBox canonical for tool parameters, persisted records, trace events, and structured final-answer JSON; validate external input before it crosses a module boundary.
- Resolve every application path from `ARCHIVIST_HOME`, defaulting only to `~/.archivist`; do not read `~/.pi/agent`, project `.pi`, ambient `AGENTS.md`, normal Pi extensions, skills, prompts, or themes.
- Use only `<ARCHIVIST_HOME>/pi/auth.json` and `<ARCHIVIST_HOME>/pi/models.json` for Pi credentials and models; environment credentials and normal Pi credentials are never a fallback.
- Create sensitive directories with mode `0o700` and sensitive files with mode `0o600` when the platform supports modes.
- Support only UTF-8 Markdown (`text/markdown`) and text (`text/plain`) managed imports in Layer 1; replace invalid UTF-8 bytes with U+FFFD deterministically and normalize all newlines to `\n`.
- Use opaque document, version, chunk, evidence, and query-run IDs; normal output and traces never expose original source paths, credential values, raw content hashes, or managed internal paths.
- Store SQLite as the authoritative document registry and use embedded LanceDB only through the vector-index adapter; only active `ready` versions are searchable.
- Embed with OpenAI `text-embedding-3-small`, exactly `1536` float dimensions, explicit L2 normalization, and cosine distance; a fingerprint mismatch blocks both indexing and search without rebuilding or fallback.
- Apply Layer 1 budgets exactly: one search per run, at most 12 vector candidates, at most 8 complete exact search evidence chunks, at most 8 explicit `read_evidence` re-reads, 24 total claims across the whole answer, 4 citations per claim, one correction, and a 120-second query deadline excluding explicit user interaction. There is no aggregate evidence-character limit; approximately 1,800-character chunks cap automatic search exposure at roughly 14,400 characters.
- Give Pi exactly these seven Archivist tools and no built-in/general tools: `ingest_documents`, `list_documents`, `inspect_document`, `search_corpus`, `read_evidence`, `corpus_status`, and `submit_grounded_answer`.
- Require `submit_grounded_answer` for final corpus publication. A free-form assistant response cannot become a final answer; invalid submission gets one correction request, then an abstaining stable error.
- Validate every factual claim against issued evidence from its own query run. Quotes are non-empty exact substrings; omitted `occurrence` means exactly one match; supplied `occurrence` is one-based. Only the application computes offsets and source line ranges.
- Keep Layer 1 traces process-local. They record query run, question, searches, budgets, retrieval/evidence outcomes, submissions, validation/correction, stable errors, final status, and timings without printing full evidence text.
- Keep general-knowledge answers disabled. Retrieval failures are `retrieval_error`; a completed empty search is `no_evidence`.
- Document these Layer 1 omissions exactly: replacement/activation recovery, fenced-code/table atomicity, query expansion, reranking, specialist synthesis, grounding review, document cards, durable history, corpus administration, and real-provider evaluations.

## Layer 1 Acceptance Criteria

1. A development checkout installs an `archivist` command and opens Pi's interactive terminal interface.
2. The runtime reads and writes state only under `ARCHIVIST_HOME` and loads only bundled Archivist policy.
3. The agent has no general coding or arbitrary filesystem tools.
4. A user can import one Markdown or text file and Archivist retains a managed copy.
5. Only active ready documents are searchable.
6. OpenAI creates embeddings and LanceDB stores and searches them locally.
7. Search results use evidence IDs scoped to one query run.
8. A final corpus answer must use `submit_grounded_answer`.
9. Every factual claim cites issued evidence with an exact validated quote.
10. Archivist computes and renders friendly source line references.
11. A successful empty search is distinct from an embedding, registry, or LanceDB failure.
12. Missing credentials and fingerprint mismatches fail clearly without fallback.
13. The process-local trace explains the completed query stages.
14. Offline tests cover success, failure, bypass, isolation, and abstention paths.
15. Documentation clearly states which later capabilities are not yet implemented.

---

## File Map

| Path | Responsibility |
| --- | --- |
| `package.json` | Exact package versions, Node engine, ESM entry points, build/test/typecheck/lint/e2e scripts, and the `archivist` bin mapping. |
| `tsconfig.json`, `vitest.config.ts` | Strict compiler and deterministic Vitest configuration. |
| `scripts/copy-resources.mjs` | Copies the bundled policy into `dist/resources` during a build without a shell-specific copy command. |
| `resources/main-agent/AGENTS.md` | Versioned, Archivist-only agent policy that mandates tools and grounded submission. |
| `src/domain/contracts.ts` | TypeBox contracts, stable identifiers, errors, answer/evidence records, and forward-compatible interfaces for Layers 2–8. |
| `src/config/layout.ts`, `src/config/config.ts`, `src/config/fingerprint.ts` | Home containment, private layout creation, validated TOML configuration, and index-fingerprint creation/comparison. |
| `src/storage/registry.ts` | `node:sqlite` implementation of the authoritative document registry. |
| `src/documents/text.ts`, `src/documents/chunker.ts`, `src/documents/managed-source.ts` | UTF-8 normalization, heading-aware chunks with coordinates, and opaque managed source copies. |
| `src/embeddings/provider.ts`, `src/embeddings/openai.ts`, `src/embeddings/fake.ts` | Provider contract, isolated-auth OpenAI adapter, and deterministic offline 1536-D fake. |
| `src/storage/lance-index.ts` | LanceDB chunk table creation, fingerprint checking, write/delete/search, and active-version post-validation. |
| `src/documents/import-request.ts`, `src/documents/import-service.ts` | Bounded input selection/replacement decisions and import lifecycle orchestration. |
| `src/retrieval/search-service.ts` | One-search query creation and Lance candidate-to-run-evidence conversion. |
| `src/evidence/run-store.ts`, `src/evidence/citations.ts`, `src/evidence/publication.ts`, `src/evidence/render.ts` | In-memory run authorization/budgets, quote semantics, final-answer publication, and friendly generated citation lines. |
| `src/trace/trace.ts` | Privacy-safe process-local trace creation, append, and rendering. |
| `src/pi/resources.ts`, `src/pi/tools.ts`, `src/pi/runtime.ts` | No-discovery resource loader, the seven custom tools, isolated Pi runtime, correction handling, and stock interactive mode launch. |
| `src/app/container.ts`, `src/bin/archivist.ts` | Dependency composition, startup health checks, CLI `--check`, and interactive command entry point. |
| `test/helpers.ts` | Temporary home, fixture writer, deterministic dependencies, and cleanup helpers. |
| `test/**/*.test.ts` | Unit, adapter, isolation, tool, offline end-to-end, and explicitly opt-in real-provider tests named in the tasks below. |
| `README.md`, `docs/layer-1.md` | Installation/use instructions, privacy boundaries, setup errors, Layer 1 limits, and opt-in real-provider test instructions. |

## Stable Interfaces Established in Layer 1

All future work imports these contracts instead of Pi, OpenAI, LanceDB, or SQLite implementation details. Layer 1 instantiates `CorpusRegistry`, `VectorIndex`, `EmbeddingProvider`, and the deterministic `QueryQualityPolicy`; `RoleRunner` and `TraceHistory` are contracts only and are not constructed. Grounding-review and document-card contracts are introduced by Layers 6 and 7 rather than guessed in Layer 1. `QueryQualityPolicy` returns the Layer 1 deterministic policy: one base search, no expansion, raw vector order, at most 12 candidates, and no reranking.

```ts
export type Brand<T, Name extends string> = T & { readonly __brand?: Name };
export type DocumentId = Brand<string, "DocumentId">;
export type VersionId = Brand<string, "VersionId">;
export type ChunkId = Brand<string, "ChunkId">;
export type EvidenceId = Brand<string, "EvidenceId">;
export type QueryRunId = Brand<string, "QueryRunId">;
export type ClaimId = Brand<string, "ClaimId">;

export const QUERY_LIMITS = {
  searchCount: 1, candidates: 12, evidenceReads: 8,
  claims: 24, citationsPerClaim: 4, corrections: 1, deadlineMs: 120_000,
} as const;
export type AnswerStatus =
  | "grounded" | "partial" | "weak_evidence" | "no_evidence" | "retrieval_error";
export type EvidenceStrength = "strong" | "partial" | "weak" | "absent";
export interface Citation { evidenceId: EvidenceId; quote: string; occurrence?: number; }
export interface AnswerClaim { text: string; citations: readonly Citation[]; }
export interface AnswerSection { heading: string; claims: readonly AnswerClaim[]; }
export interface GroundedAnswer { status: AnswerStatus; sections: readonly AnswerSection[]; limitations: readonly string[]; }
export type RoleName =
  | "query_distillation" | "query_expansion" | "answer_synthesis"
  | "citation_repair" | "weak_evidence_synthesis" | "claim_extraction"
  | "grounding_judge" | "answer_regeneration"
  | "document_card_generation" | "document_card_repair"
  | "suggested_prompts" | "trace_explanation";
export type DocumentVersionState =
  | "pending" | "copied" | "chunking" | "embedding" | "indexed" | "ready" | "failed";
export interface StableError { code: string; message: string; }
export interface IndexFingerprint {
  value: string; provider: "openai"; model: "text-embedding-3-small";
  dimensions: 1536; normalization: "l2-v1"; metric: "cosine";
  embeddingImplementation: "openai-v1"; chunkingVersion: "heading-v1";
  targetChunkCharacters: 1800; overlapCharacters: 0; schemaVersion: 1;
}
export interface NewDocumentVersion {
  documentId: DocumentId; versionId: VersionId; normalizedName: string; displayName: string;
  contentHash: string; mediaType: "text/markdown" | "text/plain";
  expectedChunkCount: number; indexFingerprint: string;
}
export interface VersionPatch { actualChunkCount?: number; stableErrorCode?: string; }
export interface PendingDocumentVersion extends NewDocumentVersion { state: DocumentVersionState; }
export interface ReadyDocumentVersion extends PendingDocumentVersion { state: "ready"; actualChunkCount: number; }
export interface DocumentSummary {
  documentId: DocumentId; displayName: string; normalizedName: string;
  activeVersionId: VersionId; mediaType: "text/markdown" | "text/plain"; chunkCount: number;
}
export interface DocumentInspection extends DocumentSummary { state: DocumentVersionState; }
export interface RecoveryReport { resumed: readonly VersionId[]; failed: readonly VersionId[]; cleanupRequired: readonly VersionId[]; }
export interface IndexedChunk {
  rowId: string; documentId: DocumentId; versionId: VersionId; chunkId: ChunkId; text: string;
  vector: Float32Array; headingPath: readonly string[]; characterStart: number; characterEnd: number;
  lineStart: number; lineEnd: number; contentHash: string; chunkingVersion: "heading-v1";
  indexFingerprint: string;
}
export interface VectorHit extends Omit<IndexedChunk, "vector"> { score: number; }
export interface RetrievalCandidate { hit: VectorHit; attributableScore: number; }
export interface QueryRunBudget {
  searchCount: number; evidenceReadCount: number; exposedCharacters: number; deadlineMs: number;
}
export interface RoleRunOptions { timeoutMs?: number; maxRetries?: number; }
export interface RoleResult<Output> { ok: boolean; output?: Output; error?: StableError; }
export interface TraceEvent { type: string; elapsedMs: number; code?: string; details: Record<string, number | string | boolean>; }
export interface CompletedTrace { queryRunId: QueryRunId; status: AnswerStatus; events: readonly TraceEvent[]; }
export interface TraceSummary { queryRunId: QueryRunId; status: AnswerStatus; eventCount: number; }

export interface EmbeddingProvider {
  readonly provider: "openai" | "fake";
  readonly model: string;
  readonly dimensions: 1536;
  embed(texts: readonly string[]): Promise<Float32Array[]>;
}
export interface CorpusRegistry {
  createPending(input: NewDocumentVersion): Promise<PendingDocumentVersion>;
  setExpectedChunkCount(versionId: VersionId, count: number): Promise<void>;
  markState(versionId: VersionId, state: DocumentVersionState, patch?: VersionPatch): Promise<void>;
  activateReady(versionId: VersionId): Promise<ReadyDocumentVersion>;
  getActive(documentId: DocumentId): Promise<ReadyDocumentVersion | undefined>;
  listActive(): Promise<readonly DocumentSummary[]>;
  listActiveVersionIds(): Promise<readonly VersionId[]>;
  findByNormalizedName(normalizedName: string): Promise<DocumentSummary | undefined>;
  inspect(documentId: DocumentId): Promise<DocumentInspection | undefined>;
  recover(): Promise<RecoveryReport>;
}
export interface VectorIndex {
  assertFingerprint(fingerprint: IndexFingerprint): Promise<void>;
  index(chunks: readonly IndexedChunk[]): Promise<void>;
  verify(versionId: VersionId, expectedChunkIds: readonly ChunkId[], fingerprint: IndexFingerprint): Promise<void>;
  search(vector: Float32Array, limit: number): Promise<readonly VectorHit[]>;
  deleteVersion(versionId: VersionId): Promise<void>;
}
export interface QueryQualityPolicy {
  begin(question: string, nowMs: number): QueryRunBudget;
  permitSearch(budget: QueryRunBudget, nowMs: number): QueryRunBudget;
  permitEvidenceRead(budget: QueryRunBudget, characterCount: number, nowMs: number): QueryRunBudget;
  classify(hits: readonly VectorHit[]): EvidenceStrength;
  mergeCandidates(candidates: readonly RetrievalCandidate[]): readonly RetrievalCandidate[];
  selectEvidence(candidates: readonly RetrievalCandidate[]): readonly RetrievalCandidate[];
}
export interface RoleRunner {
  run<Input, Output>(role: RoleName, input: Input, options?: RoleRunOptions): Promise<RoleResult<Output>>;
}
export interface TraceHistory {
  append(trace: CompletedTrace): Promise<void>;
  get(queryRunId: QueryRunId): Promise<CompletedTrace | undefined>;
  list(limit: number): Promise<readonly TraceSummary[]>;
}
```

### Task 1: Create the strict package and build scaffold

**Files:**

- Create: `package.json`, `tsconfig.json`, `vitest.config.ts`, `scripts/copy-resources.mjs`
- Create: `src/bin/archivist.ts`, `test/tooling.test.ts`

**Interfaces:**

- Consumes: Node `>=22.19.0` and npm.
- Produces: `npm run build`, `npm run typecheck`, `npm test`, `npm run e2e`, and executable `dist/bin/archivist.js`; `main(): Promise<void>` is a temporary bootstrap replaced by Task 21.

- [ ] **Step 1: Write the failing tooling test**

```ts
import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";

it("declares the strict ESM package contract", async () => {
  const pkg = JSON.parse(await readFile("package.json", "utf8")) as {
    type: string; engines: { node: string }; bin: { archivist: string };
  };
  expect(pkg).toMatchObject({ type: "module", engines: { node: ">=22.19.0" }, bin: { archivist: "dist/bin/archivist.js" } });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test -- test/tooling.test.ts`

Expected: FAIL because this checkout has no `package.json` test script.

- [ ] **Step 3: Add the exact package and compiler scaffold**

```json
{
  "name": "archivist", "version": "0.1.0", "private": true, "type": "module",
  "engines": { "node": ">=22.19.0" }, "bin": { "archivist": "dist/bin/archivist.js" },
  "files": ["dist", "resources", "README.md", "docs/layer-1.md"],
  "scripts": {
    "build": "tsc -p tsconfig.json && node scripts/copy-resources.mjs",
    "typecheck": "tsc -p tsconfig.json --noEmit", "test": "vitest --run",
    "e2e": "vitest --run test/e2e/secure-vertical-slice.test.ts",
    "check": "npm run typecheck && npm test && npm run build"
  },
  "dependencies": {
    "@earendil-works/pi-coding-agent": "0.83.0", "@iarna/toml": "2.2.5",
    "@lancedb/lancedb": "0.33.0", "openai": "7.3.0", "typebox": "1.3.10"
  },
  "devDependencies": { "@types/node": "24.12.4", "tsx": "4.23.5", "typescript": "5.9.3", "vitest": "4.1.10" }
}
```

Use `target: "ES2024"`, `module`/`moduleResolution: "NodeNext"`, `rootDir: "src"`, `outDir: "dist"`, `strict: true`, `noUncheckedIndexedAccess: true`, `exactOptionalPropertyTypes: true`, `verbatimModuleSyntax: true`, `skipLibCheck: true`, and `types: ["node", "vitest/globals"]`. Configure Vitest with `include: ["test/**/*.test.ts"]` and `testTimeout: 10_000`. `copy-resources.mjs` must create `dist/resources` and copy `resources` only when it exists. Create a shebanged bootstrap `src/bin/archivist.ts` that exports `main(): Promise<void>`, writes `archivist: application wiring is unavailable`, and sets `process.exitCode = 1`.

- [ ] **Step 4: Install and verify the scaffold**

Run: `npm install && npm run typecheck && npm test -- test/tooling.test.ts && npm run build`

Expected: `package-lock.json` exists, typecheck and the tooling test pass, and `dist/bin/archivist.js` exists.

- [ ] **Step 5: Commit the independently buildable scaffold**

```bash
git add package.json package-lock.json tsconfig.json vitest.config.ts scripts/copy-resources.mjs src/bin/archivist.ts test/tooling.test.ts
git commit -m "chore: scaffold strict archivist package"
```

### Task 2: Define branded IDs, errors, TypeBox contracts, and semantic shape validation

**Files:**

- Create: `src/domain/contracts.ts`
- Create: `test/domain/contracts.test.ts`

**Interfaces:**

- Consumes: TypeBox 1.3.10 from Task 1.
- Produces: all types and stable interfaces in **Stable Interfaces Established in Layer 1**; `AnswerSchema`, `ImportRequestSchema`, tool parameter schemas, `StableErrorSchema`, `TraceEventSchema`, and `validateGroundedAnswer(input): Result<GroundedAnswer, StableError>`.

- [ ] **Step 1: Write the failing contract and semantic-validation tests**

```ts
import { Value } from "typebox/value";
import { expect, it } from "vitest";
import { AnswerSchema, validateGroundedAnswer } from "../../src/domain/contracts.js";

const uncited = { status: "grounded", limitations: [], sections: [{ heading: "Result", claims: [{ text: "Fact", citations: [] }] }] };
it("keeps JSON shape separate from factual-claim semantics", () => {
  expect(Value.Check(AnswerSchema, uncited)).toBe(true);
  expect(validateGroundedAnswer(uncited).ok).toBe(false);
  expect(validateGroundedAnswer({ ...uncited, status: "retrieval_error" }).ok).toBe(false);
});
```

Also add a semantic test that rejects 25 cited claims split across multiple sections and a boundary test that accepts exactly 24 cited claims split across multiple sections. The limit is answer-wide, not per section.

- [ ] **Step 2: Run the focused test to verify it fails**

Run: `npm test -- test/domain/contracts.test.ts`

Expected: FAIL with module-not-found for `src/domain/contracts.ts`.

- [ ] **Step 3: Implement canonical contracts and semantic shape rules**

```ts
export const AnswerSchema = Type.Object({
  status: Type.Union([Type.Literal("grounded"), Type.Literal("partial"), Type.Literal("weak_evidence"), Type.Literal("no_evidence"), Type.Literal("retrieval_error")]),
  sections: Type.Array(Type.Object({ heading: Type.String({ minLength: 1 }), claims: Type.Array(Type.Object({ text: Type.String({ minLength: 1 }), citations: Type.Array(CitationSchema, { maxItems: QUERY_LIMITS.citationsPerClaim }) }), { maxItems: QUERY_LIMITS.claims }) })),
  limitations: Type.Array(Type.String({ minLength: 1 })),
});
```

Export the brands, records, contracts, and interfaces shown above verbatim. Define TypeBox schemas for `Citation`, `AnswerClaim`, `AnswerSection`, `GroundedAnswer`, `SearchRequest`, `EvidenceReadRequest`, `ImportRequest`, `DocumentSummary`, `TraceEvent`, `IndexFingerprint`, and `StableError`; derive public JSON types with `Static`. `ImportRequestSchema` is `{ paths: string[1..50], confirmReplacement: boolean, confirmBatch?: boolean }`. `validateGroundedAnswer` uses `Value.Check`, flattens claims from every section, rejects more than `QUERY_LIMITS.claims` total claims across the whole answer, rejects a claim without citations, rejects claims for `no_evidence` and `retrieval_error`, and returns `Result<GroundedAnswer, StableError>` with stable codes. It deliberately does not decide evidence ownership or quote occurrence; Tasks 13–15 do that.

- [ ] **Step 4: Run contract tests and strict compilation**

Run: `npm test -- test/domain/contracts.test.ts && npm run typecheck`

Expected: the uncited semantic case and invalid `retrieval_error` case are rejected; TypeScript reports no errors.

- [ ] **Step 5: Commit the canonical domain boundary**

```bash
git add src/domain/contracts.ts test/domain/contracts.test.ts
git commit -m "feat: define archivist domain contracts"
```

### Task 3: Create isolated home layout, permissions, and validated TOML configuration

**Files:**

- Create: `src/config/layout.ts`, `src/config/config.ts`
- Create: `test/config/layout.test.ts`, `test/config/config.test.ts`, `test/helpers.ts`

**Interfaces:**

- Consumes: `QUERY_LIMITS` and `StableError` from Task 2.
- Produces: `resolveHome(env)`, `createLayout(home)`, `assertContained(layout, candidate)`, and `loadArchivistConfig(layout): Promise<ArchivistConfig>`.

- [ ] **Step 1: Write the failing isolation and configuration tests**

```ts
import { expect, it } from "vitest";
import { createLayout, resolveHome } from "../../src/config/layout.js";

it("uses ARCHIVIST_HOME and creates only private Archivist paths", async () => {
  const layout = await createLayout(resolveHome({ ARCHIVIST_HOME: "/tmp/archivist-test" }));
  expect(layout.piAuth).toBe("/tmp/archivist-test/pi/auth.json");
  expect(Object.values(layout).join("\n")).not.toContain(".pi/agent");
});
```

```ts
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { loadArchivistConfig } from "../../src/config/config.js";
import { temporaryLayout } from "../helpers.js";

it("rejects a non-cosine embedding configuration", async () => {
  const layout = await temporaryLayout();
  await writeFile(join(layout.home, "config.toml"), "[embedding]\ndistanceMetric = 'dot'\n");
  await expect(loadArchivistConfig(layout)).rejects.toMatchObject({ code: "ARCHIVIST_CONFIG_INVALID" });
});
```

- [ ] **Step 2: Run the focused tests to verify they fail**

Run: `npm test -- test/config/layout.test.ts test/config/config.test.ts`

Expected: FAIL with module-not-found for the layout and config modules.

- [ ] **Step 3: Implement containment, private creation, and exact TOML validation**

```ts
export function resolveHome(env: NodeJS.ProcessEnv): string {
  return env.ARCHIVIST_HOME ? resolve(env.ARCHIVIST_HOME) : join(homedir(), ".archivist");
}
```

Reject a relative `ARCHIVIST_HOME`. Create `pi`, `pi/sessions`, `data/corpora/default/sources`, and `data/corpora/default/lancedb` with `0o700`; expose only contained `registryPath`, `profilePath`, `piAuth`, `piModels`, and `sessionsDir` values. `assertContained` rejects resolved paths outside `layout.home`. Read only `<home>/config.toml` with `@iarna/toml`; create its default valid embedding/budget TOML when absent. Require model `text-embedding-3-small`, dimensions `1536`, `distanceMetric = "cosine"`, and every `QUERY_LIMITS` value exactly. Reject unknown type/value changes with `ARCHIVIST_CONFIG_INVALID`; do not inspect ambient Pi or project configuration. Add `temporaryLayout()` to `test/helpers.ts`; it creates a fresh temporary home and returns this layout.

- [ ] **Step 4: Run layout/config tests and typecheck**

Run: `npm test -- test/config/layout.test.ts test/config/config.test.ts && npm run typecheck`

Expected: the isolated paths are used, invalid TOML is rejected with its stable code, and typecheck passes.

- [ ] **Step 5: Commit isolated configuration**

```bash
git add src/config/layout.ts src/config/config.ts test/config/layout.test.ts test/config/config.test.ts test/helpers.ts
git commit -m "feat: add isolated archivist configuration"
```

### Task 4: Add canonical fingerprint construction and comparison

**Files:**

- Create: `src/config/fingerprint.ts`
- Create: `test/config/fingerprint.test.ts`

**Interfaces:**

- Consumes: `IndexFingerprint` from Task 2 and validated embedding settings from Task 3.
- Produces: `createFingerprint(): IndexFingerprint` and `assertSameFingerprint(actual, expected): void`.

- [ ] **Step 1: Write the failing fingerprint test**

```ts
import { expect, it } from "vitest";
import { assertSameFingerprint, createFingerprint } from "../../src/config/fingerprint.js";

it("hashes canonical fields and blocks a changed chunker", () => {
  const current = createFingerprint();
  expect(current).toMatchObject({ provider: "openai", dimensions: 1536, normalization: "l2-v1", metric: "cosine" });
  expect(() => assertSameFingerprint({ ...current, value: "different" }, current))
    .toThrow(expect.objectContaining({ code: "ARCHIVIST_FINGERPRINT_MISMATCH" }));
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test -- test/config/fingerprint.test.ts`

Expected: FAIL with module-not-found for `src/config/fingerprint.ts`.

- [ ] **Step 3: Implement canonical fingerprint bytes and comparison**

```ts
const canonical = JSON.stringify({
  chunkingVersion: "heading-v1", dimensions: 1536, embeddingImplementation: "openai-v1",
  metric: "cosine", model: "text-embedding-3-small", normalization: "l2-v1",
  overlapCharacters: 0, provider: "openai", schemaVersion: 1, targetChunkCharacters: 1800,
});
const value = createHash("sha256").update(canonical, "utf8").digest("hex");
```

Return the complete `IndexFingerprint` with those exact fields and values. Extend Task 3's `temporaryLayout()` test helper to return `fingerprint: createFingerprint()` with its layout. `assertSameFingerprint` compares the canonical `value` and all structural fields, then throws the redacted stable `ARCHIVIST_FINGERPRINT_MISMATCH` error on any difference. Do not rebuild, change providers, or fall back when it differs.

- [ ] **Step 4: Run fingerprint tests and typecheck**

Run: `npm test -- test/config/fingerprint.test.ts && npm run typecheck`

Expected: the canonical fingerprint is complete and a changed value is blocked with `ARCHIVIST_FINGERPRINT_MISMATCH`.

- [ ] **Step 5: Commit fingerprint enforcement**

```bash
git add src/config/fingerprint.ts test/config/fingerprint.test.ts
git commit -m "feat: add index fingerprint contract"
```

### Task 5: Implement the SQLite registry schema, lifecycle, activation, active queries, and Layer-1 no-op recovery

**Files:**

- Create: `src/storage/registry.ts`
- Create: `test/storage/registry.test.ts`

**Interfaces:**

- Consumes: `CorpusRegistry` records from Task 2, `layout.registryPath` from Task 3, and `IndexFingerprint` from Task 4.
- Produces: `SqliteCorpusRegistry.open(path, fingerprint): Promise<SqliteCorpusRegistry>` implementing `CorpusRegistry` with migration version `1`.

- [ ] **Step 1: Write the failing lifecycle and recovery tests**

```ts
import { expect, it } from "vitest";
import { SqliteCorpusRegistry } from "../../src/storage/registry.js";
import { temporaryLayout } from "../helpers.js";

it("returns only an activated ready version and performs no Layer-1 recovery mutation", async () => {
  const layout = await temporaryLayout();
  const registry = await SqliteCorpusRegistry.open(layout.registryPath, layout.fingerprint);
  await registry.createPending({ documentId: "doc_a", versionId: "ver_a", normalizedName: "notes.md", displayName: "Notes.md", contentHash: "secret", mediaType: "text/markdown", expectedChunkCount: 1, indexFingerprint: layout.fingerprint.value });
  await registry.markState("ver_a", "copied"); await registry.markState("ver_a", "chunking");
  await registry.markState("ver_a", "embedding"); await registry.markState("ver_a", "indexed", { actualChunkCount: 1 });
  expect(await registry.listActive()).toEqual([]);
  await registry.activateReady("ver_a");
  expect((await registry.listActive())[0]?.activeVersionId).toBe("ver_a");
  expect(await registry.recover()).toEqual({ resumed: [], failed: [], cleanupRequired: [] });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test -- test/storage/registry.test.ts`

Expected: FAIL with module-not-found for `src/storage/registry.ts`.

- [ ] **Step 3: Implement authoritative state and active-version operations**

```ts
const TRANSITIONS: Record<DocumentVersionState, readonly DocumentVersionState[]> = {
  pending: ["copied", "failed"], copied: ["chunking", "failed"], chunking: ["embedding", "failed"],
  embedding: ["indexed", "failed"], indexed: ["ready", "failed"], ready: [], failed: [],
};
```

Create `schema_meta(version INTEGER NOT NULL)`, `profile_fingerprint(value TEXT NOT NULL)`, `documents(document_id, normalized_name, display_name, active_version_id, created_at, updated_at)`, and `document_versions` with every field in the approved schema. Enable foreign keys and WAL. `createPending` inserts document and pending version in one transaction. `setExpectedChunkCount` requires `chunking` state and a non-negative integer, updates only that pending version, and is used before entering `embedding`. `markState` permits only `TRANSITIONS` and throws `ARCHIVIST_INVALID_DOCUMENT_STATE` otherwise. `activateReady` requires `indexed`, a positive equal expected/actual chunk count, and matching fingerprint; it atomically marks ready and updates `documents.active_version_id`. Implement `getActive`, `listActive`, `listActiveVersionIds`, `findByNormalizedName`, and `inspect` with `state = 'ready'` active joins and without hashes in summaries/errors. `recover()` returns empty arrays without mutation in Layer 1; replacement/activation recovery remains omitted.

- [ ] **Step 4: Run registry tests and typecheck**

Run: `npm test -- test/storage/registry.test.ts && npm run typecheck`

Expected: no version is searchable before activation, exactly the ready active version is returned after activation, and recovery is a no-op.

- [ ] **Step 5: Commit the registry adapter**

```bash
git add src/storage/registry.ts test/storage/registry.test.ts test/helpers.ts
git commit -m "feat: add sqlite corpus registry"
```

### Task 6: Add UTF-8/newline normalization and heading-aware chunking with coordinates

**Files:**

- Create: `src/documents/text.ts`, `src/documents/chunker.ts`
- Create: `test/documents/chunker.test.ts`

**Interfaces:**

- Consumes: `ChunkId`, `VersionId`, and `IndexedChunk` coordinate fields from Task 2.
- Produces: `normalizeText(bytes): NormalizedText` and `chunkMarkdown(text, versionId): readonly ChunkDraft[]`.

- [ ] **Step 1: Write the failing normalization and coordinate test**

```ts
import { expect, it } from "vitest";
import { normalizeText } from "../../src/documents/text.js";
import { chunkMarkdown } from "../../src/documents/chunker.js";

it("replaces invalid UTF-8, normalizes newlines, and retains heading coordinates", () => {
  expect(normalizeText(new Uint8Array([0x61, 0x0d, 0x0a, 0xff])).text).toBe("a\n�");
  const chunks = chunkMarkdown("# Alpha\r\nOne\r\n## Beta\r\nTwo", "ver_1");
  expect(chunks[1]).toMatchObject({ headingPath: ["Alpha", "Beta"], lineStart: 3, lineEnd: 4, characterStart: 12, text: "## Beta\nTwo" });
});
```

- [ ] **Step 2: Run the focused test to verify it fails**

Run: `npm test -- test/documents/chunker.test.ts`

Expected: FAIL with module-not-found for the document text modules.

- [ ] **Step 3: Implement deterministic text and section chunk rules**

```ts
export function normalizeText(bytes: Uint8Array): NormalizedText {
  return { text: new TextDecoder("utf-8", { fatal: false }).decode(bytes).replace(/\r\n?|\n/g, "\n") };
}
```

Calculate normalized line starts. Treat `#{1,6}` lines as section starts, include the heading in each chunk, and retain its active heading path. Emit on a heading change; after at least 400 characters, split text exceeding 1,800 characters at the last whitespace at or before 1,800 when possible. Coordinates use half-open normalized character offsets and inclusive line starts/ends. Compute `chunkId` as `sha256(versionId + "\0" + characterStart + "\0" + characterEnd).slice(0, 32)`. `ChunkDraft` contains no original path. Layer 1 does not make fenced code or tables atomic.

- [ ] **Step 4: Run chunk tests and the existing suite**

Run: `npm test -- test/documents/chunker.test.ts && npm test`

Expected: replacement bytes, newline normalization, heading path, line positions, and character offset assertions pass without regressions.

- [ ] **Step 5: Commit normalized chunking**

```bash
git add src/documents/text.ts src/documents/chunker.ts test/documents/chunker.test.ts
git commit -m "feat: add normalized heading chunks"
```

### Task 7: Add secure opaque managed-source storage

**Files:**

- Create: `src/documents/managed-source.ts`
- Create: `test/documents/managed-source.test.ts`

**Interfaces:**

- Consumes: source layout from Task 3 and document/version brands from Task 2.
- Produces: `ManagedSourceStore.stageFromOriginal(input)`, `finalize(documentId, versionId)`, `discard(documentId, versionId)`, `read(documentId, versionId)`, and `exists(documentId, versionId)`.

- [ ] **Step 1: Write the failing managed-copy privacy test**

```ts
import { expect, it } from "vitest";
import { ManagedSourceStore } from "../../src/documents/managed-source.js";
import { temporaryLayout, writeFixture } from "../helpers.js";

it("stages an opaque copy without returning the original or managed path", async () => {
  const layout = await temporaryLayout();
  const original = await writeFixture(layout.home, "private/notes.md", "# Notes\ntext");
  const store = new ManagedSourceStore(layout.sourcesDir);
  const copy = await store.stageFromOriginal({ originalPath: original, documentId: "doc_a", versionId: "ver_a", mediaType: "text/markdown" });
  expect(JSON.stringify(copy)).not.toContain(original);
  await store.finalize("doc_a", "ver_a");
  expect(await store.exists("doc_a", "ver_a")).toBe(true);
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test -- test/documents/managed-source.test.ts`

Expected: FAIL with module-not-found for `src/documents/managed-source.ts`.

- [ ] **Step 3: Implement safe staging, finalization, and removal**

```ts
export interface ManagedCopy {
  documentId: DocumentId; versionId: VersionId;
  mediaType: "text/markdown" | "text/plain"; byteLength: number; contentHash: string;
}
```

Accept only regular `.md`, `.markdown`, or `.txt` files; reject symlinks, directories, and unsupported extensions with stable errors. Copy to a same-filesystem temporary file below `<sourcesDir>/<documentId>`, SHA-256 its bytes, and expose only `ManagedCopy`. Treat Task 3's physically contained `0o700` private parent as the managed source-root trust boundary, while retaining no-follow checks for original and managed entries rather than adding platform-specific same-UID `openat` emulation. Finalize by atomic same-filesystem no-clobber hard-link publication to `<sourcesDir>/<documentId>/<versionId><extension>`, then remove the staged file; fail without changing existing content if any final for the document/version exists across `.md`, `.markdown`, or `.txt`. Keep directories `0o700` and files `0o600`; the managed path remains internal. `read`, `exists`, and `discard` accept opaque IDs only. `discard` removes only the staged/final managed file for that ID and never follows links or exposes a path.

- [ ] **Step 4: Run managed-source tests and the full suite**

Run: `npm test -- test/documents/managed-source.test.ts && npm test`

Expected: the returned copy metadata is path-free, finalized opaque storage exists, and all ordinary tests remain offline.

- [ ] **Step 5: Commit managed-source storage**

```bash
git add src/documents/managed-source.ts test/documents/managed-source.test.ts test/helpers.ts
git commit -m "feat: add opaque managed sources"
```

### Task 8: Define the EmbeddingProvider boundary, L2 normalization, and deterministic fake

**Files:**

- Create: `src/embeddings/provider.ts`, `src/embeddings/fake.ts`
- Create: `test/embeddings/fake.test.ts`

**Interfaces:**

- Consumes: `EmbeddingProvider` from Task 2.
- Produces: `normalizeVector(values): Float32Array` and `DeterministicFakeEmbeddingProvider implements EmbeddingProvider`.

- [ ] **Step 1: Write the failing fake-provider test**

```ts
import { expect, it } from "vitest";
import { DeterministicFakeEmbeddingProvider } from "../../src/embeddings/fake.js";

it("returns repeatable normalized 1536-dimensional vectors", async () => {
  const provider = new DeterministicFakeEmbeddingProvider();
  const [first] = await provider.embed(["same text"]); const [second] = await provider.embed(["same text"]);
  expect(first).toHaveLength(1536); expect([...first!]).toEqual([...second!]);
  expect(Math.hypot(...first!)).toBeCloseTo(1, 8);
});
```

- [ ] **Step 2: Run the focused test to verify it fails**

Run: `npm test -- test/embeddings/fake.test.ts`

Expected: FAIL with module-not-found for the fake embedding provider.

- [ ] **Step 3: Implement shared normalization and the offline fake**

```ts
export function normalizeVector(values: readonly number[]): Float32Array {
  if (values.length !== 1536 || values.some((value) => !Number.isFinite(value))) throw stableError("ARCHIVIST_EMBEDDING_INVALID");
  const norm = Math.hypot(...values); if (norm === 0) throw stableError("ARCHIVIST_EMBEDDING_INVALID");
  return Float32Array.from(values, (value) => value / norm);
}
```

Set fake `provider` to `"fake"`, `model` to `"archivist-fake-v1"`, and `dimensions` to `1536`. Derive enough SHA-256 blocks from `"archivist-fake-v1\0" + text`, map bytes to `[-1, 1]`, then call `normalizeVector`. Preserve input order, return no network-backed result, and reject an empty input with a stable error.

- [ ] **Step 4: Run fake-provider tests and typecheck**

Run: `npm test -- test/embeddings/fake.test.ts && npm run typecheck`

Expected: identical input yields byte-for-byte equal normalized 1536-D vectors; compilation passes.

- [ ] **Step 5: Commit deterministic embeddings**

```bash
git add src/embeddings/provider.ts src/embeddings/fake.ts test/embeddings/fake.test.ts
git commit -m "feat: add deterministic embedding provider"
```

### Task 9: Add the isolated OpenAI API-key embedding adapter

**Files:**

- Create: `src/embeddings/openai.ts`
- Create: `test/embeddings/openai.test.ts`

**Interfaces:**

- Consumes: `EmbeddingProvider`/`normalizeVector` from Task 8 and `layout.piAuth` from Task 3.
- Produces: `OpenAiEmbeddingProvider.fromIsolatedAuth(authPath): Promise<OpenAiEmbeddingProvider>` and `DeferredOpenAiEmbeddingProvider(authPath)`, whose constructor performs no credential or network work.

- [ ] **Step 1: Write the failing isolated-auth test**

```ts
import { expect, it, vi } from "vitest";
import { OpenAiEmbeddingProvider } from "../../src/embeddings/openai.js";

it("rejects missing isolated API-key auth without reading environment auth", async () => {
  vi.stubEnv("OPENAI_API_KEY", "ambient-secret");
  await expect(OpenAiEmbeddingProvider.fromIsolatedAuth("/tmp/absent-auth.json"))
    .rejects.toMatchObject({ code: "ARCHIVIST_EMBEDDING_AUTH_REQUIRED" });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test -- test/embeddings/openai.test.ts`

Expected: FAIL with module-not-found for `src/embeddings/openai.ts`.

- [ ] **Step 3: Implement API-key-only OpenAI embedding authorization**

```ts
const credential = readStoredCredential("openai", authPath); // public export from @earendil-works/pi-coding-agent
if (credential?.type !== "api_key" || !credential.key) {
  throw { code: "ARCHIVIST_EMBEDDING_AUTH_REQUIRED", message: "Set an OpenAI API key in Archivist's isolated login before indexing or searching." };
}
```

Construct `new OpenAI({ apiKey: credential.key })`; never read `process.env.OPENAI_API_KEY`, call `ModelRuntime.getAuth`, accept OAuth, or use normal Pi credentials. `embed(texts)` calls `client.embeddings.create({ model: "text-embedding-3-small", input: texts, encoding_format: "float" })`, requires one finite 1536-value result per input, and returns `normalizeVector` results in input order. Set `provider: "openai"`, model `text-embedding-3-small`, and dimensions `1536`. `DeferredOpenAiEmbeddingProvider` stores only the isolated auth path and calls `fromIsolatedAuth` on its first `embed`; it caches that provider afterward. This allows `archivist --check` to inspect missing credential state without constructing a client or contacting OpenAI. Do not log the credential or response vectors.

- [ ] **Step 4: Run adapter tests and typecheck**

Run: `npm test -- test/embeddings/openai.test.ts && npm run typecheck`

Expected: ambient `OPENAI_API_KEY` cannot authorize the adapter, missing isolated auth returns `ARCHIVIST_EMBEDDING_AUTH_REQUIRED`, and compilation passes.

- [ ] **Step 5: Commit isolated OpenAI embeddings**

```bash
git add src/embeddings/openai.ts test/embeddings/openai.test.ts
git commit -m "feat: add isolated openai embeddings"
```

### Task 10: Add LanceDB chunk-index, fingerprint, write, verify, search, and delete adapter

**Files:**

- Create: `src/storage/lance-index.ts`
- Create: `test/storage/lance-index.test.ts`

**Interfaces:**

- Consumes: `VectorIndex`, `IndexedChunk`, and `VectorHit` from Task 2; fingerprint functions from Task 4; normalized vectors from Task 8.
- Produces: `LanceChunkIndex.open(uri, fingerprint): Promise<LanceChunkIndex>` implementing `VectorIndex`.

- [ ] **Step 1: Write the failing index mismatch and verification tests**

```ts
import { expect, it } from "vitest";
import { LanceChunkIndex } from "../../src/storage/lance-index.js";
import { temporaryLayout } from "../helpers.js";

it("blocks mismatched fingerprints before indexing or search", async () => {
  const layout = await temporaryLayout();
  const index = await LanceChunkIndex.open(layout.lanceDbDir, layout.fingerprint);
  await expect(index.assertFingerprint({ ...layout.fingerprint, value: "different" }))
    .rejects.toMatchObject({ code: "ARCHIVIST_FINGERPRINT_MISMATCH" });
});
```

- [ ] **Step 2: Run the focused test to verify it fails**

Run: `npm test -- test/storage/lance-index.test.ts`

Expected: FAIL with module-not-found for `src/storage/lance-index.ts`.

- [ ] **Step 3: Implement the narrow LanceDB adapter**

```ts
await index.assertFingerprint(fingerprint);
const result = await table.mergeInsert("version_id").whenNotMatchedInsertAll().execute(rows);
if (result.numInsertedRows === 0) throw versionExistsError();
if (result.numInsertedRows !== rows.length) throw indexError(); // atomic insert-only integrity check
const hits = await table.vectorSearch(vector).distanceType("cosine").limit(limit).toArray();
```

Create one `chunks` table with row ID, document/version/chunk IDs, text, vector, heading-path JSON, character/line coordinates, content hash, chunker version, and fingerprint value. Persist/check the profile fingerprint before each index/search. Reject empty writes, mixed fingerprints, wrong dimensions, missing expected chunk IDs, and mismatch with stable errors. `index` appends a new version only; `verify` checks exact expected IDs/count/fingerprint; `search` uses cosine and caller-supplied limit; `deleteVersion` removes only that version’s rows for future replacement cleanup but is not exposed through a Layer 1 tool. Active-ready filtering belongs solely to Task 14.

- [ ] **Step 4: Run index tests and typecheck**

Run: `npm test -- test/storage/lance-index.test.ts && npm run typecheck`

Expected: a fingerprint mismatch produces `ARCHIVIST_FINGERPRINT_MISMATCH` before either write or search; compilation passes.

- [ ] **Step 5: Commit LanceDB indexing**

```bash
git add src/storage/lance-index.ts test/storage/lance-index.test.ts test/helpers.ts
git commit -m "feat: add lancedb chunk index"
```

### Task 11: Validate import requests, select bounded paths, normalize replacement identities, and decide batch/replacement confirmation

**Files:**

- Create: `src/documents/import-request.ts`
- Create: `test/documents/import-request.test.ts`

**Interfaces:**

- Consumes: `ImportRequestSchema` from Task 2, `CorpusRegistry` from Task 5, and source media types from Task 7.
- Produces: `selectImportFiles(request): Promise<readonly SelectedImportFile[]>`, `normalizeReplacementName(path): string`, and `decideImport(active, candidate, confirmation): ImportDecision`.

- [ ] **Step 1: Write the failing selection and decision tests**

```ts
import { expect, it } from "vitest";
import { decideImport, normalizeReplacementName, selectImportFiles } from "../../src/documents/import-request.js";

it("case-folds NFC basenames and requires confirmation for changed replacements", async () => {
  expect(normalizeReplacementName("/a/RÉSUMÉ.MD")).toBe("résumé.md");
  expect(decideImport({ contentHash: "old" }, { contentHash: "new" }, false)).toEqual({ outcome: "replacement_confirmation_required" });
  await expect(selectImportFiles({ paths: Array.from({ length: 51 }, (_, i) => `/tmp/${i}.md`), confirmReplacement: false }))
    .rejects.toMatchObject({ code: "ARCHIVIST_IMPORT_PATH_LIMIT" });
});
```

- [ ] **Step 2: Run the focused test to verify it fails**

Run: `npm test -- test/documents/import-request.test.ts`

Expected: FAIL with module-not-found for `src/documents/import-request.ts`.

- [ ] **Step 3: Implement bounded selection and pure confirmation decisions**

```ts
export function decideImport(active: { contentHash: string } | undefined, candidate: { contentHash: string }, confirmed: boolean): ImportDecision {
  if (!active) return { outcome: "import" };
  if (active.contentHash === candidate.contentHash) return { outcome: "skip" };
  return confirmed ? { outcome: "replacement_not_available" } : { outcome: "replacement_confirmation_required" };
}
```

Validate the TypeBox request before filesystem access. Permit 1–50 supplied absolute paths. Expand supplied directories to supported regular files below that directory without following symlinks; reject a result above 50 files or 100 MiB with stable errors. Layer 1 keeps this lightweight portable trust boundary: reject explicitly supplied symlinks and nested symlink entries, use no-follow final-file opens, and compare device/inode identity before and after reading. Assume the user-selected source tree is not concurrently mutated during selection; concurrent malicious directory path swaps are explicitly unsupported. Do not add `/dev/fd`, `/proc/self/fd`, openat emulation, or platform-specific traversal. Sort by NFC-normalized, locale-independent case-folded basename, then absolute path. While enforcing the 100 MiB bound, SHA-256 each selected file and include its byte length and content hash in the internal `SelectedImportFile`; neither field is exposed in normal output or traces. Require `confirmBatch: true` for more than 10 selected files and otherwise return `ARCHIVIST_BATCH_CONFIRMATION_REQUIRED` before copying. `normalizeReplacementName` derives the logical key only from that basename. The pure decision returns `skip` for identical hashes, confirmation-required for changed unconfirmed content, and `replacement_not_available` for changed confirmed content; Layer 1 does not perform replacement/activation recovery. Original paths remain confined to the validated `ingest_documents` capability and Tasks 11–12; they never enter retrieval, evidence, answer, trace, or normal output records.

- [ ] **Step 4: Run import-request tests and typecheck**

Run: `npm test -- test/documents/import-request.test.ts && npm run typecheck`

Expected: 51 paths are rejected, NFC/case-fold identity is stable, and changed content requires explicit confirmation.

- [ ] **Step 5: Commit bounded import request handling**

```bash
git add src/documents/import-request.ts test/documents/import-request.test.ts
git commit -m "feat: validate bounded import requests"
```

### Task 12: Orchestrate single-document and batch import lifecycle, activation, skip, and compensation

**Files:**

- Create: `src/documents/import-service.ts`
- Create: `test/documents/import-service.test.ts`
- Modify: `src/documents/managed-source.ts`, `src/domain/contracts.ts`, `src/storage/registry.ts`
- Modify: `test/documents/managed-source.test.ts`
- Modify: `test/storage/registry.test.ts`, `test/helpers.ts`

**Interfaces:**

- Consumes: registry (Task 5), normalization/chunks (Task 6), managed-source store (Task 7), provider (Task 8/9), vector index (Task 10), and selection/decision functions (Task 11).
- Produces: `ImportService.import(request: ImportRequest): Promise<ImportReport>` with `imported | skipped | replacement_confirmation_required | failed` item outcomes and no private paths; extends `CorpusRegistry` here with the narrow `discardFailedNeverActiveVersion(versionId): Promise<void>` compensation method.

- [ ] **Step 1: Write the failing lifecycle tests**

```ts
import { expect, it } from "vitest";
import { makeOfflineImportService, writeFixture } from "../helpers.js";

it("imports a new version, skips identical content, and preserves changed active content", async () => {
  const app = await makeOfflineImportService();
  const first = await writeFixture(app.layout.home, "one/guide.md", "# Guide\nArchivist stores evidence.");
  const same = await writeFixture(app.layout.home, "two/guide.md", "# Guide\nArchivist stores evidence.");
  const changed = await writeFixture(app.layout.home, "three/guide.md", "# Guide\nChanged.");
  expect((await app.imports.import({ paths: [first], confirmReplacement: false })).items[0]?.outcome).toBe("imported");
  expect((await app.imports.import({ paths: [same], confirmReplacement: false })).items[0]?.outcome).toBe("skipped");
  expect((await app.imports.import({ paths: [changed], confirmReplacement: false })).items[0]?.outcome).toBe("replacement_confirmation_required");
});
```

Also add focused compensation tests: after a failed first import, retrying the same normalized name can succeed; compensation removes only that failed never-active version and its now-empty document row; an active document/version is never deleted.

- [ ] **Step 2: Run the focused test to verify it fails**

Run: `npm test -- test/documents/import-service.test.ts`

Expected: FAIL because `makeOfflineImportService` and `ImportService` do not exist yet.

- [ ] **Step 3: Implement ordered import and failure compensation**

```ts
const decision = decideImport(await findActive(file.normalizedName), file, request.confirmReplacement);
if (decision.outcome !== "import") return reportDecision(decision);
const identity = createOpaqueIdentity(file);
const staged = await sources.stageFromOriginal({ ...file, ...identity });
const pending = await registry.createPending({ ...identity, ...staged, expectedChunkCount: 0, indexFingerprint: fingerprint.value });
await registry.markState(pending.versionId, "copied");
const bytes = await sources.read(pending.documentId, pending.versionId);
await registry.markState(pending.versionId, "chunking");
const chunks = chunkMarkdown(normalizeText(bytes).text, pending.versionId);
await registry.setExpectedChunkCount(pending.versionId, chunks.length);
await registry.markState(pending.versionId, "embedding");
await index.index(await embedChunks(chunks, 32));
await registry.markState(pending.versionId, "indexed", { actualChunkCount: chunks.length });
await index.verify(pending.versionId, chunks.map((chunk) => chunk.chunkId), fingerprint);
await sources.finalize(pending.documentId, pending.versionId);
await registry.activateReady(pending.versionId);
```

Extend `test/helpers.ts` with `makeOfflineImportService()`, which composes only Tasks 3–11: temporary layout, registry, `ManagedSourceStore`, `DeterministicFakeEmbeddingProvider`, `LanceChunkIndex`, and `ImportService`; it does not use Task 17's container. For each selected file, resolve its replacement decision from the active registry document and Task 11's precomputed content hash before staging. Return `skipped` only after `VectorIndex.verify` confirms the active identical version. Return confirmation-required without creating a pending row or managed copy for changed unconfirmed content; return the stable Layer-1 replacement-not-available failure for changed confirmed content. For a new name, generate UUID opaque IDs, stage the managed copy, create pending with a temporary expected count of zero, mark `copied`, read the managed staging copy before finalization (that is, `ManagedSourceStore.read()` checks the staged managed entry first and otherwise the finalized entry, so import processing reads the private staged copy before finalization while existing finalized reads continue to work), mark `chunking`, create chunks, persist the final expected chunk count, reject zero chunks as `ARCHIVIST_ZERO_CHUNKS`, mark `embedding`, embed batches of 32, create and index `IndexedChunk` records, mark `indexed`, verify exact IDs/count/fingerprint, finalize the opaque source, then atomically `activateReady`. Add `CorpusRegistry.setExpectedChunkCount(versionId, count)` to Task 2's interface and implement it in Task 5; it is legal only in `chunking` state.

Introduce `CorpusRegistry.discardFailedNeverActiveVersion(versionId)` in Task 12, not Task 5. Its registry transaction deletes only the named version when it is `failed` and its document has no active version, then deletes that document row only when it is empty and still has no active version. It rejects every other state and must never delete an active version, an active document, or any other version. On any failure after pending creation, mark that new version failed, delete only its new Lance rows, discard only its staged/new managed copy, then call this narrow registry compensation method so a retry can reuse the normalized name. Return a short stable failure without source path or hash. Process a confirmed batch in sorted order; one failed item does not mutate or hide another active version.

- [ ] **Step 4: Run import tests and the full suite**

Run: `npm test -- test/documents/import-service.test.ts && npm test`

Expected: new content activates, identical content skips after verification, changed content remains active and asks confirmation, a compensated failed first import can retry the same normalized name, active data is never deleted, and all tests pass offline.

- [ ] **Step 5: Commit import orchestration**

```bash
git add src/domain/contracts.ts src/storage/registry.ts src/documents/managed-source.ts src/documents/import-service.ts test/storage/registry.test.ts test/documents/managed-source.test.ts test/documents/import-service.test.ts test/helpers.ts
git commit -m "feat: orchestrate corpus imports"
```

### Task 13: Add process-local trace storage plus query-run/evidence authorization state and finite budgets

**Files:**

- Create: `src/trace/trace.ts`, `src/evidence/run-store.ts`
- Create: `test/trace/trace.test.ts`, `test/evidence/run-store.test.ts`

**Interfaces:**

- Consumes: query limits, trace contracts, and evidence IDs from Task 2.
- Produces: `Layer1QueryQualityPolicy implements QueryQualityPolicy`, `ProcessTraceStore`, `RunEvidenceStore.begin(question, nowMs)`, `issue(runId, hit, displayName)`, `read(runId, evidenceId, nowMs)`, and `getIssued(runId, evidenceId)`.

- [ ] **Step 1: Write the failing budget, ownership, and privacy tests**

```ts
import { expect, it } from "vitest";
import { ProcessTraceStore } from "../../src/trace/trace.js";
import { Layer1QueryQualityPolicy, RunEvidenceStore } from "../../src/evidence/run-store.js";

it("rejects another run's evidence before exposing its text", async () => {
  const store = new RunEvidenceStore();
  const first = store.begin("one", 0); const second = store.begin("two", 0);
  const evidence = store.issue(first.queryRunId, { chunkId: "chunk_a", text: "private evidence", versionId: "ver_a", documentId: "doc_a", headingPath: [], characterStart: 0, characterEnd: 16, lineStart: 1, lineEnd: 1, rowId: "row", contentHash: "hash", chunkingVersion: "heading-v1", indexFingerprint: "fp", score: 1 }, "Guide");
  await expect(store.read(second.queryRunId, evidence.evidenceId, 1)).rejects.toMatchObject({ code: "ARCHIVIST_EVIDENCE_RUN_MISMATCH" });
  const traces = new ProcessTraceStore(); traces.append(first.queryRunId, { type: "evidence_issued", elapsedMs: 1, details: { evidenceCount: 1 } });
  expect(traces.render(first.queryRunId)).not.toContain("private evidence");
  const policy = new Layer1QueryQualityPolicy();
  expect(() => policy.permitSearch(policy.permitSearch(policy.begin("one", 0), 0), 0)).toThrowObject({ code: "ARCHIVIST_SEARCH_LIMIT" });
});
```

- [ ] **Step 2: Run the focused tests to verify they fail**

Run: `npm test -- test/trace/trace.test.ts test/evidence/run-store.test.ts`

Expected: FAIL with module-not-found for trace and run-store modules.

- [ ] **Step 3: Implement in-memory traces, evidence issuance, and exact budgets**

```ts
const budget = { searchCount: 0, evidenceReadCount: 0, exposedCharacters: 0, deadlineMs: nowMs + QUERY_LIMITS.deadlineMs };
if (nowMs > budget.deadlineMs) throw stableError("ARCHIVIST_QUERY_DEADLINE_EXCEEDED");
if (budget.evidenceReadCount >= QUERY_LIMITS.evidenceReads) throw stableError("ARCHIVIST_EVIDENCE_READ_LIMIT");
```

Implement `Layer1QueryQualityPolicy`: `begin` creates the shown zeroed budget; `permitSearch` permits one search before the deadline and otherwise throws `ARCHIVIST_SEARCH_LIMIT` or `ARCHIVIST_QUERY_DEADLINE_EXCEEDED`; `permitEvidenceRead` enforces only at most 8 reads and the deadline, while tracking exposed-character telemetry without rejecting on a character total; `classify`, `mergeCandidates`, and `selectEvidence` preserve raw vector order with at most 12 candidates and no reranking or expansion. Keep all runs and traces in process-local `Map<QueryRunId, ...>` only. `ProcessTraceStore` creates/appends ordered `TraceEvent`s and renders event names, counts, budgets, status, codes, and elapsed milliseconds, never full evidence text, paths, hashes, or credentials. `RunEvidenceStore.begin` creates an opaque UUID run and its exact deadline; `issue` creates an opaque evidence ID, stores full authorized chunk text privately, returns the complete exact text plus display/heading metadata, and records issuance. `read` enforces own-run ID, active issuance, at most 8 reads, and deadline before returning whole text; it tracks returned-character telemetry but has no character-total rejection. The store exposes no path API. It has no search behavior; Task 14 spends the one-search budget.

- [ ] **Step 4: Run trace/run-store tests and typecheck**

Run: `npm test -- test/trace/trace.test.ts test/evidence/run-store.test.ts && npm run typecheck`

Expected: cross-run reads return `ARCHIVIST_EVIDENCE_RUN_MISMATCH`, trace rendering hides evidence text, and budget boundaries compile and pass.

- [ ] **Step 5: Commit run-scoped evidence state**

```bash
git add src/trace/trace.ts src/evidence/run-store.ts test/trace/trace.test.ts test/evidence/run-store.test.ts
git commit -m "feat: add query evidence budgets"
```

### Task 14: Implement vector search, active-ready filtering, evidence issuance, and no-evidence versus retrieval-error results

**Files:**

- Create: `src/retrieval/search-service.ts`
- Create: `test/retrieval/search-service.test.ts`
- Modify: `test/helpers.ts`, `src/domain/contracts.ts`, `src/config/config.ts`, `src/evidence/run-store.ts`, `test/config/config.test.ts`, `test/evidence/run-store.test.ts`

**Interfaces:**

- Consumes: registry (Task 5), embedding provider (Task 8/9), vector index (Task 10), and run/trace stores (Task 13).
- Produces: `SearchService.search(question): Promise<SearchResponse>` where a successful empty search has `results: []`, and infrastructure failure has stable `retrieval_error` details.

- [ ] **Step 1: Write the failing active-filter and outcome test**

```ts
import { expect, it } from "vitest";
import { makeOfflineSearchService, importGuide } from "../helpers.js";

it("issues only active-ready evidence and distinguishes an empty search from failure", async () => {
  const populated = await makeOfflineSearchService();
  await importGuide(populated, "# Guide\nExact source sentence.");
  const found = await populated.search.search("source sentence");
  expect(found.results[0]?.evidenceId).toMatch(/^ev_/);

  const emptyCorpus = await makeOfflineSearchService();
  const empty = await emptyCorpus.search.search("unrelated words");
  expect(empty).toMatchObject({ kind: "success", results: [] });
});
```

- [ ] **Step 2: Run the focused test to verify it fails**

Run: `npm test -- test/retrieval/search-service.test.ts`

Expected: FAIL because the search service and its earlier-task-only test harness are not implemented.

- [ ] **Step 3: Implement one active-filtered search with complete exact evidence and typed outcomes**

```ts
const run = evidence.begin(question, Date.now());
const budget = policy.permitSearch(run.budget, Date.now());
const vector = (await embeddings.embed([question]))[0]!;
await index.assertFingerprint(fingerprint);
const hits = await index.search(vector, QUERY_LIMITS.candidates);
const active = new Map((await registry.listActive()).map((document) => [document.activeVersionId, document.displayName]));
```

Extend `test/helpers.ts` with `makeOfflineSearchService()`, which composes only Tasks 3–14 by adding `RunEvidenceStore`, `ProcessTraceStore`, and `SearchService` to the Task 12 offline import harness, plus `importGuide(app, text)` that writes a fixture and calls that harness's `imports.import`; it does not use Task 17's container. Start a run/trace, spend exactly one search permit, embed the question once, defensively validate the returned embedding array and selected vector before asserting the fingerprint, defensively validate that vector-search returns an array of valid hits, request at most 12 cosine hits, then remove every hit whose version is not active-ready in the registry. Map active version IDs to their actual registry `displayName` values in the same `listActive()` lookup, and pass that display name to evidence issuance; do not derive a display name from heading text, and use the filename/normalized name only as a fallback when the registry display name is absent. Validate the complete filtered candidate set before synchronously issuing at most 8 complete exact evidence chunks; never truncate a selected chunk. Return a successful `{ kind: "success", queryRunId, results }` with opaque IDs and full exact text; an empty completed search is success with no results and permits only `no_evidence` publication. Catch embedding, registry, fingerprint, and LanceDB failures as `{ kind: "retrieval_error", queryRunId, error }`, append stable search-stage trace events without finishing the query trace, and never issue evidence. Do not expand queries, rerank, or use general knowledge.

- [ ] **Step 4: Run search tests and the full suite**

Run: `npm test -- test/retrieval/search-service.test.ts && npm test`

Expected: valid hits have run-scoped evidence IDs, inactive rows are excluded, empty completed search is `success`, and ordinary tests remain offline.

- [ ] **Step 5: Commit Layer-1 retrieval**

```bash
git add src/retrieval/search-service.ts test/retrieval/search-service.test.ts test/helpers.ts src/domain/contracts.ts src/config/config.ts src/evidence/run-store.ts test/config/config.test.ts test/evidence/run-store.test.ts
git commit -m "feat: add active corpus search"
```

**Task 14 alignment note:** Human-approved ruling removes preview truncation and the aggregate evidence-character authorization limit. Layer 1 requests at most 12 vector candidates, filters active-ready records, validates the complete set before synchronously issuing at most 8 complete exact chunks, and appends search-stage trace events without finishing the query trace; Task 16 owns final status.

### Task 15: Validate exact quote/occurrence citations and resolve application line ranges

**Files:**

- Create: `src/evidence/citations.ts`, `src/evidence/render.ts`
- Create: `test/evidence/citations.test.ts`, `test/evidence/render.test.ts`

**Interfaces:**

- Consumes: semantic answers (Task 2), issued evidence (Task 13), and search-success state (Task 14).
- Produces: `validateCitations(answer, run): Result<ValidatedAnswer, StableError>` and `resolveCitation(citation, evidence): ResolvedCitation`.

- [ ] **Step 1: Write the failing occurrence and line-resolution test**

```ts
import { expect, it } from "vitest";
import { validateCitations } from "../../src/evidence/citations.js";

it("requires an occurrence for repeated exact quotes", () => {
  const run = { successfulSearch: true, evidence: new Map([["ev_a", { text: "same same", lineStart: 4, displayName: "Guide" }]]) };
  const answer = { status: "grounded", limitations: [], sections: [{ heading: "Answer", claims: [{ text: "Fact", citations: [{ evidenceId: "ev_a", quote: "same" }] }] }] };
  expect(validateCitations(answer, run).ok).toBe(false);
  const selected = { ...answer, sections: [{ ...answer.sections[0]!, claims: [{ ...answer.sections[0]!.claims[0]!, citations: [{ evidenceId: "ev_a", quote: "same", occurrence: 2 }] }] }] };
  expect(validateCitations(selected, run).ok).toBe(true);
});
```

- [ ] **Step 2: Run the focused tests to verify they fail**

Run: `npm test -- test/evidence/citations.test.ts test/evidence/render.test.ts`

Expected: FAIL with module-not-found for citation and rendering modules.

- [ ] **Step 3: Implement exact substring and managed-coordinate resolution**

```ts
const matches = [...evidence.text.matchAll(new RegExp(escapeRegExp(citation.quote), "g"))];
if (matches.length === 0 || (!citation.occurrence && matches.length !== 1)) return invalid("ARCHIVIST_CITATION_QUOTE_INVALID");
const index = citation.occurrence ? citation.occurrence - 1 : 0;
const offset = matches[index]?.index;
```

First apply `validateGroundedAnswer`. Require issued evidence from the same run, non-empty exact quote text, exactly one match when occurrence is absent, and a real one-based selected occurrence when present. Require a successful search for `no_evidence`; preserve the no-claims requirement for `retrieval_error`. Resolve the selected quote offset only inside application code, map its start/end through normalized evidence line starts and the chunk’s managed `lineStart`, and produce `ResolvedCitation { displayName, lineStart, lineEnd }`. Reject model-supplied offsets or source lines because their schemas have no such fields.

- [ ] **Step 4: Run citation/render tests and typecheck**

Run: `npm test -- test/evidence/citations.test.ts test/evidence/render.test.ts && npm run typecheck`

Expected: duplicate quotes need occurrence, invalid evidence/quotes are rejected, and only application-derived line ranges resolve.

- [ ] **Step 5: Commit citation validation**

```bash
git add src/evidence/citations.ts src/evidence/render.ts test/evidence/citations.test.ts test/evidence/render.test.ts
git commit -m "feat: validate exact evidence citations"
```

### Task 16: Add answer publication, status semantics, trace ordering, and rendering

**Files:**

- Create: `src/evidence/publication.ts`
- Modify: `src/evidence/render.ts`, `src/retrieval/search-service.ts`
- Create: `test/evidence/publication.test.ts`
- Modify: `test/retrieval/search-service.test.ts`
- Modify: `test/helpers.ts`

**Interfaces:**

- Consumes: `validateCitations`/line resolution from Task 15 and trace store from Task 13.
- Produces: `AnswerPublicationService.submit(input): Promise<PublishedAnswer>` and `renderAnswer(validated): string`.

- [ ] **Step 1: Write the failing publication-order and status test**

```ts
import { expect, it } from "vitest";
import { makeOfflinePublicationServices, importGuide } from "../helpers.js";

it("records accepted submission before returning application-rendered citations", async () => {
  const app = await makeOfflinePublicationServices(); await importGuide(app, "# Guide\nExact source sentence.");
  const search = await app.search.search("source sentence"); const evidence = await app.evidence.read(search.queryRunId, search.results[0]!.evidenceId);
  const published = await app.answers.submit({ queryRunId: search.queryRunId, answer: { status: "grounded", limitations: [], sections: [{ heading: "Answer", claims: [{ text: "Exact source sentence.", citations: [{ evidenceId: evidence.evidenceId, quote: "Exact source sentence." }] }] }] } });
  expect(published.rendered).toContain("Source: guide.md, lines 2-2");
  expect(app.traces.get(search.queryRunId)?.events.slice(-3).map((event) => event.type)).toEqual(["answer_submitted", "answer_validated", "final_status"]);
});
```

- [ ] **Step 2: Run the focused test to verify it fails**

Run: `npm test -- test/evidence/publication.test.ts`

Expected: FAIL because answer publication and its earlier-task-only test harness are not implemented.

- [ ] **Step 3: Implement closed publication and status rendering**

```ts
traces.append(queryRunId, { type: "answer_submitted", elapsedMs, details: {} });
const validated = validateCitations(answer, run);
if (!validated.ok) { traces.append(queryRunId, { type: "answer_validation_failed", elapsedMs, code: validated.error.code, details: {} }); throw validated.error; }
traces.append(queryRunId, { type: "answer_validated", elapsedMs, details: {} });
traces.finish(queryRunId, answer.status, { type: "final_status", elapsedMs, details: { status: answer.status } });
```

Extend `test/helpers.ts` with `makeOfflinePublicationServices()`, which composes only Tasks 3–16 by adding `AnswerPublicationService` to the Task 14 offline search harness and includes the Task 14 search service/test in this closed scope; it does not use Task 17's container. Render only a validated answer. For every resolved citation append `Source: <display name>, lines <start>-<end>`; never accept model citation lines. A successful empty search may publish only `no_evidence`, with no claims; `grounded`, `partial`, and `weak_evidence` are rejected for an empty successful search. `retrieval_error` renders the stable user-facing retrieval explanation and no claims. Rejected submissions add a validation-failure trace but never produce rendered content. Keep `grounded`, `partial`, and `weak_evidence` limitations visible; uncited/general-knowledge prose cannot pass.

- [ ] **Step 4: Run publication tests and the full suite**

Run: `npm test -- test/evidence/publication.test.ts && npm test`

Expected: accepted events are exactly ordered submission/validation/final status, generated source lines are present, and rejected answers do not render.

- [ ] **Step 5: Commit answer publication**

```bash
git add src/evidence/publication.ts src/evidence/render.ts src/retrieval/search-service.ts test/evidence/publication.test.ts test/retrieval/search-service.test.ts test/helpers.ts
git commit -m "feat: publish validated corpus answers"
```

### Task 17: Create the application dependency container and startup checks with fake injection seams

**Files:**

- Create: `src/app/container.ts`, `test/app/container.test.ts`
- Modify: `test/helpers.ts`

**Interfaces:**

- Consumes: all service boundaries through Task 16.
- Produces: `createArchivistContainer(options?: ContainerOptions): Promise<ArchivistContainer>` and `ArchivistContainer.check(): Promise<HealthReport>`.

- [ ] **Step 1: Write the failing offline-injection and health-check test**

```ts
import { expect, it } from "vitest";
import { createArchivistContainer } from "../../src/app/container.js";
import { DeterministicFakeEmbeddingProvider } from "../../src/embeddings/fake.js";
import { temporaryLayout } from "../helpers.js";

it("uses injected fake embeddings and reports redacted isolated health", async () => {
  const layout = await temporaryLayout();
  const app = await createArchivistContainer({ home: layout.home, embeddingProvider: new DeterministicFakeEmbeddingProvider() });
  expect((await app.check()).embeddingProvider).toBe("fake");
  expect(JSON.stringify(await app.check())).not.toContain("OPENAI_API_KEY");
});
```

- [ ] **Step 2: Run the focused test to verify it fails**

Run: `npm test -- test/app/container.test.ts`

Expected: FAIL with module-not-found for `src/app/container.ts`.

- [ ] **Step 3: Implement explicit composition and health boundaries**

```ts
export interface ContainerOptions { home?: string; embeddingProvider?: EmbeddingProvider; }
export interface ArchivistContainer { readonly layout: ArchivistLayout; readonly registry: CorpusRegistry; readonly imports: ImportService; readonly search: SearchService; readonly evidence: RunEvidenceStore; readonly answers: AnswerPublicationService; readonly traces: ProcessTraceStore; check(): Promise<HealthReport>; dispose(): Promise<void>; }
```

Create layout, load TOML, create fingerprint, open registry/index, assert fingerprints, then compose managed sources, import selection/service, run/trace stores, search, and publication. Use an injected provider when supplied; otherwise construct `DeferredOpenAiEmbeddingProvider(layout.piAuth)`, which performs no auth or network work until import/search calls `embed`. `check` inspects only isolated credential metadata and reports redacted home, registry/index health, fingerprint value, and credential state without contacting any provider or exposing paths, hashes, or secrets. `dispose` closes registry/index handles. The container does not construct Pi, discover resources, select models, or install tools; those belong to Tasks 18–20.

- [ ] **Step 4: Run container tests and typecheck**

Run: `npm test -- test/app/container.test.ts && npm run typecheck`

Expected: fake injection avoids network/auth, health is redacted, fingerprint health is checked, and compilation passes.

- [ ] **Step 5: Commit application composition**

```bash
git add src/app/container.ts test/app/container.test.ts test/helpers.ts
git commit -m "feat: compose archivist application"
```

### Task 18: Add literal no-discovery Pi resource loader

**Files:**

- Create: `resources/main-agent/AGENTS.md`, `src/pi/resources.ts`
- Create: `test/pi/resources.test.ts`

**Interfaces:**

- Consumes: layout/policy path from Task 3 and Pi SDK 0.83.0 from Task 1.
- Produces: `createArchivistResourceLoader(policyPath): Promise<ResourceLoader>`.

- [ ] **Step 1: Write the failing no-discovery loader test**

```ts
import { expect, it } from "vitest";
import { createArchivistResourceLoader } from "../../src/pi/resources.js";

it("loads only the bundled Archivist policy", async () => {
  const loader = await createArchivistResourceLoader("resources/main-agent/AGENTS.md");
  expect(loader.getAgentsFiles().agentsFiles).toHaveLength(1);
  expect(loader.getAgentsFiles().agentsFiles[0]!.path).toContain("resources/main-agent/AGENTS.md");
  expect(loader.getExtensions().extensions).toEqual([]);
  expect(loader.getSkills().skills).toEqual([]);
  expect(loader.getPrompts().prompts).toEqual([]);
});
```

- [ ] **Step 2: Run the focused test to verify it fails**

Run: `npm test -- test/pi/resources.test.ts`

Expected: FAIL with module-not-found for `src/pi/resources.ts`.

- [ ] **Step 3: Implement the literal loader and bundled policy**

```ts
return {
  getAgentsFiles: () => ({ agentsFiles: [{ path: policyPath, content: policy }] }),
  getExtensions: () => ({ extensions: [] }), getSkills: () => ({ skills: [] }),
  getPrompts: () => ({ prompts: [] }), getThemes: () => ({ themes: [] }),
};
```

Use a literal `ResourceLoader`, not `DefaultResourceLoader`, and do not invoke discovery APIs. The policy names exactly the seven allowed tools, requires `search_corpus` before final submission, requires grounded submission through `submit_grounded_answer`, forbids factual uncited prose, general knowledge, filesystem, shell, and general coding tools. It does not load ambient `AGENTS.md`, extensions, skills, prompts, themes, `~/.pi/agent`, or project `.pi` content.

- [ ] **Step 4: Run resource-loader tests and build**

Run: `npm test -- test/pi/resources.test.ts && npm run build`

Expected: exactly one bundled policy is visible, all discovery collections are empty, and `dist/resources/main-agent/AGENTS.md` exists.

- [ ] **Step 5: Commit isolated resources**

```bash
git add resources/main-agent/AGENTS.md src/pi/resources.ts test/pi/resources.test.ts
git commit -m "feat: add isolated pi resources"
```

### Task 19: Define exactly seven TypeBox Archivist tools and terminal-only validated submission

**Files:**

- Create: `src/pi/tools.ts`, `test/pi/tools.test.ts`
- Modify: `test/helpers.ts`

**Interfaces:**

- Consumes: container (Task 17), resource-independent service contracts through Task 16, tool schemas from Task 2, and test-only `executeTool`/`validSubmissionFixture` helpers added to `test/helpers.ts`.
- Produces: `createArchivistTools(container): readonly CustomTool[]` with exactly seven named tools.

- [ ] **Step 1: Write the failing tool allowlist and terminal-submission test**

```ts
import { expect, it } from "vitest";
import { createArchivistTools } from "../../src/pi/tools.js";
import { makeOfflineContainer } from "../helpers.js";

it("exposes exactly seven tools and marks only a validated final submission", async () => {
  const app = await makeOfflineContainer();
  const tools = createArchivistTools(app);
  expect(tools.map((tool) => tool.name).sort()).toEqual(["corpus_status", "ingest_documents", "inspect_document", "list_documents", "read_evidence", "search_corpus", "submit_grounded_answer"]);
  const result = await executeTool(tools, "submit_grounded_answer", await validSubmissionFixture(app));
  expect(result.details).toMatchObject({ kind: "validated_final" });
});
```

- [ ] **Step 2: Run the focused test to verify it fails**

Run: `npm test -- test/pi/tools.test.ts`

Expected: FAIL with module-not-found for `src/pi/tools.ts`.

- [ ] **Step 3: Implement the seven validated capability tools**

```ts
const names = ["ingest_documents", "list_documents", "inspect_document", "search_corpus", "read_evidence", "corpus_status", "submit_grounded_answer"] as const;
```

Use `defineTool` and the Task 2 TypeBox schemas for exactly these parameters: ingest `{ paths: string[], confirmReplacement: boolean, confirmBatch?: boolean }`; list `{}`; inspect `{ documentId: string }`; search `{ question: string }`; read `{ queryRunId: string, evidenceId: string }`; status `{}`; submit `{ queryRunId: string, answer: AnswerSchema }`. Each validates input before service calls and returns a text content item plus redacted structured `details`. `search_corpus` returns at most 8 complete exact evidence chunks, not previews; `read_evidence` remains the trusted exact re-read API/tool for at most 8 explicit run-scoped re-reads. Route submit through `AnswerPublicationService`; on success return `details: { kind: "validated_final", queryRunId }`, which Task 20 treats as the terminal application result. Invalid submit returns `details: { kind: "invalid_final", code }` so Task 20 can request one correction. Do not invent an `isTerminal` property on Pi's `ToolDefinition`. Do not define/pass `read`, `bash`, `write`, `edit`, or any built-in/general tool.

- [ ] **Step 4: Run tool tests and typecheck**

Run: `npm test -- test/pi/tools.test.ts && npm run typecheck`

Expected: the allowlist is exact, no general capability exists, invalid submit returns `invalid_final`, and valid submission returns `validated_final` for the runtime coordinator.

- [ ] **Step 5: Commit the tool boundary**

```bash
git add src/pi/tools.ts test/pi/tools.test.ts test/helpers.ts
git commit -m "feat: add archivist-only tools"
```

#### Task 19 report — human ruling

- A valid published submission returns both `details: { kind: "validated_final", queryRunId }` and the Pi SDK 0.83.0 tool result `terminate: true`. Every other tool result, including invalid submissions, publication failures, and cancellation outcomes, is nonterminal.
- Only explicit public Archivist answer/citation validation codes may cross the tool boundary as `details: { kind: "invalid_final", code }`. Unknown publication errors are redacted to generic tool failure details; only the explicit public Archivist code allowlist may cross in any tool `details`, and an unknown code becomes `ARCHIVIST_TOOL_FAILED`.
- Each service call has a cancellation boundary check immediately before and immediately after the call. A cancelled call never reports success, even if the service resolves successfully. Layer 1 does not propagate the signal through Tasks 5–17 and does not promise rollback of work already running.
- This ruling changes result classification and cancellation boundaries only; it preserves Task 19’s seven-tool structure, files, interfaces, and scope.

### Task 20: Create isolated Pi session runtime with explicit model/thinking/auth selection, one correction, and no free-form final publication

**Files:**

- Create: `src/pi/runtime.ts`
- Create: `test/pi/runtime.test.ts`

**Interfaces:**

- Consumes: container (Task 17), literal loader (Task 18), and seven tools (Task 19).
- Produces: `createArchivistRuntime(container, selection?): Promise<AgentSessionRuntime>` and `runArchivistSession(runtime): Promise<void>`. When selection is omitted, resolve the exact provider, model, and thinking level from Archivist's isolated Pi global settings.

- [ ] **Step 1: Write the failing runtime-isolation and correction test**

```ts
import { expect, it } from "vitest";
import { createArchivistRuntime } from "../../src/pi/runtime.js";
import { makeOfflineContainer } from "../helpers.js";

it("rejects ambient-only authentication and permits exactly one correction", async () => {
  const app = await makeOfflineContainer();
  await expect(createArchivistRuntime(app, { model: "configured/model", thinking: "medium" }))
    .rejects.toMatchObject({ code: "ARCHIVIST_PI_AUTH_REQUIRED" });
});
```

- [ ] **Step 2: Run the focused test to verify it fails**

Run: `npm test -- test/pi/runtime.test.ts`

Expected: FAIL with module-not-found for `src/pi/runtime.ts`.

- [ ] **Step 3: Implement an explicit isolated session and bounded correction**

```ts
const modelRuntime = await ModelRuntime.create({
  authPath: container.layout.piAuth, modelsPath: container.layout.piModels, allowModelNetwork: false,
});
const model = modelRuntime.getModel(selection.provider, selection.modelId);
if (!model) throw stableError("ARCHIVIST_PI_MODEL_UNAVAILABLE");
const stored = (await modelRuntime.listCredentials()).some((credential) => credential.providerId === selection.provider);
if (!stored) throw stableError("ARCHIVIST_PI_AUTH_REQUIRED");
```

Use only `<home>/pi/auth.json`, `<home>/pi/models.json`, and Archivist's isolated Pi global settings at `<home>/pi/settings.json`. Construct `SettingsManager.create(layout.home, dirname(layout.piAuth), { projectTrusted: false })` so project `.pi` settings are never read. When an explicit selection is supplied, validate and use it. Otherwise resolve the exact provider, model ID, and thinking level from `getDefaultProvider()`, `getDefaultModel()`, and `getDefaultThinkingLevel()`; missing or invalid defaults fail closed without selecting a substitute. Require a stored Archivist credential for the resolved provider, with no `getAvailable()`, environment, normal-Pi, or model fallback. Conversational OAuth stored in Archivist's credential file is allowed; embedding authorization remains API-key-only under Task 9. Construct `SessionManager.create(layout.home, layout.sessionsDir)`, the literal Task 18 loader, and `createAgentSessionRuntime` for Pi SDK 0.83.0. Build the session with the exact resolved model and thinking level, `modelRuntime`, no built-in tools, Task 19 custom tools, and Task 18 loader. Observe custom-tool results: `validated_final` records the accepted terminal application result and stops further answer publication. On agent end, if a successful search exists without that result, issue one bounded correction request. If it still has no valid submission, finish a trace with an abstaining stable error rather than publishing free-form assistant text. Do not include any built-in tool name; stock interaction is launched only through `InteractiveMode` in Task 21.

- [ ] **Step 4: Run runtime tests and typecheck**

Run: `npm test -- test/pi/runtime.test.ts && npm run typecheck`

Expected: ambient-only credentials are rejected, model/thinking are explicit, and the correction counter cannot exceed one.

- [ ] **Step 5: Commit isolated runtime behavior**

```bash
git add src/pi/runtime.ts test/pi/runtime.test.ts
git commit -m "feat: add isolated archivist runtime"
```

### Task 21: Add installable CLI, `--check`, Node gate, signals, and disposal

**Files:**

- Modify: `src/bin/archivist.ts`
- Create: `test/bin/archivist.test.ts`

**Interfaces:**

- Consumes: container (Task 17) and runtime (Task 20).
- Produces: `main(argv, dependencies): Promise<void>`, installable `archivist`, and `archivist --check`.

- [ ] **Step 1: Write the failing CLI Node-gate and check test**

```ts
import { expect, it } from "vitest";
import { main } from "../../src/bin/archivist.js";
import { makeOfflineContainer } from "../helpers.js";

it("runs redacted --check without starting a provider session", async () => {
  const app = await makeOfflineContainer(); const output: string[] = [];
  await main(["--check"], { nodeVersion: "22.19.0", createContainer: async () => app, createRuntime: async () => { throw new Error("must not run"); }, write: (line) => output.push(line) });
  expect(output.join("\n")).toContain("fingerprint");
});
```

- [ ] **Step 2: Run the focused test to verify it fails**

Run: `npm test -- test/bin/archivist.test.ts`

Expected: FAIL because the bootstrap `main` has no injected CLI dependency boundary.

- [ ] **Step 3: Implement gated CLI execution and graceful shutdown**

```ts
export interface CliDependencies { nodeVersion: string; createContainer(): Promise<ArchivistContainer>; createRuntime(container: ArchivistContainer): Promise<AgentSessionRuntime>; write(line: string): void; }
export async function main(argv = process.argv.slice(2), deps: CliDependencies = productionCliDependencies): Promise<void> {
  if (!isSupportedNodeVersion(deps.nodeVersion, [22, 19, 0])) throw stableError("ARCHIVIST_NODE_VERSION_UNSUPPORTED");
  const app = await deps.createContainer(); if (argv.includes("--check")) { deps.write(formatHealth(await app.check())); await app.dispose(); return; }
  const runtime = await deps.createRuntime(app); installSignalDisposal(runtime, app); await new InteractiveMode(runtime, { initialMessage: undefined, initialImages: [], initialMessages: [] }).run();
}
```

Production `createRuntime(app)` calls `createArchivistRuntime(app)` without CLI model flags. Bare `archivist` therefore uses the exact provider, model, and thinking level configured in Archivist's isolated Pi global settings. It never reads normal Pi or project `.pi` settings.

Implement `isSupportedNodeVersion` by parsing the numeric `major.minor.patch` prefix and comparing tuples; do not add a semver dependency. Gate Node before any storage or Pi work. Production dependencies create the isolated container and Task 20 runtime. `--check` prints only redacted isolated-home health, registry/index health, fingerprint value, and credential state; it never contacts a provider. Register `SIGINT` and `SIGTERM` handlers that dispose the runtime and close registry/index handles once, then set the appropriate exit code. Never print an original path, hash, credential, or managed internal path.

- [ ] **Step 4: Run CLI tests, build, and local check**

Run: `npm test -- test/bin/archivist.test.ts && npm run build && node dist/bin/archivist.js --check`

Expected: the injected check test passes; the built command prints redacted health and does not contact a provider.

- [ ] **Step 5: Commit the installable CLI**

```bash
git add src/bin/archivist.ts test/bin/archivist.test.ts
git commit -m "feat: add archivist command checks"
```

### Task 22: Add offline end-to-end proof, opt-in real-provider test, package smoke check, README, and `docs/layer-1.md`

**Files:**

- Create: `test/e2e/secure-vertical-slice.test.ts`, `test/real-provider.test.ts`, `test/release/layer-1-contract.test.ts`
- Create: `README.md`, `docs/layer-1.md`
- Modify: `test/helpers.ts`

**Interfaces:**

- Consumes: complete Layer 1 application through Task 21.
- Produces: offline proof, explicitly opt-in network test, package smoke verification, and Layer-1 operator documentation.

- [ ] **Step 1: Write the failing offline end-to-end and opt-in provider tests**

```ts
import { expect, it } from "vitest";
import { makeOfflineContainer, writeFixture } from "../helpers.js";

it("imports, searches, reads, validates, renders, and traces without a network", async () => {
  const app = await makeOfflineContainer(); const source = await writeFixture(app.layout.home, "input/handbook.md", "# Handbook\nArchivist requires exact evidence.");
  await app.imports.import({ paths: [source], confirmReplacement: false });
  const search = await app.search.search("What does Archivist require?"); const evidence = await app.evidence.read(search.queryRunId, search.results[0]!.evidenceId);
  const published = await app.answers.submit({ queryRunId: search.queryRunId, answer: { status: "grounded", limitations: [], sections: [{ heading: "Answer", claims: [{ text: "Archivist requires exact evidence.", citations: [{ evidenceId: evidence.evidenceId, quote: "requires exact evidence" }] }] }] } });
  expect(published.rendered).toContain("Source: handbook.md, lines 1-2"); expect(app.traces.get(search.queryRunId)?.events.map((event) => event.type)).toContain("answer_validated");
});
```

Also write `test/release/layer-1-contract.test.ts` to read `README.md` and `docs/layer-1.md` and assert that they contain the install commands, exact budgets, privacy statement, opt-in provider command, and every documented Layer 1 omission.

- [ ] **Step 2: Run the new tests to verify the release contract fails**

Run: `npm run e2e && npm test -- test/real-provider.test.ts test/release/layer-1-contract.test.ts`

Expected: the completed offline application flow passes, the real-provider test skips without its opt-in flag, and the release-contract test FAILS because `README.md` and `docs/layer-1.md` do not exist yet.

- [ ] **Step 3: Add the proof, package check, and exact Layer-1 documentation**

```ts
it.skipIf(process.env.ARCHIVIST_REAL_PROVIDER_TEST !== "1")("embeds an opt-in fixture", async () => {
  const provider = await OpenAiEmbeddingProvider.fromIsolatedAuth(`${resolveHome(process.env)}/pi/auth.json`);
  const [vector] = await provider.embed(["real provider fixture"]);
  expect(vector).toHaveLength(1536); expect(Math.hypot(...vector!)).toBeCloseTo(1, 8);
});
```

Make `test/helpers.ts` use a temporary `ARCHIVIST_HOME`, `DeterministicFakeEmbeddingProvider`, and an explicit offline model/session substitute; it must never set or read `OPENAI_API_KEY`. README must give exactly `npm install`, `npm run build`, `npm link`, and `archivist` as install/use commands. `docs/layer-1.md` must state isolated-home setup; the OpenAI API-key requirement; recovery explanations for `ARCHIVIST_EMBEDDING_AUTH_REQUIRED` and `ARCHIVIST_FINGERPRINT_MISMATCH`; exact budgets; privacy guarantees; no-general-tools rule; offline command; `ARCHIVIST_REAL_PROVIDER_TEST=1 npm test -- test/real-provider.test.ts`; and the exact omissions from Global Constraints. State that real-provider evaluations are opt-in, transmit fixture text, consume API credits, and may vary. Do not describe later-layer behavior as available.

- [ ] **Step 4: Run complete verification and package smoke checks**

Run: `npm run check && npm run e2e && npm pack --dry-run && node dist/bin/archivist.js --check`

Expected: typecheck, unit/integration tests, and offline end-to-end pass without network; the package lists `dist/bin/archivist.js`, `dist/resources/main-agent/AGENTS.md`, `README.md`, and `docs/layer-1.md`; `--check` is redacted and provider-free.

- [ ] **Step 5: Commit the complete Layer 1 proof and documentation**

```bash
git add test/e2e/secure-vertical-slice.test.ts test/real-provider.test.ts test/release/layer-1-contract.test.ts test/helpers.ts README.md docs/layer-1.md
git commit -m "feat: prove secure archivist vertical slice"
```

## Progress ledger

- **Task 19 — human ruling recorded:** valid published submit is the only terminal result (`validated_final` plus Pi 0.83.0 `terminate: true`); all other results are nonterminal; public validation codes are allowlisted; unknown publication errors are generic; cancellation is checked around each service call without Tasks 5–17 signal propagation or rollback promises.
- **Scope fence:** no task structure, file scope, interface, or Layer 1 omission was expanded.

## Plan Self-Review

- **Spec coverage:** Tasks 1–4 establish the exact Node/tooling versions, strict ESM, TypeBox boundary, isolated home/configuration, fingerprint construction, and Layer 2–8 contracts. Tasks 5–12 split registry state, normalized chunking, opaque sources, embeddings, LanceDB, request decisions, and import compensation into independently reviewable delivery units. Tasks 13–16 split run budgets/traces, active retrieval outcomes, citation/line resolution, and closed publication. Tasks 17–21 split composition, resources, tools, runtime, and CLI lifecycle. Task 22 proves the offline slice, package contents, opt-in provider boundary, and documentation.
- **Layer boundary check:** The plan does not implement replacement/activation recovery, fenced-code/table atomicity, query expansion, reranking, specialist synthesis, grounding review, document cards, durable history, corpus administration, or real-provider evaluations. `deleteVersion`, future interface contracts, and the Layer-1 no-op recovery reserve boundaries only; they do not expose later behavior.
- **Incomplete-marker scan:** Every task names concrete files, stable inputs/outputs, test code, implementation behavior, commands, expected results, and one commit. No task delegates unrelated responsibilities to a later task or hides multiple task deliverables in one implementation step.
- **Type consistency:** Task 2 defines `EmbeddingProvider`, `CorpusRegistry`, `VectorIndex`, `QueryQualityPolicy`, `RoleRunner`, `TraceHistory`, `GroundedAnswer`, branded IDs, and `QUERY_LIMITS` once. Later tasks consume those exact names: Task 12 produces `IndexedChunk` records, Task 13 issues `EvidenceId`s, Task 14 creates `QueryRunId` search results, Task 15 validates the same evidence IDs, Task 16 publishes the same `GroundedAnswer`, and Tasks 17–21 only compose those services. The 22-task split changes review size, not interfaces, budgets, architecture, privacy policy, or Layer 1 acceptance behavior.

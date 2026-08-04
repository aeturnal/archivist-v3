# Query Intelligence Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add Layer 3 query intelligence: isolated structured query distillation, an initial evidence gate, and safe finite query expansion that improves weak retrieval without losing valid base results.

**Architecture:** Keep all retrieval decisions in a versioned deterministic `QueryQualityPolicy`; it owns score conversion, evidence classification, full-identity merging, and near-duplicate selection. A dedicated distillation role produces the base query; after the initial evidence gate, a separate expansion role produces exactly five alternates only when evidence is weak or absent. Alternate searches share one attempt-local vector cache and run through a bounded worker pool. A concrete Pi-backed `RoleRunner` owns specialist model isolation and structured submission, while fake roles make every ordinary test offline and deterministic.

**Tech Stack:** Node.js 22.19.0+, npm, TypeScript 5.9.3 strict ESM, TypeBox 1.3.10, Vitest 4.1.10, Pi SDK 0.83.0, existing SQLite/LanceDB/OpenAI adapters.

## Global Constraints

- Require Node.js `>=22.19.0`; use npm, strict TypeScript ESM (`NodeNext`, `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`), TypeBox, and Vitest.
- Layers 1 and 2 are complete. Preserve their isolated home, credentials, fingerprint checks, active-ready filtering, managed-source privacy, citation rules, and failure-closed final-answer behavior.
- This plan implements **only Layer 3**. Do not add reranking, per-document caps, MMR, document cards, durable history, synthesis, citation repair, grounding review, regeneration, or corpus administration.
- Ordinary tests never contact OpenAI, Pi providers, or another network service. Use deterministic fake embeddings and fake structured role outputs; real-provider checks remain explicit opt-in tests only.
- `QueryQualityPolicy` is deterministic TypeScript policy, versioned as `query-quality-v1`; neither specialist prompt can choose score fusion, evidence strength, expansion gating, concurrency, query count, or failure behavior.
- Every query attempt has a fresh embedding cache keyed by the canonical query string. A distinct canonical query is embedded at most once during that attempt, including when concurrent alternate searches request it.
- A base query is the accepted `query_distillation` output. It is searched before expansion. Base candidates remain available if role expansion, embedding, or an alternate search fails.
- Classify only completed base retrieval as `strong`, `partial`, `weak`, or `absent`. Run expansion only for `weak` or `absent`; never run it for `strong` or `partial`.
- On a weak/absent gate, accept **exactly five** alternate queries after TypeBox and semantic validation: each must be non-empty, canonical-query distinct, and distinct from the base query. A malformed role result consumes its bounded retry and then records an expansion failure; it never produces a partial number of alternates.
- Search the five alternates with `maxConcurrentExpandedSearches: 2`, `expandedSearchLimit: 12`, and the existing 120-second total query deadline. Do not create an adaptive loop or issue a sixth alternate.
- Merge candidates only by the full stable source identity: document ID, version ID, chunk ID, and half-open source character start/end. Keep all score attributions and expose the winning attribution rather than an untraceable aggregate.
- Convert cosine distance to similarity with `clamp(1 - distance, 0, 1)`. `query-quality-v1` normalizes each hit as `0.70 * similarity + 0.30 / (rank + 1)` and fuses an identity group with the maximum normalized attribution. Equal values sort by the full stable identity string.
- Remove near-duplicate text deterministically after full-identity merging. Normalize Unicode with NFKC, lowercase, collapse whitespace, form three-word shingles, and treat Jaccard similarity `>= 0.90` as duplicate. Retain a base-attributed candidate before an alternate-only candidate; otherwise retain higher fused score, then lexicographically smaller full identity.
- `query_distillation` and `query_expansion` are separate specialist roles with separate configured routes and versioned prompts. Every invocation uses a new in-memory Pi session, only its versioned prompt and `submit_role_result` structured tool, no filesystem/shell/corpus/unrelated tools, no user interaction, no model fallback, TypeBox input/output validation, at most two attempts, and disposal in `finally`.
- Missing role authentication, configured model, or configured thinking level stops required base distillation with its stable role error. The same failure in optional `query_expansion` preserves the successful base retrieval, records expansion failure, and never changes it into a no-evidence result.
- Add privacy-safe trace events for role model usage, latency, token/cost values when Pi reports them, attempts, gate outcome/reasons, query cache activity, each search, merges, deduplication, expansion failure, and final candidate count. Traces must not contain credentials, private paths, raw hashes, or full evidence text.
- Update the Layer 3 demo and operator documentation to state that expansion is retrieval-only, five alternates are conditional, and Layer 4 reranking/MMR remain unavailable.

---

## File Map

| Path | Responsibility |
| --- | --- |
| `src/domain/contracts.ts` | Canonical Layer 3 TypeBox schemas and shared TS contracts for query quality, candidates, role runs, model usage, and trace events. |
| `src/config/config.ts` | Validated `queryQuality` and `roles.queryDistillation` configuration with exact Layer 3 defaults. |
| `src/retrieval/query-quality-policy.ts` | Pure `query-quality-v1` classification, attribution-preserving merge, fusion, and deterministic near-duplicate removal. |
| `src/retrieval/query-attempt.ts` | Attempt-local canonical-query embedding cache and deadline-aware two-worker alternate search helper. |
| `src/retrieval/search-service.ts` | Distill → base-search → gate → optional five-alternate expansion orchestration and safe result publication. |
| `src/roles/contracts.ts` | Separate `query_distillation` and `query_expansion` input/output schemas and semantic validators. |
| `src/roles/role-runner.ts` | Role route definitions, role result construction, and `RoleRunner` dependency boundary. |
| `src/roles/pi-role-runner.ts` | Concrete isolated in-memory Pi role runtime and the sole structured role submission tool. |
| `resources/roles/query-distillation-v1.md` | Versioned prompt that produces one concise base query and forbids prose/tool use. |
| `resources/roles/query-expansion-v1.md` | Versioned prompt that produces exactly five distinct alternate queries and forbids prose/tool use. |
| `src/trace/trace.ts` | New privacy-safe Layer 3 events and role/model-usage recording. |
| `src/app/container.ts` | Production composition of policy, role runner, and Layer 3 search service. |
| `src/pi/tools.ts` | Search tool rendering of retrieval quality, expansion state, and final issued evidence without exposing internal scores or paths. |
| `test/helpers.ts` | Fake role runner, scripted fake Pi session factory, deterministic time, and revised offline container factory. |
| `test/retrieval/query-quality-policy.test.ts` | Pure policy threshold, merge, fusion, and duplicate-removal tests. |
| `test/retrieval/query-attempt.test.ts` | Embed-once cache and finite-concurrency tests. |
| `test/roles/contracts.test.ts` | TypeBox and semantic validation tests for the separate distillation and expansion roles. |
| `test/roles/pi-role-runner.test.ts` | Isolated-session, structured-tool-only, retry, usage, and disposal tests using fake Pi sessions. |
| `test/retrieval/search-service.test.ts` | Base gate, exactly-five conditional expansion, failure-safe expansion, and issued-evidence integration tests. |
| `test/trace/trace.test.ts` | Trace event, model usage, and redaction tests. |
| `test/e2e/query-intelligence.test.ts` | Offline end-to-end weak-query expansion demonstration. |
| `README.md`, `docs/layer-3.md` | Operator behavior, configuration, demo commands, privacy, and exact Layer 3 boundaries. |

## Stable Layer 3 Interfaces

Add these exports to `src/domain/contracts.ts`. Existing Layer 1 `QueryQualityPolicy` and `RoleRunner` names remain the public contracts; replace the Layer 1 policy method signatures with the complete Layer 3 signatures below so no caller imports retrieval implementation details.

```ts
export type QueryQualityVersion = "query-quality-v1";
export type QueryStage = "base" | "alternate";
export type ExpansionState = "not_needed" | "completed" | "failed";
export type EvidenceStrength = "strong" | "partial" | "weak" | "absent";

export interface QueryQualityConfig {
  readonly version: QueryQualityVersion;
  readonly baseSearchLimit: 12;
  readonly expandedSearchLimit: 12;
  readonly alternateQueryCount: 5;
  readonly maxConcurrentExpandedSearches: 2;
  readonly strongSimilarity: 0.82;
  readonly partialSimilarity: 0.70;
  readonly weakSimilarity: 0.45;
  readonly nearDuplicateJaccard: 0.90;
}

export interface QueryScoreAttribution {
  readonly query: string;
  readonly stage: QueryStage;
  readonly rank: number;
  readonly cosineDistance: number;
  readonly similarity: number;
  readonly normalizedScore: number;
}

export interface RetrievalCandidate {
  readonly documentId: DocumentId;
  readonly versionId: VersionId;
  readonly chunkId: ChunkId;
  readonly characterStart: number;
  readonly characterEnd: number;
  readonly text: string;
  readonly headingPath: readonly string[];
  readonly lineStart: number;
  readonly lineEnd: number;
  readonly attributions: readonly QueryScoreAttribution[];
  readonly bestAttribution: QueryScoreAttribution;
  readonly fusedScore: number;
}

export interface EvidenceAssessment {
  readonly strength: EvidenceStrength;
  readonly reasons: readonly ("no_candidates" | "top_similarity_below_weak" | "top_similarity_weak" | "top_similarity_partial" | "top_similarity_strong")[];
  readonly topSimilarity: number | undefined;
}

export interface QueryQualityPolicy {
  readonly version: QueryQualityVersion;
  assessInitial(candidates: readonly RetrievalCandidate[]): EvidenceAssessment;
  attribute(hit: VectorHit, query: string, stage: QueryStage, rank: number): RetrievalCandidate;
  mergeCandidates(candidates: readonly RetrievalCandidate[]): readonly RetrievalCandidate[];
  removeNearDuplicates(candidates: readonly RetrievalCandidate[]): readonly RetrievalCandidate[];
  identityOf(candidate: Pick<RetrievalCandidate, "documentId" | "versionId" | "chunkId" | "characterStart" | "characterEnd">): string;
  canonicalizeQuery(query: string): string;
}

export interface RoleModelUsage {
  readonly provider: string;
  readonly model: string;
  readonly thinkingLevel: string;
  readonly inputTokens: number | undefined;
  readonly outputTokens: number | undefined;
  readonly costUsd: number | undefined;
  readonly latencyMs: number;
}

export interface RoleRunOptions {
  readonly deadlineMs: number;
  readonly maxAttempts: 2;
}

export type RoleResult<Output> =
  | { readonly ok: true; readonly output: Output; readonly attempts: 1 | 2; readonly usage: readonly RoleModelUsage[] }
  | { readonly ok: false; readonly error: StableError; readonly attempts: 1 | 2; readonly usage: readonly RoleModelUsage[] };

export interface RoleRunner {
  run<Input, Output>(
    role: RoleName,
    input: Input,
    options: RoleRunOptions,
  ): Promise<RoleResult<Output>>;
}
```

`src/roles/contracts.ts` supplies the role-specific contract. Its output has no rationale, scores, citations, paths, or free-form answer field, so a role cannot make product-policy decisions or publish corpus content.

```ts
export const QueryDistillationInputSchema = Type.Object({
  question: Type.String({ minLength: 1, maxLength: 4_000 }),
});
export const QueryDistillationOutputSchema = Type.Object({
  query: Type.String({ minLength: 1, maxLength: 1_000 }),
});

export const QueryExpansionInputSchema = Type.Object({
  question: Type.String({ minLength: 1, maxLength: 4_000 }),
  baseQuery: Type.String({ minLength: 1, maxLength: 1_000 }),
  assessment: Type.Union([Type.Literal("weak"), Type.Literal("absent")]),
});
export const QueryExpansionOutputSchema = Type.Object({
  alternateQueries: Type.Tuple([
    Type.String({ minLength: 1, maxLength: 1_000 }), Type.String({ minLength: 1, maxLength: 1_000 }),
    Type.String({ minLength: 1, maxLength: 1_000 }), Type.String({ minLength: 1, maxLength: 1_000 }),
    Type.String({ minLength: 1, maxLength: 1_000 }),
  ]),
});
```

`validateQueryDistillationOutput` canonicalizes the base query and rejects an empty canonical result. `validateQueryExpansionOutput` canonicalizes all five alternates and rejects an empty alternate, any duplicate, or any alternate equal to `baseQuery`, using `ARCHIVIST_ROLE_OUTPUT_INVALID`.

### Task 1: Establish Layer 3 contracts and fixed configuration

**Files:**

- Modify: `src/domain/contracts.ts`
- Modify: `src/config/config.ts`
- Create: `test/domain/query-intelligence-contracts.test.ts`
- Create: `test/config/query-quality-config.test.ts`

**Interfaces:**

- Consumes: Layer 1 brands, `VectorHit`, `StableError`, TypeBox configuration loading, and existing strict config validation.
- Produces: the exact interfaces in **Stable Layer 3 Interfaces**, `QUERY_QUALITY_DEFAULTS`, and separately validated query-distillation and query-expansion routes.

- [ ] **Step 1: Write the failing contract and config tests**

```ts
import { expect, it } from "vitest";
import { QUERY_QUALITY_DEFAULTS, QueryQualityConfigSchema } from "../../src/domain/contracts.js";

it("pins Layer 3 to finite query-quality-v1 values", () => {
  expect(QueryQualityConfigSchema.Check(QUERY_QUALITY_DEFAULTS)).toBe(true);
  expect(QUERY_QUALITY_DEFAULTS).toEqual({
    version: "query-quality-v1", baseSearchLimit: 12, expandedSearchLimit: 12,
    alternateQueryCount: 5, maxConcurrentExpandedSearches: 2,
    strongSimilarity: 0.82, partialSimilarity: 0.70, weakSimilarity: 0.45,
    nearDuplicateJaccard: 0.90,
  });
});
```

```ts
import { expect, it } from "vitest";
import { parseArchivistConfig } from "../../src/config/config.js";

it("rejects a route that would silently substitute the distillation model", () => {
  expect(() => parseArchivistConfig({
    queryQuality: {}, roles: { queryDistillation: { provider: "openai", model: "", thinkingLevel: "medium" } },
  })).toThrowObject({ code: "ARCHIVIST_CONFIG_INVALID" });
});
```

- [ ] **Step 2: Run the focused tests to verify they fail**

Run: `npm test -- test/domain/query-intelligence-contracts.test.ts test/config/query-quality-config.test.ts`

Expected: FAIL because Layer 3 contracts, defaults, and role route validation do not exist.

- [ ] **Step 3: Add the canonical contracts and exact defaults**

Add the interfaces and schemas from **Stable Layer 3 Interfaces**. Export this exact constant and require configuration values to equal it; no user configuration may increase a limit or change an algorithm in Layer 3.

```ts
export const QUERY_QUALITY_DEFAULTS = {
  version: "query-quality-v1", baseSearchLimit: 12, expandedSearchLimit: 12,
  alternateQueryCount: 5, maxConcurrentExpandedSearches: 2,
  strongSimilarity: 0.82, partialSimilarity: 0.70, weakSimilarity: 0.45,
  nearDuplicateJaccard: 0.90,
} as const satisfies QueryQualityConfig;

export const RoleRouteSchema = Type.Object({
  provider: Type.String({ minLength: 1 }),
  model: Type.String({ minLength: 1 }),
  thinkingLevel: Type.String({ minLength: 1 }),
});
```

`parseArchivistConfig` must add `queryQuality: QUERY_QUALITY_DEFAULTS` when omitted and reject every supplied `queryQuality` value that differs. It must require `roles.queryDistillation`, retain existing main-agent routing, and never derive a role route from the main agent. The default TOML written for a new home must contain:

```toml
[roles.queryDistillation]
provider = "openai"
model = "gpt-5.6-terra"
thinkingLevel = "medium"
```

- [ ] **Step 4: Run the focused tests and typecheck**

Run: `npm test -- test/domain/query-intelligence-contracts.test.ts test/config/query-quality-config.test.ts && npm run typecheck`

Expected: exact defaults validate, empty model routes fail with `ARCHIVIST_CONFIG_INVALID`, and strict TypeScript succeeds.

- [ ] **Step 5: Commit the contract boundary**

```bash
git add src/domain/contracts.ts src/config/config.ts test/domain/query-intelligence-contracts.test.ts test/config/query-quality-config.test.ts
git commit -m "feat: define layer three query contracts"
```

### Task 2: Implement deterministic query-quality-v1 policy

**Files:**

- Create: `src/retrieval/query-quality-policy.ts`
- Create: `test/retrieval/query-quality-policy.test.ts`

**Interfaces:**

- Consumes: `QueryQualityConfig`, `RetrievalCandidate`, `VectorHit`, `EvidenceAssessment`, and `QueryScoreAttribution` from Task 1.
- Produces: `QueryQualityPolicyV1` implementing `QueryQualityPolicy` with fully attributable merge, fixed fusion, gate classification, and deterministic duplicate removal.

- [ ] **Step 1: Write failing threshold, merge, and near-duplicate tests**

```ts
import { expect, it } from "vitest";
import { QueryQualityPolicyV1 } from "../../src/retrieval/query-quality-policy.js";
import { QUERY_QUALITY_DEFAULTS } from "../../src/domain/contracts.js";

const policy = new QueryQualityPolicyV1(QUERY_QUALITY_DEFAULTS);
const hit = (chunkId: string, distance: number, text: string) => ({
  documentId: "doc_1", versionId: "ver_1", chunkId, characterStart: 0, characterEnd: text.length,
  text, headingPath: ["Guide"], lineStart: 1, lineEnd: 2, cosineDistance: distance,
});

it("classifies completed initial retrieval with fixed thresholds", () => {
  expect(policy.assessInitial([])).toMatchObject({ strength: "absent", reasons: ["no_candidates"] });
  expect(policy.assessInitial([policy.attribute(hit("a", 0.60, "alpha"), "base", "base", 0)]).strength).toBe("weak");
  expect(policy.assessInitial([policy.attribute(hit("a", 0.25, "alpha"), "base", "base", 0)]).strength).toBe("partial");
  expect(policy.assessInitial([policy.attribute(hit("a", 0.15, "alpha"), "base", "base", 0)]).strength).toBe("strong");
});

it("merges only full source identity and retains the best attributable score", () => {
  const base = policy.attribute(hit("a", 0.30, "same"), "base", "base", 0);
  const alternate = policy.attribute(hit("a", 0.10, "same"), "alternate", "alternate", 1);
  const otherSpan = policy.attribute({ ...hit("a", 0.05, "same"), characterEnd: 3 }, "other", "alternate", 0);
  const merged = policy.mergeCandidates([base, alternate, otherSpan]);
  expect(merged).toHaveLength(2);
  expect(merged[0]).toMatchObject({ fusedScore: 0.78, bestAttribution: { query: "alternate", stage: "alternate" } });
  expect(merged[0]?.attributions).toHaveLength(2);
});

it("retains a base candidate deterministically when text is near-duplicate", () => {
  const base = policy.attribute(hit("base", 0.50, "Archivist requires exact source evidence now"), "base", "base", 0);
  const alternate = policy.attribute(hit("alt", 0.01, "Archivist requires exact source evidence now"), "alt", "alternate", 0);
  expect(policy.removeNearDuplicates([alternate, base]).map((candidate) => candidate.chunkId)).toEqual(["base"]);
});
```

- [ ] **Step 2: Run the policy test to verify it fails**

Run: `npm test -- test/retrieval/query-quality-policy.test.ts`

Expected: FAIL with module-not-found for `query-quality-policy.ts`.

- [ ] **Step 3: Implement the documented pure policy**

Implement `canonicalizeQuery` as `query.normalize("NFKC").trim().replace(/\s+/gu, " ").toLocaleLowerCase("en-US")`. Reject an empty result at role/output and search boundaries. Implement attributions as follows; use `Number.isFinite` validation before the clamp.

```ts
const similarity = Math.min(1, Math.max(0, 1 - hit.cosineDistance));
const normalizedScore = 0.70 * similarity + 0.30 / (rank + 1);
```

`assessInitial` inspects the largest `bestAttribution.similarity`: no candidates is `absent`/`no_candidates`; `< 0.45` is `absent`/`top_similarity_below_weak`; `>= 0.45 && < 0.70` is `weak`/`top_similarity_weak`; `>= 0.70 && < 0.82` is `partial`/`top_similarity_partial`; and `>= 0.82` is `strong`/`top_similarity_strong`.

`identityOf` must return exactly `${documentId}\u0000${versionId}\u0000${chunkId}\u0000${characterStart}\u0000${characterEnd}`. `mergeCandidates` groups only by that string, concatenates all attributions, selects the maximum by normalized score, then similarity, then lexicographically smaller `query`, and sets `fusedScore` to that attribution’s normalized score. Sort merged output by descending `fusedScore`, then `identityOf` ascending.

For duplicate removal, compute the unique set of consecutive three-word shingles after NFKC/lowercase/whitespace normalization. If either set has fewer than three words, compare normalized full strings instead. Compare each candidate with already retained candidates in sorted order. For a duplicate pair, keep the candidate having any base attribution; if both/neither have one, keep higher fused score, then lower identity. Return retained candidates in the same score/identity order. Do not mutate input arrays or candidate objects.

- [ ] **Step 4: Run policy tests and typecheck**

Run: `npm test -- test/retrieval/query-quality-policy.test.ts && npm run typecheck`

Expected: all four exact strength bands pass; only identical full identity merges; a base-attributed duplicate survives an alternate-only duplicate; strict compilation passes.

- [ ] **Step 5: Commit the pure retrieval policy**

```bash
git add src/retrieval/query-quality-policy.ts test/retrieval/query-quality-policy.test.ts
git commit -m "feat: add deterministic query quality policy"
```

### Task 3: Add attempt-local vector caching and bounded alternate execution

**Files:**

- Create: `src/retrieval/query-attempt.ts`
- Create: `test/retrieval/query-attempt.test.ts`

**Interfaces:**

- Consumes: `EmbeddingProvider`, `QueryQualityPolicy`, `QueryQualityConfig`, `VectorIndex`, `RetrievalCandidate`, and `StableError` from Tasks 1–2.
- Produces: `QueryAttempt.embedOnce(query)`, `QueryAttempt.search(query, stage)`, and `runBoundedAlternates` for exactly supplied queries with two concurrent workers.

- [ ] **Step 1: Write failing cache and concurrency tests**

```ts
import { expect, it } from "vitest";
import { QueryAttempt, runBoundedAlternates } from "../../src/retrieval/query-attempt.js";
import { QueryQualityPolicyV1 } from "../../src/retrieval/query-quality-policy.js";
import { QUERY_QUALITY_DEFAULTS } from "../../src/domain/contracts.js";

it("embeds a canonical query once even when callers race", async () => {
  let embeds = 0;
  const attempt = new QueryAttempt({
    embeddings: { embed: async () => { embeds += 1; await new Promise((r) => setTimeout(r, 5)); return [new Float32Array(1536).fill(1 / Math.sqrt(1536))]; } },
    index: { search: async () => [] }, policy: new QueryQualityPolicyV1(QUERY_QUALITY_DEFAULTS),
    deadlineAtMs: Date.now() + 1_000,
  });
  await Promise.all([attempt.embedOnce("  Query\nText "), attempt.embedOnce("query text")]);
  expect(embeds).toBe(1);
});

it("runs five alternate searches with no more than two active", async () => {
  let active = 0; let maximum = 0;
  const outcomes = await runBoundedAlternates(["a", "b", "c", "d", "e"], 2, async (query) => {
    active += 1; maximum = Math.max(maximum, active); await new Promise((r) => setTimeout(r, 2)); active -= 1;
    return { query, ok: true as const, candidates: [] };
  });
  expect(outcomes).toHaveLength(5);
  expect(maximum).toBe(2);
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test -- test/retrieval/query-attempt.test.ts`

Expected: FAIL with module-not-found for `query-attempt.ts`.

- [ ] **Step 3: Implement one-attempt caching and finite workers**

`QueryAttempt` receives `embeddings`, `index`, `policy`, `deadlineAtMs`, and an optional `onCacheEvent`. Keep `Map<string, Promise<Float32Array>>` private. `embedOnce` canonicalizes through the policy, rejects an empty query as `ARCHIVIST_QUERY_INVALID`, checks `Date.now() < deadlineAtMs`, stores the promise before awaiting it, deletes the map entry if embedding rejects, and emits `embedding_cache_miss` or `embedding_cache_hit` with only the query’s SHA-256 prefix and no query text.

`search(query, stage)` calls `embedOnce`, checks the deadline before and after embedding, calls `index.search(vector, stage === "base" ? 12 : 12)`, attributes each result with zero-based returned rank, and returns candidates. It does not catch errors; the workflow in Task 6 applies required/optional stage policy.

Implement `runBoundedAlternates` with exactly `Math.min(maxConcurrency, queries.length)` workers and a shared numeric cursor. It validates `queries.length === 5` and `maxConcurrency === 2`, otherwise throws `ARCHIVIST_QUERY_POLICY_VIOLATION`. Each worker records one outcome per supplied query in input order. Convert an individual callback rejection to `{ query, ok: false, error: toStableError(error) }`; do not stop or retry another alternate. It must never enqueue a new query.

- [ ] **Step 4: Run cache/concurrency tests and the full suite**

Run: `npm test -- test/retrieval/query-attempt.test.ts && npm test`

Expected: concurrent canonical duplicates invoke embedding once, five operations complete, observed concurrency is exactly two in the fixture, and earlier tests remain green.

- [ ] **Step 5: Commit the bounded execution primitive**

```bash
git add src/retrieval/query-attempt.ts test/retrieval/query-attempt.test.ts
git commit -m "feat: cache query vectors and bound expansion"
```

### Task 4: Define and test separate distillation and expansion role contracts

**Files:**

- Create: `src/roles/contracts.ts`
- Create: `src/roles/role-runner.ts`
- Create: `resources/roles/query-distillation-v1.md`
- Create: `resources/roles/query-expansion-v1.md`
- Create: `test/roles/contracts.test.ts`

**Interfaces:**

- Consumes: `RoleRunner`, `RoleResult`, `RoleRunOptions`, `RoleName`, TypeBox, and query canonicalization from Tasks 1–2.
- Produces: `QueryDistillationInputSchema`, `QueryDistillationOutputSchema`, `validateQueryDistillationOutput`, `QueryExpansionInputSchema`, `QueryExpansionOutputSchema`, `validateQueryExpansionOutput`, `ROLE_DEFINITIONS`, and separate versioned definitions for `query_distillation` and `query_expansion`.

- [ ] **Step 1: Write failing structured-output tests**

```ts
import { expect, it } from "vitest";
import { QueryQualityPolicyV1 } from "../../src/retrieval/query-quality-policy.js";
import { QUERY_QUALITY_DEFAULTS } from "../../src/domain/contracts.js";
import { validateQueryDistillationOutput, validateQueryExpansionOutput } from "../../src/roles/contracts.js";

const policy = new QueryQualityPolicyV1(QUERY_QUALITY_DEFAULTS);

it("accepts one base query and requires exactly five unique expansion queries", () => {
  expect(validateQueryDistillationOutput({ query: "Find policy rules" }, policy)).toMatchObject({ ok: true });
  expect(validateQueryExpansionOutput({
    alternateQueries: ["one", "two", "three", "four", "five"],
  }, policy, "base")).toMatchObject({ ok: true });
  expect(validateQueryExpansionOutput({
    alternateQueries: ["one", "one", "three", "four", "five"],
  }, policy, "base")).toMatchObject({ ok: false, error: { code: "ARCHIVIST_ROLE_OUTPUT_INVALID" } });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test -- test/roles/contracts.test.ts`

Expected: FAIL with module-not-found errors for `src/roles/contracts.ts`.

- [ ] **Step 3: Implement schemas, semantic validation, and the versioned prompt**

Implement the exact schemas from **Stable Layer 3 Interfaces** and use `Value.Check` before semantic validation. `ROLE_DEFINITIONS.query_distillation` must contain `{ name: "query_distillation", promptPath: "resources/roles/query-distillation-v1.md", submissionTool: "submit_role_result" }`. `ROLE_DEFINITIONS.query_expansion` must contain `{ name: "query_expansion", promptPath: "resources/roles/query-expansion-v1.md", submissionTool: "submit_role_result" }`.

Write `resources/roles/query-distillation-v1.md` with these exact rules: return one structured tool submission only; never send assistant prose; submit one concise corpus-search query derived from the question; do not mention tools, paths, evidence IDs, scores, alternates, or an answer. Write `resources/roles/query-expansion-v1.md` with these exact rules: return one structured tool submission only; submit exactly five meaningfully different search phrasings; do not repeat the supplied base query; do not mention tools, paths, evidence IDs, scores, or an answer. Both prompts state that application code controls count, distinctness, budgets, gating, and retrieval policy.

`validateQueryDistillationOutput(value, policy)` returns `Result<QueryDistillationOutput, StableError>` and rejects a blank canonical query. `validateQueryExpansionOutput(value, policy, baseQuery)` returns `Result<QueryExpansionOutput, StableError>`; canonicalize each tuple value, reject blanks, reject any canonical alternate equal to the canonical base, and reject duplicates. Preserve trimmed original spelling in accepted outputs so traces can retain role-submitted queries without changing cache keys.

- [ ] **Step 4: Run role-contract tests and typecheck**

Run: `npm test -- test/roles/contracts.test.ts && npm run typecheck`

Expected: the distillation output and valid five-alternate expansion pass; duplicate, blank, and base-equal alternates return `ARCHIVIST_ROLE_OUTPUT_INVALID`; both prompt and TS modules compile.

- [ ] **Step 5: Commit the role definition**

```bash
git add src/roles/contracts.ts src/roles/role-runner.ts resources/roles/query-distillation-v1.md resources/roles/query-expansion-v1.md test/roles/contracts.test.ts
git commit -m "feat: define query intelligence roles"
```

### Task 5: Implement the isolated Pi structured RoleRunner

**Files:**

- Create: `src/roles/pi-role-runner.ts`
- Create: `test/roles/pi-role-runner.test.ts`
- Modify: `test/helpers.ts`

**Interfaces:**

- Consumes: role definitions/contracts from Task 4, isolated Pi model/session primitives already used by `src/pi/runtime.ts`, `RoleRoute`, `RoleModelUsage`, and `ProcessTraceStore`.
- Produces: `PiRoleRunner` implementing `RoleRunner` and test-only `ScriptedRoleSessionFactory` that proves role isolation without a provider.

- [ ] **Step 1: Write failing isolation, retry, and disposal tests**

```ts
import { expect, it } from "vitest";
import { PiRoleRunner } from "../../src/roles/pi-role-runner.js";
import { scriptedRoleFactory } from "../helpers.js";

it("uses a fresh structured-tool-only session, retries once, records usage, and disposes", async () => {
  const factory = scriptedRoleFactory([
    { submission: { alternateQueries: ["one", "one", "three", "four", "five"] }, usage: { inputTokens: 10, outputTokens: 2 } },
    { submission: { alternateQueries: ["one", "two", "three", "four", "five"] }, usage: { inputTokens: 11, outputTokens: 3 } },
  ]);
  const runner = new PiRoleRunner(factory, { provider: "openai", model: "gpt-5.6-terra", thinkingLevel: "medium" });
  const result = await runner.run("query_expansion", {
    question: "Where is policy?", baseQuery: "policy", assessment: "weak",
  }, { deadlineMs: Date.now() + 1_000, maxAttempts: 2 });
  expect(result).toMatchObject({ ok: true, attempts: 2, usage: [{ inputTokens: 10 }, { outputTokens: 3 }] });
  expect(factory.sessions).toHaveLength(2);
  expect(factory.sessions.every((session) => session.tools.join(",") === "submit_role_result" && session.disposed)).toBe(true);
  expect(factory.sessions.every((session) => session.userInteractionEnabled === false && session.resourceDiscoveryEnabled === false)).toBe(true);
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test -- test/roles/pi-role-runner.test.ts`

Expected: FAIL with module-not-found for `pi-role-runner.ts` and the scripted role factory.

- [ ] **Step 3: Implement the concrete isolated runtime**

Create an internal `RoleSessionFactory` interface with `create(input: { route: RoleRoute; prompt: string; tool: RoleSubmissionTool; deadlineMs: number }): Promise<RoleSession>`. `RoleSession` exposes `run(inputJson: string): Promise<RoleSessionCompletion>` and `dispose(): Promise<void>`. `RoleSessionCompletion` contains exactly one captured `submission: unknown | undefined` plus provider-reported optional token/cost values. This adapter is the only Pi-SDK-specific portion and lets tests avoid network access.

`PiRoleRunner.run` must reject an unknown role, missing route, expired deadline, model/authentication failure, or more/less than one submission with a stable role error. For every attempt it must: load the role prompt by the configured resource path; validate the input TypeBox schema; create a brand-new in-memory session rooted at the isolated Archivist Pi home; select only the exact configured provider/model/thinking level; disable resource discovery, user interaction, built-in tools, custom Archivist tools, session persistence, and role-to-role calls; register exactly `submit_role_result`; send serialized input as the sole request; validate TypeBox plus the selected role’s `validateQueryDistillationOutput` or `validateQueryExpansionOutput`; collect latency and reported usage; and dispose in `finally`.

Retry only once when the structured submission is missing or invalid. Do not retry missing credentials, missing model/thinking level, deadline expiry, or session construction failure. Return failure after attempt two with `ARCHIVIST_ROLE_OUTPUT_INVALID`; preserve its two usage records. Never select another model/provider or turn an expansion failure into an answer.

In `test/helpers.ts`, implement `scriptedRoleFactory` from the test fixture: each created fake session records its tool names and booleans, returns one scripted completion, and marks itself disposed. It must not import `openai`, Pi provider code, or environment credentials.

- [ ] **Step 4: Run RoleRunner tests and the full ordinary suite**

Run: `npm test -- test/roles/pi-role-runner.test.ts && npm test`

Expected: two invalid/valid scripted outputs use two separate sessions, only `submit_role_result` appears, both sessions dispose, usage is returned, and all tests remain offline.

- [ ] **Step 5: Commit the isolated role runtime**

```bash
git add src/roles/pi-role-runner.ts test/roles/pi-role-runner.test.ts test/helpers.ts
git commit -m "feat: run structured roles in isolated sessions"
```

### Task 6: Orchestrate gated base retrieval and failure-safe five-query expansion

**Files:**

- Modify: `src/retrieval/search-service.ts`
- Create: `test/retrieval/search-service.test.ts`

**Interfaces:**

- Consumes: `PiRoleRunner` through `RoleRunner`, `QueryAttempt`, `QueryQualityPolicy`, `RunEvidenceStore`, active-version filtering, and trace sink from Tasks 2–5.
- Produces: `SearchService.search(question): Promise<SearchResponse>` with `assessment`, `expansionState`, and merged/deduplicated candidate issuance.

- [ ] **Step 1: Write failing workflow tests**

```ts
import { expect, it } from "vitest";
import { makeOfflineContainer } from "../helpers.js";

it("runs exactly five alternates only after a weak base gate", async () => {
  const app = await makeOfflineContainer({
    roleScript: [
      { role: "query_distillation", output: { query: "archivist evidence rule" } },
      { role: "query_expansion", output: { alternateQueries: ["exact quote rule", "citation evidence", "grounded source rule", "evidence validation", "quote requirement"] } },
    ],
    searchDistances: { "archivist evidence rule": [0.60], "exact quote rule": [0.05] },
  });
  const response = await app.search.search("What evidence is required?");
  expect(response).toMatchObject({ assessment: { strength: "weak" }, expansionState: "completed" });
  expect(app.index.queries).toEqual([
    "archivist evidence rule", "exact quote rule", "citation evidence", "grounded source rule", "evidence validation", "quote requirement",
  ]);
  expect(app.roles.calls).toHaveLength(2);
});

it("does not expand strong base evidence", async () => {
  const app = await makeOfflineContainer({ roleScript: [{ role: "query_distillation", output: { query: "exact evidence" } }], searchDistances: { "exact evidence": [0.10] } });
  const response = await app.search.search("What is required?");
  expect(response).toMatchObject({ assessment: { strength: "strong" }, expansionState: "not_needed" });
  expect(app.roles.calls).toHaveLength(1);
});

it("preserves base candidates when expansion fails", async () => {
  const app = await makeOfflineContainer({ roleScript: [{ role: "query_distillation", output: { query: "weak query" } }, { role: "query_expansion", error: "ARCHIVIST_ROLE_OUTPUT_INVALID" }], searchDistances: { "weak query": [0.60] } });
  const response = await app.search.search("Question");
  expect(response).toMatchObject({ expansionState: "failed" });
  expect(response.results).toHaveLength(1);
  expect(response.results[0]?.provenance).toBe("base");
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npm test -- test/retrieval/search-service.test.ts`

Expected: FAIL because the Layer 1 service has no distillation/gate/expansion workflow or Layer 3 response fields.

- [ ] **Step 3: Implement the finite search state machine**

Replace the Layer 1 one-search path with this exact order:

```ts
const baseRole = await roles.run("query_distillation", { question }, roleOptions);
if (!baseRole.ok) return retrievalErrorFromRequiredRole(baseRole.error);
const attempt = new QueryAttempt({ embeddings, index, policy, deadlineAtMs, onCacheEvent });
const base = await attempt.search(baseRole.output.query, "base");
const assessment = policy.assessInitial(base);
let allCandidates = [...base];
let expansionState: ExpansionState = "not_needed";
if (assessment.strength === "weak" || assessment.strength === "absent") {
  const expansionRole = await roles.run("query_expansion", { question, baseQuery: baseRole.output.query, assessment: assessment.strength }, roleOptions);
  if (!expansionRole.ok) expansionState = "failed";
  else {
    const outcomes = await runBoundedAlternates(expansionRole.output.alternateQueries, 2, (query) => attempt.search(query, "alternate"));
    allCandidates.push(...outcomes.flatMap((outcome) => outcome.ok ? outcome.candidates : []));
    expansionState = outcomes.some((outcome) => !outcome.ok) ? "failed" : "completed";
  }
}
const merged = policy.mergeCandidates(allCandidates);
const selected = policy.removeNearDuplicates(merged);
return issueEvidence(selected, assessment, expansionState);
```

Before every role and search, enforce the existing total deadline. Distillation failure is required retrieval infrastructure failure and returns `retrieval_error` with the role’s stable error; a completed empty base search is `absent`, invokes expansion, and remains a successful search even if every alternate is empty. If expansion fails, always merge/deduplicate base results and set `expansionState: "failed"`; never replace a successful base search with `retrieval_error`, `no_evidence`, or a fabricated alternate.

Apply the existing registry active-version filter to every base and alternate `VectorHit` before attribution. Issue evidence only after merge and duplicate removal. Extend the public `SearchResponse` with `assessment: EvidenceAssessment`, `expansionState: ExpansionState`, and each result’s public `provenance: "base" | "alternate" | "mixed"`; derive `mixed` when merged attributions include both stages. Do not expose distances, normalized scores, identity strings, or candidate text beyond the existing at-most-8 complete exact evidence chunks.

- [ ] **Step 4: Run workflow tests and regression suite**

Run: `npm test -- test/retrieval/search-service.test.ts && npm test && npm run typecheck`

Expected: weak base invokes one base plus five alternate searches; strong/partial bases invoke no expansion; malformed or failed expansion retains base evidence; all existing Layer 1–2 tests and strict typecheck pass.

- [ ] **Step 5: Commit query intelligence orchestration**

```bash
git add src/retrieval/search-service.ts test/retrieval/search-service.test.ts test/helpers.ts
git commit -m "feat: add gated query expansion"
```

### Task 7: Record Layer 3 trace/model usage and compose the production runtime

**Files:**

- Modify: `src/trace/trace.ts`
- Modify: `src/app/container.ts`
- Modify: `src/pi/tools.ts`
- Create: `test/trace/trace.test.ts`
- Create: `test/app/container-query-intelligence.test.ts`

**Interfaces:**

- Consumes: Layer 3 search response, `RoleModelUsage`, configured role route, and current process-local trace store.
- Produces: privacy-safe Layer 3 trace events, production `PiRoleRunner` injection, and search tool output that explains retrieval state without internal data.

- [ ] **Step 1: Write failing trace and composition tests**

```ts
import { expect, it } from "vitest";
import { makeOfflineContainer } from "../helpers.js";

it("records role usage, gate, five-query expansion, and redacted cache events", async () => {
  const app = await makeOfflineContainer({
    roleScript: [{ role: "query_distillation", output: { query: "weak policy" } }, { role: "query_expansion", output: { alternateQueries: ["a one", "a two", "a three", "a four", "a five"] } }],
    searchDistances: { "weak policy": [0.60] },
  });
  const response = await app.search.search("Private question");
  const trace = app.traces.get(response.queryRunId)!;
  expect(trace.events.map((event) => event.type)).toEqual(expect.arrayContaining([
    "role_started", "role_completed", "evidence_assessed", "expansion_started", "expansion_completed", "embedding_cache_miss", "candidates_merged", "near_duplicates_removed",
  ]));
  expect(JSON.stringify(trace)).not.toContain("Private question");
  expect(JSON.stringify(trace)).not.toContain("weak policy");
  expect(trace.modelUsage).toHaveLength(2);
});
```

- [ ] **Step 2: Run the focused tests to verify they fail**

Run: `npm test -- test/trace/trace.test.ts test/app/container-query-intelligence.test.ts`

Expected: FAIL because Layer 3 trace event schemas, role runner composition, and redacted search rendering are absent.

- [ ] **Step 3: Add typed trace events and composition**

Add TypeBox event variants named `role_started`, `role_completed`, `role_failed`, `query_distilled`, `evidence_assessed`, `expansion_started`, `alternate_search_completed`, `alternate_search_failed`, `expansion_completed`, `embedding_cache_hit`, `embedding_cache_miss`, `candidates_merged`, and `near_duplicates_removed`. Role events include role name, attempt, provider/model/thinking level, duration, optional token/cost fields, and stable outcome code. Query/cache events include only a 12-character SHA-256 prefix of the canonical query. Assessment includes strength, reasons, top similarity rounded to four decimals, and candidate count. Merge/dedup events contain counts and no content, source metadata, or scores.

Update `createArchivistContainer` to construct `QueryQualityPolicyV1(config.queryQuality)`, `PiRoleRunner` with the isolated Pi home and only `config.roles.queryDistillation` plus `config.roles.queryExpansion`, and `SearchService` with those dependencies. Keep injection seams for the fake embedding/index/role/session factories used in tests. Production construction must fail explicitly if the configured role’s isolated credential/model/thinking level is unavailable; it must not use the main-agent route or ambient credentials.

Change `search_corpus` tool output to include: `Retrieval assessment: strong|partial|weak|absent.`; `Expansion: not needed|completed|failed; base results were preserved.`; issued complete exact evidence text; and the query-run ID. It must not state an evidence-strength conclusion about the final answer, reveal model cost/tokens, or reveal score values. Add `query_intelligence` to `corpus_status` with `version: "query-quality-v1"`, five conditional alternates, and concurrency two.

- [ ] **Step 4: Run trace, composition, and complete verification**

Run: `npm test -- test/trace/trace.test.ts test/app/container-query-intelligence.test.ts && npm run check`

Expected: traces contain all Layer 3 stage/usage events and exclude question/query text; production wiring uses the configured role route; typecheck, all offline tests, and build pass.

- [ ] **Step 5: Commit trace and runtime wiring**

```bash
git add src/trace/trace.ts src/app/container.ts src/pi/tools.ts test/trace/trace.test.ts test/app/container-query-intelligence.test.ts test/helpers.ts
git commit -m "feat: trace query intelligence roles"
```

### Task 8: Demonstrate the complete offline Layer 3 flow and document it

**Files:**

- Create: `test/e2e/query-intelligence.test.ts`
- Modify: `README.md`
- Create: `docs/layer-3.md`
- Modify: `package.json`

**Interfaces:**

- Consumes: offline container and fake role/session boundary, complete Layer 3 `SearchService`, trace renderer, existing `archivist` command, and npm scripts.
- Produces: `npm run e2e:layer3`, a reproducible no-network demonstration, and Layer 3 operator documentation.

- [ ] **Step 1: Write the failing end-to-end demo test**

```ts
import { expect, it } from "vitest";
import { makeOfflineContainer, importGuide } from "../helpers.js";

it("distills, gates weak evidence, expands five queries, preserves base evidence, and traces the result offline", async () => {
  const app = await makeOfflineContainer({
    roleScript: [
      { role: "query_distillation", output: { query: "evidence policy" } },
      { role: "query_expansion", output: { alternateQueries: ["exact quote", "citation validation", "grounded evidence", "source quote", "claim citation"] } },
    ],
    searchFixtures: {
      "evidence policy": [{ chunkId: "base", distance: 0.60, text: "The policy requires evidence." }],
      "exact quote": [{ chunkId: "better", distance: 0.05, text: "Every claim needs an exact evidence quote." }],
    },
  });
  await importGuide(app, "# Policy\nThe policy requires evidence.\nEvery claim needs an exact evidence quote.");
  const search = await app.search.search("What does the policy require for claims?");
  expect(search.assessment.strength).toBe("weak");
  expect(search.expansionState).toBe("completed");
  expect(search.results.map((result) => result.evidenceId)).toHaveLength(2);
  expect(app.index.queries).toHaveLength(6);
  expect(app.traces.get(search.queryRunId)?.events.some((event) => event.type === "expansion_completed")).toBe(true);
});
```

- [ ] **Step 2: Run the end-to-end test to verify it fails**

Run: `npm run e2e:layer3`

Expected: FAIL because the script, Layer 3 fixture support, and end-to-end workflow are not complete.

- [ ] **Step 3: Add the script and exact operator documentation**

Add this script without changing the existing Layer 1 `e2e` command:

```json
"e2e:layer3": "vitest --run test/e2e/query-intelligence.test.ts"
```

In `README.md`, add a “Layer 3 query intelligence” section with these commands:

```bash
npm test
npm run e2e:layer3
ARCHIVIST_REAL_PROVIDER_TEST=1 npm test -- test/real-provider.test.ts
```

Create `docs/layer-3.md` with: the distill → base search → initial gate → conditional expansion → merge → deterministic duplicate-removal flow; the exact strength thresholds; the exact `query-quality-v1` score formula; the five-alternate and concurrency-two limits; base-result preservation; the difference between optional expansion failure and required base distillation failure; both isolated roles’ no-tools/no-user-interaction boundaries; trace redaction; and the no-network fake-role demonstration.

The same document must state these omissions verbatim: “Layer 3 does not rerank candidates, apply per-document caps or MMR, synthesize answers in a specialist role, repair citations, run grounding review, generate document cards, or persist query traces.” It must also state that weak/absent retrieval classification is a deterministic retrieval gate, not a claim that an answer is supported.

- [ ] **Step 4: Run all release-level verification**

Run: `npm run typecheck && npm test && npm run e2e && npm run e2e:layer3 && npm run build && npm pack --dry-run && node dist/bin/archivist.js --check`

Expected: typecheck, every ordinary test, the existing Layer 1 end-to-end test, the Layer 3 fake-role demo, build, package listing, and redacted `--check` all succeed without provider access. The package listing includes `dist/resources/roles/query-distillation-v1.md`, `dist/resources/roles/query-expansion-v1.md`, and `docs/layer-3.md`.

- [ ] **Step 5: Commit the Layer 3 demonstration and documentation**

```bash
git add package.json test/e2e/query-intelligence.test.ts README.md docs/layer-3.md
git commit -m "docs: demonstrate layer three query intelligence"
```

## Plan Self-Review

- **Spec coverage:** Task 1 pins the stable `QueryQualityPolicy` and role contracts/configuration. Task 2 implements explicit versioned classification, score conversion/fusion, full identity merging, attributable winners, and deterministic near-duplicate removal. Task 3 enforces embed-once caching and finite concurrent expansion. Tasks 4–5 create separate versioned query-distillation and query-expansion roles plus the isolated structured Pi runtime. Task 6 adds the initial evidence gate, exactly five conditional alternates, base preservation, and failure-safe expansion. Task 7 adds model/usage and query-quality tracing plus production wiring. Task 8 provides fake-role/offline end-to-end proof and Layer 3 documentation.
- **Layer boundary check:** The plan deliberately excludes Layer 4 reranking, candidate diversification/MMR, per-document caps, post-rerank assessment, and every later synthesis, grounding, document-card, history, and operations capability.
- **Placeholder scan:** Every task specifies exact paths, interfaces, test code, implementation behavior, commands, expected results, and a commit. No dependency, policy constant, query count, threshold, concurrency limit, score formula, or failure outcome is left unspecified.
- **Type consistency:** `QueryQualityPolicy`, `RoleRunner`, `QueryAttempt`, `QueryDistillationOutput`, `QueryExpansionOutput`, `RetrievalCandidate`, `EvidenceAssessment`, `RoleModelUsage`, and `ExpansionState` are defined once in the Layer 3 interface section and used unchanged in later task interface blocks.

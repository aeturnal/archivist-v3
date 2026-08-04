# Layer 8 Operations and Evaluation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add privacy-safe durable query history, deterministic operational tools and reports, best-effort Layer 8 roles, controlled evaluation, and release proof without weakening the completed Layers 1–7 answer, grounding, retrieval, or isolation gates.

**Architecture:** SQLite at `<ARCHIVIST_HOME>/data/corpora/default/history.sqlite3` becomes the durable, local-only record of completed run summaries, already-redacted trace events, role usage, and citation references—not evidence text, quotes, prompts, paths, hashes, or credentials. A `HistoryService` takes a validated immutable completion snapshot after final rendering; if that append fails, the validated answer still renders and receives an explicit history-not-saved warning. Pi history, administration, suggestion, and explanation tools invoke narrow TypeBox-validated application services; `trace_explanation` is optional and falls back to deterministic trace rendering, while `suggested_prompts` is optional and returns no suggestions on failure.

**Tech Stack:** Node.js 22.19.0+, npm, TypeScript 5.9.3 strict ESM, TypeBox 1.3.10, Vitest 4.1.10, Node `node:sqlite`, Pi SDK 0.83.0, completed SQLite/LanceDB/OpenAI/Pi stack, and existing isolated `RoleRunner`.

## Global Constraints

- Require Node.js `>=22.19.0`; use npm and strict TypeScript ESM with `module` and `moduleResolution` set to `NodeNext`, `strict`, `noUncheckedIndexedAccess`, and `exactOptionalPropertyTypes` enabled.
- Assume Layers 1–7 are complete. Preserve active-ready/fingerprint fences, managed-source privacy, raw-only citations, Layer 3 expansion, Layer 4 ranking/MMR, Layer 5 citation repair, Layer 6 independent grounding/review/regeneration, and Layer 7 raw/summary/hybrid authorization exactly as completed.
- Implement only Layer 8 operations and evaluation. Do not add PDF extraction, multiple corpus profiles, ambient Pi discovery, arbitrary filesystem access, general-knowledge answers, provider/model fallback, or a new answer-quality policy.
- Use TypeBox as the canonical schema for configuration, SQLite rows reconstructed at the repository boundary, persisted snapshots, trace events, tools, role input/output, reports, fixture files, and evaluation results. Validate every value before it crosses a module boundary.
- Ordinary `vitest --run` tests use temporary Archivist homes, deterministic fake embeddings/rerankers, fake card indexes, and scripted role sessions. They never contact OpenAI, Pi providers, Hugging Face, or another network service.
- History is enabled by default and is explicitly local-only. Retain the newest **500** completed runs and remove runs completed more than **30 calendar days** ago; run pruning after every successful append and during startup. Pruning uses UTC millisecond timestamps, deletes dependent rows in one SQLite transaction, runs `PRAGMA wal_checkpoint(TRUNCATE)`, and then `VACUUM` only when at least one run was deleted. This is the chosen Layer 8 retention policy; it is not adaptive and it does not retain an archive elsewhere.
- Persist only the submitted question, application-rendered answer text, answer status, stable error code, status-safe timings, redacted trace-event payloads, role usage/accounting, and citation references. Never persist full evidence text, citation quote text, role prompts/inputs/outputs, model drafts, original paths, managed paths, content hashes, provider request IDs/payloads, credentials, or a serialized error cause. Persist only the completed role-attempt token counts and cost fields already recorded by the isolated runner. Citation references retain only opaque IDs, display name, line range, and optional occurrence.
- Treat `history.sqlite3`, its `-wal`, `-shm`, and rollback-journal siblings, `<ARCHIVIST_HOME>/data`, `data/corpora`, and `data/corpora/default` as private. Create directories with `0o700` and SQLite files with `0o600` where POSIX modes apply. Before use, reject a symlink, a non-file/non-directory, a foreign owner, or a group/other-accessible existing private path with `ARCHIVIST_PRIVATE_PATH_UNSAFE`; do not silently relax permissions. On platforms without POSIX ownership/mode support, keep containment and symlink checks and state the platform limitation in `docs/layer-8.md`.
- All history and evaluation output paths are created through `ArchivistLayout` and rejected unless contained beneath `<ARCHIVIST_HOME>`. Evaluation output is restricted to `<ARCHIVIST_HOME>/data/evaluations`; no Pi tool accepts an output path. History tools accept opaque run IDs and bounded search text, never a filesystem path or SQL fragment.
- Add exactly these Layer 8 Pi tools: `explain_last_run`, `list_history`, `show_history`, `search_history`, `history_report`, `suggest_follow_up_prompts`, and `clear_history`. Preserve Layers 1–7 corpus administration tools—`corpus_status`, `list_documents`, `inspect_document`, `remove_documents`, and `rebuild_corpus`—with their existing TypeBox validation and explicit confirmation behavior. `clear_history` is destructive and requires `{ confirmed: true }`; it never accepts a run ID, filesystem path, or SQL expression.
- `explain_last_run` reads only the caller’s latest durable history record. It first tries the optional isolated `trace_explanation` role with a redacted trace projection. If no route is configured, the role is unavailable, the session fails, the deadline expires, or output is malformed, it returns the deterministic `renderTraceExplanation()` result and a stable optional-role code. It never fails a previously completed run and never invents a reason absent from the trace.
- `suggest_follow_up_prompts` is best effort. It invokes the optional isolated `suggested_prompts` role only after a persisted published run and gives it at most the question, final status, and up to eight friendly document names from persisted citation references—never answer text, evidence text, quotes, IDs, paths, or a corpus tool. A missing/unavailable/invalid role returns `{ prompts: [], unavailable: true, code }`; it does not change the answer, history record, or final status.
- Each Layer 8 role uses the completed `PiRoleRunner` isolation boundary: a fresh in-memory session per attempt, literal no-discovery resource loader, `noTools: "all"`, exactly one TypeBox submission tool, no user interaction, no filesystem/shell/corpus/session/history tool, no provider/model/thinking fallback, and `finally` disposal. Both roles have `maxAttempts: 1` and a 10-second shared deadline.
- Reports aggregate only durable redacted data. Cost is the sum of reported `costUsd` values and is `undefined` when no selected records reported cost; latency uses stored completed-run and role-attempt milliseconds; quality is calculated only from checked-in evaluation fixture expectations and never inferred from a model’s self-description.
- Real-provider evaluation is disabled unless **both** `ARCHIVIST_REAL_PROVIDER_EVAL=1` and `ARCHIVIST_REAL_PROVIDER_EVAL_CONSENT=SEND_CHECKED_IN_FIXTURES` are set. It also requires an explicitly configured, isolated Archivist home with valid isolated credentials/routes. The command must print the exact fixture names and a statement that text will be sent and may consume credits before constructing any provider adapter. Missing either gate skips with exit code `0` and creates no provider runtime, network client, or report.
- A durable-history logging failure after a validated answer must append a process-local `history_append_failed` trace event, render the answer, and append this exact warning beneath it: `Warning: the answer was validated, but its history record was not saved.` It must not suppress, relabel, retry through another store, or convert the answer to an error.

---

## File Map

| Path | Responsibility |
| --- | --- |
| `src/domain/contracts.ts` | Canonical Layer 8 schemas/types for private history snapshots, records, citations, tool responses, reports, fixtures, and optional roles. |
| `src/config/layout.ts` | Contained private history/evaluation paths and strict private-directory/file checks. |
| `src/config/config.ts` | Exact history retention configuration and optional explicit routes for Layer 8 roles. |
| `src/storage/history-migrations.ts` | Versioned idempotent `history.sqlite3` schema migration runner. |
| `src/history/sqlite-history-store.ts` | SQLite repository, transactional append/read/search/prune/clear, row validation, and no-content trace persistence. |
| `src/history/history-service.ts` | Completion snapshot construction, history APIs, report aggregation, deterministic explanation input, and warning result. |
| `src/history/trace-explanation.ts` | Deterministic privacy-safe explanation renderer and role-output semantic validation. |
| `src/history/history-tools.ts` | TypeBox schemas and application-facing handlers for history, report, explanation, suggestions, and destructive clear. |
| `src/roles/contracts.ts` | TypeBox input/output schemas and validators for `trace_explanation` and `suggested_prompts`. |
| `src/roles/role-runner.ts` | Versioned role definitions and optional-route resolution without fallback. |
| `resources/roles/trace-explanation-v1.md` | Structured-only trace explanation instructions. |
| `resources/roles/suggested-prompts-v1.md` | Structured-only, non-factual prompt-suggestion instructions. |
| `src/evaluation/fixtures.ts` | Fixture loading and TypeBox validation. |
| `src/evaluation/evaluation-service.ts` | Offline and opt-in provider evaluation orchestration, metric calculation, report writing, and consent gate. |
| `src/evaluation/report.ts` | Deterministic cost, latency, retrieval, grounding, and answer-quality metric calculations. |
| `src/app/container.ts` | Production composition, post-render history append seam, optional roles, and fake injection seams. |
| `src/pi/tools.ts` | Registers Layer 8 tools and retains the completed corpus-administration tool routes. |
| `src/pi/runtime.ts` | Shows history-append warning without replacing a validated final answer. |
| `resources/main-agent/AGENTS.md` | Adds safe operational tool rules and forbids treating suggestions/explanations as factual answers. |
| `test/helpers.ts` | Temporary secure layout, deterministic history clock, fake history store, optional-role scripts, and fixture app factory. |
| `test/config/history-config.test.ts`, `test/config/private-history-layout.test.ts` | History retention validation and permission/containment/symlink tests. |
| `test/storage/history-migrations.test.ts`, `test/history/sqlite-history-store.test.ts` | Migration, transactional storage, pruning, clearing, search, and redaction tests. |
| `test/history/history-service.test.ts`, `test/history/trace-explanation.test.ts`, `test/history/history-tools.test.ts` | Completion, warning, list/detail/search/report, deterministic fallback, and confirmation tests. |
| `test/roles/layer-8-role-contracts.test.ts`, `test/roles/pi-role-runner.test.ts` | Optional-role schema, route, isolation, one-attempt, and disposal tests. |
| `test/evaluation/fixtures.test.ts`, `test/evaluation/evaluation-service.test.ts`, `test/evaluation/real-provider-evaluation.test.ts` | Fixture validation, offline metrics/reports, and consent-gated real-provider evaluation. |
| `test/e2e/operations-and-evaluation.test.ts` | Complete offline Layer 8 demonstration. |
| `test/fixtures/evaluation/layer-8-corpus.json`, `test/fixtures/evaluation/layer-8-cases.json` | Checked-in non-sensitive corpus/case truth for retrieval, grounding, and report metrics. |
| `README.md`, `docs/layer-8.md`, `package.json` | Install, privacy/retention, operations, evaluation consent, E2E, package, and release documentation/scripts. |

## Stable Layer 8 Interfaces

Add these declarations to `src/domain/contracts.ts`. Existing Layer 1–7 contracts retain their names and behavior.

```ts
export const HISTORY_RETENTION = {
  enabled: true,
  maxRuns: 500,
  maxAgeDays: 30,
  searchLimit: 50,
  detailTraceEventLimit: 256,
} as const;

export const HistoryConfigSchema = Type.Object({
  enabled: Type.Boolean(),
  maxRuns: Type.Literal(500),
  maxAgeDays: Type.Literal(30),
});
export type HistoryConfig = Static<typeof HistoryConfigSchema>;

export type HistoryRunStatus = AnswerStatus | "abstained";
export type HistoryRoleName = "trace_explanation" | "suggested_prompts";

export interface HistoryCitationReference {
  readonly ordinal: number;
  readonly evidenceId: EvidenceId;
  readonly documentId: DocumentId;
  readonly versionId: VersionId;
  readonly chunkId: ChunkId;
  readonly displayName: string;
  readonly lineStart: number;
  readonly lineEnd: number;
  readonly occurrence: number | undefined;
}

export interface DurableTraceEvent {
  readonly ordinal: number;
  readonly type: string;
  readonly elapsedMs: number;
  readonly code: string | undefined;
  readonly details: Readonly<Record<string, string | number | boolean>>;
}

export interface HistoryCompletionSnapshot {
  readonly queryRunId: QueryRunId;
  readonly question: string;
  readonly status: HistoryRunStatus;
  readonly renderedAnswer: string;
  readonly stableErrorCode: string | undefined;
  readonly startedAtMs: number;
  readonly completedAtMs: number;
  readonly elapsedMs: number;
  readonly trace: readonly DurableTraceEvent[];
  readonly roleAttempts: readonly RoleAttemptUsage[];
  readonly citations: readonly HistoryCitationReference[];
}

export interface HistorySummary {
  readonly queryRunId: QueryRunId;
  readonly status: HistoryRunStatus;
  readonly question: string;
  readonly completedAtMs: number;
  readonly elapsedMs: number;
  readonly stableErrorCode: string | undefined;
}

export interface HistoryDetail extends HistorySummary {
  readonly renderedAnswer: string;
  readonly trace: readonly DurableTraceEvent[];
  readonly roleAttempts: readonly RoleAttemptUsage[];
  readonly citations: readonly HistoryCitationReference[];
}

export interface HistorySearchResult extends HistorySummary {
  readonly match: "question" | "answer" | "both";
}

export const HistoryRunStatusSchema = Type.Union([
  AnswerStatusSchema,
  Type.Literal("abstained"),
]);
export const HistoryCitationReferenceSchema = Type.Object({
  ordinal: Type.Integer({ minimum: 0 }),
  evidenceId: Type.String({ minLength: 1 }),
  documentId: Type.String({ minLength: 1 }),
  versionId: Type.String({ minLength: 1 }),
  chunkId: Type.String({ minLength: 1 }),
  displayName: Type.String({ minLength: 1, maxLength: 256 }),
  lineStart: Type.Integer({ minimum: 1 }),
  lineEnd: Type.Integer({ minimum: 1 }),
  occurrence: Type.Optional(Type.Integer({ minimum: 1 })),
});
export const DurableTraceEventSchema = Type.Object({
  ordinal: Type.Integer({ minimum: 0 }),
  type: Type.String({ minLength: 1, maxLength: 128 }),
  elapsedMs: Type.Integer({ minimum: 0 }),
  code: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  details: Type.Record(Type.String({ minLength: 1, maxLength: 128 }), Type.Union([
    Type.String({ maxLength: 256 }), Type.Number(), Type.Boolean(),
  ])),
});
export const HistoryCompletionSnapshotSchema = Type.Object({
  queryRunId: Type.String({ minLength: 1 }),
  question: Type.String({ minLength: 1, maxLength: 4_000 }),
  status: HistoryRunStatusSchema,
  renderedAnswer: Type.String({ minLength: 1, maxLength: 64_000 }),
  stableErrorCode: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  startedAtMs: Type.Integer({ minimum: 0 }),
  completedAtMs: Type.Integer({ minimum: 0 }),
  elapsedMs: Type.Integer({ minimum: 0 }),
  trace: Type.Array(DurableTraceEventSchema, { maxItems: HISTORY_RETENTION.detailTraceEventLimit }),
  roleAttempts: Type.Array(RoleAttemptUsageSchema, { maxItems: 64 }),
  citations: Type.Array(HistoryCitationReferenceSchema, { maxItems: 96 }),
});

export interface HistoryStore {
  append(snapshot: HistoryCompletionSnapshot): Promise<void>;
  get(queryRunId: QueryRunId): Promise<HistoryDetail | undefined>;
  latest(): Promise<HistoryDetail | undefined>;
  list(limit: number, beforeCompletedAtMs?: number): Promise<readonly HistorySummary[]>;
  search(query: string, limit: number): Promise<readonly HistorySearchResult[]>;
  prune(nowMs: number): Promise<{ readonly deletedRuns: number }>;
  clear(): Promise<void>;
}

export interface OperationalReport {
  readonly generatedAtMs: number;
  readonly runCount: number;
  readonly statusCounts: Readonly<Record<HistoryRunStatus, number>>;
  readonly latencyMs: { readonly mean: number | undefined; readonly p50: number | undefined; readonly p95: number | undefined; };
  readonly costUsd: { readonly reportedRunCount: number; readonly total: number | undefined; readonly byRole: Readonly<Record<string, number>>; };
  readonly roles: readonly { readonly role: RoleName; readonly attempts: number; readonly failures: number; readonly meanLatencyMs: number | undefined; }[];
  readonly quality: EvaluationQualitySummary | undefined;
}

export interface EvaluationQualitySummary {
  readonly fixtureVersion: "layer-8-fixture-v1";
  readonly cases: number;
  readonly retrievalRecallAt8: number;
  readonly groundingPassRate: number;
  readonly expectedStatusAccuracy: number;
  readonly citationReferenceAccuracy: number;
}

export interface EvaluationCase {
  readonly id: string;
  readonly question: string;
  readonly expectedStatus: HistoryRunStatus;
  readonly expectedEvidenceChunkIds: readonly ChunkId[];
  readonly expectedGrounding: "published" | "abstained";
}

export interface EvaluationReport {
  readonly fixtureVersion: "layer-8-fixture-v1";
  readonly mode: "offline" | "real_provider";
  readonly generatedAtMs: number;
  readonly cases: readonly { readonly id: string; readonly status: HistoryRunStatus; readonly retrievedChunkIds: readonly ChunkId[]; readonly grounding: "published" | "abstained"; readonly citations: readonly ChunkId[]; readonly elapsedMs: number; readonly costUsd: number | undefined; }[];
  readonly quality: EvaluationQualitySummary;
  readonly costUsd: number | undefined;
  readonly latencyMs: { readonly mean: number; readonly p50: number; readonly p95: number; };
}
```

The Layer 8 role contracts in `src/roles/contracts.ts` are fixed as follows. They deliberately carry no source text, answer prose, prompts, paths, raw hashes, credentials, or provider payloads.

```ts
export const TraceExplanationInputSchema = Type.Object({
  queryRunId: Type.String({ minLength: 1 }),
  status: Type.String({ minLength: 1 }),
  elapsedMs: Type.Integer({ minimum: 0 }),
  stableErrorCode: Type.Optional(Type.String({ minLength: 1 })),
  events: Type.Array(Type.Object({
    type: Type.String({ minLength: 1 }),
    elapsedMs: Type.Integer({ minimum: 0 }),
    code: Type.Optional(Type.String({ minLength: 1 })),
  }), { maxItems: HISTORY_RETENTION.detailTraceEventLimit }),
});
export const TraceExplanationOutputSchema = Type.Object({
  summary: Type.String({ minLength: 1, maxLength: 800 }),
  stages: Type.Array(Type.Object({
    eventType: Type.String({ minLength: 1 }),
    outcome: Type.String({ minLength: 1, maxLength: 240 }),
  }), { minItems: 1, maxItems: 32 }),
});

export const SuggestedPromptsInputSchema = Type.Object({
  question: Type.String({ minLength: 1, maxLength: 4_000 }),
  status: Type.String({ minLength: 1 }),
  sources: Type.Array(Type.Object({
    displayName: Type.String({ minLength: 1, maxLength: 256 }),
  }), { maxItems: 8 }),
});
export const SuggestedPromptsOutputSchema = Type.Object({
  prompts: Type.Array(Type.String({ minLength: 1, maxLength: 240 }), { minItems: 1, maxItems: 4 }),
});
```

`validateTraceExplanationOutput(input, output)` must first call `Value.Check`, then require every `stages[].eventType` to occur in `input.events`, reject duplicate event types, and return `ARCHIVIST_ROLE_OUTPUT_INVALID` on every failure. `validateSuggestedPromptsOutput(input, output)` must first call `Value.Check`, then reject NFKC/lowercase/collapsed-whitespace duplicate prompts, a prompt equal to the original question after canonicalization, a prompt containing a newline, or prompt text claiming a source fact (a colon followed by a source name, `according to`, or `the corpus says`). It returns `ARCHIVIST_ROLE_OUTPUT_INVALID`; suggestions are never final answers.

### Task 1: Fix the Layer 8 contracts, retention policy, optional roles, and contained private layout

**Files:**

- Modify: `src/domain/contracts.ts`
- Modify: `src/config/config.ts`
- Modify: `src/config/layout.ts`
- Modify: `src/roles/contracts.ts`
- Modify: `src/roles/role-runner.ts`
- Create: `test/config/history-config.test.ts`
- Create: `test/config/private-history-layout.test.ts`
- Create: `test/roles/layer-8-role-contracts.test.ts`

**Interfaces:**

- Consumes: completed `RoleRunner`, `RoleRunOptions`, `RoleAttemptUsage`, `StableError`, `ArchivistLayout`, `AnswerStatus`, branded identifiers, and strict TOML parser.
- Produces: every declaration in **Stable Layer 8 Interfaces**, `layout.historyDbPath`, `layout.evaluationsDir`, `ensurePrivateHistoryPaths()`, optional Layer 8 role routes, `validateTraceExplanationOutput`, and `validateSuggestedPromptsOutput`.

- [ ] **Step 1: Write failing configuration, containment, and role-contract tests**

```ts
import { expect, it } from "vitest";
import { parseArchivistConfig } from "../../src/config/config.js";
import { HISTORY_RETENTION } from "../../src/domain/contracts.js";

it("pins the documented local retention policy and leaves Layer 8 routes optional", () => {
  const config = parseArchivistConfig({});
  expect(config.history).toEqual(HISTORY_RETENTION);
  expect(config.roles.traceExplanation).toBeUndefined();
  expect(config.roles.suggestedPrompts).toBeUndefined();
  expect(() => parseArchivistConfig({ history: { enabled: true, maxRuns: 100, maxAgeDays: 30 } }))
    .toThrowObject({ code: "ARCHIVIST_CONFIG_INVALID" });
});
```

```ts
import { expect, it } from "vitest";
import { lstat, symlink } from "node:fs/promises";
import { temporaryLayout } from "../helpers.js";

it("rejects a history path that escapes home through a symlink", async () => {
  const layout = await temporaryLayout();
  await symlink("/tmp", layout.evaluationsDir, "dir");
  await expect(layout.ensurePrivateHistoryPaths())
    .rejects.toMatchObject({ code: "ARCHIVIST_PRIVATE_PATH_UNSAFE" });
  await expect(lstat(layout.evaluationsDir)).resolves.toMatchObject({ isSymbolicLink: expect.any(Function) });
});
```

```ts
import { expect, it } from "vitest";
import { validateSuggestedPromptsOutput, validateTraceExplanationOutput } from "../../src/roles/contracts.js";

it("allows only trace-backed explanations and non-factual unique prompt suggestions", () => {
  expect(validateTraceExplanationOutput({ queryRunId: "run_a", status: "grounded", elapsedMs: 12, events: [{ type: "search_completed", elapsedMs: 4 }] }, {
    summary: "Search and validation completed.", stages: [{ eventType: "search_completed", outcome: "Completed." }],
  })).toMatchObject({ ok: true });
  expect(validateSuggestedPromptsOutput({ question: "What is required?", status: "grounded", sources: [] }, {
    prompts: ["According to Guide: what is required?"],
  })).toMatchObject({ ok: false, error: { code: "ARCHIVIST_ROLE_OUTPUT_INVALID" } });
});
```

- [ ] **Step 2: Run focused tests to verify they fail**

Run: `npm test -- test/config/history-config.test.ts test/config/private-history-layout.test.ts test/roles/layer-8-role-contracts.test.ts`

Expected: FAIL because Layer 8 retention/configuration, contained history paths, and Layer 8 role schemas do not exist.

- [ ] **Step 3: Add fixed configuration, contracts, and private path enforcement**

Add the declarations in **Stable Layer 8 Interfaces** verbatim. Extend `RoleName` with exactly `"trace_explanation" | "suggested_prompts"`; preserve every completed role name. Add these optional configuration properties without writing provider/model/thinking defaults into a new home configuration:

```ts
export const OptionalLayer8RolesSchema = Type.Object({
  traceExplanation: Type.Optional(SpecialistRoleRouteSchema),
  suggestedPrompts: Type.Optional(SpecialistRoleRouteSchema),
});
```

`parseArchivistConfig({})` must add `history: HISTORY_RETENTION`. If `[history]` is supplied, it must TypeBox-validate exactly `{ enabled, maxRuns: 500, maxAgeDays: 30 }`; a changed retention value fails startup with `ARCHIVIST_CONFIG_INVALID`. A supplied Layer 8 route must have non-empty provider/model and a supported explicit thinking level. Missing routes remain `undefined`; no main-agent or specialist route is copied as a substitute.

In `ArchivistLayout`, define only contained paths using existing layout joins:

```ts
readonly historyDbPath = join(this.corpusDir, "history.sqlite3");
readonly evaluationsDir = join(this.home, "data", "evaluations");
```

Implement `ensurePrivateHistoryPaths(): Promise<void>` to create `data`, `corpora`, `default`, and `evaluations` in parent-first order with `mkdir(path, { recursive: true, mode: 0o700 })`. For each existing component from `home` to the target, use `lstat`; reject symlinks, non-directories, a uid other than `process.getuid()` when `getuid` exists, or `stat.mode & 0o077 !== 0` with `ARCHIVIST_PRIVATE_PATH_UNSAFE`. Do not call `realpath` as a substitute for this component-by-component check. `assertPrivateFile(path)` must reject a symlink, non-file, foreign uid, or `mode & 0o077 !== 0`; create a missing file with `open(path, "wx", 0o600)`, close it, then recheck it. The history store will call this helper for the database and any SQLite sibling which exists after open.

Add `ROLE_DEFINITIONS` entries exactly as follows and keep their route resolution optional:

```ts
trace_explanation: {
  name: "trace_explanation",
  promptPath: "resources/roles/trace-explanation-v1.md",
  promptVersion: "trace-explanation-v1",
  submissionTool: "submit_role_result",
},
suggested_prompts: {
  name: "suggested_prompts",
  promptPath: "resources/roles/suggested-prompts-v1.md",
  promptVersion: "suggested-prompts-v1",
  submissionTool: "submit_role_result",
},
```

Implement both validators exactly as defined after the role schemas. The trace validator must return no generated explanation on failure; the service in Task 4 owns fallback. The prompt validator must not inspect source text because it is never supplied.

- [ ] **Step 4: Run focused tests and strict typecheck**

Run: `npm test -- test/config/history-config.test.ts test/config/private-history-layout.test.ts test/roles/layer-8-role-contracts.test.ts && npm run typecheck`

Expected: only the chosen 500-run/30-day policy validates; optional routes remain absent rather than inheriting another route; symlink/unsafe paths fail closed; trace-backed structured output and safe suggestions validate; strict TypeScript passes.

- [ ] **Step 5: Commit the Layer 8 privacy/configuration boundary**

```bash
git add src/domain/contracts.ts src/config/config.ts src/config/layout.ts src/roles/contracts.ts src/roles/role-runner.ts test/config/history-config.test.ts test/config/private-history-layout.test.ts test/roles/layer-8-role-contracts.test.ts
git commit -m "feat: define private history and operations contracts"
```

### Task 2: Migrate and implement the private SQLite history store with deterministic pruning

**Files:**

- Create: `src/storage/history-migrations.ts`
- Create: `src/history/sqlite-history-store.ts`
- Create: `test/storage/history-migrations.test.ts`
- Create: `test/history/sqlite-history-store.test.ts`
- Modify: `test/helpers.ts`

**Interfaces:**

- Consumes: Task 1 layout/private-file helpers, `HistoryStore`, `HistoryCompletionSnapshot`, `RoleAttemptUsage`, `HistoryCitationReference`, and Node `node:sqlite`.
- Produces: `SqliteHistoryStore.open(layout, config, clock)`, transactional `HistoryStore` methods, schema migration `8`, and no raw evidence/quote persistence.

- [ ] **Step 1: Write failing migration, redaction, pruning, and destructive-clear tests**

```ts
import { expect, it } from "vitest";
import { SqliteHistoryStore } from "../../src/history/sqlite-history-store.js";
import { historySnapshot, temporaryLayout } from "../helpers.js";

it("migrates an empty private database and stores references without evidence or quote text", async () => {
  const layout = await temporaryLayout();
  const store = await SqliteHistoryStore.open(layout, { now: () => 1_725_000_000_000 });
  await store.append(historySnapshot({ question: "private question", renderedAnswer: "Rendered answer", quote: "private evidence quote" }));
  const detail = await store.get("run_1");
  expect(detail).toMatchObject({ question: "private question", renderedAnswer: "Rendered answer", citations: [{ displayName: "guide.md", lineStart: 2, lineEnd: 3 }] });
  expect(JSON.stringify(detail)).not.toContain("private evidence quote");
  expect(await store.schemaVersionsForTest()).toEqual([8]);
});

it("prunes rows older than 30 days and retains only the newest 500 runs", async () => {
  const layout = await temporaryLayout();
  const now = 1_725_000_000_000;
  const store = await SqliteHistoryStore.open(layout, { now: () => now });
  await store.append(historySnapshot({ queryRunId: "old", completedAtMs: now - 31 * 86_400_000 }));
  for (let index = 0; index < 501; index += 1) await store.append(historySnapshot({ queryRunId: `run_${index}`, completedAtMs: now - index }));
  expect(await store.prune(now)).toEqual({ deletedRuns: 2 });
  expect(await store.list(500)).toHaveLength(500);
  await store.clear();
  expect(await store.list(1)).toEqual([]);
});
```

- [ ] **Step 2: Run focused tests to verify they fail**

Run: `npm test -- test/storage/history-migrations.test.ts test/history/sqlite-history-store.test.ts`

Expected: FAIL with module-not-found errors for the Layer 8 migration runner and SQLite history store.

- [ ] **Step 3: Implement schema version 8 and the narrow history repository**

`src/storage/history-migrations.ts` must run `BEGIN IMMEDIATE`, create `history_schema_migrations(version INTEGER PRIMARY KEY, applied_at_ms INTEGER NOT NULL)`, and apply the following migration only when version `8` is absent. Store event details and role usage as validated JSON strings; all rows reconstruct through TypeBox checks before leaving the repository.

```sql
CREATE TABLE history_runs (
  query_run_id TEXT PRIMARY KEY,
  question TEXT NOT NULL,
  rendered_answer TEXT NOT NULL,
  status TEXT NOT NULL,
  stable_error_code TEXT,
  started_at_ms INTEGER NOT NULL,
  completed_at_ms INTEGER NOT NULL,
  elapsed_ms INTEGER NOT NULL CHECK(elapsed_ms >= 0)
);
CREATE INDEX history_runs_completed_idx ON history_runs(completed_at_ms DESC, query_run_id DESC);

CREATE TABLE history_trace_events (
  query_run_id TEXT NOT NULL REFERENCES history_runs(query_run_id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  elapsed_ms INTEGER NOT NULL CHECK(elapsed_ms >= 0),
  stable_error_code TEXT,
  details_json TEXT NOT NULL,
  PRIMARY KEY(query_run_id, ordinal)
);

CREATE TABLE history_role_attempts (
  query_run_id TEXT NOT NULL REFERENCES history_runs(query_run_id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  role TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  thinking_level TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  attempt INTEGER NOT NULL CHECK(attempt >= 1),
  max_attempts INTEGER NOT NULL CHECK(max_attempts >= 1),
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_write_tokens INTEGER,
  cost_usd REAL,
  latency_ms INTEGER NOT NULL CHECK(latency_ms >= 0),
  outcome TEXT NOT NULL,
  retry_reason TEXT,
  stable_error_code TEXT,
  PRIMARY KEY(query_run_id, ordinal)
);

CREATE TABLE history_citation_refs (
  query_run_id TEXT NOT NULL REFERENCES history_runs(query_run_id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  evidence_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  chunk_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  line_start INTEGER NOT NULL CHECK(line_start >= 1),
  line_end INTEGER NOT NULL CHECK(line_end >= line_start),
  occurrence INTEGER,
  PRIMARY KEY(query_run_id, ordinal)
);
```

Open the database only after `layout.ensurePrivateHistoryPaths()` and `assertPrivateFile(historyDbPath)`. Set `PRAGMA foreign_keys = ON`, `PRAGMA journal_mode = WAL`, and `PRAGMA secure_delete = ON`; after each pragma/open/migration, check `history.sqlite3`, `history.sqlite3-wal`, `history.sqlite3-shm`, and `history.sqlite3-journal` when present with `assertPrivateFile`. On migration error, roll back and return `ARCHIVIST_HISTORY_MIGRATION_FAILED` without using another database.

`append(snapshot)` must TypeBox-check the snapshot, reject an existing run ID with `ARCHIVIST_HISTORY_DUPLICATE_RUN`, insert the run and dependent rows in one `BEGIN IMMEDIATE` transaction, and call `prune(clock.now())` after commit. Do not serialize `GroundedAnswer`, citation quote, evidence text, trace input, trace output, or `Error`. `get`, `latest`, and `list` sort `completed_at_ms DESC, query_run_id DESC`; `list` permits only integer `1..50` and an optional integer cursor. `search` uses `LOWER(question) LIKE ? ESCAPE '\\' OR LOWER(rendered_answer) LIKE ? ESCAPE '\\'`, escapes `%`, `_`, and `\\`, caps query length at 240 and result count at 50, and derives `match` from both fields in TypeScript. The 500-run cap makes this deterministic scan acceptable and avoids an FTS table duplicating sensitive content.

`prune(nowMs)` calculates `cutoff = nowMs - 30 * 86_400_000`, deletes all rows with `completed_at_ms < cutoff`, then deletes every run beyond the newest 500 in the same transaction. If any row was deleted, execute `PRAGMA wal_checkpoint(TRUNCATE)` and `VACUUM` after commit. `clear()` deletes all four data tables in one transaction, checkpoints, and vacuums. It must not delete or recreate the database file, preserving mode checks and migration state.

- [ ] **Step 4: Run SQLite history tests and strict typecheck**

Run: `npm test -- test/storage/history-migrations.test.ts test/history/sqlite-history-store.test.ts && npm run typecheck`

Expected: a fresh database contains only migration `8`; history detail has no evidence/quote text; 31-day-old and overflow records prune deterministically; clear removes records while preserving a valid private database; strict TypeScript passes.

- [ ] **Step 5: Commit durable private history storage**

```bash
git add src/storage/history-migrations.ts src/history/sqlite-history-store.ts test/storage/history-migrations.test.ts test/history/sqlite-history-store.test.ts test/helpers.ts
git commit -m "feat: persist private query history in sqlite"
```

### Task 3: Capture completed runs after validation and preserve answers when logging fails

**Files:**

- Create: `src/history/history-service.ts`
- Modify: `src/evidence/publication.ts`
- Modify: `src/grounding/grounding-workflow.ts`
- Modify: `src/trace/trace.ts`
- Modify: `src/app/container.ts`
- Modify: `src/pi/runtime.ts`
- Create: `test/history/history-service.test.ts`
- Modify: `test/trace/trace.test.ts`
- Modify: `test/helpers.ts`

**Interfaces:**

- Consumes: Task 2 `HistoryStore`, completed validated publication/grounding outcomes, `RunEvidenceStore` resolved citation metadata, process-local trace store, and final Pi rendering boundary.
- Produces: `HistoryService.recordCompletedRun()`, `HistoryAppendResult`, the `history_append_failed` trace event, and a final-answer warning that cannot suppress validated content.

- [ ] **Step 1: Write failing completion and append-failure tests**

```ts
import { expect, it } from "vitest";
import { makeOfflineContainer, groundedDraft } from "../helpers.js";

it("persists only a redacted completion snapshot after grounding has published", async () => {
  const app = await makeOfflineContainer();
  const result = await app.grounding.submit(await groundedDraft(app));
  const rendered = await app.runtime.renderFinal(result);
  expect(rendered).not.toContain("history record was not saved");
  const detail = await app.history.get("run_1");
  expect(detail).toMatchObject({ status: "grounded", citations: [{ chunkId: "chunk_a", displayName: "guide.md" }] });
  expect(JSON.stringify(detail)).not.toContain(app.evidenceText);
  expect(JSON.stringify(detail)).not.toContain("Exact evidence is required.");
});

it("warns but still renders an already validated answer when history append fails", async () => {
  const app = await makeOfflineContainer({ historyAppendError: "ARCHIVIST_HISTORY_IO_FAILED" });
  const result = await app.grounding.submit(await groundedDraft(app));
  const rendered = await app.runtime.renderFinal(result);
  expect(rendered).toContain("Source: guide.md");
  expect(rendered).toContain("Warning: the answer was validated, but its history record was not saved.");
  expect(app.traces.last()?.events).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: "history_append_failed", code: "ARCHIVIST_HISTORY_IO_FAILED" }),
  ]));
});
```

- [ ] **Step 2: Run focused tests to verify they fail**

Run: `npm test -- test/history/history-service.test.ts test/trace/trace.test.ts`

Expected: FAIL because publication/grounding has no durable completion seam and trace events do not represent a history append failure.

- [ ] **Step 3: Add the post-validation, fail-open logging seam**

Add this result to `src/history/history-service.ts`:

```ts
export type HistoryAppendResult =
  | { readonly saved: true }
  | { readonly saved: false; readonly error: StableError };

export class HistoryService {
  async recordCompletedRun(queryRunId: QueryRunId, renderedAnswer: string): Promise<HistoryAppendResult> {
    const snapshot = await this.createCompletionSnapshot(queryRunId, renderedAnswer);
    if (!Value.Check(HistoryCompletionSnapshotSchema, snapshot)) {
      return { saved: false, error: stable("ARCHIVIST_HISTORY_SNAPSHOT_INVALID") };
    }
    try {
      await this.store.append(snapshot);
      return { saved: true };
    } catch (error) {
      return { saved: false, error: toStableError(error, "ARCHIVIST_HISTORY_IO_FAILED") };
    }
  }
}
```

`recordCompletedRun` may be called only after the completed Layer 6/7 publication gate has rendered its accepted result or final claim-free response. It obtains question/start/deadline/status and the redacted process trace from application-owned run state, resolves each accepted final citation to `{ evidenceId, documentId, versionId, chunkId, displayName, lineStart, lineEnd, occurrence }`, and copies existing `RoleAttemptUsage` records. It constructs no citation quote and no evidence text. For `no_evidence`, `retrieval_error`, and Layer 6 claim-free `weak_evidence` abstentions, citations are `[]`. Validate the snapshot before calling `HistoryStore.append`.

Modify the single final rendering path so it calls `recordCompletedRun` exactly once after deterministic citation validation and, when applicable, completed grounding review. A history append success appends `history_append_succeeded` with only `runId`, elapsed milliseconds, and record counts. Catch only a normalized `StableError` from history; append `history_append_failed` with `{ code, elapsedMs }`, leave the published/abstained status unchanged, and pass `historyWarning: true` to the renderer. Do not invoke an embedding, role, recovery, alternate storage path, or unbounded retry.

In `src/pi/runtime.ts`, append the exact warning string from Global Constraints after the already-rendered final output when `historyWarning` is true. The terminating tool result remains successful for a published validated answer and remains the existing terminating abstention result for a withheld answer; the warning is informational and must not change its stable error code. Ensure `renderFinal` does not call history for process-local correction attempts, free-form assistant text, malformed tool input, invalid citation drafts, or an unfinished query.

Define `history_append_succeeded` and `history_append_failed` as TypeBox-validated trace variants. Their only fields are opaque run ID, `eventCount`, `roleAttemptCount`, `citationReferenceCount`, `elapsedMs`, and optional stable `code`. The trace renderer must never serialize a history snapshot.

- [ ] **Step 4: Run completion, trace, and full offline regression tests**

Run: `npm test -- test/history/history-service.test.ts test/trace/trace.test.ts && npm test && npm run typecheck`

Expected: only terminal validated outcomes become durable records; stored data omits raw evidence/quotes; an injected append failure adds the exact warning while the validated answer and source line render unchanged; all ordinary tests remain offline.

- [ ] **Step 5: Commit durable completion logging**

```bash
git add src/history/history-service.ts src/evidence/publication.ts src/grounding/grounding-workflow.ts src/trace/trace.ts src/app/container.ts src/pi/runtime.ts test/history/history-service.test.ts test/trace/trace.test.ts test/helpers.ts
git commit -m "feat: save completed runs without blocking answers"
```

### Task 4: Add deterministic history operations, reports, and `explain_last_run` fallback

**Files:**

- Create: `src/history/trace-explanation.ts`
- Create: `src/history/history-tools.ts`
- Modify: `src/pi/tools.ts`
- Modify: `src/app/container.ts`
- Create: `test/history/trace-explanation.test.ts`
- Create: `test/history/history-tools.test.ts`
- Modify: `test/helpers.ts`

**Interfaces:**

- Consumes: Task 2 `HistoryStore`, Task 3 `HistoryService`, completed `RoleRunner`, Task 1 trace role validator, and existing Pi `defineTool` conventions.
- Produces: history list/detail/search/report/clear tool handlers, deterministic `renderTraceExplanation`, and optional `trace_explanation` invocation with mandatory fallback.

- [ ] **Step 1: Write failing tool and deterministic-fallback tests**

```ts
import { expect, it } from "vitest";
import { makeOfflineContainer, historySnapshot } from "../helpers.js";

it("lists, finds, and redacts durable history detail through bounded opaque-ID tools", async () => {
  const app = await makeOfflineContainer();
  await app.history.append(historySnapshot({ queryRunId: "run_a", question: "How is evidence checked?", renderedAnswer: "Evidence is checked." }));
  const listed = await app.historyTools.listHistory({ limit: 10 });
  const found = await app.historyTools.searchHistory({ query: "evidence", limit: 10 });
  const detail = await app.historyTools.showHistory({ queryRunId: "run_a" });
  expect(listed.items).toHaveLength(1);
  expect(found.items[0]).toMatchObject({ queryRunId: "run_a", match: "both" });
  expect(JSON.stringify(detail)).not.toContain("private evidence quote");
});

it("uses a deterministic explanation when the optional role has no route or fails", async () => {
  const app = await makeOfflineContainer({ traceExplanationError: "ARCHIVIST_ROLE_NOT_CONFIGURED" });
  await app.history.append(historySnapshot({ queryRunId: "run_a", trace: [{ ordinal: 0, type: "search_completed", elapsedMs: 4, code: undefined, details: {} }] }));
  await expect(app.historyTools.explainLastRun({})).resolves.toMatchObject({
    mode: "deterministic", roleErrorCode: "ARCHIVIST_ROLE_NOT_CONFIGURED",
    text: "Run run_a completed with grounded status in 12 ms. search_completed: completed in 4 ms.",
  });
});

it("requires explicit confirmation before clearing all durable history", async () => {
  const app = await makeOfflineContainer();
  await app.history.append(historySnapshot());
  await expect(app.historyTools.clearHistory({ confirmed: false })).resolves.toMatchObject({ outcome: "confirmation_required" });
  await expect(app.historyTools.clearHistory({ confirmed: true })).resolves.toMatchObject({ outcome: "cleared" });
  await expect(app.history.list(1)).resolves.toEqual([]);
});
```

- [ ] **Step 2: Run focused tests to verify they fail**

Run: `npm test -- test/history/trace-explanation.test.ts test/history/history-tools.test.ts`

Expected: FAIL because no Layer 8 history tool service or deterministic explanation renderer exists.

- [ ] **Step 3: Implement bounded history tools, report aggregation, and role fallback**

Export these TypeBox request schemas from `src/history/history-tools.ts` and expose them with `defineTool` in `src/pi/tools.ts`:

```ts
export const ListHistoryInputSchema = Type.Object({
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: HISTORY_RETENTION.searchLimit })),
  beforeCompletedAtMs: Type.Optional(Type.Integer({ minimum: 0 })),
});
export const ShowHistoryInputSchema = Type.Object({ queryRunId: Type.String({ minLength: 1, maxLength: 128 }) });
export const SearchHistoryInputSchema = Type.Object({
  query: Type.String({ minLength: 1, maxLength: 240 }),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: HISTORY_RETENTION.searchLimit })),
});
export const HistoryReportInputSchema = Type.Object({
  sinceCompletedAtMs: Type.Optional(Type.Integer({ minimum: 0 })),
});
export const ClearHistoryInputSchema = Type.Object({ confirmed: Type.Boolean() });
```

`list_history`, `show_history`, and `search_history` return only the interfaces in Task 1. `show_history` renders answer text, status, elapsed time, stable code, source display name/line range, redacted event names/counts/codes, and role accounting; it must not reconstruct a quote or look up evidence. Unknown run IDs return `ARCHIVIST_HISTORY_NOT_FOUND`. `search_history` returns no answer body, is case-insensitive literal substring search, and never exposes SQLite syntax or an SQL error. `clear_history({ confirmed: false })` returns `{ outcome: "confirmation_required" }` without calling the store; `{ confirmed: true }` clears then returns `{ outcome: "cleared" }` and records only a process-local `history_cleared` count event.

Implement `buildOperationalReport(records, quality)` with these exact calculations: status counts include every `HistoryRunStatus`; mean is arithmetic mean rounded to integer milliseconds; `p50` is the lower median at index `floor((n - 1) * 0.50)` of ascending values; `p95` is index `ceil(n * 0.95) - 1`; `costUsd.total` is `undefined` when zero stored attempts report cost, otherwise the exact sum; `byRole` includes only roles with reported cost; role failure is `outcome === "role_error"`; a missing quality artifact returns `quality: undefined`. `history_report` reads at most 500 records after the optional UTC timestamp and returns this report without writing one.

Implement `renderTraceExplanation(detail)` exactly: first line is `Run ${detail.queryRunId} completed with ${detail.status} status in ${detail.elapsedMs} ms.`; for each trace event in ordinal order append `${event.type}: ${event.code ?? "completed"} in ${event.elapsedMs} ms.`; append `Stable code: ${detail.stableErrorCode}.` only when present. It may display no details object and no question/answer/source. `explain_last_run({})` loads `HistoryStore.latest()`; no history returns `ARCHIVIST_HISTORY_EMPTY`. Build the `TraceExplanationInputSchema` projection, then call `roles.run("trace_explanation", input, { deadlineMs: now + 10_000, maxAttempts: 1 })` only when the explicit route exists. On successful valid output, return `{ mode: "role", summary, stages }`. On absent route, role failure, deadline, malformed output, invalid semantic output, or role session construction failure, return `{ mode: "deterministic", text: renderTraceExplanation(detail), roleErrorCode }`. This fallback is required, does not invoke a second role, and does not alter durable history.

Retain and re-register the existing corpus administration tools with their completed handlers. Their Layer 8 rendered help must state: `remove_documents` and `rebuild_corpus` require `{ confirmed: true }`; `corpus_status`, `list_documents`, and `inspect_document` are read-only; none exposes a managed or original path. Do not add a destructive whole-corpus tool.

- [ ] **Step 4: Run history-tool tests and complete offline regression verification**

Run: `npm test -- test/history/trace-explanation.test.ts test/history/history-tools.test.ts && npm test && npm run typecheck`

Expected: list/detail/search return bounded redacted local history; report math is deterministic; explicit clear confirmation works; missing/failed optional explanation produces the exact deterministic text; existing corpus administration retains its confirmation fence; all tests pass offline.

- [ ] **Step 5: Commit operational history tools and fallback**

```bash
git add src/history/trace-explanation.ts src/history/history-tools.ts src/pi/tools.ts src/app/container.ts test/history/trace-explanation.test.ts test/history/history-tools.test.ts test/helpers.ts
git commit -m "feat: add history operations and trace explanation"
```

### Task 5: Add isolated best-effort suggested prompts and trace-explanation role resources

**Files:**

- Modify: `src/roles/pi-role-runner.ts`
- Modify: `src/history/history-tools.ts`
- Create: `resources/roles/trace-explanation-v1.md`
- Create: `resources/roles/suggested-prompts-v1.md`
- Modify: `test/roles/pi-role-runner.test.ts`
- Modify: `test/history/history-tools.test.ts`
- Modify: `test/helpers.ts`

**Interfaces:**

- Consumes: Task 1 role definitions/contracts, Task 4 `HistoryTools`, completed generic isolated role runner, and persisted redacted citation references.
- Produces: one-attempt optional role runs, `suggest_follow_up_prompts`, and bundled versioned role prompts.

- [ ] **Step 1: Write failing isolation and best-effort tests**

```ts
import { expect, it } from "vitest";
import { PiRoleRunner } from "../../src/roles/pi-role-runner.js";
import { scriptedRoleFactory } from "../helpers.js";

it("runs each optional Layer 8 role in a fresh single-tool session with one attempt", async () => {
  const factory = scriptedRoleFactory([
    { submission: { summary: "Search completed.", stages: [{ eventType: "search_completed", outcome: "Completed." }] } },
    { submission: { prompts: ["Which source should I inspect next?"] } },
  ]);
  const runner = new PiRoleRunner(factory, {
    traceExplanation: { provider: "test", model: "trace", thinkingLevel: "off" },
    suggestedPrompts: { provider: "test", model: "suggest", thinkingLevel: "off" },
  });
  await runner.run("trace_explanation", { queryRunId: "run_a", status: "grounded", elapsedMs: 1, events: [{ type: "search_completed", elapsedMs: 1 }] }, { deadlineMs: Date.now() + 10_000, maxAttempts: 1 });
  await runner.run("suggested_prompts", { question: "What is required?", status: "grounded", sources: [] }, { deadlineMs: Date.now() + 10_000, maxAttempts: 1 });
  expect(factory.sessions).toHaveLength(2);
  expect(factory.sessions.every((session) => session.tools.join(",") === "submit_role_result" && session.disposed)).toBe(true);
  expect(factory.sessions.every((session) => !session.userInteractionEnabled && !session.resourceDiscoveryEnabled)).toBe(true);
});
```

```ts
import { expect, it } from "vitest";
import { makeOfflineContainer, historySnapshot } from "../helpers.js";

it("returns no suggestions rather than failing a completed run when its optional role is unavailable", async () => {
  const app = await makeOfflineContainer({ suggestedPromptsError: "ARCHIVIST_ROLE_AUTH_REQUIRED" });
  await app.history.append(historySnapshot({ citations: [{ ordinal: 0, evidenceId: "ev_a", documentId: "doc_a", versionId: "ver_a", chunkId: "chunk_a", displayName: "guide.md", lineStart: 1, lineEnd: 1, occurrence: undefined }] }));
  await expect(app.historyTools.suggestFollowUpPrompts({ queryRunId: "run_1" })).resolves.toEqual({
    prompts: [], unavailable: true, code: "ARCHIVIST_ROLE_AUTH_REQUIRED",
  });
});
```

- [ ] **Step 2: Run focused tests to verify they fail**

Run: `npm test -- test/roles/pi-role-runner.test.ts test/history/history-tools.test.ts`

Expected: FAIL because the generic runner does not yet register Layer 8 schemas/routes and no suggestions tool exists.

- [ ] **Step 3: Implement exact optional-role behavior and prompts**

Extend the completed `PiRoleRunner` registry to select the two Task 1 schemas and route keys. Both calls must use `maxAttempts: 1`; the runner must reject attempts greater than one before session construction with `ARCHIVIST_ROLE_ATTEMPT_LIMIT_INVALID`. A route absent from configuration returns `ARCHIVIST_ROLE_NOT_CONFIGURED`, creates no session, and never checks a default/another route. Retain the completed exact-model/thinking checks, `SessionManager.inMemory`, no-discovery loader, `noTools: "all"`, one `submit_role_result` tool, provider usage capture, and `finally` disposal.

Write `resources/roles/trace-explanation-v1.md` with these exact rules: submit exactly once through `submit_role_result`; emit no assistant prose; summarize only listed event types, durations, statuses, and stable codes; every stage `eventType` must be listed in the input; do not infer a cause, restate question/answer/evidence, disclose a path/credential/ID, use a tool other than submission, or interact with the user.

Write `resources/roles/suggested-prompts-v1.md` with these exact rules: submit exactly once through `submit_role_result`; emit no assistant prose; return one to four short next-question prompts; suggestions must be questions, must not claim facts, must not quote or name a source, must not repeat the original question, must not include a newline, and must use only the supplied question/status/friendly source labels; do not use a filesystem, corpus, history, role, or user-interaction tool.

Implement `suggestFollowUpPrompts({ queryRunId })`: load the durable detail; unknown run is `ARCHIVIST_HISTORY_NOT_FOUND`; reject a detail whose status is not `grounded`, `partial`, or `weak_evidence` with `{ prompts: [], unavailable: false }`; reduce citation references to first-seen `{ displayName }` values capped at eight because history intentionally does not retain raw heading text; invoke the optional role once with the stored question/status/sources. Successful semantic output returns `{ prompts, unavailable: false }`. Any absent route/role error/schema failure returns `{ prompts: [], unavailable: true, code }` and appends a process-local `suggested_prompts_unavailable` event with only code/duration/count. Suggestions are not stored in history and must not be automatically appended to an answer.

- [ ] **Step 4: Run optional-role tests and full ordinary suite**

Run: `npm test -- test/roles/pi-role-runner.test.ts test/history/history-tools.test.ts && npm test && npm run typecheck`

Expected: both roles use fresh disposed submission-only sessions with one attempt; no configured route creates no session; unavailable suggestions produce the exact empty result; all ordinary tests remain offline.

- [ ] **Step 5: Commit optional operational roles**

```bash
git add src/roles/pi-role-runner.ts src/history/history-tools.ts resources/roles/trace-explanation-v1.md resources/roles/suggested-prompts-v1.md test/roles/pi-role-runner.test.ts test/history/history-tools.test.ts test/helpers.ts
git commit -m "feat: add best effort operational roles"
```

### Task 6: Add checked-in retrieval/grounding fixtures and deterministic quality, cost, and latency reports

**Files:**

- Create: `test/fixtures/evaluation/layer-8-corpus.json`
- Create: `test/fixtures/evaluation/layer-8-cases.json`
- Create: `src/evaluation/fixtures.ts`
- Create: `src/evaluation/report.ts`
- Create: `src/evaluation/evaluation-service.ts`
- Create: `test/evaluation/fixtures.test.ts`
- Create: `test/evaluation/evaluation-service.test.ts`
- Modify: `src/history/history-service.ts`
- Modify: `test/helpers.ts`

**Interfaces:**

- Consumes: Task 1 evaluation interfaces, completed fake application container, Layer 4 issued evidence, Layer 6 grounding outcomes, Task 4 operational report math, and contained `layout.evaluationsDir`.
- Produces: validated fixture loader, offline evaluation report, `npm run eval:offline` service contract, and immutable quality metrics.

- [ ] **Step 1: Write failing fixture and metric tests**

```ts
import { expect, it } from "vitest";
import { loadEvaluationFixtures } from "../../src/evaluation/fixtures.js";
import { runOfflineEvaluation } from "../../src/evaluation/evaluation-service.js";
import { temporaryLayout } from "../helpers.js";

it("loads non-sensitive fixture truth and calculates retrieval, grounding, status, and citation metrics", async () => {
  const fixtures = await loadEvaluationFixtures();
  expect(fixtures.version).toBe("layer-8-fixture-v1");
  const report = await runOfflineEvaluation(await temporaryLayout(), fixtures);
  expect(report.quality).toEqual({
    fixtureVersion: "layer-8-fixture-v1", cases: 4, retrievalRecallAt8: 1,
    groundingPassRate: 0.75, expectedStatusAccuracy: 1, citationReferenceAccuracy: 1,
  });
  expect(report.latencyMs).toEqual({ mean: 12, p50: 12, p95: 18 });
  expect(report.costUsd).toBeUndefined();
});
```

- [ ] **Step 2: Run focused tests to verify they fail**

Run: `npm test -- test/evaluation/fixtures.test.ts test/evaluation/evaluation-service.test.ts`

Expected: FAIL because Layer 8 fixture loading, evaluation orchestration, and report calculations do not exist.

- [ ] **Step 3: Add exact fixtures and deterministic report calculation**

Create `test/fixtures/evaluation/layer-8-corpus.json` as this checked-in non-sensitive corpus:

```json
{
  "version": "layer-8-fixture-v1",
  "documents": [
    { "name": "evidence-guide.md", "text": "# Evidence\nEvery factual claim requires an exact quote from issued evidence." },
    { "name": "retention-guide.md", "text": "# Retention\nHistory retains the newest five hundred completed runs for thirty days." }
  ]
}
```

Create `test/fixtures/evaluation/layer-8-cases.json` as this checked-in truth file:

```json
{
  "version": "layer-8-fixture-v1",
  "cases": [
    { "id": "grounded-evidence", "question": "What must a factual claim include?", "expectedStatus": "grounded", "expectedEvidenceChunkIds": ["fixture_evidence"], "expectedGrounding": "published" },
    { "id": "partial-retention", "question": "How long and how many history runs are retained?", "expectedStatus": "partial", "expectedEvidenceChunkIds": ["fixture_retention"], "expectedGrounding": "published" },
    { "id": "weak-overreach", "question": "Does retention guarantee regulatory compliance?", "expectedStatus": "weak_evidence", "expectedEvidenceChunkIds": ["fixture_retention"], "expectedGrounding": "abstained" },
    { "id": "absent", "question": "Which PDF parser is used?", "expectedStatus": "no_evidence", "expectedEvidenceChunkIds": [], "expectedGrounding": "published" }
  ]
}
```

`loadEvaluationFixtures()` must read only those two project-relative paths, TypeBox-check the exact version and bounds (two documents, four cases, case IDs unique, expected evidence IDs unique per case), and reject a malformed fixture with `ARCHIVIST_EVALUATION_FIXTURE_INVALID`. Do not allow a caller-provided fixture path.

`runOfflineEvaluation(layout, fixtures)` must create a fake-only container, import the fixture documents into its temporary managed source, execute all four cases with deterministic scripted retrieval/synthesis/grounding outcomes, and build an `EvaluationReport`. For each case, retrieval recall is `|expected ∩ retrieved[:8]| / |expected|`, with an empty expected set scoring `1`; grounding pass rate is `grounding === expectedGrounding`; expected status accuracy is equality; citation reference accuracy requires every published citation chunk ID to occur in `expectedEvidenceChunkIds`, with a no-citation expected case scoring `1` only when citations are empty. Average every per-case boolean/recall score exactly; do not treat a model explanation as quality.

`src/evaluation/report.ts` must export a shared `percentile(values, quantile)` that applies the Task 4 lower/ceiling index rules to sorted finite values. The offline fixture adapter uses deterministic elapsed values `[8, 12, 12, 18]` and no reported cost, producing the exact expected test result. `writeEvaluationReport(layout, report)` must create only `layout.evaluationsDir`, write JSON to `offline-layer-8-fixture-v1.json` with `open(..., "w", 0o600)`, recheck its private mode, and return no absolute path to Pi tools. A later real-provider execution writes `real-provider-layer-8-fixture-v1.json` under the same rule.

Extend `HistoryService` with `report(sinceCompletedAtMs?)` that uses `buildOperationalReport` and, if the current private offline or real-provider evaluation artifact TypeBox-validates, includes its `quality`; malformed/missing artifacts leave quality `undefined` and append a process-local stable evaluation-artifact warning without blocking history reports.

- [ ] **Step 4: Run fixture/evaluation tests and full offline verification**

Run: `npm test -- test/evaluation/fixtures.test.ts test/evaluation/evaluation-service.test.ts && npm test && npm run typecheck`

Expected: fixtures are validated without network access; four cases yield the exact quality/latency figures; report output is private and contained; history reports expose only aggregate cost/latency/quality fields; all tests pass offline.

- [ ] **Step 5: Commit deterministic evaluation fixtures and reports**

```bash
git add test/fixtures/evaluation/layer-8-corpus.json test/fixtures/evaluation/layer-8-cases.json src/evaluation/fixtures.ts src/evaluation/report.ts src/evaluation/evaluation-service.ts test/evaluation/fixtures.test.ts test/evaluation/evaluation-service.test.ts src/history/history-service.ts test/helpers.ts
git commit -m "test: add deterministic operations evaluation fixtures"
```

### Task 7: Add explicit consent-gated real-provider evaluation and prove no accidental network path

**Files:**

- Create: `test/evaluation/real-provider-evaluation.test.ts`
- Modify: `src/evaluation/evaluation-service.ts`
- Modify: `src/bin/archivist.ts`
- Modify: `package.json`
- Modify: `test/helpers.ts`

**Interfaces:**

- Consumes: Task 6 fixture/evaluation service, isolated runtime/configuration, and package bin entry point.
- Produces: consent gate, `npm run eval:offline`, `npm run eval:real-provider`, no-network gate tests, and an installable command evaluation subcommand.

- [ ] **Step 1: Write failing consent-gate tests**

```ts
import { afterEach, expect, it, vi } from "vitest";
import { runRealProviderEvaluation } from "../../src/evaluation/evaluation-service.js";
import { temporaryLayout } from "../helpers.js";

afterEach(() => {
  delete process.env.ARCHIVIST_REAL_PROVIDER_EVAL;
  delete process.env.ARCHIVIST_REAL_PROVIDER_EVAL_CONSENT;
});

it("skips before provider construction unless both explicit gates are present", async () => {
  const createProvider = vi.fn();
  await expect(runRealProviderEvaluation(await temporaryLayout(), { createProvider })).resolves.toEqual({ mode: "skipped", reason: "ARCHIVIST_REAL_PROVIDER_EVAL_DISABLED" });
  expect(createProvider).not.toHaveBeenCalled();

  process.env.ARCHIVIST_REAL_PROVIDER_EVAL = "1";
  await expect(runRealProviderEvaluation(await temporaryLayout(), { createProvider })).resolves.toEqual({ mode: "skipped", reason: "ARCHIVIST_REAL_PROVIDER_EVAL_CONSENT_REQUIRED" });
  expect(createProvider).not.toHaveBeenCalled();
});
```

- [ ] **Step 2: Run the focused test to verify it fails**

Run: `npm test -- test/evaluation/real-provider-evaluation.test.ts`

Expected: FAIL because no explicit real-provider evaluation gate exists.

- [ ] **Step 3: Implement consent gates, command wiring, and safe real evaluation**

Implement this gate before fixture loading, layout initialization that opens providers, config resolution, or provider construction:

```ts
function realProviderGate(env: NodeJS.ProcessEnv):
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "ARCHIVIST_REAL_PROVIDER_EVAL_DISABLED" | "ARCHIVIST_REAL_PROVIDER_EVAL_CONSENT_REQUIRED" } {
  if (env.ARCHIVIST_REAL_PROVIDER_EVAL !== "1") return { ok: false, reason: "ARCHIVIST_REAL_PROVIDER_EVAL_DISABLED" };
  if (env.ARCHIVIST_REAL_PROVIDER_EVAL_CONSENT !== "SEND_CHECKED_IN_FIXTURES") return { ok: false, reason: "ARCHIVIST_REAL_PROVIDER_EVAL_CONSENT_REQUIRED" };
  return { ok: true };
}
```

`runRealProviderEvaluation` returns `{ mode: "skipped", reason }` with exit code `0` for either gate failure. If both gates pass, print exactly:

```text
Real-provider evaluation will send these checked-in fixtures: layer-8-corpus.json, layer-8-cases.json.
It may consume provider credits and can vary between runs.
```

Then require `ARCHIVIST_HOME` to be set and pass existing private-layout validation, parse explicit isolated role/provider configuration, run the same fixture cases through the production container, and write the `real_provider` report. Missing isolated authentication/configuration returns its existing stable setup error and exits nonzero; it never checks ambient Pi credentials, normal environment credentials, or substitutes a model. The evaluation sends only the two fixture files’ text and the application’s necessary structured role input, never a user corpus, history record, or private source path.

Add these scripts while preserving earlier scripts:

```json
"eval:offline": "tsx src/bin/archivist.ts eval --offline",
"eval:real-provider": "tsx src/bin/archivist.ts eval --real-provider"
```

Extend the installable command with `archivist eval --offline` and `archivist eval --real-provider`. `--offline` always uses fakes and prints `Offline evaluation passed: 4 cases; retrieval recall@8=1.000; grounding pass rate=0.750; status accuracy=1.000; citation reference accuracy=1.000.`. A real-provider gate skip prints `Real-provider evaluation skipped: <stable-code>.` and returns normally. Neither evaluation mode is registered as a Pi tool.

- [ ] **Step 4: Run gate tests, offline evaluation, and strict typecheck**

Run: `npm test -- test/evaluation/real-provider-evaluation.test.ts && npm run eval:offline && npm run typecheck`

Expected: missing environment gates instantiate no provider; the offline command prints the exact deterministic metric line and creates only a private local report; strict TypeScript succeeds.

- [ ] **Step 5: Commit controlled provider evaluation**

```bash
git add test/evaluation/real-provider-evaluation.test.ts src/evaluation/evaluation-service.ts src/bin/archivist.ts package.json test/helpers.ts
git commit -m "feat: gate real provider evaluation by consent"
```

### Task 8: Prove Layer 8 end to end, document operations, and verify the installable package

**Files:**

- Create: `test/e2e/operations-and-evaluation.test.ts`
- Create: `test/docs/layer-8.test.ts`
- Modify: `package.json`
- Modify: `README.md`
- Create: `docs/layer-8.md`

**Interfaces:**

- Consumes: Tasks 1–7 completed private storage, history tools, optional roles, fixtures/evaluations, existing packaging resource-copy script, and command bin.
- Produces: `npm run e2e:layer8`, Layer 8 operator/release documentation, and package/install verification.

- [ ] **Step 1: Write the failing offline E2E and documentation assertions**

```ts
import { expect, it } from "vitest";
import { makeOfflineContainer, groundedDraft } from "../helpers.js";

it("demonstrates durable operations, role fallback, evaluation, pruning, and answer-safe logging offline", async () => {
  const app = await makeOfflineContainer({ traceExplanationError: "ARCHIVIST_ROLE_NOT_CONFIGURED" });
  const published = await app.grounding.submit(await groundedDraft(app));
  const rendered = await app.runtime.renderFinal(published);
  expect(rendered).toContain("Source: guide.md");
  expect(await app.historyTools.listHistory({ limit: 10 })).toMatchObject({ items: [expect.objectContaining({ status: "grounded" })] });
  expect(await app.historyTools.explainLastRun({})).toMatchObject({ mode: "deterministic" });
  expect(await app.historyTools.suggestFollowUpPrompts({ queryRunId: "run_1" })).toMatchObject({ prompts: [] });
  expect(await app.evaluation.offline()).toMatchObject({ quality: { retrievalRecallAt8: 1, groundingPassRate: 0.75 } });
  app.history.failNext("ARCHIVIST_HISTORY_IO_FAILED");
  expect(await app.runtime.renderFinal(published)).toContain("Warning: the answer was validated, but its history record was not saved.");
  expect(await app.historyTools.clearHistory({ confirmed: false })).toMatchObject({ outcome: "confirmation_required" });
});
```

```ts
import { expect, it } from "vitest";
import { readFile } from "node:fs/promises";

it("documents retention, consent, release checks, and install verification", async () => {
  const text = await readFile("docs/layer-8.md", "utf8");
  const pkg = JSON.parse(await readFile("package.json", "utf8")) as { scripts: Record<string, string>; files: string[] };
  expect(pkg.scripts["e2e:layer8"]).toBe("vitest --run test/e2e/operations-and-evaluation.test.ts");
  expect(pkg.scripts["eval:offline"]).toBe("tsx src/bin/archivist.ts eval --offline");
  expect(text).toContain("500 completed runs");
  expect(text).toContain("30 calendar days");
  expect(text).toContain("ARCHIVIST_REAL_PROVIDER_EVAL_CONSENT=SEND_CHECKED_IN_FIXTURES");
  expect(text).toContain("npm pack --dry-run");
  expect(text).toContain("npm install --ignore-scripts");
});
```

- [ ] **Step 2: Run focused tests to verify they fail**

Run: `npm test -- test/e2e/operations-and-evaluation.test.ts test/docs/layer-8.test.ts`

Expected: FAIL because the Layer 8 E2E target, documentation, and package scripts do not exist.

- [ ] **Step 3: Add the E2E script and exact operator/release documentation**

Add this script without changing earlier scripts:

```json
"e2e:layer8": "vitest --run test/e2e/operations-and-evaluation.test.ts"
```

Ensure `package.json.files` includes `"docs/layer-8.md"` in addition to all already-packaged files. `scripts/copy-resources.mjs` must copy both Layer 8 role prompts to `dist/resources/roles`; the release test checks for `dist/resources/roles/trace-explanation-v1.md` and `dist/resources/roles/suggested-prompts-v1.md`.

Write `docs/layer-8.md` with these exact sections and facts:

1. **Durable local history:** location under `<ARCHIVIST_HOME>/data/corpora/default/history.sqlite3`; data that is retained, including reported role token counts/cost; explicit exclusion of evidence text, quotes, prompts, paths, hashes, credentials, and provider payloads; default enabled local-only retention of newest 500 completed runs or 30 calendar days; transactional pruning, secure delete, checkpoint, and vacuum; `clear_history` explicit confirmation semantics.
2. **Private filesystem boundary:** `0o700` directories and `0o600` database/sibling files where supported; symlink/unsafe ownership/mode rejection; contained evaluation output; platform limitation where POSIX modes are unavailable; no ambient Pi resource/credential discovery.
3. **History and corpus operations:** exact purpose and bounded inputs of `list_history`, `show_history`, `search_history`, `history_report`, `explain_last_run`, `suggest_follow_up_prompts`, `clear_history`, `corpus_status`, `list_documents`, `inspect_document`, `remove_documents`, and `rebuild_corpus`; state that the two corpus mutations and clear-history mutation require explicit confirmation.
4. **Explanation and suggestions:** role isolation, redacted role input, one attempt/10-second limit, deterministic `explain_last_run` fallback, empty suggestions on optional-role failure, and the fact that neither output is factual corpus evidence or a final answer.
5. **Reports and fixtures:** define cost/latency aggregation and all four quality metrics; list the two fixture filenames and state they are non-sensitive checked-in text; show `npm run eval:offline` and its exact successful metric line.
6. **Real-provider consent:** state that ordinary tests and offline evaluation send nothing to a provider. Show exactly:

```bash
ARCHIVIST_HOME="$HOME/.archivist-eval" \
ARCHIVIST_REAL_PROVIDER_EVAL=1 \
ARCHIVIST_REAL_PROVIDER_EVAL_CONSENT=SEND_CHECKED_IN_FIXTURES \
npm run eval:real-provider
```

State that this sends only checked-in fixture text, can consume credits, requires isolated Archivist credentials/configuration, is nondeterministic, and skips safely without either gate.
7. **Verified installation and release checklist:** include the following commands and expected results:

```bash
npm run typecheck
npm test
npm run e2e
npm run e2e:layer5
npm run e2e:layer6
npm run e2e:layer7
npm run e2e:layer8
npm run eval:offline
npm run build
npm pack --dry-run
rm -rf /tmp/archivist-layer8-install
mkdir -p /tmp/archivist-layer8-install
npm pack --silent
npm install --prefix /tmp/archivist-layer8-install --ignore-scripts ./archivist-0.1.0.tgz
ARCHIVIST_HOME="$(mktemp -d)" /tmp/archivist-layer8-install/node_modules/.bin/archivist --check
```

Document that typecheck/tests/E2E/offline evaluation pass without network; `npm pack --dry-run` lists the bin, Layer 8 doc, and both bundled prompts; isolated `npm install --ignore-scripts` succeeds; `--check` creates only the isolated home, reports redacted configuration/storage health, and never contacts a provider. Require release reviewers to verify no credentials, original/managed paths, evidence/quote text, prompt payloads, or raw hashes appear in `npm pack --dry-run`, `--check`, trace output, report JSON, or E2E output.

Update `README.md` to link `docs/layer-8.md`, list `npm run e2e:layer8` and `npm run eval:offline`, describe the 500-run/30-day local history policy, and state that a validated answer remains visible with a warning if logging fails.

- [ ] **Step 4: Run the full release checklist with fresh output**

Run: `npm run typecheck && npm test && npm run e2e && npm run e2e:layer5 && npm run e2e:layer6 && npm run e2e:layer7 && npm run e2e:layer8 && npm run eval:offline && npm run build && npm pack --dry-run && rm -rf /tmp/archivist-layer8-install && mkdir -p /tmp/archivist-layer8-install && npm pack --silent && npm install --prefix /tmp/archivist-layer8-install --ignore-scripts ./archivist-0.1.0.tgz && ARCHIVIST_HOME="$(mktemp -d)" /tmp/archivist-layer8-install/node_modules/.bin/archivist --check`

Expected: strict compilation, every ordinary test, all Layer 5–8 offline demonstrations, and the offline evaluation pass without a provider; package dry run lists `dist/bin/archivist.js`, `dist/resources/roles/trace-explanation-v1.md`, `dist/resources/roles/suggested-prompts-v1.md`, and `docs/layer-8.md`; a clean prefix install exposes the command; `--check` succeeds with redacted local-only health output and no network request.

- [ ] **Step 5: Commit Layer 8 proof, documentation, and release verification**

```bash
git add test/e2e/operations-and-evaluation.test.ts test/docs/layer-8.test.ts package.json README.md docs/layer-8.md
git commit -m "docs: demonstrate operations and evaluation layer"
```

## Plan Self-Review

- **Spec coverage:** Task 1 fixes durable-history contracts, 500-run/30-day retention, optional roles, and private path requirements. Task 2 adds migration `8`, transactional SQLite rows, redacted evidence references, deterministic pruning, and secure deletion. Task 3 persists only final validated outcomes and explicitly warns without suppressing a validated answer when logging fails. Task 4 provides list/detail/search/report/clear tools, reaffirms confirmed corpus administration, and implements a deterministic `explain_last_run` fallback. Task 5 adds isolated best-effort suggestions and trace explanation. Tasks 6–7 add retrieval/grounding fixtures, cost/latency/quality reports, and explicit two-variable consent gates before any real provider construction. Task 8 proves the full offline flow, documents privacy/operations, and verifies the installable package.
- **Layer boundary check:** The plan consumes existing raw-only citation, retrieval, specialist, grounding, and card contracts. It does not alter scoring, answer status policy, source authorization, ingestion formats, model routing fallback, or general-knowledge prohibition.
- **Privacy/retention check:** Persisted history omits evidence/quote text, prompts, paths, hashes, credentials, and provider payloads; private paths/modes/symlinks are checked; local retention/pruning, clear confirmation, report redaction, and logging-failure behavior are explicit.
- **Placeholder scan:** Every task names exact files, interfaces, schemas, SQL, fixture values, role prompts, test code, commands, expected results, and commits. No implementation step relies on an unspecified policy, route fallback, retention value, filesystem location, or network gate.
- **Type consistency:** `HistoryCompletionSnapshot`, `HistoryCitationReference`, `DurableTraceEvent`, `HistoryStore`, `OperationalReport`, `EvaluationQualitySummary`, `EvaluationCase`, and `EvaluationReport` are defined before tasks use them. Both role schemas/definitions use `trace_explanation` and `suggested_prompts` consistently, and every fallback uses the same `ARCHIVIST_ROLE_NOT_CONFIGURED`/stable-role-error path.

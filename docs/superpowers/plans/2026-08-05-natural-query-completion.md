# Natural Query Completion Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let Archivist answer corpus questions once in normal assistant prose, with up to three transparent searches and no mandatory answer-submission workflow.

**Architecture:** Keep each retrieval call bounded by the existing query-run policy, but replace the Pi-facing boolean gate with a three-use counter reset by user messages and session replacement. Remove the synthetic correction before deactivating `submit_grounded_answer`, then close live Pi search traces at the tool boundary with explicit success, failure, and cancellation events. Keep publication and citation-validation modules dormant for a future redesign.

**Tech Stack:** TypeScript, TypeBox, Vitest, `@earendil-works/pi-coding-agent`, and existing Archivist retrieval, evidence, and trace services.

## Global Constraints

- Keep `read`, `bash`, `edit`, and `write` active.
- Keep the closed-world and security limits in `resources/main-agent/AGENTS.md`.
- Do not add a request classifier, synthetic correction, answer coordinator, replacement tool-selection procedure, or custom answer renderer.
- Remove `submit_grounded_answer` from the active tool surface, but retain answer schemas, citation validation, publication, and deterministic rendering modules.
- Permit exactly three valid `search_corpus` invocations per user message; do not make retrieval unbounded.
- Keep every existing per-search candidate, evidence, read, deadline, fingerprint, active-version, and redaction limit.
- Visible search output may expose only safe counts, query-run IDs, evidence IDs, logical document metadata, headings, complete issued text, and public stable codes.
- Do not expose vectors, scores, database row IDs, internal document/version/chunk IDs, paths, hashes, credentials, or private exception text.
- Use `query_completed` only for successful retrieval, `query_failed` only for retrieval failure, and `query_cancelled` only for cancellation.
- Preserve import terminal behavior and historical session readability.
- Follow TDD and commit each task separately.

---

### Task 1: Three-use search budget and transparent search output

**Files:**

- Modify: `src/pi/search-turn-gate.ts`
- Modify: `src/pi/tools.ts`
- Test: `test/pi/search-turn-gate.test.ts`
- Test: `test/pi/tools.test.ts`

**Interfaces:**

- Produces: `SEARCHES_PER_USER_MESSAGE = 3`
- Produces: `SearchTurnDecision = { allowed: boolean; used: number; limit: number }`
- Changes: `SearchTurnGateLike.consume(): SearchTurnDecision`
- Preserves: `SearchTurnGateLike.reset(): void`

- [ ] **Step 1: Replace the one-use gate test with a failing three-use test**

Replace `test/pi/search-turn-gate.test.ts` with:

```ts
import { expect, it } from "vitest";
import {
 SEARCHES_PER_USER_MESSAGE,
 SearchTurnGate,
} from "../../src/pi/search-turn-gate.js";

it("allows three searches, reports exhaustion, and resets", () => {
 const gate = new SearchTurnGate();

 expect(SEARCHES_PER_USER_MESSAGE).toBe(3);
 expect(gate.consume()).toEqual({ allowed: true, used: 1, limit: 3 });
 expect(gate.consume()).toEqual({ allowed: true, used: 2, limit: 3 });
 expect(gate.consume()).toEqual({ allowed: true, used: 3, limit: 3 });
 expect(gate.consume()).toEqual({ allowed: false, used: 3, limit: 3 });

 gate.reset();
 expect(gate.consume()).toEqual({ allowed: true, used: 1, limit: 3 });
});
```

- [ ] **Step 2: Run the gate test and verify RED**

```bash
npm test -- test/pi/search-turn-gate.test.ts
```

Expected: FAIL because the constant is absent and `consume()` returns booleans.

- [ ] **Step 3: Implement the three-use gate**

Replace `src/pi/search-turn-gate.ts` with:

```ts
export const SEARCHES_PER_USER_MESSAGE = 3;

export interface SearchTurnDecision {
 readonly allowed: boolean;
 readonly used: number;
 readonly limit: number;
}

export interface SearchTurnGateLike {
 consume(): SearchTurnDecision;
 reset(): void;
}

export class SearchTurnGate implements SearchTurnGateLike {
 #used = 0;

 consume(): SearchTurnDecision {
  if (this.#used >= SEARCHES_PER_USER_MESSAGE) {
   return { allowed: false, used: this.#used, limit: SEARCHES_PER_USER_MESSAGE };
  }
  this.#used += 1;
  return { allowed: true, used: this.#used, limit: SEARCHES_PER_USER_MESSAGE };
 }

 reset(): void {
  this.#used = 0;
 }
}
```

- [ ] **Step 4: Run the gate test and verify GREEN**

```bash
npm test -- test/pi/search-turn-gate.test.ts
```

Expected: PASS.

- [ ] **Step 5: Add failing search-output and atomic-budget tests**

In `test/pi/tools.test.ts`, import `SearchTurnGate` and make the logical-metadata search use it. Assert:

```ts
expect(searched.content).toEqual([{
 type: "text",
 text: expect.stringMatching(
  new RegExp(
   `^Search 1 of 3\\nQuery Run ID: ${search.queryRunId}\\n\\nEvidence ID: ${search.evidence[0]!.evidenceId}`,
  ),
 ),
}]);
```

Replace the one-call parallel-limit test with:

```ts
it("atomically permits three parallel searches and visibly rejects the fourth", async () => {
 const app = await makeOfflineContainer({
  embeddings: new DeterministicFakeEmbeddingProvider(),
 });
 const tools = createArchivistTools(app, new SearchTurnGate());
 let serviceCalls = 0;
 app.search.search = async () => {
  serviceCalls += 1;
  return { kind: "success", queryRunId: `run_${serviceCalls}`, results: [] };
 };

 const results = await Promise.all(
  ["one", "two", "three", "four"].map((question) =>
   executeTool(tools, "search_corpus", { question }),
  ),
 );

 expect(serviceCalls).toBe(3);
 expect(results.slice(0, 3).map((value) => value.content[0])).toEqual([
  { type: "text", text: expect.stringContaining("Search 1 of 3") },
  { type: "text", text: expect.stringContaining("Search 2 of 3") },
  { type: "text", text: expect.stringContaining("Search 3 of 3") },
 ]);
 expect(results[3]).toMatchObject({
  content: [{
   type: "text",
   text: "Search budget exhausted: 3 searches used for this request (ARCHIVIST_SEARCH_LIMIT).",
  }],
  details: {
   kind: "error",
   code: "ARCHIVIST_SEARCH_LIMIT",
   searchCount: 3,
   searchLimit: 3,
  },
 });
});
```

Add an invalid-input test proving schema rejection occurs before budget consumption:

```ts
it("does not spend search budget on invalid input", async () => {
 const app = await makeOfflineContainer({
  embeddings: new DeterministicFakeEmbeddingProvider(),
 });
 const consume = vi.fn(() => ({ allowed: true, used: 1, limit: 3 }));
 const tools = createArchivistTools(app, { consume, reset: vi.fn() });

 const invalid = await executeTool(tools, "search_corpus", {
  question: "",
  extra: true,
 });

 expect(invalid.details).toEqual({
  kind: "error",
  code: "ARCHIVIST_TOOL_INPUT_INVALID",
 });
 expect(consume).not.toHaveBeenCalled();
});
```

Update the retrieval-error test to expect:

```text
Search 1 of 3
Query Run ID: run_failed
Corpus retrieval failed: ARCHIVIST_RETRIEVAL_FAILED.
```

and structured `searchCount: 1`, `searchLimit: 3` fields.

- [ ] **Step 6: Run tool tests and verify RED**

```bash
npm test -- test/pi/tools.test.ts
```

Expected: FAIL because search output lacks budget metadata and still contains a submission instruction on retrieval failure.

- [ ] **Step 7: Implement transparent search rendering**

In `src/pi/tools.ts`, import `SEARCHES_PER_USER_MESSAGE`, then replace the boolean gate branch with:

```ts
const allowance = searchGate?.consume() ?? {
 allowed: true,
 used: 1,
 limit: SEARCHES_PER_USER_MESSAGE,
};
if (!allowance.allowed) {
 return result(
  `Search budget exhausted: ${allowance.used} searches used for this request (ARCHIVIST_SEARCH_LIMIT).`,
  {
   kind: "error" as const,
   code: "ARCHIVIST_SEARCH_LIMIT",
   searchCount: allowance.used,
   searchLimit: allowance.limit,
  },
 );
}
```

Add:

```ts
function searchHeader(used: number, limit: number, queryRunId: string): string {
 return `Search ${used} of ${limit}\nQuery Run ID: ${queryRunId}`;
}
```

Render success with:

```ts
const header = searchHeader(allowance.used, allowance.limit, searched.queryRunId);
const body = evidence.map(renderEvidence).join("\n\n");
return result(body.length === 0 ? header : `${header}\n\n${body}`, {
 kind: "search" as const,
 outcome: "success" as const,
 queryRunId: searched.queryRunId,
 searchCount: allowance.used,
 searchLimit: allowance.limit,
 evidence,
});
```

Render retrieval failure with:

```ts
const code = publicCode(searched.error.code);
return result(
 `${searchHeader(allowance.used, allowance.limit, searched.queryRunId)}\nCorpus retrieval failed: ${code}.`,
 {
  kind: "search" as const,
  outcome: "retrieval_error" as const,
  queryRunId: searched.queryRunId,
  searchCount: allowance.used,
  searchLimit: allowance.limit,
  evidence: [],
  code,
 },
);
```

Do not alter generic rendering for unrelated private failures.

- [ ] **Step 8: Run focused verification**

```bash
npm test -- test/pi/search-turn-gate.test.ts test/pi/tools.test.ts
npm run typecheck
```

Expected: PASS.

- [ ] **Step 9: Commit Task 1**

```bash
git add src/pi/search-turn-gate.ts src/pi/tools.ts test/pi/search-turn-gate.test.ts test/pi/tools.test.ts
git commit -m "feat: allow bounded query refinement"
```

---

### Task 2: Remove the synthetic correction and simplify runtime coordination

**Files:**

- Modify: `src/pi/runtime.ts`
- Test: `test/pi/runtime.test.ts`

**Interfaces:**

- Preserves: one shared `SearchTurnGate` per runtime.
- Changes: `ArchivistCoordinator` only binds sessions, resets the gate, installs prompt protection, and waits for idle.
- Removes: active answer-run state, correction queueing, final-submission enforcement, and synthetic user messages.
- Temporarily preserves: the still-active optional `submit_grounded_answer` tool until Task 4.

- [ ] **Step 1: Replace correction tests with failing natural-completion tests**

In `test/pi/runtime.test.ts`, remove tests dedicated to correction queueing, correction retries, active validated finals, and `ARCHIVIST_FINAL_SUBMISSION_REQUIRED`. Keep unrelated credential, session-boundary, model, settings, and runtime tests.

Add:

```ts
it("accepts searched assistant prose without a synthetic follow-up", async () => {
 const app = await appWithCredential();
 const fixture = await createWithFakeRuntime(app);
 const searched = await app.search.search("What does the corpus say?");
 if (searched.kind !== "success") {
  throw new Error("Expected an offline successful search.");
 }
 fixture.session.emit(userMessageEvent("What does the corpus say?"));
 fixture.session.emit(searchEvent(searched.queryRunId));
 fixture.session.emit(agentEndEvent());

 await runArchivistSession(fixture.runtime);

 expect(fixture.session.followUps).toEqual([]);
});
```

Replace the old shared-gate reset test with a production-tools test that:

1. executes three searches in one bound session;
2. verifies the fourth returns `ARCHIVIST_SEARCH_LIMIT` without another service call;
3. emits `userMessageEvent("next question")` and verifies the next search begins with `Search 1 of 3`; and
4. binds a replacement `FakeSession` and verifies its first search also begins with `Search 1 of 3`.

Update the settlement test to expect one `waitForIdle` call per `runArchivistSession` call and no pending follow-up work.

- [ ] **Step 2: Run runtime tests and verify RED**

```bash
npm test -- test/pi/runtime.test.ts
```

Expected: FAIL because the coordinator still injects the correction and tracks mandatory final submission.

- [ ] **Step 3: Simplify the coordinator**

In `src/pi/runtime.ts`, remove:

- `CORRECTION`;
- `ActiveRun`;
- `resultDetails` and `terminatingResult`;
- tool-call and agent-end deduplication used only by answer enforcement;
- correction state, pending follow-up promises, and `finishRun`;
- `QueryRunId` imports that become unused.

Replace content inspection with a role-only check:

```ts
function isUserMessage(event: AgentSessionEvent): boolean {
 return event.type === "message_start" && event.message.role === "user";
}
```

Reduce the coordinator to:

```ts
class ArchivistCoordinator {
 private session: AgentSession | undefined;
 private unsubscribe: (() => void) | undefined;
 private generation = 0;

 constructor(
  private readonly searchGate: SearchTurnGate,
  private readonly credentials: IsolatedCredentialStore,
  private readonly settingsManager: SettingsManager,
 ) {}

 bind(session: AgentSession): void {
  if (this.session === session) return;
  this.unsubscribe?.();
  this.generation += 1;
  this.searchGate.reset();
  this.session = session;
  installPromptGuard(session, this.credentials, this.settingsManager);
  this.unsubscribe = session.subscribe((event) => {
   if (isUserMessage(event)) this.searchGate.reset();
  });
 }

 async settle(session: AgentSession): Promise<void> {
  const generation = this.generation;
  await session.waitForIdle();
  if (generation !== this.generation || this.session !== session) return;
 }
}
```

Construct it without `container`. Keep runtime disposal, prompt credential protection, session containment, and weak-map lifecycle unchanged.

- [ ] **Step 4: Run focused runtime verification**

```bash
npm test -- test/pi/runtime.test.ts
npm run typecheck
```

Expected: PASS, and no test observes a synthetic follow-up.

- [ ] **Step 5: Commit Task 2**

```bash
git add src/pi/runtime.ts test/pi/runtime.test.ts
git commit -m "fix: stop forcing answer submission"
```

---

### Task 3: Add retrieval trace-status types

**Files:**

- Modify: `src/domain/contracts.ts`
- Modify: `src/trace/trace.ts`
- Test: `test/trace/trace.test.ts`

**Interfaces:**

- Produces: `QueryTraceStatus = "retrieval_complete" | "retrieval_error" | "retrieval_cancelled"`
- Produces: `ProcessTraceStatus = AnswerStatus | QueryTraceStatus`
- Changes: `ProcessTrace.status?: ProcessTraceStatus`
- Changes: `ProcessTraceStore.finish(queryRunId, status: ProcessTraceStatus, event)`
- Preserves: dormant publication continues to finish traces with `AnswerStatus`.

- [ ] **Step 1: Add failing trace-status tests**

In `test/trace/trace.test.ts`, add:

```ts
it.each([
 ["retrieval_complete", "query_completed", undefined],
 ["retrieval_error", "query_failed", "ARCHIVIST_RETRIEVAL_FAILED"],
 ["retrieval_cancelled", "query_cancelled", "ARCHIVIST_TOOL_CANCELLED"],
] as const)("accepts the %s query trace status", (status, eventType, code) => {
 const traces = new ProcessTraceStore();
 const queryRunId = `run_${status}`;
 traces.start(queryRunId, "private question");
 traces.finish(queryRunId, status, {
  type: eventType,
  elapsedMs: 2,
  ...(code === undefined ? {} : { code }),
  details: { success: status === "retrieval_complete" },
 });

 expect(traces.get(queryRunId)?.status).toBe(status);
 expect(traces.render(queryRunId)).toContain(eventType);
 expect(traces.render(queryRunId)).toContain(`status=${status}`);
});
```

Add an assertion that an unknown status still throws `ARCHIVIST_TRACE_STATUS_INVALID`.

- [ ] **Step 2: Run trace tests and verify RED**

```bash
npm test -- test/trace/trace.test.ts
```

Expected: FAIL because traces accept only `AnswerStatus` and `query_cancelled` is not a safe rendered event.

- [ ] **Step 3: Add separate query and process trace schemas**

After `AnswerStatus` in `src/domain/contracts.ts`, add:

```ts
export const QueryTraceStatusSchema = Type.Union([
 Type.Literal("retrieval_complete"),
 Type.Literal("retrieval_error"),
 Type.Literal("retrieval_cancelled"),
]);
export type QueryTraceStatus = Static<typeof QueryTraceStatusSchema>;

export const ProcessTraceStatusSchema = Type.Union([
 AnswerStatusSchema,
 QueryTraceStatusSchema,
]);
export type ProcessTraceStatus = Static<typeof ProcessTraceStatusSchema>;
```

In `src/trace/trace.ts`:

- import `ProcessTraceStatusSchema` and `ProcessTraceStatus` instead of the answer-only equivalents;
- use `ProcessTraceStatus` for public and internal trace status fields;
- validate `finish` with `ProcessTraceStatusSchema`; and
- add `query_cancelled` to `safeEventTypes`.

Do not modify `AnswerSchema`, citation validation, publication, or rendering.

- [ ] **Step 4: Run trace and dormant-publication tests**

```bash
npm test -- test/trace/trace.test.ts test/evidence/publication.test.ts
npm run typecheck
```

Expected: PASS.

- [ ] **Step 5: Commit Task 3**

```bash
git add src/domain/contracts.ts src/trace/trace.ts test/trace/trace.test.ts
git commit -m "feat: record retrieval trace outcomes"
```

---

### Task 4: Deactivate final submission and close live search traces

**Files:**

- Modify: `src/pi/tools.ts`
- Modify: `resources/main-agent/AGENTS.md`
- Test: `test/pi/tools.test.ts`
- Test: `test/pi/runtime.test.ts`
- Test: `test/pi/resources.test.ts`
- Create: `test/pi/session-compat.test.ts`

**Interfaces:**

- Removes from active tools: `submit_grounded_answer`
- Preserves as dormant modules: `AnswerSchema`, publication, citation validation, and deterministic rendering.
- Produces live trace mapping:
  - successful delivered search → `retrieval_complete` + `query_completed`;
  - delivered retrieval failure → `retrieval_error` + `query_failed`;
  - post-search cancellation → `retrieval_cancelled` + `query_cancelled`.
- Changes the bundled policy from eleven tools to ten.

- [ ] **Step 1: Add failing six-tool and live-trace tests**

In `test/pi/tools.test.ts`:

1. Change the active tool list expectation to exactly:

```ts
expect(tools.map((tool) => tool.name)).toEqual([
 "ingest_documents",
 "list_documents",
 "inspect_document",
 "search_corpus",
 "read_evidence",
 "corpus_status",
]);
```

1. Remove tests that execute submission through `createArchivistTools`; keep `test/evidence/publication.test.ts` unchanged.
2. Remove submission counters and fixtures from schema and cancellation table tests.
3. After a real successful search, assert:

```ts
expect(app.traces.get(search.queryRunId)).toMatchObject({
 status: "retrieval_complete",
 events: expect.arrayContaining([
  expect.objectContaining({
   type: "query_completed",
   details: { evidenceCount: search.evidence.length, success: true },
  }),
 ]),
});
```

1. Update the real post-search cancellation test to expect:

```ts
expect(finish).toHaveBeenCalledWith(
 run.queryRunId,
 "retrieval_cancelled",
 expect.objectContaining({
  type: "query_cancelled",
  code: "ARCHIVIST_TOOL_CANCELLED",
  details: { success: false },
 }),
);
```

1. Add a retrieval-failure trace test that creates a run and `search_failed` event in the mocked search boundary, returns a private failure message, then asserts:

```ts
expect(app.traces.get(queryRunId)).toMatchObject({
 status: "retrieval_error",
 events: expect.arrayContaining([
  expect.objectContaining({
   type: "query_failed",
   code: "ARCHIVIST_RETRIEVAL_FAILED",
   details: { evidenceCount: 0, success: false },
  }),
 ]),
});
expect(JSON.stringify(failed)).not.toMatch(
 /private retrieval|private\/path|private question/,
);
```

Keep the existing already-terminal cancellation test to prove no duplicate finish occurs.

- [ ] **Step 2: Add failing policy and active-runtime-tool assertions**

In `test/pi/resources.test.ts`:

- remove `submit_grounded_answer` from `toolNames`;
- rename the policy test to “contains the ten-tool closed-world policy”; and
- assert the policy does not contain `` `submit_grounded_answer` ``.

In `test/pi/runtime.test.ts`:

- remove `submit_grounded_answer` from `toolNames`;
- change active-tool counts from 11 to 10; and
- rename test titles from “eleven tools” to “ten tools”.

- [ ] **Step 3: Run focused tests and verify RED**

```bash
npm test -- test/pi/tools.test.ts test/pi/resources.test.ts test/pi/runtime.test.ts
```

Expected: FAIL because submission remains active, live search traces remain unfinished, and the policy still lists eleven tools.

- [ ] **Step 4: Generalize search-trace completion**

In `src/pi/tools.ts`, replace `finishCancelledSearch` with:

```ts
function finishSearchTrace(
 container: ArchivistContainer,
 queryRunId: QueryRunId,
 status: QueryTraceStatus,
 terminal: {
  readonly type: "query_completed" | "query_failed" | "query_cancelled";
  readonly code?: string;
  readonly details: Readonly<Record<string, number | boolean>>;
 },
): void {
 const trace = container.traces.get(queryRunId);
 if (trace === undefined || trace.status !== undefined) return;
 let elapsedMs: number;
 try {
  elapsedMs = Math.max(
   container.evidence.elapsedMs(queryRunId),
   ...trace.events.map((event) => event.elapsedMs),
  );
 } catch (cause) {
  if (
   typeof cause === "object" && cause !== null &&
   "code" in cause && cause.code === "ARCHIVIST_QUERY_RUN_UNKNOWN"
  ) return;
  throw cause;
 }
 try {
  container.traces.finish(queryRunId, status, {
   type: terminal.type,
   elapsedMs,
   ...(terminal.code === undefined ? {} : { code: terminal.code }),
   details: terminal.details,
  });
 } catch (cause) {
  if (
   typeof cause === "object" && cause !== null &&
   "code" in cause && cause.code === "ARCHIVIST_TRACE_FINISHED"
  ) return;
  throw cause;
 }
}
```

Import `QueryTraceStatus` from domain contracts. Call the helper:

- after successful evidence preparation with `retrieval_complete`, `query_completed`, and `{ evidenceCount: evidence.length, success: true }`;
- before returning a retrieval failure with `retrieval_error`, `query_failed`, the public retrieval code, and `{ evidenceCount: 0, success: false }`; and
- after post-search cancellation with `retrieval_cancelled`, `query_cancelled`, `ARCHIVIST_TOOL_CANCELLED`, and `{ success: false }`.

- [ ] **Step 5: Remove only the active submission tool surface**

In `src/pi/tools.ts`:

- remove `SubmitAnswerSchema`;
- remove the `submit_grounded_answer` tool definition;
- remove tool-local submission validation helpers and validation-code sets that become unused; and
- leave domain answer schemas and every file under `src/evidence/` intact.

In `resources/main-agent/AGENTS.md`:

- change “eleven tools” to “ten tools”;
- remove only the `submit_grounded_answer` bullet; and
- keep all standard tools and closed-world/security text without replacement workflow language.

- [ ] **Step 6: Run focused behavior tests**

```bash
npm test -- test/pi/tools.test.ts test/pi/resources.test.ts test/pi/runtime.test.ts test/evidence/publication.test.ts
npm run typecheck
```

Expected: PASS. Direct publication tests remain green even though the Pi tool is inactive.

- [ ] **Step 7: Add historical-session compatibility coverage**

Create `test/pi/session-compat.test.ts`:

```ts
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";

const zeroUsage = {
 input: 0,
 output: 0,
 cacheRead: 0,
 cacheWrite: 0,
 totalTokens: 0,
 cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

it("loads historical submission messages without an active submission tool", async () => {
 const root = await mkdtemp(join(tmpdir(), "archivist-legacy-session-"));
 const sessions = join(root, "sessions");
 const manager = SessionManager.create(root, sessions);
 manager.appendMessage({
  role: "assistant",
  content: [{
   type: "toolCall",
   id: "legacy-submit-call",
   name: "submit_grounded_answer",
   arguments: {
    queryRunId: "run_legacy",
    answer: { status: "no_evidence", sections: [], limitations: [] },
   },
  }],
  api: "openai-codex-responses",
  provider: "openai-codex",
  model: "gpt-5.6-sol",
  usage: zeroUsage,
  stopReason: "toolUse",
  timestamp: 1,
 });
 manager.appendMessage({
  role: "toolResult",
  toolCallId: "legacy-submit-call",
  toolName: "submit_grounded_answer",
  content: [{ type: "text", text: "No evidence was found in the corpus." }],
  details: { kind: "validated_final", queryRunId: "run_legacy" },
  isError: false,
  timestamp: 2,
 });

 const sessionFile = manager.getSessionFile();
 if (sessionFile === undefined) throw new Error("Expected a persisted session.");
 const reopened = SessionManager.open(sessionFile, sessions);
 const messages = reopened.getBranch().flatMap((entry) =>
  entry.type === "message" ? [entry.message] : [],
 );

 expect(messages.map((message) => message.role)).toEqual([
  "assistant",
  "toolResult",
 ]);
 expect(messages[1]).toMatchObject({
  role: "toolResult",
  toolName: "submit_grounded_answer",
  details: { kind: "validated_final", queryRunId: "run_legacy" },
 });
});
```

Run:

```bash
npm test -- test/pi/session-compat.test.ts
```

Expected: PASS as a characterization of Pi’s session format.

- [ ] **Step 8: Commit Task 4**

```bash
git add src/pi/tools.ts resources/main-agent/AGENTS.md test/pi/tools.test.ts test/pi/runtime.test.ts test/pi/resources.test.ts test/pi/session-compat.test.ts
git commit -m "feat: shelf grounded answer submission"
```

---

### Task 5: Update current documentation and run complete verification

**Files:**

- Modify: `README.md`
- Modify: `docs/layer-1.md`
- Modify: `test/release/layer-1-contract.test.ts`

**Interfaces:**

- Consumes: ten active tools, three searches per user message, visible run/evidence IDs, and retrieval trace statuses.
- Produces: current user documentation without mandatory publication claims.

- [ ] **Step 1: Update release-contract assertions first**

In `test/release/layer-1-contract.test.ts`:

- replace the `citation-grounded` README expectation with bounded-evidence wording;
- replace the public `one search/run` assertion with:

```ts
expect(layerOne).toContain("three `search_corpus` calls per user message");
expect(layerOne).toContain("one bounded service search per query run");
```

- remove active-workflow assertions for 24 answer claims, four citations per claim, one correction, application line citations, and `submit_grounded_answer`;
- add assertions for `retrieval_complete`, `retrieval_error`, `retrieval_cancelled`, visible query-run/evidence IDs, “six corpus tools”, and normal assistant responses;
- assert README and `docs/layer-1.md` do not list `submit_grounded_answer` as active; and
- retain install, credential isolation, recovery, privacy, standard-tool, offline-test, and real-provider-test assertions.

- [ ] **Step 2: Run the release test and verify RED**

```bash
npm test -- test/release/layer-1-contract.test.ts
```

Expected: FAIL because current documentation still describes mandatory validated publication and seven corpus tools.

- [ ] **Step 3: Update README**

In `README.md`:

- replace “private, citation-grounded terminal interface” with “private terminal interface”;
- replace “publishes only citation-grounded answers” with wording that Archivist returns bounded corpus evidence for normal assistant responses;
- change “seven corpus tools” to “six corpus tools”; and
- keep closed-world, no-general-knowledge, standard-tool, privacy, and credential disclosures.

- [ ] **Step 4: Update the Layer 1 operating contract**

In `docs/layer-1.md`:

- rename “Query and publication limits” to “Query and retrieval limits”;
- document exactly three `search_corpus` calls per user message and one bounded service search per query run;
- retain candidate, complete-chunk, reread, deadline, and evidence-exposure limits;
- remove active workflow claims for answer claim/citation/correction limits, exact-quote validation, and application-rendered line citations;
- state that search output visibly contains query-run and evidence IDs;
- state that final prose is a normal assistant response rather than application-validated publication;
- list the six corpus tools without `submit_grounded_answer`; and
- document the three process-local retrieval trace outcomes.

Do not rewrite historical design documents.

- [ ] **Step 5: Run documentation contract tests**

```bash
npm test -- test/release/layer-1-contract.test.ts test/pi/session-compat.test.ts
```

Expected: PASS.

- [ ] **Step 6: Run proactive diagnostics**

Run LSP diagnostics on:

```text
src/domain/contracts.ts
src/trace/trace.ts
src/pi/search-turn-gate.ts
src/pi/tools.ts
src/pi/runtime.ts
test/trace/trace.test.ts
test/pi/search-turn-gate.test.ts
test/pi/tools.test.ts
test/pi/runtime.test.ts
test/pi/resources.test.ts
test/pi/session-compat.test.ts
test/release/layer-1-contract.test.ts
```

Expected: zero TypeScript errors.

- [ ] **Step 7: Run complete verification**

```bash
npm test
npm run typecheck
npm run build
git diff --check
```

Expected: all tests pass, typecheck and build succeed, and `git diff --check` prints no output.

Verify removed active behavior:

```bash
rg -n "Use submit_grounded_answer now|ARCHIVIST_FINAL_SUBMISSION_REQUIRED" src resources test/pi
rg -n "submit_grounded_answer" resources/main-agent/AGENTS.md README.md docs/layer-1.md
```

Expected: both commands print no output. References remain only in dormant publication/history tests and historical design documents where appropriate.

- [ ] **Step 8: Commit Task 5**

```bash
git add README.md docs/layer-1.md test/release/layer-1-contract.test.ts
git commit -m "docs: document natural query completion"
```

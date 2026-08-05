# Natural Query Completion Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let Archivist answer corpus questions once in normal assistant prose, with up to three transparent searches and no mandatory answer-submission workflow.

**Architecture:** Keep each retrieval call bounded by the existing query-run policy, but replace the Pi-facing boolean search gate with a three-use counter reset by user messages and session replacement. Remove `submit_grounded_answer` only from the active Pi surface and simplify the runtime coordinator to budget reset and prompt protection; retain dormant publication modules. Close live Pi search traces at the search-tool boundary with retrieval statuses so direct publication-service tests remain isolated and usable.

**Tech Stack:** TypeScript, TypeBox, Vitest, `@earendil-works/pi-coding-agent`, existing Archivist retrieval/evidence/trace services.

## Global Constraints

- Keep `read`, `bash`, `edit`, and `write` active.
- Keep the closed-world and security limits in `resources/main-agent/AGENTS.md`.
- Do not add a request classifier, synthetic correction, answer coordinator, replacement tool-selection procedure, or custom answer renderer.
- Remove `submit_grounded_answer` from the active tool surface, but retain answer schemas, citation validation, publication, and deterministic rendering modules.
- Permit exactly three valid `search_corpus` invocations per user message; do not make retrieval unbounded.
- Keep every existing per-search candidate, evidence, read, deadline, fingerprint, active-version, and redaction limit.
- Visible search output may expose only safe counts, query-run IDs, evidence IDs, logical document metadata, headings, complete issued text, and public stable codes.
- Do not expose vectors, scores, database row IDs, internal document/version/chunk IDs, paths, hashes, credentials, or private exception text.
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
- Consumes later: Task 2 keeps the same gate instance across runtime session creation and resets it on user messages/session replacement.

- [ ] **Step 1: Replace the one-use gate test with failing three-use decision tests**

In `test/pi/search-turn-gate.test.ts`, replace the current test with:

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

Run:

```bash
npm test -- test/pi/search-turn-gate.test.ts
```

Expected: FAIL because the constant is absent and `consume()` still returns booleans.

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
   return {
    allowed: false,
    used: this.#used,
    limit: SEARCHES_PER_USER_MESSAGE,
   };
  }
  this.#used += 1;
  return {
   allowed: true,
   used: this.#used,
   limit: SEARCHES_PER_USER_MESSAGE,
  };
 }

 reset(): void {
  this.#used = 0;
 }
}
```

- [ ] **Step 4: Run the gate test and verify GREEN**

Run:

```bash
npm test -- test/pi/search-turn-gate.test.ts
```

Expected: PASS.

- [ ] **Step 5: Add failing search-tool contract tests**

In `test/pi/tools.test.ts`:

1. Import `SearchTurnGate`.
2. Update the existing logical-metadata test to create tools with `new SearchTurnGate()` and assert the text contains all three safe identifiers:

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

1. Replace `atomically limits parallel search calls when a shared turn gate is injected` with a four-call test using the production gate:

```ts
it("atomically permits three parallel searches and visibly rejects the fourth", async () => {
 const app = await makeOfflineContainer({
  embeddings: new DeterministicFakeEmbeddingProvider(),
 });
 const tools = createArchivistTools(app, new SearchTurnGate());
 let serviceCalls = 0;
 app.search.search = async () => {
  serviceCalls += 1;
  return {
   kind: "success",
   queryRunId: `run_${serviceCalls}`,
   results: [],
  };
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

1. Add this invalid-input budget test:

```ts
it("does not spend search budget on invalid input", async () => {
 const app = await makeOfflineContainer({
  embeddings: new DeterministicFakeEmbeddingProvider(),
 });
 const consume = vi.fn(() => ({ allowed: true, used: 1, limit: 3 }));
 const tools = createArchivistTools(app, {
  consume,
  reset: vi.fn(),
 });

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

1. Update the retrieval-error test to expect:

```text
Search 1 of 3
Query Run ID: run_failed
Corpus retrieval failed: ARCHIVIST_RETRIEVAL_FAILED.
```

and safe `searchCount: 1`, `searchLimit: 3` structured details.

- [ ] **Step 6: Run focused tool tests and verify RED**

Run:

```bash
npm test -- test/pi/tools.test.ts
```

Expected: FAIL because search output has no budget header or visible query-run ID, the gate still uses boolean checks in the tool, and retrieval errors still instruct submission.

- [ ] **Step 7: Implement transparent search-budget rendering**

In `src/pi/tools.ts`:

1. Import `SEARCHES_PER_USER_MESSAGE` with `SearchTurnGateLike`.
2. After schema validation, obtain one decision before starting retrieval:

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

1. Add a local header helper:

```ts
function searchHeader(
 used: number,
 limit: number,
 queryRunId: string,
): string {
 return `Search ${used} of ${limit}\nQuery Run ID: ${queryRunId}`;
}
```

1. Render successful search content with:

```ts
const header = searchHeader(
 allowance.used,
 allowance.limit,
 searched.queryRunId,
);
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

1. Render retrieval errors with the same header, public code, counts, and no submission instruction:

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

Do not change generic rendering for unrelated private tool failures.

- [ ] **Step 8: Run focused tests and type diagnostics**

Run:

```bash
npm test -- test/pi/search-turn-gate.test.ts test/pi/tools.test.ts
npm run typecheck
```

Expected: all focused tests and typecheck PASS.

- [ ] **Step 9: Commit Task 1**

```bash
git add src/pi/search-turn-gate.ts src/pi/tools.ts test/pi/search-turn-gate.test.ts test/pi/tools.test.ts
git commit -m "feat: allow bounded query refinement"
```

---

### Task 2: Shelf final submission and complete live retrieval traces

**Files:**

- Modify: `src/domain/contracts.ts`
- Modify: `src/trace/trace.ts`
- Modify: `src/pi/tools.ts`
- Modify: `src/pi/runtime.ts`
- Modify: `resources/main-agent/AGENTS.md`
- Test: `test/trace/trace.test.ts`
- Test: `test/pi/tools.test.ts`
- Test: `test/pi/runtime.test.ts`
- Test: `test/pi/resources.test.ts`

**Interfaces:**

- Produces: `QueryTraceStatus = "retrieval_complete" | "retrieval_error" | "retrieval_cancelled"`
- Produces: `ProcessTraceStatus = AnswerStatus | QueryTraceStatus`
- Changes: `ProcessTrace.status?: ProcessTraceStatus`
- Changes: `ProcessTraceStore.finish(queryRunId, status: ProcessTraceStatus, event)`
- Removes from active tools: `submit_grounded_answer`
- Preserves as dormant modules: `AnswerSchema`, `AnswerPublicationService`, citation validation, and answer rendering.
- Simplifies: `ArchivistCoordinator` only binds sessions, resets the search budget, installs the prompt guard, and waits for idle.

- [ ] **Step 1: Add failing process-trace status tests**

In `test/trace/trace.test.ts`, add:

```ts
it.each([
 "retrieval_complete",
 "retrieval_error",
 "retrieval_cancelled",
] as const)("accepts the %s query trace status", (status) => {
 const traces = new ProcessTraceStore();
 traces.start(`run_${status}`, "private question");
 traces.finish(`run_${status}`, status, {
  type: status === "retrieval_cancelled" ? "query_cancelled" : "query_completed",
  elapsedMs: 2,
  ...(status === "retrieval_complete"
   ? {}
   : { code: status === "retrieval_cancelled"
    ? "ARCHIVIST_TOOL_CANCELLED"
    : "ARCHIVIST_RETRIEVAL_FAILED" }),
  details: { success: status === "retrieval_complete" },
 });

 expect(traces.get(`run_${status}`)?.status).toBe(status);
 expect(traces.render(`run_${status}`)).toContain(`status=${status}`);
});
```

Extend the malformed-status test coverage to assert an unknown trace status still throws `ARCHIVIST_TRACE_STATUS_INVALID`.

- [ ] **Step 2: Run trace tests and verify RED**

Run:

```bash
npm test -- test/trace/trace.test.ts
```

Expected: FAIL because only `AnswerStatus` is accepted and `query_cancelled` is not a safe rendered event.

- [ ] **Step 3: Add query trace status types**

In `src/domain/contracts.ts`, immediately after `AnswerStatus` add:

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

- Replace `AnswerStatusSchema`/`AnswerStatus` imports with `ProcessTraceStatusSchema`/`ProcessTraceStatus`.
- Change `ProcessTrace.status`, internal `TraceState.status`, and `finish` to `ProcessTraceStatus`.
- Validate with `ProcessTraceStatusSchema`.
- Add `query_cancelled` to `safeEventTypes`.

Do not change `AnswerSchema` or the publication service’s `AnswerStatus` use.

- [ ] **Step 4: Run trace tests and verify GREEN**

Run:

```bash
npm test -- test/trace/trace.test.ts test/evidence/publication.test.ts
```

Expected: PASS, including dormant direct publication tests.

- [ ] **Step 5: Write failing tool tests for six active tools and terminal live-search traces**

In `test/pi/tools.test.ts`:

1. Change the tool-list test to expect exactly:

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

1. Remove tests that execute `submit_grounded_answer` through `createArchivistTools`. Keep all direct tests under `test/evidence/publication.test.ts`.
2. Remove submit counters and invalid submit fixtures from schema/cancellation table tests.
3. After a real successful `search_corpus` call, assert:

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

1. Convert the existing real cancellation test from `weak_evidence/query_failed` to:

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

1. Add a retrieval-failure trace test whose mock preserves the real service boundary state:

```ts
it("closes a delivered retrieval failure without exposing its private cause", async () => {
 const app = await makeOfflineContainer({
  embeddings: new DeterministicFakeEmbeddingProvider(),
 });
 app.search.search = async (question) => {
  const run = app.evidence.begin(question, Date.now());
  app.traces.start(run.queryRunId, question);
  app.traces.append(run.queryRunId, {
   type: "search_failed",
   elapsedMs: 1,
   code: "ARCHIVIST_RETRIEVAL_FAILED",
   details: {},
  });
  return {
   kind: "retrieval_error",
   queryRunId: run.queryRunId,
   results: [],
   error: {
    code: "ARCHIVIST_RETRIEVAL_FAILED",
    message: "private retrieval cause and /private/path",
   },
  };
 };

 const failed = await executeTool(
  createArchivistTools(app, new SearchTurnGate()),
  "search_corpus",
  { question: "private question" },
 );
 const queryRunId = (failed.details as { queryRunId: string }).queryRunId;

 expect(app.traces.get(queryRunId)).toMatchObject({
  status: "retrieval_error",
  events: expect.arrayContaining([
   expect.objectContaining({
    type: "query_completed",
    code: "ARCHIVIST_RETRIEVAL_FAILED",
    details: { evidenceCount: 0, success: false },
   }),
  ]),
 });
 expect(JSON.stringify(failed)).not.toMatch(/private retrieval|private\/path|private question/);
});
```

1. Keep the existing already-terminal cancellation test and assert the helper does not finish a trace twice.

- [ ] **Step 6: Run tool tests and verify RED**

Run:

```bash
npm test -- test/pi/tools.test.ts
```

Expected: FAIL because the submission tool is still active and successful searches do not finish retrieval traces.

- [ ] **Step 7: Replace cancellation-only trace closure with bounded search-trace closure**

In `src/pi/tools.ts`, replace `finishCancelledSearch` with one helper that preserves its existing elapsed-time and duplicate-finish guards:

```ts
function finishSearchTrace(
 container: ArchivistContainer,
 queryRunId: QueryRunId,
 status: QueryTraceStatus,
 terminal: {
  readonly type: "query_completed" | "query_cancelled";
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

Import `QueryTraceStatus` from domain contracts.

Call it:

- after successful evidence rendering with `retrieval_complete`, `query_completed`, and `{ evidenceCount: evidence.length, success: true }`;
- before returning a retrieval error with `retrieval_error`, `query_completed`, the public retrieval code, and `{ evidenceCount: 0, success: false }`;
- after post-search cancellation with `retrieval_cancelled`, `query_cancelled`, `ARCHIVIST_TOOL_CANCELLED`, and `{ success: false }`.

- [ ] **Step 8: Remove the active submission tool without deleting publication modules**

In `src/pi/tools.ts`:

- Remove `SubmitAnswerSchema`.
- Remove the `submit_grounded_answer` tool definition.
- Remove tool-local submission validation helpers and public validation-code sets that become unused.
- Keep `AnswerSchema`, publication, citation, and rendering source files untouched.
- Keep public retrieval/evidence error codes.

Run:

```bash
npm test -- test/pi/tools.test.ts test/evidence/publication.test.ts
```

Expected: PASS.

- [ ] **Step 9: Replace runtime correction tests with failing natural-completion tests**

In `test/pi/runtime.test.ts`:

1. Remove `submit_grounded_answer` from `toolNames`; change all active-tool counts from 11 to 10 and test names from “eleven” to “ten”.
2. Remove `finalEvent` and tests specific to active-run acceptance, correction queuing, `ARCHIVIST_FINAL_SUBMISSION_REQUIRED`, and correction-pending work.
3. Add:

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

1. Replace the shared-gate session test with one that captures production tools, executes three searches and one rejected fourth search, emits `userMessageEvent("next question")`, and asserts the next search succeeds. Rebind to a replacement `FakeSession` and assert that session also starts at `Search 1 of 3`.
2. Update the coordinator settlement test to expect one `waitForIdle` call per `runArchivistSession` call and no pending follow-up work.

- [ ] **Step 10: Run runtime tests and verify RED**

Run:

```bash
npm test -- test/pi/runtime.test.ts
```

Expected: FAIL because the coordinator still injects corrections, tracks submissions, and preserves the old one-search state.

- [ ] **Step 11: Simplify the runtime coordinator**

In `src/pi/runtime.ts`:

- Remove `CORRECTION`, `ActiveRun`, `resultDetails`, `terminatingResult`, tool-call tracking, accepted/final state, correction pending/queues, terminal failure inspection, and `finishRun`.
- Replace `userMessageText` with a role check because message contents are no longer classified:

```ts
function isUserMessage(event: AgentSessionEvent): boolean {
 return event.type === "message_start" && event.message.role === "user";
}
```

- Keep `ArchivistCoordinator` as a small session-bound budget resetter:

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

- Construct it without `container`.
- Keep runtime disposal, session-boundary checks, prompt credential protection, and weak-map lifecycle unchanged.

- [ ] **Step 12: Remove submission from the bundled closed-world policy**

In `resources/main-agent/AGENTS.md`:

- Change “eleven tools” to “ten tools”.
- Remove only the `submit_grounded_answer` bullet.
- Keep all four standard tools and all closed-world/security text.
- Add no answer procedure or replacement tool guidance.

In `test/pi/resources.test.ts`:

- Remove `submit_grounded_answer` from `toolNames`.
- Rename the policy test to “contains the ten-tool closed-world policy”.
- Assert `policy` does not contain `` `submit_grounded_answer` ``.
- Preserve all ambient-resource and security assertions.

- [ ] **Step 13: Run Task 2 focused suites and typecheck**

Run:

```bash
npm test -- test/trace/trace.test.ts test/evidence/publication.test.ts test/pi/tools.test.ts test/pi/runtime.test.ts test/pi/resources.test.ts
npm run typecheck
```

Expected: all focused tests and typecheck PASS.

- [ ] **Step 14: Commit Task 2**

```bash
git add src/domain/contracts.ts src/trace/trace.ts src/pi/tools.ts src/pi/runtime.ts resources/main-agent/AGENTS.md test/trace/trace.test.ts test/pi/tools.test.ts test/pi/runtime.test.ts test/pi/resources.test.ts
git commit -m "feat: accept natural corpus answers"
```

---

### Task 3: Historical-session compatibility and current documentation

**Files:**

- Create: `test/pi/session-compat.test.ts`
- Modify: `README.md`
- Modify: `docs/layer-1.md`
- Modify: `test/release/layer-1-contract.test.ts`

**Interfaces:**

- Consumes: Task 2’s ten active tools and retrieval trace statuses.
- Produces: a regression fixture proving old stored submission entries remain parseable even though the tool is inactive.
- Produces: current user documentation for three searches and one normal assistant response.

- [ ] **Step 1: Add a failing/characterization compatibility test for historical submission entries**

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

it("loads historical submit_grounded_answer messages without an active tool", async () => {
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
  provider: "openai",
  model: "gpt-5",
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

- [ ] **Step 2: Run the compatibility test**

Run:

```bash
npm test -- test/pi/session-compat.test.ts
```

Expected: PASS as a characterization of Pi’s session format using the installed `openai-codex-responses` API identifier.

- [ ] **Step 3: Update README and Layer 1 operating documentation**

In `README.md`:

- Replace “private, citation-grounded terminal interface” with “private terminal interface”.
- Replace the claim that Layer 1 “publishes only citation-grounded answers” with text that it returns bounded corpus evidence for normal assistant responses.
- Change “seven corpus tools” to “six corpus tools”.
- Keep the closed-world/no-general-knowledge statement and standard-tool disclosure.

In `docs/layer-1.md`:

- Rename “Query and publication limits” to “Query and retrieval limits”.
- Document exactly three `search_corpus` calls per user message and one bounded service search per query run.
- Keep max candidates, max complete chunks, max rereads, deadline, and evidence exposure limits.
- Remove active-workflow claims for 24 answer claims, four citations per claim, one correction, exact-quote validation, and application-rendered line citations.
- State that search output visibly includes query-run and evidence IDs, and final prose is a normal model response rather than application-validated publication.
- List the six corpus tools without `submit_grounded_answer`.
- Document `retrieval_complete`, `retrieval_error`, and `retrieval_cancelled` as process-local live query trace outcomes.

Do not rewrite historical specs under `docs/superpowers/specs/`.

- [ ] **Step 4: Update release-contract assertions and verify RED/GREEN**

In `test/release/layer-1-contract.test.ts`:

- Replace `citation-grounded` README expectations with the new bounded-evidence wording.
- Replace `one search/run` as the public-flow assertion with both:

```ts
expect(layerOne).toContain("three `search_corpus` calls per user message");
expect(layerOne).toContain("one bounded service search per query run");
```

- Remove current-operation assertions for answer claim/citation/correction limits and `submit_grounded_answer`.
- Add assertions for all three retrieval trace statuses, visible query-run/evidence IDs, “six corpus tools”, and normal assistant response wording.
- Assert current README and Layer 1 docs do not list `submit_grounded_answer` as active.
- Keep installation, credential isolation, recovery, privacy, standard-tool, offline-test, and real-provider-test assertions unchanged.

Run:

```bash
npm test -- test/pi/session-compat.test.ts test/release/layer-1-contract.test.ts
```

Expected: PASS after documentation and assertions agree.

- [ ] **Step 5: Run proactive diagnostics on all changed TypeScript files**

Run LSP diagnostics for:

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

- [ ] **Step 6: Run complete verification**

Run:

```bash
npm test
npm run typecheck
npm run build
git diff --check
```

Expected: all tests pass, typecheck and build succeed, and `git diff --check` prints no output.

Also verify:

```bash
rg -n "Use submit_grounded_answer now|ARCHIVIST_FINAL_SUBMISSION_REQUIRED" src resources test/pi
rg -n "submit_grounded_answer" resources/main-agent/AGENTS.md README.md docs/layer-1.md
```

Expected: both commands print no output. References remain only in dormant publication/history compatibility tests and historical design documents where appropriate.

- [ ] **Step 7: Commit Task 3**

```bash
git add README.md docs/layer-1.md test/pi/session-compat.test.ts test/release/layer-1-contract.test.ts
git commit -m "docs: document natural query completion"
```

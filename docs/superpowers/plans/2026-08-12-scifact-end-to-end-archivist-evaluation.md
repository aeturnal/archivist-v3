# SciFact End-to-End Archivist Evaluation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a resumable, cost-gated, 25-question training-only evaluator that runs normal Archivist sessions and measures query formulation, retrieval, evidence use, grounded answers, and citations.

**Architecture:** Reuse the existing SciFact source loader, dedicated-home checks, Archivist container/runtime, normal policy/tools, and atomic checkpoint pattern. Add evaluation-only manifest, trace reduction, stance/scoring, session runner, orchestration, CLI, and report generator without changing product behavior.

**Tech Stack:** TypeScript, Vitest, Pi agent SDK already installed through `@earendil-works/pi-coding-agent`, TypeBox, Node.js standard library.

## Global Constraints

- Use training data only; reject every other split and never load development during preparation or execution.
- Keep `resources/main-agent/AGENTS.md`, normal tool schemas, three-search limit, configured model, and thinking level unchanged.
- Add no query distillation, rewriting, second model grader, dependency, credential automation, retry, compaction, or persistence.
- Use a fresh memory-only session for every question.
- Preview is provider-free and creates no output.
- Require explicit source, home, split, output, and `--confirm-provider-cost`.
- Store no credentials, vectors, hidden reasoning, complete prompts, raw provider payloads, or unvalidated search passage text.
- Final output contains exactly `run.jsonl` and `metrics.json`; evaluation code is excluded from npm packages.
- Automated tests are local and provider-free.

---

## File map

- Create `src/evaluation/scifact-e2e-manifest.ts`: load and validate the checked-in 25-question manifest against train sources.
- Create `src/evaluation/scifact-e2e-trace.ts`: reduce normal public tool/session events into safe search/evidence/publication traces.
- Create `src/evaluation/scifact-e2e-score.ts`: deterministic stance derivation and per-question/aggregate scoring.
- Modify `src/pi/runtime.ts`: add the smallest internal in-memory-session seam while preserving normal defaults.
- Create `src/evaluation/scifact-e2e-session.ts`: run one fresh normal Archivist session and return one safe attempt.
- Create `src/evaluation/scifact-e2e-checkpoint.ts`: strict identity, atomic resume, and two-file publication.
- Create `src/evaluation/scifact-e2e.ts`: preview, sequential orchestration, health gate, and metrics.
- Create `scripts/evaluate-scifact-e2e.ts`: explicit source-checkout CLI.
- Create `evaluation/scifact-e2e-train.json`: deterministic public question manifest; no passage text.
- Add focused tests under `test/evaluation/` and `test/scripts/`.
- Modify `package.json`, `README.md`, and `test/release/layer-1-contract.test.ts` for scripts, usage, and package exclusion.

---

### Task 1: Deterministic train-only question manifest

**Files:**

- Create: `evaluation/scifact-e2e-train.json`
- Create: `src/evaluation/scifact-e2e-manifest.ts`
- Test: `test/evaluation/scifact-e2e-manifest.test.ts`

**Interfaces:**

- Consumes: `SciFactSplitSource` and `SciFactReasoningSource` from existing source loaders.
- Produces:
  - `type SciFactE2EQuestionKind = "verification" | "natural"`
  - `type SciFactE2ESelectionGroup = "random" | "difficult" | "natural"`
  - `loadSciFactE2EManifest(path, split, reasoning): Promise<SciFactE2EManifest>`
  - manifest digest, 25 validated question records, and verification expected judgments/evidence.

- [ ] **Step 1: Write failing manifest tests**

Cover: exactly 25 unique IDs; 20 verification and 5 natural; verification balance 7 SUPPORT / 7 CONTRADICT / 6 NEI; 10 random / 10 difficult; every claim ID and expected label matches train source; expected evidence IDs match official train evidence; natural questions have non-empty expected document IDs and 1–5 short checklist items; unsupported keys, duplicate IDs, source mismatch, or any split other than `train` throw. Assert the loader never accepts a development source object.

- [ ] **Step 2: Run RED**

Run: `npx vitest --run test/evaluation/scifact-e2e-manifest.test.ts`
Expected: fail because loader and manifest do not exist.

- [ ] **Step 3: Add the minimal strict loader and manifest**

Use exact-object validation with ordinary TypeScript/stdlib JSON parsing. Use a fixed seed recorded in the manifest metadata for the ten random rows. Build the ten difficult rows from documented training-only failure patterns and mark previously inspected rows. Hand-write five natural questions with public checklists. Do not include rationale or passage text.

- [ ] **Step 4: Run GREEN and diagnostics**

Run: `npx vitest --run test/evaluation/scifact-e2e-manifest.test.ts`
Run: `npm run typecheck`
Expected: pass.

- [ ] **Step 5: Commit**

```bash
git add evaluation/scifact-e2e-train.json src/evaluation/scifact-e2e-manifest.ts test/evaluation/scifact-e2e-manifest.test.ts
git commit -m "feat(eval): add end-to-end SciFact question set"
```

---

### Task 2: Public trace reduction and query diagnostics

**Files:**

- Create: `src/evaluation/scifact-e2e-trace.ts`
- Test: `test/evaluation/scifact-e2e-trace.test.ts`

**Interfaces:**

- Consumes: normal `AgentSessionEvent` events and tool result `details` from `search_corpus`, `read_evidence`, and `submit_grounded_answer`.
- Produces:
  - `createSciFactE2ETraceCollector(): SciFactE2ETraceCollector`
  - ordered safe searches with exact model-supplied query, query-run ID, result IDs, latency/outcome;
  - evidence-read attempts/successes;
  - validated `GroundedAnswer`, rendered answer, and publication status;
  - `scoreSearchDiagnostics(trace, expectedDocumentIds)`.

- [ ] **Step 1: Write failing reduction tests**

Feed synthetic events containing search arguments, public tool details, duplicate documents/chunks, evidence reads, validated publication, raw passage text, raw provider payload-like fields, and unrelated standard-tool calls. Assert output preserves exact search query/order and public identifiers but omits search-result text, raw event/message objects, vectors, hidden reasoning, and unknown fields. Assert overlap is set-based and bounded; first expected-document search/rank is deterministic.

- [ ] **Step 2: Run RED**

Run: `npx vitest --run test/evaluation/scifact-e2e-trace.test.ts`
Expected: fail because reducer does not exist.

- [ ] **Step 3: Implement the reducer**

Use a small stateful collector with explicit event/tool-name switches. Capture `search_corpus` arguments before execution and join them to result details by tool-call ID. Copy only allowlisted scalar identifiers. Reject or mark malformed event sequences instead of retaining opaque input.

- [ ] **Step 4: Prove no query rewrite**

Add a focused integration test using a fake search tool boundary: model argument `question` must equal the string passed to `SearchService.search` and the embedding fake. No normalization beyond existing TypeBox validation is allowed.

- [ ] **Step 5: Run GREEN and commit**

```bash
npx vitest --run test/evaluation/scifact-e2e-trace.test.ts
git add src/evaluation/scifact-e2e-trace.ts test/evaluation/scifact-e2e-trace.test.ts
git commit -m "feat(eval): capture safe Archivist search traces"
```

---

### Task 3: Deterministic stance and scoring

**Files:**

- Create: `src/evaluation/scifact-e2e-score.ts`
- Test: `test/evaluation/scifact-e2e-score.test.ts`

**Interfaces:**

- Consumes: validated `GroundedAnswer`, publication status, expected judgment/documents/rationale strings, reduced trace, and canonical issued citation quotes.
- Produces:
  - `type SciFactE2EStance = "SUPPORT" | "CONTRADICT" | "NOT_ENOUGH_EVIDENCE" | "UNSCORABLE"`
  - `deriveSciFactE2EStance(answer): SciFactE2EStance`
  - `scoreSciFactE2EQuestion(input): SciFactE2EScore`
  - `summarizeSciFactE2E(rows): SciFactE2EMetrics`.

- [ ] **Step 1: Write failing stance tests**

Specify the smallest deterministic rules:

- publication `no_evidence` or `retrieval_error`, or no claims with an explicit insufficiency limitation => NEI;
- a single clear claim beginning with an affirmative answer to the quoted statement => SUPPORT;
- a single clear claim explicitly denying the statement or asserting its opposite => CONTRADICT;
- partial/weak answers, mixed claim directions, hedged association-vs-causation answers, or no deterministic cue => UNSCORABLE.

Use exact normalized cue sets, not sentiment or broad keyword counting. Include negation-scope cases. Tests must prove ambiguous natural prose remains UNSCORABLE.

- [ ] **Step 2: Write failing metric tests**

Cover 7/7/6 denominators, random/difficult breakdowns, confusion matrix excluding UNSCORABLE but reporting its count, citation validity, expected-document retrieval, rationale availability, correct stance plus citation, search-count distribution, overlap, later-search lift, publication success, latency/usage/cost, and null rates for empty denominators.

- [ ] **Step 3: Run RED**

Run: `npx vitest --run test/evaluation/scifact-e2e-score.test.ts`
Expected: fail because scorer does not exist.

- [ ] **Step 4: Implement minimal pure functions**

Keep all rules in one focused module. Never infer a label with another model. Preserve automatic stance and an optional empty `manualReview` field in report output only; do not alter official metrics.

- [ ] **Step 5: Run GREEN and commit**

```bash
npx vitest --run test/evaluation/scifact-e2e-score.test.ts
git add src/evaluation/scifact-e2e-score.ts test/evaluation/scifact-e2e-score.test.ts
git commit -m "feat(eval): score end-to-end Archivist answers"
```

---

### Task 4: In-memory normal-runtime seam

**Files:**

- Modify: `src/pi/runtime.ts`
- Modify: `test/pi/runtime.test.ts`

**Interfaces:**

- Consumes: existing `createArchivistRuntime(container, launchCwd, selection?)` callers unchanged.
- Produces: one optional internal runtime option that selects `SessionManager.inMemory(launchCwd)` and disables retry/compaction while preserving the bundled policy, normal tools, search gate, publication turn, model, and thinking selection. The default path remains byte-for-byte equivalent in behavior.

- [ ] **Step 1: Write failing runtime-seam tests**

Assert the optional evaluation mode creates no session file, uses an in-memory manager, disables retry/compaction, and still loads the bundled policy, normal tool names, configured model/thinking, fresh search gate, and fresh publication turn. Existing default-runtime tests must continue to prove persistent normal behavior.

- [ ] **Step 2: Run RED**

Run: `npx vitest --run test/pi/runtime.test.ts`
Expected: new evaluation-mode tests fail because the option does not exist.

- [ ] **Step 3: Add the smallest option**

Add one exact optional object parameter or internal exported factory; do not introduce an interface with one implementation and do not copy the runtime. Route only session-manager creation and retry/compaction settings through it. Keep every existing caller unchanged.

- [ ] **Step 4: Run GREEN and commit**

```bash
npx vitest --run test/pi/runtime.test.ts test/pi/tools.test.ts
npm run typecheck
git add src/pi/runtime.ts test/pi/runtime.test.ts
git commit -m "refactor(pi): allow isolated in-memory sessions"
```

---

### Task 5: Fresh normal Archivist session runner

**Files:**

- Create: `src/evaluation/scifact-e2e-session.ts`
- Test: `test/evaluation/scifact-e2e-session.test.ts`

**Interfaces:**

- Consumes: Task 4's in-memory normal runtime, Task 2's trace collector, one public question, and injected runtime factory for tests.
- Produces:
  - `createSciFactE2ERunner(input): SciFactE2ERunner`
  - `runner.identity`
  - `runner.run(question): Promise<SciFactE2EAttempt>` containing only reduced public trace, validated answer, latency, usage, and stable failure.

- [ ] **Step 1: Write failing session tests**

Using fake runtimes, cover: a new runtime per call; disposal in every path; zero/one/three searches; fourth search rejected by the normal gate; evidence read; grounded/partial/no-evidence publication; missing publication; invalid tool output; provider error throws; destructive confirmed tool attempt becomes a stable invalid row; usage and monotonic latency aggregate correctly. Assert no evaluation system text, stance tool, or altered grounded-answer schema exists.

- [ ] **Step 2: Run RED**

Run: `npx vitest --run test/evaluation/scifact-e2e-session.test.ts`
Expected: fail because runner does not exist.

- [ ] **Step 3: Implement the thin runner**

Create Task 4's normal in-memory runtime, subscribe Task 2's collector, submit the public question once, collect the accepted rendered answer from the normal publication turn, then dispose. Do not reproduce tool or runtime setup.

- [ ] **Step 4: Run GREEN and commit**

```bash
npx vitest --run test/evaluation/scifact-e2e-session.test.ts test/pi/runtime.test.ts test/pi/tools.test.ts
npm run typecheck
git add src/evaluation/scifact-e2e-session.ts test/evaluation/scifact-e2e-session.test.ts
git commit -m "feat(eval): run fresh normal Archivist sessions"
```

---

### Task 6: Strict atomic checkpoint and publication

**Files:**

- Create: `src/evaluation/scifact-e2e-checkpoint.ts`
- Test: `test/evaluation/scifact-e2e-checkpoint.test.ts`

**Interfaces:**

- Consumes: exact run identity and public result rows from Tasks 1–5.
- Produces `openSciFactE2ECheckpoint({ outputDirectory, identity, create })` with maps, `saveResult`, and `publish`.

- [ ] **Step 1: Write failing checkpoint tests**

Adapt the proven reasoning-checkpoint lifecycle tests: atomic initial checkpoint before provider work; numeric question ordering; one immutable row per question; resume; temp-file crash recovery; stale policy/manifest/model/corpus fingerprint rejection; malformed/extra-key rejection; symlink/non-file rejection; busy/closed guards; defensive copies; publication rollback; exact final two files; checkpoint removal after success; completed-output reuse rejection.

- [ ] **Step 2: Run RED**

Run: `npx vitest --run test/evaluation/scifact-e2e-checkpoint.test.ts`
Expected: fail because checkpoint does not exist.

- [ ] **Step 3: Implement the smallest strict store**

Copy the proven lifecycle pattern, not its SciFact reasoning row schema. Identity includes manifest digest, bundled-policy digest, corpus/index fingerprint, model/thinking, question IDs, and evaluator version.

- [ ] **Step 4: Run GREEN and commit**

```bash
npx vitest --run test/evaluation/scifact-e2e-checkpoint.test.ts
git add src/evaluation/scifact-e2e-checkpoint.ts test/evaluation/scifact-e2e-checkpoint.test.ts
git commit -m "feat(eval): checkpoint end-to-end SciFact runs"
```

---

### Task 7: Cost-gated sequential orchestration

**Files:**

- Create: `src/evaluation/scifact-e2e.ts`
- Test: `test/evaluation/scifact-e2e.test.ts`

**Interfaces:**

- Consumes: validated manifest, dedicated corpus/home, runner, checkpoint, registry/index provenance, and cost confirmation.
- Produces `runSciFactE2E(input): Promise<SciFactE2EPreview | SciFactE2ECompleted>`.

- [ ] **Step 1: Write failing preview/input tests**

Cover explicit train-only split, dedicated home/corpus match, current fingerprint, 25 questions and group balance, selected model, maximum 75 searches, completed/remaining checkpoint counts, provider-free preview, no output creation, and symlink-safe rejection when output equals or lies beneath source/home.

- [ ] **Step 2: Write failing orchestration tests**

Cover checkpoint creation before first session; credentials checked only after checkpoint; numeric sequential execution; completed rows skipped; one fresh runner attempt per remaining question; provider error stops; invalid attempt saved; local post-run expected-paper/rationale scoring without exposing gold data to session; final summary and exact publication; no dev-source read; no embedding call outside searches chosen by normal model.

- [ ] **Step 3: Run RED**

Run: `npx vitest --run test/evaluation/scifact-e2e.test.ts`
Expected: fail because orchestrator does not exist.

- [ ] **Step 4: Implement orchestration**

Reuse `assertDedicatedEvaluationHome`, `matchSciFactCorpus`, fingerprint checks, and nearest-existing-ancestor path protection. Sort by numeric question ID, save after each attempt, and derive metrics only from checkpoint rows.

- [ ] **Step 5: Run GREEN and commit**

```bash
npx vitest --run test/evaluation/scifact-e2e.test.ts
npm run typecheck
git add src/evaluation/scifact-e2e.ts test/evaluation/scifact-e2e.test.ts
git commit -m "feat(eval): orchestrate end-to-end SciFact runs"
```

---

### Task 8: Source-checkout CLI

**Files:**

- Create: `scripts/evaluate-scifact-e2e.ts`
- Test: `test/scripts/evaluate-scifact-e2e.test.ts`
- Modify: `package.json`
- Modify: `README.md`

**Interfaces:**

- CLI: `npm run eval:scifact:e2e -- --source <path> --home <path> --split train --output <path> [--confirm-provider-cost]`

- [ ] **Step 1: Write failing CLI tests**

Test strict argument parsing: all explicit flags required; duplicate/unknown flags rejected; only train accepted; confirmation is boolean; preview prints one bounded JSON object and creates no output; source-checkout guard gives a stable error from packed installations.

- [ ] **Step 2: Run RED**

Run: `npx vitest --run test/scripts/evaluate-scifact-e2e.test.ts`
Expected: fail because the script does not exist.

- [ ] **Step 3: Implement CLI and documentation**

Follow existing SciFact CLI parsing/container creation. The evaluator never stages credentials. README states expected maximum 75 searches and 25 judgments, explicit paid confirmation, temporary external credential operation, resume behavior, output files, and that normal Archivist policy/query behavior is unchanged. Do not add a permanent report generator: after the one baseline run, produce the optional external Markdown review with a disposable local script from the two final artifacts.

- [ ] **Step 4: Run GREEN and commit**

```bash
npx vitest --run test/scripts/evaluate-scifact-e2e.test.ts
npm run typecheck
git add scripts/evaluate-scifact-e2e.ts test/scripts/evaluate-scifact-e2e.test.ts package.json README.md
git commit -m "feat(eval): add end-to-end SciFact command"
```

---

### Task 9: Packaging boundary and full verification

**Files:**

- Modify: `package.json`
- Modify: `test/release/layer-1-contract.test.ts`
- Modify tests only if verification exposes a task-owned defect.

**Interfaces:**

- Produces package-native exclusion for compiled `scifact-e2e*` modules/scripts and a final verified branch.

- [ ] **Step 1: Add a failing real pack regression**

Extend the existing `npm pack --dry-run --json` test to reject:

```text
dist/evaluation/scifact-e2e*.js
dist/scripts/evaluate-scifact-e2e.js
```

- [ ] **Step 2: Run RED**

Run: `npx vitest --run test/release/layer-1-contract.test.ts`
Expected: fail because compiled evaluator files are packed.

- [ ] **Step 3: Add minimal package exclusions**

Use package `files` negations only. Do not alter build output or add cleanup scripts.

- [ ] **Step 4: Run focused verification**

```bash
npx vitest --run test/evaluation/scifact-e2e-manifest.test.ts test/evaluation/scifact-e2e-trace.test.ts test/evaluation/scifact-e2e-score.test.ts test/evaluation/scifact-e2e-session.test.ts test/evaluation/scifact-e2e-checkpoint.test.ts test/evaluation/scifact-e2e.test.ts test/scripts/evaluate-scifact-e2e.test.ts test/release/layer-1-contract.test.ts
npm run typecheck
npm run build
```

Expected: all pass with no provider calls.

- [ ] **Step 5: Run full verification**

```bash
npm test
npm run test:scifact-metrics
npm pack --dry-run --json > /tmp/archivist-e2e-pack.json
git diff --check
```

Use `lens_diagnostics mode=all` and LSP diagnostics for every changed TypeScript file before declaring completion. If the known shared-`dist` release-test race appears, reproduce affected tests serially and report it separately; do not fold an unrelated race fix into this feature.

- [ ] **Step 6: Run provider-free preview**

```bash
npm run eval:scifact:e2e -- \
  --source "$HOME/Documents/Archivist/scifact" \
  --home "$HOME/Documents/Archivist/scifact-eval-home" \
  --split train \
  --output "$HOME/Documents/Archivist/scifact-e2e-baseline"
```

Expected: bounded 25-question preview, no provider call, no output directory.

- [ ] **Step 7: Commit**

```bash
git add package.json test/release/layer-1-contract.test.ts
git commit -m "fix(eval): keep end-to-end tooling source-only"
```

---

## Final review gates

- Request a task-scoped review after every task.
- Before integration, request one whole-branch code review against the design and this plan.
- Any independent final-review problems must be assigned to one fixer per owning task and re-reviewed.
- Do not stage credentials or execute the paid 25-question baseline until implementation is merged, provider-free preview passes, and the user separately approves the quoted provider cost.

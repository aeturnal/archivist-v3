# SciFact Reasoning and Citation Evaluation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a resumable, cost-gated SciFact evaluator that gives Archivist's selected conversational model fixed retrieved passages, records one structured three-way judgment per claim, and scores decisions and citations against official SciFact evidence.

**Architecture:** Source-checkout-only TypeScript tooling extends the trusted SciFact loaders with official labels/rationales, validates an existing retrieval run, reads only selected canonical chunks from LanceDB, and runs one isolated in-memory Pi session per claim with a single terminating judgment tool. A checkpoint stores no-evidence retrieval rows and completed judgments; the final output atomically becomes only `run.jsonl` and `metrics.json`.

**Tech Stack:** Node.js 22, TypeScript 5.9, TypeBox, Vitest, `@lancedb/lancedb`, existing Archivist container/retrieval/ranking services, and `@earendil-works/pi-coding-agent` 0.84.1.

## Global Constraints

- Follow `docs/superpowers/specs/2026-08-11-scifact-reasoning-evaluation-design.md` exactly.
- Keep this source-checkout tooling out of the packed npm runtime.
- Add no dependency and no SciFact-specific field to Archivist's production answer contract.
- Require explicit `--source`, `--home`, `--retrieval`, `--split`, and `--output`; never default to `dev`.
- Refuse normal Archivist homes and require the exact active corpus and Layer 2 fingerprint.
- Make no embedding or conversational-provider request without `--confirm-provider-cost`.
- Reuse existing retrieval rows for evidence-bearing claims; embed only no-evidence claims that are absent from the checkpoint.
- Give the model exactly ten fixed passages, in rank order, with no scores, gold labels, qrels, or rationales.
- Use the dedicated evaluation home's selected provider/model/thinking level and isolated credentials; no environment or normal-Pi fallback.
- Use one fresh in-memory session per claim, no discovered resources, no built-in tools, and only `submit_scifact_judgment`.
- Save public quotes and explanations, but never save full prompt passages, credentials, vectors, raw provider payloads, or hidden reasoning.
- Completed output contains only `run.jsonl` and `metrics.json`; checkpoints are atomic and disappear after publication.
- Automated verification is provider-free and does not import, embed, or run a real conversational model.
- Ponytail: reuse existing helpers first, prefer one direct function over a new abstraction, and do not add configuration for fixed v1 values.

---

## File Map

**Create:**

- `src/evaluation/scifact-reasoning-source.ts` — official verification-label and rationale loader.
- `src/evaluation/scifact-retrieval-run.ts` — strict loader for completed retrieval artifacts.
- `src/evaluation/scifact-reasoning-evidence.ts` — read-only selected-chunk loader and model prompt formatter.
- `src/evaluation/scifact-reasoning-score.ts` — judgment validation, citation scoring, and aggregate metrics.
- `src/evaluation/scifact-reasoning-model.ts` — isolated Pi session and terminating judgment tool.
- `src/evaluation/scifact-reasoning-checkpoint.ts` — atomic checkpoint and final publication.
- `src/evaluation/scifact-reasoning.ts` — confirmation gate and complete run orchestration.
- `scripts/evaluate-scifact-reasoning.ts` — source-checkout CLI.
- Focused test files matching each source module under `test/evaluation/` and one CLI test under `test/scripts/`.

**Modify:**

- `src/evaluation/scifact-retrieval.ts` — export and reuse the fixed candidate/document depths and public run-row type.
- `package.json` — add `eval:scifact:reasoning`.
- `README.md` — document the source-checkout command, credentials, outputs, and cost warning.

No production corpus, answer, citation, or Pi runtime schema file changes.

---

### Task 1: Load Official Judgments and Rationales

**Files:**

- Create: `src/evaluation/scifact-reasoning-source.ts`
- Create: `test/evaluation/scifact-reasoning-source.test.ts`

**Interfaces:**

- Consumes: `SciFactCorpusSource` and `SciFactSplitSource` from `src/evaluation/scifact-source.ts`.
- Produces:

```ts
export type SciFactJudgment = "SUPPORT" | "CONTRADICT" | "NOT_ENOUGH_EVIDENCE";

export interface SciFactReasoningEvidence {
 readonly documentId: string;
 readonly label: "SUPPORT" | "CONTRADICT";
 readonly rationaleSets: readonly (readonly string[])[];
}

export interface SciFactReasoningClaim {
 readonly claimId: string;
 readonly text: string;
 readonly expectedJudgment: SciFactJudgment;
 readonly evidence: readonly SciFactReasoningEvidence[];
}

export interface SciFactReasoningSource {
 readonly split: SciFactSplitSource["split"];
 readonly claims: readonly SciFactReasoningClaim[];
 readonly verificationSha256: string;
}

export function loadSciFactReasoningSource(
 corpus: SciFactCorpusSource,
 split: SciFactSplitSource,
): Promise<SciFactReasoningSource>;
```

- [ ] **Step 1: Write failing source-loader tests**

Create a minimal temporary prepared source with queries, qrels, and `verification.jsonl`. Prove:

```ts
expect(result.claims).toEqual([
 {
  claimId: "1",
  text: "Claim one.",
  expectedJudgment: "SUPPORT",
  evidence: [{
   documentId: "10",
   label: "SUPPORT",
   rationaleSets: [["Supporting sentence."]],
  }],
 },
 {
  claimId: "2",
  text: "Claim two.",
  expectedJudgment: "NOT_ENOUGH_EVIDENCE",
  evidence: [],
 },
]);
expect(result.verificationSha256).toMatch(/^[0-9a-f]{64}$/u);
```

Also reject duplicate claim IDs, unknown/missing qrel evidence, verification claim-text mismatch, empty rationale sets/sentences, unsupported labels, extra object keys, and conflicting SUPPORT/CONTRADICT labels for one claim. Permit extra `cited_document_ids` entries that have no evidence, matching official claim 1041.

- [ ] **Step 2: Run the focused test and verify RED**

Run: `npm test -- test/evaluation/scifact-reasoning-source.test.ts`

Expected: FAIL because `scifact-reasoning-source.ts` does not exist.

- [ ] **Step 3: Implement the minimum strict loader**

Read only `resolve(corpus.root, "eval", split.split, "verification.jsonl")`. Parse exact objects with keys `claim_id`, `claim`, `cited_document_ids`, and `evidence`; parse each evidence object and rationale set strictly. Join by the already validated split queries and qrels. Sort nothing independently: preserve the split query order and official evidence order.

Use a local SHA-256 helper and fail before returning partial data. Do not change `scifact-source.ts`.

- [ ] **Step 4: Run source tests and type diagnostics**

Run:

```bash
npm test -- test/evaluation/scifact-reasoning-source.test.ts test/evaluation/scifact-source.test.ts
```

Expected: both files PASS.

Run `lsp_diagnostics` on the new source and test files; expected: no errors.

- [ ] **Step 5: Commit**

```bash
git add src/evaluation/scifact-reasoning-source.ts test/evaluation/scifact-reasoning-source.test.ts
git commit -m "feat(eval): load SciFact reasoning labels"
```

---

### Task 2: Validate Completed Retrieval Artifacts

**Files:**

- Modify: `src/evaluation/scifact-retrieval.ts`
- Create: `src/evaluation/scifact-retrieval-run.ts`
- Create: `test/evaluation/scifact-retrieval-run.test.ts`
- Modify: `test/evaluation/scifact-retrieval.test.ts`

**Interfaces:**

- Produces from `scifact-retrieval.ts`:

```ts
export const SCIFACT_CANDIDATE_DEPTH = 100;
export const SCIFACT_DOCUMENT_DEPTH = 10;
export type SciFactRetrievalRunRow = SuccessfulRunRow | ExcludedRunRow;
```

- Produces from the new loader:

```ts
export interface LoadedSciFactRetrievalRun {
 readonly directory: string;
 readonly runSha256: string;
 readonly metricsSha256: string;
 readonly rowsByClaimId: ReadonlyMap<string, SciFactRetrievalRunRow>;
 readonly embedding: { readonly provider: string; readonly model: string };
}

export function loadSciFactRetrievalRun(input: {
 readonly directory: string;
 readonly corpus: SciFactCorpusSource;
 readonly split: SciFactSplitSource;
 readonly indexFingerprint: string;
 readonly embedding: { readonly provider: string; readonly model: string };
}): Promise<LoadedSciFactRetrievalRun>;
```

- [ ] **Step 1: Export existing fixed retrieval values without behavior changes**

Rename the private constants to the exported names and use them in `runSciFactRetrieval`. Export the existing row type. Update the current retrieval test imports and assert the public constants remain 100 and 10.

- [ ] **Step 2: Write failing retrieval-artifact tests**

Build a two-claim fixture: one `success` row with exactly ten unique ranked documents and one `excluded_no_evidence` row. Assert the returned row map and both SHA-256 digests.

Reject:

- files other than `run.jsonl` and `metrics.json`;
- symlink/non-file artifacts;
- wrong split/source digests/fingerprint/embedding/depths;
- missing, duplicate, unknown, or extra claim rows;
- `success` for a no-evidence claim or `excluded_no_evidence` for an evidence claim;
- fewer/more than ten documents, non-sequential ranks, duplicate documents/chunks, unknown corpus IDs, empty chunk IDs, or non-finite scores/latencies;
- malformed/extra row and metrics keys.

- [ ] **Step 3: Run the focused tests and verify RED**

Run:

```bash
npm test -- test/evaluation/scifact-retrieval-run.test.ts test/evaluation/scifact-retrieval.test.ts
```

Expected: the existing test passes and the new loader test fails because its module is absent.

- [ ] **Step 4: Implement the strict two-file loader**

Use `readdir`, `lstat`, `readFile`, `resolve`, and `createHash` from the Node standard library. Parse JSONL line by line, require exact keys by status, and validate rows against every split query. Do not invoke a provider or open Archivist state.

Ponytail: keep artifact parsing in this one file; do not add a generic JSON schema framework.

- [ ] **Step 5: Run focused and existing retrieval tests**

Run:

```bash
npm test -- test/evaluation/scifact-retrieval-run.test.ts test/evaluation/scifact-retrieval.test.ts test/evaluation/scifact-ranking.test.ts
```

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/evaluation/scifact-retrieval.ts src/evaluation/scifact-retrieval-run.ts test/evaluation/scifact-retrieval.test.ts test/evaluation/scifact-retrieval-run.test.ts
git commit -m "feat(eval): validate SciFact retrieval runs"
```

---

### Task 3: Read and Format Fixed Canonical Evidence

**Files:**

- Create: `src/evaluation/scifact-reasoning-evidence.ts`
- Create: `test/evaluation/scifact-reasoning-evidence.test.ts`

**Interfaces:**

- Produces:

```ts
export interface SciFactReasoningPassage extends RankedSciFactDocument {
 readonly headingPath: readonly string[];
 readonly text: string;
}

export function loadSciFactReasoningPassages(input: {
 readonly lanceDbDirectory: string;
 readonly documents: readonly RankedSciFactDocument[];
 readonly sourceIdByVersionId: ReadonlyMap<VersionId, string>;
 readonly indexFingerprint: string;
}): Promise<readonly SciFactReasoningPassage[]>;

export function formatSciFactReasoningPrompt(
 claim: Pick<SciFactReasoningClaim, "claimId" | "text">,
 passages: readonly SciFactReasoningPassage[],
): string;
```

- [ ] **Step 1: Write failing Lance and prompt tests**

Use `makeLanceFixture`, index ten rows, and map their version IDs to source IDs. Assert returned passages preserve retrieval rank and score but use stored heading/text.

Assert the formatted prompt includes claim text, rank, document ID, chunk ID, heading, and text, while omitting:

- every similarity score string;
- `expectedJudgment`;
- rationale text not already present in the canonical chunk; and
- qrel/evidence annotations.

Reject duplicate requested chunks, missing chunks, wrong source-document mappings, wrong fingerprints, malformed heading JSON, empty text, and document arrays whose ranks are not 1 through 10.

- [ ] **Step 2: Run the focused test and verify RED**

Run: `npm test -- test/evaluation/scifact-reasoning-evidence.test.ts`

Expected: FAIL because the module does not exist.

- [ ] **Step 3: Implement one bounded read-only Lance scan**

Open `<lanceDbDirectory>/chunks`, select only:

```ts
[
 "version_id",
 "chunk_id",
 "text",
 "heading_path_json",
 "index_fingerprint",
]
```

Filter the approximately 5,196 returned metadata rows to the ten requested chunk IDs. In `finally`, call `table.close()` and then `connection.close()`. Validate every selected row before formatting.

Add this source comment next to the full metadata scan:

```ts
// ponytail: the SciFact corpus has about 5,200 chunks; add a quoted ID predicate only if this scan becomes measurable.
```

Do not read or serialize vectors.

- [ ] **Step 4: Run focused tests and diagnostics**

Run:

```bash
npm test -- test/evaluation/scifact-reasoning-evidence.test.ts test/storage/lance-index.test.ts
```

Expected: PASS.

Run `lsp_diagnostics` on the source/test pair; expected: no errors.

- [ ] **Step 5: Commit**

```bash
git add src/evaluation/scifact-reasoning-evidence.ts test/evaluation/scifact-reasoning-evidence.test.ts
git commit -m "feat(eval): load fixed SciFact evidence"
```

---

### Task 4: Score Decisions, Quotes, Evidence, and Rationales

**Files:**

- Create: `src/evaluation/scifact-reasoning-score.ts`
- Create: `test/evaluation/scifact-reasoning-score.test.ts`

**Interfaces:**

- Produces:

```ts
export interface SciFactJudgmentCitation {
 readonly documentId: string;
 readonly chunkId: string;
 readonly quote: string;
}

export interface SciFactJudgmentSubmission {
 readonly judgment: SciFactJudgment;
 readonly citations: readonly SciFactJudgmentCitation[];
 readonly explanation: string;
}

export interface SciFactJudgmentScore {
 readonly decisionCorrect: boolean;
 readonly citationShapeValid: boolean;
 readonly citationsValid: boolean;
 readonly citesOfficialEvidence: boolean;
 readonly citesCompleteRationale: boolean;
 readonly jointCorrect: boolean;
}

export function scoreSciFactJudgment(input: {
 readonly claim: SciFactReasoningClaim;
 readonly passages: readonly SciFactReasoningPassage[];
 readonly submission: SciFactJudgmentSubmission;
}): SciFactJudgmentScore;
```

- [ ] **Step 1: Write failing table-driven scoring tests**

Cover these exact cases:

1. Correct SUPPORT with an exact quote covering a complete rationale: every flag true.
2. Correct CONTRADICT with multiple quotes collectively covering a two-sentence rationale: joint true.
3. Correct label citing a distractor: decision true, official/rationale/joint false.
4. Correct label with wrong chunk ID or non-exact quote: citations/joint false.
5. Correct NOT_ENOUGH_EVIDENCE with no citations: shape and joint true for the no-evidence claim.
6. NOT_ENOUGH_EVIDENCE with citations: shape/joint false.
7. False SUPPORT on a no-evidence claim: decision/joint false and counted as a false assertion.
8. SUPPORT/CONTRADICT with zero or more than ten citations, empty IDs/quotes, or explanation over 2,000 characters: shape false.
9. Rationale matching tolerates Unicode NFKC and whitespace differences, but quote validation remains literal.
10. Aggregate empty-denominator rates are `null`, never `NaN` or infinity.

- [ ] **Step 2: Run the focused test and verify RED**

Run: `npm test -- test/evaluation/scifact-reasoning-score.test.ts`

Expected: FAIL because the scorer is absent.

- [ ] **Step 3: Implement pure scoring functions**

Use `String.prototype.normalize("NFKC")`, whitespace collapse, maps keyed by `documentId + "\0" + chunkId`, and direct array operations. Do not call an LLM or index.

For complete-rationale scoring, require every sentence in one official rationale set to be contained by at least one valid quote for that same official document.

Ponytail: keep all score arithmetic pure and in this one module; do not add a metrics dependency.

- [ ] **Step 4: Run focused tests and diagnostics**

Run: `npm test -- test/evaluation/scifact-reasoning-score.test.ts`

Expected: PASS.

Run `lsp_diagnostics`; expected: no errors.

- [ ] **Step 5: Commit**

```bash
git add src/evaluation/scifact-reasoning-score.ts test/evaluation/scifact-reasoning-score.test.ts
git commit -m "feat(eval): score SciFact reasoning judgments"
```

---

### Task 5: Run One Isolated Pi Judgment Session

**Files:**

- Create: `src/evaluation/scifact-reasoning-model.ts`
- Create: `test/evaluation/scifact-reasoning-model.test.ts`

**Interfaces:**

- Produces:

```ts
export const SCIFACT_REASONING_PROMPT_VERSION = "scifact-reasoning-v1";

export interface SciFactModelIdentity {
 readonly provider: string;
 readonly model: string;
 readonly thinkingLevel: string;
}

export interface SciFactModelUsage {
 readonly input: number;
 readonly output: number;
 readonly cacheRead: number;
 readonly cacheWrite: number;
 readonly reasoning?: number;
 readonly cost: number;
}

export type SciFactModelAttempt =
 | {
  readonly outcome: "submitted";
  readonly submission: SciFactJudgmentSubmission;
  readonly latencyMs: number;
  readonly usage: SciFactModelUsage;
 }
 | {
  readonly outcome: "invalid_model_output";
  readonly reason: "missing_submission" | "repeated_submission" | "malformed_submission";
  readonly latencyMs: number;
  readonly usage: SciFactModelUsage;
 };

export interface SciFactJudge {
 readonly identity: SciFactModelIdentity;
 judge(
  claim: Pick<SciFactReasoningClaim, "claimId" | "text">,
  passages: readonly SciFactReasoningPassage[],
 ): Promise<SciFactModelAttempt>;
}

export function createSciFactJudge(input: {
 readonly runtime: ArchivistRuntime;
 readonly cwd: string;
 readonly agentDir: string;
 readonly now?: () => number;
 readonly createSession?: typeof createAgentSession;
}): SciFactJudge;
```

- [ ] **Step 1: Write failing isolation and capture tests**

Inject a fake `createSession` that captures its options and invokes the custom tool. Assert:

- the runtime's selected model, model runtime, and thinking level are passed unchanged;
- session manager and settings are in-memory;
- compaction and model-output retries are disabled;
- the resource loader returns no extensions, skills, prompts, themes, context files, or appended prompt;
- the tool allowlist contains only `submit_scifact_judgment`;
- the tool schema accepts the three literal judgments, at most ten citations, non-empty IDs/quotes, and a 1–2,000-character explanation;
- the tool result has `terminate: true`;
- the prompt omits scores and gold data;
- one submission returns `submitted`;
- zero, repeated, or schema-invalid submissions return the matching invalid outcome;
- provider/session rejection is thrown for Task 7 to checkpoint and stop;
- assistant-message usage sums input/output/cache/reasoning/cost once; and
- negative/non-finite latency or usage is rejected.

- [ ] **Step 2: Run the focused test and verify RED**

Run: `npm test -- test/evaluation/scifact-reasoning-model.test.ts`

Expected: FAIL because the module does not exist.

- [ ] **Step 3: Implement the minimal full-control SDK session**

Follow the installed SDK's `examples/sdk/12-full-control.ts` and `examples/extensions/structured-output.ts`:

```ts
const settingsManager = SettingsManager.inMemory({
 compaction: { enabled: false },
 retry: { enabled: false },
});

const { session } = await createSession({
 cwd: input.cwd,
 agentDir: input.agentDir,
 model,
 thinkingLevel: input.runtime.session.thinkingLevel,
 modelRuntime: input.runtime.services.modelRuntime,
 resourceLoader,
 tools: ["submit_scifact_judgment"],
 customTools: [judgmentTool],
 sessionManager: SessionManager.inMemory(input.cwd),
 settingsManager,
});
```

Always dispose the claim session in `finally`. Do not persist sessions or expose any other tool. The model-facing system prompt is a fixed string in this module and includes the exact decision rules from the spec.

- [ ] **Step 4: Run model tests and Pi compatibility tests**

Run:

```bash
npm test -- test/evaluation/scifact-reasoning-model.test.ts test/pi/session-compat.test.ts test/pi/runtime.test.ts
```

Expected: PASS with no network/provider call.

- [ ] **Step 5: Commit**

```bash
git add src/evaluation/scifact-reasoning-model.ts test/evaluation/scifact-reasoning-model.test.ts
git commit -m "feat(eval): run isolated SciFact judgments"
```

---

### Task 6: Persist and Resume Atomic Checkpoints

**Files:**

- Create: `src/evaluation/scifact-reasoning-checkpoint.ts`
- Create: `test/evaluation/scifact-reasoning-checkpoint.test.ts`

**Interfaces:**

- Produces:

```ts
export const SCIFACT_REASONING_CHECKPOINT_VERSION = "scifact-reasoning-checkpoint-v1";

export interface SciFactReasoningIdentity {
 readonly split: SciFactSplit;
 readonly sourceDigests: {
  readonly manifestSha256: string;
  readonly queriesSha256: string;
  readonly qrelsSha256: string;
  readonly verificationSha256: string;
 };
 readonly retrievalDigests: { readonly runSha256: string; readonly metricsSha256: string };
 readonly indexFingerprint: string;
 readonly embedding: { readonly provider: string; readonly model: string };
 readonly conversationalModel: SciFactModelIdentity;
 readonly promptVersion: typeof SCIFACT_REASONING_PROMPT_VERSION;
}

export type SciFactReasoningRunRow =
 | {
  readonly claimId: string;
  readonly outcome: "submitted";
  readonly expectedJudgment: SciFactJudgment;
  readonly judgment: SciFactJudgment;
  readonly explanation: string;
  readonly citations: readonly SciFactJudgmentCitation[];
  readonly documents: readonly RankedSciFactDocument[];
  readonly score: SciFactJudgmentScore;
  readonly latencyMs: number;
  readonly usage: SciFactModelUsage;
 }
 | {
  readonly claimId: string;
  readonly outcome: "invalid_model_output";
  readonly expectedJudgment: SciFactJudgment;
  readonly reason: "missing_submission" | "repeated_submission" | "malformed_submission";
  readonly documents: readonly RankedSciFactDocument[];
  readonly latencyMs: number;
  readonly usage: SciFactModelUsage;
 };

export interface SciFactReasoningCheckpointStore {
 readonly noEvidenceDocumentsByClaimId: ReadonlyMap<string, readonly RankedSciFactDocument[]>;
 readonly resultRowsByClaimId: ReadonlyMap<string, SciFactReasoningRunRow>;
 saveNoEvidenceDocuments(claimId: string, documents: readonly RankedSciFactDocument[]): Promise<void>;
 saveResult(row: SciFactReasoningRunRow): Promise<void>;
 publish(metrics: unknown): Promise<void>;
}

export function openSciFactReasoningCheckpoint(input: {
 readonly outputDirectory: string;
 readonly identity: SciFactReasoningIdentity;
 readonly create: boolean;
}): Promise<SciFactReasoningCheckpointStore>;
```

Define the run row in the checkpoint module because it is the persistence boundary. Task 7 re-exports it; do not import the runner from the checkpoint module and create a cycle.

- [ ] **Step 1: Write failing checkpoint tests**

Prove:

- absent output creates a directory and versioned checkpoint only when opened for a confirmed run;
- an exact matching checkpoint resumes both no-evidence document rows and result rows;
- split/source/retrieval/index/embedding/model/thinking/prompt mismatches reject without changing bytes;
- malformed, duplicate, unknown, or out-of-order rows reject;
- save uses a same-directory temporary file plus atomic rename;
- a simulated write/rename failure leaves the previous checkpoint readable;
- completed `run.jsonl`/`metrics.json` or unrelated files reject no-clobber;
- publication writes stable claim-ID-ordered JSONL and pretty JSON metrics, then removes checkpoint/temp files;
- the completed directory has exactly `run.jsonl` and `metrics.json`.

- [ ] **Step 2: Run the focused test and verify RED**

Run: `npm test -- test/evaluation/scifact-reasoning-checkpoint.test.ts`

Expected: FAIL because the checkpoint module is absent.

- [ ] **Step 3: Implement one JSON checkpoint file**

Use `mkdir`, `readdir`, `readFile`, `writeFile`, `rename`, `unlink`, and `lstat`. The checkpoint JSON object has exact keys:

```ts
{
 version: SCIFACT_REASONING_CHECKPOINT_VERSION,
 identity,
 noEvidenceRetrievalRows: [...],
 resultRows: [...],
}
```

Write `checkpoint.json.tmp`, rename it over `checkpoint.json`, and clean only that owned temporary name after failures. Serialize stable claim-ID order on every save; 50 claims is small enough that whole-file replacement is simpler and safer than an append log.

- [ ] **Step 4: Run focused tests and diagnostics**

Run: `npm test -- test/evaluation/scifact-reasoning-checkpoint.test.ts`

Expected: PASS.

Run `lsp_diagnostics`; expected: no errors.

- [ ] **Step 5: Commit**

```bash
git add src/evaluation/scifact-reasoning-checkpoint.ts test/evaluation/scifact-reasoning-checkpoint.test.ts
git commit -m "feat(eval): checkpoint SciFact reasoning runs"
```

---

### Task 7: Orchestrate the Cost-Gated Reasoning Run

**Files:**

- Create: `src/evaluation/scifact-reasoning.ts`
- Create: `test/evaluation/scifact-reasoning.test.ts`
- Modify: `src/evaluation/scifact-reasoning-checkpoint.ts`
- Modify: `test/evaluation/scifact-reasoning-checkpoint.test.ts`

**Interfaces:**

- Produces:

```ts
export interface SciFactReasoningPreview {
 readonly kind: "confirmation_required";
 readonly total: number;
 readonly evidence: number;
 readonly noEvidence: number;
 readonly completed: number;
 readonly remaining: number;
 readonly noEvidenceEmbeddingsRequired: number;
 readonly model: SciFactModelIdentity;
}

export function runSciFactReasoning(input: {
 readonly corpus: SciFactCorpusSource;
 readonly split: SciFactSplitSource;
 readonly reasoning: SciFactReasoningSource;
 readonly retrieval: LoadedSciFactRetrievalRun;
 readonly app: Pick<ArchivistContainer, "layout" | "registry" | "denseRetrieval" | "check">;
 readonly judge: SciFactJudge;
 readonly outputDirectory: string;
 readonly confirmProviderCost: boolean;
 readonly archivistVersion: string;
 readonly now?: () => number;
 readonly loadPassages?: typeof loadSciFactReasoningPassages;
}): Promise<SciFactReasoningPreview | {
 readonly kind: "completed";
 readonly total: number;
 readonly evidence: number;
 readonly noEvidence: number;
}>;
```

- [ ] **Step 1: Write failing orchestration tests**

Use fake registry, dense retrieval, judge, passage loader, and checkpoint filesystem. Cover:

1. Preview validates corpus/retrieval/model/checkpoint and returns exact counts with zero dense-search and judge calls.
2. A confirmed run requires `embeddingCredential === "ready"` and `conversationalCredential === "ready"` from provider-free `app.check()` before the first dense-search or judge call; missing/invalid credentials stop with zero provider calls.
3. Evidence-bearing claims reuse retrieval rows and never call dense search.
4. Each missing no-evidence claim calls dense search once with candidate depth 100, ranks with the existing `rankSciFactDocuments`, requires ten documents, and checkpoints them before judge invocation.
5. Resume reuses no-evidence rows and completed judgments with zero repeated provider calls.
6. Claims execute in numeric claim-ID order, one judge call at a time.
7. Scores remain absent from the captured model prompt but appear in the result row.
8. Submitted judgments are scored and checkpointed after each claim.
9. Invalid model outputs become stable result rows and processing continues.
10. Dense retrieval, passage loading, judge/provider, invalid latency, and checkpoint errors stop while preserving the last valid checkpoint.
11. Final metrics contain all design-required identities, counts, rates, label breakdowns, latency, usage/cost, and Archivist version.
12. Final output has only two files and contains explanations/quotes but no complete passages, vectors, credentials, raw payloads, or hidden reasoning fields.

- [ ] **Step 2: Run the focused test and verify RED**

Run:

```bash
npm test -- test/evaluation/scifact-reasoning.test.ts test/evaluation/scifact-reasoning-checkpoint.test.ts
```

Expected: the checkpoint tests pass and the new runner test fails because its module is absent.

- [ ] **Step 3: Implement the straight-line runner**

Re-export `SciFactReasoningRunRow` from the checkpoint module. Keep aggregate count/rate, latency P50/P95/max, label-breakdown, and usage/cost arithmetic private in this runner so the pure scorer does not import the persistence layer.

The implementation order is fixed:

```ts
assertSameFingerprint(await app.registry.readFingerprint(), app.denseRetrieval.fingerprint);
const active = await app.registry.listManagedActiveVersions();
const { sourceIdByVersionId } = matchSciFactCorpus(corpus, active, true);
const checkpoint = await openSciFactReasoningCheckpoint({
 outputDirectory,
 identity,
 create: confirmProviderCost,
});

if (!confirmProviderCost) return preview(checkpoint);

const health = await app.check();
if (health.embeddingCredential !== "ready" || health.conversationalCredential !== "ready") {
 throw new Error("SciFact reasoning evaluation credentials are not ready.");
}

for (const claim of reasoning.claims) {
 if (checkpoint.resultRowsByClaimId.has(claim.claimId)) continue;
 const documents = claim.evidence.length > 0
  ? successfulRetrievalDocuments(retrieval, claim.claimId)
  : await retrieveOrResumeNoEvidenceDocuments(claim, checkpoint);
 const passages = await loadPassages({
  lanceDbDirectory: app.layout.lanceDbDir,
  documents,
  sourceIdByVersionId,
  indexFingerprint: app.denseRetrieval.fingerprint.value,
 });
 const attempt = await judge.judge(claim, passages);
 await checkpoint.saveResult(resultRow(claim, documents, attempt));
}

await checkpoint.publish(summary);
```

Do not introduce queues, concurrency, retry loops, or a second ranking implementation.

- [ ] **Step 4: Run the full evaluation test group**

Run:

```bash
npm test -- test/evaluation/scifact-reasoning-source.test.ts test/evaluation/scifact-retrieval-run.test.ts test/evaluation/scifact-reasoning-evidence.test.ts test/evaluation/scifact-reasoning-score.test.ts test/evaluation/scifact-reasoning-model.test.ts test/evaluation/scifact-reasoning-checkpoint.test.ts test/evaluation/scifact-reasoning.test.ts
```

Expected: PASS.

- [ ] **Step 5: Run LSP diagnostics before broader tests**

Run `lsp_diagnostics` on `src/evaluation/` and the seven focused test files. Expected: no TypeScript errors.

- [ ] **Step 6: Commit**

```bash
git add src/evaluation/scifact-reasoning.ts src/evaluation/scifact-reasoning-checkpoint.ts test/evaluation/scifact-reasoning.test.ts test/evaluation/scifact-reasoning-checkpoint.test.ts
git commit -m "feat(eval): run SciFact reasoning evaluation"
```

---

### Task 8: Add the Source-Checkout CLI and Documentation

**Files:**

- Create: `scripts/evaluate-scifact-reasoning.ts`
- Create: `test/scripts/evaluate-scifact-reasoning.test.ts`
- Modify: `package.json`
- Modify: `README.md`

**Interfaces:**

- Produces npm command `eval:scifact:reasoning` with the exact arguments in the design.
- Reuses `createArchivistContainer`, `createArchivistRuntime`, `assertDedicatedEvaluationHome`, all trusted loaders, `createSciFactJudge`, and `runSciFactReasoning`.

- [ ] **Step 1: Write failing CLI parser and lifecycle tests**

Test:

- every required argument is mandatory and duplicate/unknown flags reject;
- split parsing reuses `parseSciFactSplit` and has no default;
- `--confirm-provider-cost` is duplicate-safe;
- relative source/home/retrieval/output values are resolved consistently, while dedicated-home validation remains authoritative;
- the CLI creates the container and Archivist runtime once, loads the selected model, creates the judge, and disposes runtime/container in `finally`;
- preview writes one JSON line containing total/evidence/no-evidence/completed/remaining/embedding-required counts and model identifiers;
- completed output writes one bounded JSON line;
- dependency fakes prove no provider call in preview; and
- startup/model/config errors still dispose initialized resources.

- [ ] **Step 2: Run the focused test and verify RED**

Run: `npm test -- test/scripts/evaluate-scifact-reasoning.test.ts`

Expected: FAIL because the CLI does not exist.

- [ ] **Step 3: Implement the CLI by following the retrieval CLI**

Parse only:

```text
--source
--home
--retrieval
--split
--output
--confirm-provider-cost
```

Create the container first, then `createArchivistRuntime(container, process.cwd())`, require a selected model, and build the judge from that runtime. Do not read normal Pi configuration or add model flags.

Add to `package.json`:

```json
"eval:scifact:reasoning": "tsx scripts/evaluate-scifact-reasoning.ts"
```

- [ ] **Step 4: Document exact operation and cleanup**

Add a concise README section with:

- source-checkout-only support;
- the full command;
- dedicated-home and explicit-split rules;
- the 15 no-evidence embeddings plus 50 conversational judgments in smoke;
- the single explicit cost confirmation;
- isolated embedding and conversational credential requirements;
- checkpoint resume behavior;
- final two files and their public quote/explanation content; and
- an operator reminder to remove copied evaluation credentials after the last approved run.

Do not document train/dev as automatically approved.

- [ ] **Step 5: Run CLI, package, and type checks**

Run:

```bash
npm test -- test/scripts/evaluate-scifact-reasoning.test.ts test/scripts/evaluate-scifact-retrieval.test.ts
npm run typecheck
npm run build
```

Expected: all commands PASS.

- [ ] **Step 6: Commit**

```bash
git add scripts/evaluate-scifact-reasoning.ts test/scripts/evaluate-scifact-reasoning.test.ts package.json README.md
git commit -m "feat(eval): add SciFact reasoning CLI"
```

---

### Task 9: Final Verification and Review

**Files:**

- Verify all files changed by Tasks 1–8.
- Modify only files required by concrete review findings.

- [ ] **Step 1: Run proactive diagnostics**

Run `lens_diagnostics` with `mode=all`. Expected: zero blocking errors or unresolved actionable warnings in edited files.

Run `lsp_diagnostics` over `src`, `scripts`, and `test`. Expected: zero TypeScript errors.

- [ ] **Step 2: Run focused evaluation tests**

```bash
npm test -- test/evaluation/scifact-source.test.ts test/evaluation/scifact-setup.test.ts test/evaluation/scifact-ranking.test.ts test/evaluation/scifact-retrieval.test.ts test/evaluation/scifact-retrieval-run.test.ts test/evaluation/scifact-reasoning-source.test.ts test/evaluation/scifact-reasoning-evidence.test.ts test/evaluation/scifact-reasoning-score.test.ts test/evaluation/scifact-reasoning-model.test.ts test/evaluation/scifact-reasoning-checkpoint.test.ts test/evaluation/scifact-reasoning.test.ts test/scripts/evaluate-scifact-retrieval.test.ts test/scripts/evaluate-scifact-reasoning.test.ts
```

Expected: PASS with no real provider calls.

- [ ] **Step 3: Run full repository verification**

```bash
npm run test:scifact-metrics
npm test
npm run typecheck
npm run build
```

Expected: all commands PASS.

- [ ] **Step 4: Inspect package contents**

```bash
npm pack --dry-run --json > /tmp/archivist-reasoning-pack.json
node -e '
const report = require("/tmp/archivist-reasoning-pack.json")[0];
const files = report.files.map((entry) => entry.path);
if (files.some((path) => path.includes("evaluate-scifact-reasoning") || path.includes("scifact-reasoning"))) process.exit(1);
'
```

Expected: exit 0; source-checkout evaluation files are not packed.

- [ ] **Step 5: Perform a provider-free CLI preview fixture**

Run:

```bash
npm test -- test/scripts/evaluate-scifact-reasoning.test.ts -t "previews without provider calls"
```

Expected: PASS; the test asserts preview counts/model identity and zero embedding/judge calls.

- [ ] **Step 6: Request whole-branch code review**

Use `superpowers:requesting-code-review`. Review against the design spec and this plan, with special attention to:

- accidental provider calls before confirmation;
- gold labels, scores, or rationales leaking into prompts;
- credential/config fallback;
- checkpoint replay or no-clobber bugs;
- malformed output being repaired or retried;
- vectors/full passages/hidden reasoning being serialized;
- unsupported packed-npm claims; and
- unnecessary abstractions or duplicate retrieval/scoring logic.

If review finds multiple independent problems, assign one fixing subagent per owning task. Verify each fix separately.

- [ ] **Step 7: Verify repository cleanliness and commit final fixes**

```bash
git diff --check
git status --short
```

Expected before the final commit: only intentional reviewed changes. After any final-fix commit: clean status.

Commit only when review required a change:

```bash
git add src/evaluation scripts/evaluate-scifact-reasoning.ts test/evaluation test/scripts/evaluate-scifact-reasoning.test.ts package.json README.md
git commit -m "fix(eval): harden SciFact reasoning evaluation"
```

No real smoke, train, or dev provider run occurs in this plan. Credential setup and paid smoke execution require a separate explicit user approval after the implementation branch is merged and verified.

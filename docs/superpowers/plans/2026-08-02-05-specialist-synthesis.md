# Specialist Synthesis Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add Layer 5 production specialist synthesis that turns Layer 4-selected evidence into citation-validated grounded, partial, or weak-evidence answers through isolated Pi sessions, with one deterministic citation-repair pass and complete role accounting.

**Architecture:** The persistent Archivist Pi session remains the retrieval orchestrator and can only request final synthesis for a query run; it cannot publish its own prose. `SynthesisService` deterministically maps completed retrieval state to a required answer-synthesis role, a weak-evidence role, or a deterministic no-evidence response; it validates citations before and after exactly one citation-repair invocation. `PiRoleRunner` creates and disposes a fresh in-memory Pi session for every attempt, exposing one TypeBox submission tool and no discovery, built-in, corpus, filesystem, shell, user-interaction, or cross-role capability.

**Tech Stack:** Node.js 22.19.0+, npm, TypeScript 5.9.3 strict ESM, TypeBox 1.3.10, Vitest 4.1.10, Pi SDK 0.83.0, and the completed Layers 1–4 SQLite/LanceDB/retrieval/ranking stack.

## Global Constraints

- Require Node.js `>=22.19.0`; use npm and strict TypeScript ESM with `module` and `moduleResolution` set to `NodeNext`, `strict`, `noUncheckedIndexedAccess`, and `exactOptionalPropertyTypes` enabled.
- Layers 1–4 are complete. Preserve their isolated home and credentials, active-ready and fingerprint gates, run-scoped evidence authorization, Layer 4 evidence selection/MMR result, exact-quote rules, trace privacy, and failure-closed publication behavior.
- Implement only Layer 5. Do not add claim extraction, grounding judgment, regeneration, document cards, durable history, suggested prompts, trace explanation, or general-knowledge answers.
- Use TypeBox as the canonical schema for every new configuration object, specialist input/output, submission tool parameter, trace/accounting record, and persistent-orchestrator tool request. Validate data before it crosses a module boundary.
- Ordinary tests use fake specialists, fake Pi session factories, fake embeddings, and temporary Archivist homes. They never contact OpenAI, Pi providers, or another network service. Real-provider checks remain opt-in.
- Add three required role routes under `roles.answerSynthesis`, `roles.citationRepair`, and `roles.weakEvidenceSynthesis`. Each route’s provider, model, thinking level, and maximum attempts come from `config.toml`; there are no built-in model, thinking, provider, retry, or route defaults and no derivation from the persistent main-agent route.
- `roles.citationRepair.maxAttempts` must equal `1`. This is the one bounded citation-repair invocation. `answerSynthesis` and `weakEvidenceSynthesis` must supply a finite configured `maxAttempts` in the validated range `1..2`.
- A missing role route, unavailable configured provider/model, unavailable role authentication, unsupported configured thinking level, expired deadline, or failed isolated-session construction returns a role-specific stable error. It never selects a substitute provider, model, thinking level, credential source, or role.
- Every specialist attempt creates a new `SessionManager.inMemory(layout.home)` session with `noTools: "all"`, a literal no-discovery `ResourceLoader`, in-memory settings with compaction disabled, and exactly one custom TypeBox submission tool. Dispose the session in `finally`, including timeout and validation failure paths.
- Specialist prompts are bundled versioned files: `resources/roles/answer-synthesis-v1.md`, `resources/roles/citation-repair-v1.md`, and `resources/roles/weak-evidence-synthesis-v1.md`. A specialist receives the prompt plus serialized TypeBox input; it cannot receive an ambient `AGENTS.md`, skills, prompts, extensions, themes, settings, persistent session messages, or user interaction.
- A specialist’s free-form assistant text is never accepted as an output. Exactly one call to its role-specific submission tool is required. Missing, multiple, malformed, or semantically invalid submissions consume only that route’s configured attempt budget; the final failure is an abstention with a stable role error.
- The persistent orchestrator retains the existing `submit_grounded_answer` tool name but replaces its Layer 1 answer payload with `{ queryRunId }`. Its terminal tool result is the only final corpus-publication path. The persistent main agent must search/read evidence and then request synthesis; any tool-free assistant text is non-final and is not rendered as a corpus answer.
- Validate the first structured synthesis deterministically before citation repair: TypeBox shape, status/evidence-strength mapping, claim/citation limits, query-run ownership, exact quote text, and occurrence semantics. Invoke `citation_repair` only when that completed structured answer has citation-validation errors. Validate the repair output by the same deterministic checks. Do not invoke repair twice and do not use repair to correct a missing/invalid initial structured output.
- Statuses have these exact Layer 5 meanings: `grounded` contains only cited claims and is permitted only for strong selected evidence; `partial` contains only cited supported claims and states every unsupported requested part in `limitations`; `weak_evidence` contains only narrow cited observations and limitations that prohibit a broader conclusion; `no_evidence` has no claims and is emitted only after completed successful retrieval assessed as absent; `retrieval_error` has no claims and is emitted only when retrieval infrastructure did not complete. A specialist failure after completed retrieval is an abstention with its stable role error, not a relabeled `no_evidence` or `retrieval_error`.
- General knowledge, uncited factual prose, model-supplied source offsets/line numbers, arbitrary evidence IDs, and claims not grounded in the run’s issued evidence remain rejected. The application generates rendered source ranges after validation.
- Account every role attempt: role, configured provider/model/thinking level, prompt version, attempt number, configured attempt limit, latency, provider-reported input/output/cache tokens and cost when available, retry reason, outcome, and stable error code. Append privacy-safe records to the process-local query trace; never include credentials, raw prompt/evidence text, original paths, hashes, or provider request data.
- Use the Layer 4 post-rerank evidence assessment as the policy input. Layer 5 does not recompute scoring, reranking, diversity, MMR, query expansion, or evidence-strength thresholds.
- Document the Layer 5 offline demo, required role configuration, isolated-session boundary, answer-status meanings, role-accounting fields, one-repair limit, and exact omissions.

---

## File Map

| Path | Responsibility |
| --- | --- |
| `src/domain/contracts.ts` | Add canonical TypeBox schemas/types for required specialist routes, specialist accounting, synthesis request/outcome, and Layer 5 trace records; retain existing Layer 1–4 exports. |
| `src/config/config.ts` | Require and validate the three exact role routes without writing role values into a default TOML configuration. |
| `src/roles/contracts.ts` | Define specialist-specific TypeBox inputs, outputs, semantic validators, role definitions, and TypeBox submission-tool schemas. |
| `src/roles/role-runner.ts` | Extend the role boundary with typed route resolution, isolated-session factory seams, accounting, and no-substitute stable errors. |
| `src/roles/pi-role-runner.ts` | Implement production in-memory Pi sessions, literal resource loading, exact configured model/thinking selection, tool capture, bounded retries, accounting, and disposal. |
| `resources/roles/answer-synthesis-v1.md` | Versioned grounded/partial answer-synthesis instructions and the `submit_answer_synthesis` contract. |
| `resources/roles/citation-repair-v1.md` | Versioned one-pass citation-only repair instructions and the `submit_citation_repair` contract. |
| `resources/roles/weak-evidence-synthesis-v1.md` | Versioned narrow-observation weak-evidence instructions and the `submit_weak_evidence_synthesis` contract. |
| `src/synthesis/synthesis-service.ts` | Deterministic status dispatch, specialist invocation, pre-repair citation checks, one repair, publication handoff, and abstention outcomes. |
| `src/evidence/publication.ts` | Accept a Layer 5 validated answer/outcome from `SynthesisService`, preserve the final renderer, and reject direct persistent-agent answer payloads. |
| `src/trace/trace.ts` | Store and render redacted per-attempt role accounting, synthesis/repair decisions, and final publication or abstention outcome. |
| `src/pi/tools.ts` | Change `submit_grounded_answer` to the TypeBox `SynthesisRequestSchema` and route it to `SynthesisService`; keep all existing retrieval/evidence tools unchanged. |
| `src/pi/runtime.ts` | Update the persistent main-agent completion guard so successful retrieval without a synthesis request gets one bounded request to call `submit_grounded_answer({ queryRunId })`, then a stable abstention. |
| `src/app/container.ts` | Compose the three required configured routes, production `PiRoleRunner`, `SynthesisService`, publication service, and test injection seams. |
| `resources/main-agent/AGENTS.md` | Replace the direct-answer-submission instruction with evidence-read then synthesis-request behavior. |
| `test/helpers.ts` | Add fake role runner/session factory, deterministic clocks, scripted submissions/usage, and a Layer 4 evidence-assessment fixture builder. |
| `test/config/specialist-role-config.test.ts` | Test required role config and the absence of role model/thinking/retry defaults. |
| `test/roles/specialist-contracts.test.ts`, `test/roles/pi-role-runner.test.ts` | Test every specialist schema, exact single-tool isolation, exact configured route selection, no-substitute errors, retry/disposal, and accounting. |
| `test/synthesis/synthesis-service.test.ts`, `test/evidence/publication.test.ts` | Test status dispatch, deterministic pre-repair validation, one repair, repair failure, no-evidence/retrieval-error semantics, and direct-answer rejection. |
| `test/pi/layer-5-tools.test.ts`, `test/pi/runtime.test.ts`, `test/trace/trace.test.ts` | Test persistent tool routing, completion guard, trace accounting, and privacy redaction. |
| `test/e2e/specialist-synthesis.test.ts` | Demonstrate grounded, partial, weak, no-evidence, retrieval-error, citation repair, and repair exhaustion with fake specialists offline. |
| `package.json`, `README.md`, `docs/layer-5.md` | Add the Layer 5 E2E script and document setup, behavior, limits, demo, and real-provider opt-in policy. |

## Stable Layer 5 Interfaces

Add these exports to `src/domain/contracts.ts`. `RoleRunner` remains the shared name established in Layer 1 and expanded in Layer 3. Preserve Layer 3's provider/model/thinking route shape; Layer 5 adds a configuration route that also supplies the attempt limit. All callers pass an explicit route and attempt limit through `RoleRunOptions`.

```ts
export type SpecialistRoleName =
  | "answer_synthesis"
  | "citation_repair"
  | "weak_evidence_synthesis";

export type RoleName =
  | "query_distillation"
  | SpecialistRoleName
  | "query_expansion"
  | "claim_extraction"
  | "grounding_judge"
  | "answer_regeneration"
  | "document_card"
  | "suggested_prompts"
  | "trace_explanation";

export const ThinkingLevelSchema = Type.Union([
  Type.Literal("off"), Type.Literal("minimal"), Type.Literal("low"),
  Type.Literal("medium"), Type.Literal("high"), Type.Literal("xhigh"), Type.Literal("max"),
]);

export const SpecialistRoleRouteSchema = Type.Object({
  provider: Type.String({ minLength: 1 }),
  model: Type.String({ minLength: 1 }),
  thinkingLevel: ThinkingLevelSchema,
  maxAttempts: Type.Integer({ minimum: 1, maximum: 2 }),
});

export const SpecialistRolesConfigSchema = Type.Object({
  answerSynthesis: SpecialistRoleRouteSchema,
  citationRepair: Type.Intersect([
    SpecialistRoleRouteSchema,
    Type.Object({ maxAttempts: Type.Literal(1) }),
  ]),
  weakEvidenceSynthesis: SpecialistRoleRouteSchema,
});

export interface SpecialistRoleRoute {
  readonly provider: string;
  readonly model: string;
  readonly thinkingLevel: ThinkingLevel;
  readonly maxAttempts: 1 | 2;
}

export interface RoleAttemptUsage {
  readonly role: RoleName;
  readonly provider: string;
  readonly model: string;
  readonly thinkingLevel: ThinkingLevel;
  readonly promptVersion: string;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly inputTokens: number | undefined;
  readonly outputTokens: number | undefined;
  readonly cacheReadTokens: number | undefined;
  readonly cacheWriteTokens: number | undefined;
  readonly costUsd: number | undefined;
  readonly latencyMs: number;
  readonly outcome: "submitted" | "invalid_submission" | "role_error";
  readonly retryReason: "missing_submission" | "multiple_submissions" | "invalid_shape" | "invalid_semantics" | undefined;
  readonly stableErrorCode: string | undefined;
}

export type RoleResult<Output> =
  | { readonly ok: true; readonly output: Output; readonly attempts: number; readonly usage: readonly RoleAttemptUsage[] }
  | { readonly ok: false; readonly error: StableError; readonly attempts: number; readonly usage: readonly RoleAttemptUsage[] };

export interface RoleRunOptions {
  readonly deadlineMs: number;
  readonly route: Pick<SpecialistRoleRoute, "provider" | "model" | "thinkingLevel">;
  readonly maxAttempts: 1 | 2;
}

export const SynthesisRequestSchema = Type.Object({
  queryRunId: Type.String({ minLength: 1 }),
});
export type SynthesisRequest = Static<typeof SynthesisRequestSchema>;

export type SynthesisOutcome =
  | { readonly kind: "published"; readonly answer: GroundedAnswer; readonly rendered: string }
  | { readonly kind: "abstained"; readonly error: StableError };
```

`src/roles/contracts.ts` defines the role-only contracts. The application derives `targetStatus` from Layer 4 assessment; no role may choose or upgrade it.

```ts
export const AuthorizedEvidenceSchema = Type.Object({
  evidenceId: Type.String({ minLength: 1 }),
  displayName: Type.String({ minLength: 1 }),
  headingPath: Type.Array(Type.String({ minLength: 1 })),
  text: Type.String({ minLength: 1, maxLength: 32_000 }),
});

export const AnswerSynthesisInputSchema = Type.Object({
  question: Type.String({ minLength: 1, maxLength: 4_000 }),
  targetStatus: Type.Union([Type.Literal("grounded"), Type.Literal("partial")]),
  limitationsRequired: Type.Boolean(),
  evidence: Type.Array(AuthorizedEvidenceSchema, { minItems: 1, maxItems: 8 }),
});

export const WeakEvidenceSynthesisInputSchema = Type.Object({
  question: Type.String({ minLength: 1, maxLength: 4_000 }),
  targetStatus: Type.Literal("weak_evidence"),
  evidence: Type.Array(AuthorizedEvidenceSchema, { minItems: 1, maxItems: 8 }),
});

export const CitationRepairInputSchema = Type.Object({
  question: Type.String({ minLength: 1, maxLength: 4_000 }),
  targetStatus: Type.Union([
    Type.Literal("grounded"), Type.Literal("partial"), Type.Literal("weak_evidence"),
  ]),
  draft: AnswerSchema,
  evidence: Type.Array(AuthorizedEvidenceSchema, { minItems: 1, maxItems: 8 }),
  citationErrors: Type.Array(Type.Object({
    claimIndex: Type.Integer({ minimum: 0 }),
    citationIndex: Type.Integer({ minimum: 0 }),
    code: Type.String({ minLength: 1 }),
  }), { minItems: 1, maxItems: 96 }),
});

export const AnswerSynthesisSubmissionSchema = Type.Object({ answer: AnswerSchema });
export const CitationRepairSubmissionSchema = Type.Object({ answer: AnswerSchema });
export const WeakEvidenceSynthesisSubmissionSchema = Type.Object({ answer: AnswerSchema });
```

`validateSpecialistAnswer(answer, targetStatus)` applies `Value.Check(AnswerSchema, answer)` and then requires `answer.status === targetStatus`. It requires a non-empty `limitations` array for `partial` and `weak_evidence`, prohibits sections/claims for `no_evidence` and `retrieval_error`, and delegates exact quote/run ownership/occurrence checks to the existing citation validator. It does not accept model offsets or line numbers.

### Task 1: Establish required Layer 5 configuration and canonical contracts

**Files:**

- Modify: `src/domain/contracts.ts`
- Modify: `src/config/config.ts`
- Create: `test/config/specialist-role-config.test.ts`
- Create: `test/domain/specialist-synthesis-contracts.test.ts`

**Interfaces:**

- Consumes: completed Layers 1–4 `GroundedAnswer`, `AnswerSchema`, `StableError`, `RoleName`, `RoleRunner`, trace contracts, and TOML configuration loader.
- Produces: every declaration in **Stable Layer 5 Interfaces**, `parseArchivistConfig()` validation of the three role routes, and no written default role route.

- [ ] **Step 1: Write failing configuration and schema tests**

```ts
import { expect, it } from "vitest";
import { parseArchivistConfig } from "../../src/config/config.js";

const routes = {
  answerSynthesis: { provider: "test", model: "answer-model", thinkingLevel: "medium", maxAttempts: 2 },
  citationRepair: { provider: "test", model: "repair-model", thinkingLevel: "low", maxAttempts: 1 },
  weakEvidenceSynthesis: { provider: "test", model: "weak-model", thinkingLevel: "off", maxAttempts: 1 },
} as const;

it("requires every specialist route and never supplies a model or thinking default", () => {
  expect(() => parseArchivistConfig({ roles: { ...routes, weakEvidenceSynthesis: undefined } }))
    .toThrowObject({ code: "ARCHIVIST_CONFIG_INVALID" });
  expect(() => parseArchivistConfig({ roles: { ...routes, citationRepair: { ...routes.citationRepair, maxAttempts: 2 } } }))
    .toThrowObject({ code: "ARCHIVIST_CONFIG_INVALID" });
  expect(parseArchivistConfig({ roles: routes }).roles).toMatchObject(routes);
});
```

```ts
import { expect, it } from "vitest";
import { Value } from "typebox/value";
import {
  AnswerSynthesisInputSchema,
  SynthesisRequestSchema,
  validateSpecialistAnswer,
} from "../../src/roles/contracts.js";

it("requires an orchestrator request and preserves the policy-selected status", () => {
  expect(Value.Check(SynthesisRequestSchema, { queryRunId: "run_1" })).toBe(true);
  expect(Value.Check(AnswerSynthesisInputSchema, {
    question: "What is required?", targetStatus: "grounded", limitationsRequired: false,
    evidence: [{ evidenceId: "ev_1", displayName: "Guide", headingPath: [], text: "Exact evidence." }],
  })).toBe(true);
  expect(validateSpecialistAnswer({ status: "weak_evidence", sections: [], limitations: ["Narrow only."] }, "grounded"))
    .toMatchObject({ ok: false, error: { code: "ARCHIVIST_ROLE_OUTPUT_INVALID" } });
});
```

- [ ] **Step 2: Run focused tests to verify they fail**

Run: `npm test -- test/config/specialist-role-config.test.ts test/domain/specialist-synthesis-contracts.test.ts`

Expected: FAIL because the required specialist role configuration and Layer 5 TypeBox contracts do not exist.

- [ ] **Step 3: Implement required config and canonical contracts**

Add the declarations in **Stable Layer 5 Interfaces** verbatim. Keep `RoleRunOptions` explicit: callers must pass a route, deadline, and attempt limit; no code may call `run()` with an implicit route or default attempt count. Make `parseArchivistConfig` validate `roles` as an intersection of completed Layer 3 `queryDistillation` route requirements and `SpecialistRolesConfigSchema`. A config file missing any Layer 5 route must fail startup with `ARCHIVIST_CONFIG_INVALID` before creating a Pi role session.

Do not add any Layer 5 route to the default TOML written for a new home. In `docs/layer-5.md` and `README.md`, name all twelve required keys—`roles.answerSynthesis.provider`, `.model`, `.thinkingLevel`, `.maxAttempts`; `roles.citationRepair.provider`, `.model`, `.thinkingLevel`, `.maxAttempts`; and `roles.weakEvidenceSynthesis.provider`, `.model`, `.thinkingLevel`, `.maxAttempts`—and state their validation rules. Operators must set real values in `config.toml`; the application, plan, and documentation provide no model, provider, thinking, or retry value to copy as a default.

- [ ] **Step 4: Run focused tests and strict typecheck**

Run: `npm test -- test/config/specialist-role-config.test.ts test/domain/specialist-synthesis-contracts.test.ts && npm run typecheck`

Expected: absent role routes and a repair route with any `maxAttempts` other than `1` fail with `ARCHIVIST_CONFIG_INVALID`; valid explicitly supplied routes round-trip unchanged; strict TypeScript succeeds.

- [ ] **Step 5: Commit the Layer 5 configuration boundary**

```bash
git add src/domain/contracts.ts src/config/config.ts test/config/specialist-role-config.test.ts test/domain/specialist-synthesis-contracts.test.ts
git commit -m "feat: require specialist synthesis role configuration"
```

### Task 2: Define versioned specialist prompts, submission tools, and semantic contracts

**Files:**

- Modify: `src/roles/contracts.ts`
- Modify: `src/roles/role-runner.ts`
- Create: `resources/roles/answer-synthesis-v1.md`
- Create: `resources/roles/citation-repair-v1.md`
- Create: `resources/roles/weak-evidence-synthesis-v1.md`
- Create: `test/roles/specialist-contracts.test.ts`

**Interfaces:**

- Consumes: Task 1 schemas, completed `validateGroundedAnswer`, existing `validateCitations`, and Layer 3 role-definition conventions.
- Produces: `SPECIALIST_ROLE_DEFINITIONS`, `validateAnswerSynthesisOutput`, `validateCitationRepairOutput`, `validateWeakEvidenceSynthesisOutput`, and three role-specific TypeBox submission tools.

- [ ] **Step 1: Write failing role-schema and prompt tests**

```ts
import { expect, it } from "vitest";
import {
  SPECIALIST_ROLE_DEFINITIONS,
  validateCitationRepairOutput,
  validateWeakEvidenceSynthesisOutput,
} from "../../src/roles/contracts.js";

it("assigns each specialist one versioned prompt and one distinct submission tool", () => {
  expect(SPECIALIST_ROLE_DEFINITIONS.answer_synthesis).toEqual({
    promptPath: "resources/roles/answer-synthesis-v1.md",
    promptVersion: "answer-synthesis-v1",
    submissionTool: "submit_answer_synthesis",
  });
  expect(SPECIALIST_ROLE_DEFINITIONS.citation_repair.submissionTool).toBe("submit_citation_repair");
  expect(SPECIALIST_ROLE_DEFINITIONS.weak_evidence_synthesis.submissionTool).toBe("submit_weak_evidence_synthesis");
});

it("rejects a repair that changes the requested answer status", () => {
  expect(validateCitationRepairOutput({ answer: { status: "partial", sections: [], limitations: ["Missing." ] } }, "grounded"))
    .toMatchObject({ ok: false, error: { code: "ARCHIVIST_ROLE_OUTPUT_INVALID" } });
  expect(validateWeakEvidenceSynthesisOutput({ answer: { status: "weak_evidence", sections: [], limitations: ["Narrow only."] } }))
    .toMatchObject({ ok: true });
});
```

- [ ] **Step 2: Run focused tests to verify they fail**

Run: `npm test -- test/roles/specialist-contracts.test.ts`

Expected: FAIL because the Layer 5 role definitions, validators, and bundled prompts do not exist.

- [ ] **Step 3: Implement the exact specialist contracts and prompt contents**

Export this exact role-definition map:

```ts
export const SPECIALIST_ROLE_DEFINITIONS = {
  answer_synthesis: {
    promptPath: "resources/roles/answer-synthesis-v1.md",
    promptVersion: "answer-synthesis-v1",
    submissionTool: "submit_answer_synthesis",
  },
  citation_repair: {
    promptPath: "resources/roles/citation-repair-v1.md",
    promptVersion: "citation-repair-v1",
    submissionTool: "submit_citation_repair",
  },
  weak_evidence_synthesis: {
    promptPath: "resources/roles/weak-evidence-synthesis-v1.md",
    promptVersion: "weak-evidence-synthesis-v1",
    submissionTool: "submit_weak_evidence_synthesis",
  },
} as const;
```

Implement each validator with `Value.Check` against its TypeBox submission schema, then call `validateSpecialistAnswer`. `validateAnswerSynthesisOutput` receives the policy target status and allows only `grounded` or `partial`; `validateCitationRepairOutput` preserves its supplied `grounded`, `partial`, or `weak_evidence` target exactly; `validateWeakEvidenceSynthesisOutput` accepts only `weak_evidence`. Return `Result<GroundedAnswer, StableError>` with `ARCHIVIST_ROLE_OUTPUT_INVALID` for all shape or semantic failures. Do not call citation resolution here; Task 4 performs it against the active query run before and after repair.

Write `resources/roles/answer-synthesis-v1.md` with these operational rules: submit exactly once through `submit_answer_synthesis`; never produce assistant prose; use only supplied evidence; return the exact supplied target status; for `grounded`, answer only fully supported material; for `partial`, answer only supported material and list every unsupported requested part in `limitations`; cite every factual claim with exact evidence IDs and non-empty exact quotes; do not invent offsets, line numbers, evidence IDs, sources, limitations, or general knowledge.

Write `resources/roles/citation-repair-v1.md` with these rules: submit exactly once through `submit_citation_repair`; return the same answer status; preserve supported claim text and limitations unless a cited claim cannot be repaired from supplied evidence, in which case remove that claim and state the missing support in `limitations`; repair only evidence IDs, quote text, and `occurrence`; use only supplied evidence; do not add a broader claim, answer from memory, source coordinates, prose, or another tool call.

Write `resources/roles/weak-evidence-synthesis-v1.md` with these rules: submit exactly once through `submit_weak_evidence_synthesis`; return `weak_evidence`; make only narrow directly supported observations; do not draw a broad conclusion or imply complete coverage; cite every observation with supplied evidence IDs and exact quotes; state the limited evidence and prohibited broader conclusion in `limitations`; never use general knowledge, paths, offsets, line numbers, prose, or a second tool.

- [ ] **Step 4: Run role tests and typecheck**

Run: `npm test -- test/roles/specialist-contracts.test.ts && npm run typecheck`

Expected: each role has only its own versioned prompt/tool identity; status-changing repair and non-weak weak synthesis fail; valid target-preserving structured forms pass.

- [ ] **Step 5: Commit specialist prompts and schemas**

```bash
git add src/roles/contracts.ts src/roles/role-runner.ts resources/roles/answer-synthesis-v1.md resources/roles/citation-repair-v1.md resources/roles/weak-evidence-synthesis-v1.md test/roles/specialist-contracts.test.ts
git commit -m "feat: define versioned specialist synthesis roles"
```

### Task 3: Implement production isolated Pi RoleRunner with fail-no-substitute routing

**Files:**

- Modify: `src/roles/pi-role-runner.ts`
- Modify: `test/helpers.ts`
- Modify: `test/roles/pi-role-runner.test.ts`

**Interfaces:**

- Consumes: Task 1 `SpecialistRoleRoute`, `RoleAttemptUsage`, `RoleRunOptions`; Task 2 role definitions; Pi SDK `ModelRuntime`, `createAgentSession`, `SessionManager.inMemory`, `SettingsManager.inMemory`, `defineTool`, and literal `ResourceLoader` pattern from Layer 3.
- Produces: `PiRoleRunner.run(role, input, { deadlineMs, route, maxAttempts })` for all Layer 3 and Layer 5 roles, plus a test-only scripted session factory.

- [ ] **Step 1: Write failing isolation, no-substitute, and accounting tests**

```ts
import { expect, it } from "vitest";
import { PiRoleRunner } from "../../src/roles/pi-role-runner.js";
import { scriptedRoleFactory } from "../helpers.js";

const route = { provider: "test", model: "answer-model", thinkingLevel: "medium", maxAttempts: 2 } as const;

it("uses one fresh in-memory session per attempt and exposes only the answer submission tool", async () => {
  const factory = scriptedRoleFactory([
    { submission: undefined, usage: { inputTokens: 5, outputTokens: 1, costUsd: 0.01 } },
    { submission: { answer: { status: "grounded", sections: [], limitations: [] } }, usage: { inputTokens: 6, outputTokens: 2, costUsd: 0.02 } },
  ]);
  const runner = new PiRoleRunner(factory);
  const result = await runner.run("answer_synthesis", { question: "Q", targetStatus: "grounded", limitationsRequired: false, evidence: [{ evidenceId: "ev_1", displayName: "Guide", headingPath: [], text: "Evidence" }] }, { deadlineMs: Date.now() + 1_000, route, maxAttempts: 2 });
  expect(result).toMatchObject({ ok: true, attempts: 2, usage: [{ attempt: 1, retryReason: "missing_submission" }, { attempt: 2, costUsd: 0.02 }] });
  expect(factory.sessions).toHaveLength(2);
  expect(factory.sessions.every((session) => session.sessionManager === "in-memory" && session.tools.join(",") === "submit_answer_synthesis" && session.disposed)).toBe(true);
  expect(factory.sessions.every((session) => !session.resourceDiscoveryEnabled && !session.userInteractionEnabled)).toBe(true);
});

it("fails the named role instead of substituting an unavailable configured route", async () => {
  const factory = scriptedRoleFactory([], { unavailable: { provider: "test", model: "missing-model", thinkingLevel: "medium" } });
  const runner = new PiRoleRunner(factory);
  const result = await runner.run("weak_evidence_synthesis", { question: "Q", targetStatus: "weak_evidence", evidence: [{ evidenceId: "ev_1", displayName: "Guide", headingPath: [], text: "Evidence" }] }, { deadlineMs: Date.now() + 1_000, route: { ...route, model: "missing-model" }, maxAttempts: 1 });
  expect(result).toMatchObject({ ok: false, error: { code: "ARCHIVIST_ROLE_MODEL_UNAVAILABLE" }, attempts: 0, usage: [] });
  expect(factory.sessions).toHaveLength(0);
});
```

- [ ] **Step 2: Run focused tests to verify they fail**

Run: `npm test -- test/roles/pi-role-runner.test.ts`

Expected: FAIL because the existing Layer 3 runner has no Layer 5 role definitions, exact route validation, per-attempt accounting, or role-specific single-tool creation.

- [ ] **Step 3: Implement exact route resolution, in-memory Pi construction, and accounting**

Add an internal `RoleSessionFactory` boundary whose production implementation receives `{ role, route, prompt, submissionTool, deadlineMs }` and returns a `RoleSession`. Keep the fake factory in `test/helpers.ts`; production code must not accept scripted output or environment credentials.

Before creating each session, resolve the exact configured model with `modelRuntime.getModel(route.provider, route.model)`. If it returns `undefined`, return `ARCHIVIST_ROLE_MODEL_UNAVAILABLE` with the role name only. Check the configured provider through the isolated `ModelRuntime` created with exactly `layout.piAuth` and `layout.piModels`; an unauthenticated provider returns `ARCHIVIST_ROLE_AUTH_REQUIRED`. Create the session with the resolved model and requested thinking level, then compare `session.getAvailableThinkingLevels()` with `route.thinkingLevel`; if it is absent, dispose that session and return `ARCHIVIST_ROLE_THINKING_UNSUPPORTED`. Do not call `getAvailable()`, `cycleModel()`, `cycleThinkingLevel()`, `resolveCliModel()`, settings defaults, or any model/provider fallback path.

Use this construction shape in the production factory, with the existing literal no-discovery `ResourceLoader` pattern rather than `DefaultResourceLoader`:

```ts
const { session } = await createAgentSession({
  cwd: layout.home,
  agentDir: layout.piDir,
  model,
  thinkingLevel: route.thinkingLevel,
  modelRuntime,
  resourceLoader: roleResourceLoader(prompt),
  noTools: "all",
  tools: [submissionTool.name],
  customTools: [submissionTool],
  sessionManager: SessionManager.inMemory(layout.home),
  settingsManager: SettingsManager.inMemory({ compaction: { enabled: false } }),
});
```

`roleResourceLoader(prompt)` returns empty extensions, skills, prompts, themes, and agent files; `getSystemPrompt()` returns only `prompt`; `getAppendSystemPrompt()` returns `[]`; and `reload()` is a no-op. The submission tool is built with `defineTool`, the exact role-specific TypeBox schema from Task 2, and a closure that records a single validated tool parameter value. Its `execute` result is a terminating success result. Reject a second invocation as `ARCHIVIST_ROLE_MULTIPLE_SUBMISSIONS` and record it as an invalid attempt.

For each attempt: validate the input schema selected by role, start a monotonic timer, call `await session.prompt(JSON.stringify(input))`, capture only the structured submission(s) and provider usage exposed by the role-session adapter, build one `RoleAttemptUsage`, and dispose in `finally`. Retry only `missing_submission`, `multiple_submissions`, invalid TypeBox shape, and invalid role semantics, while `attempt < options.maxAttempts` and before the deadline. Do not retry model/auth/thinking/session/deadline failures. Return every attempt record in order. The production adapter maps Pi’s reported usage fields to `undefined` when not reported; it never manufactures zero tokens or cost.

- [ ] **Step 4: Run RoleRunner tests and the full ordinary suite**

Run: `npm test -- test/roles/pi-role-runner.test.ts && npm test`

Expected: invalid then valid output uses two distinct disposed in-memory sessions; only the role-specific submission tool is available; unavailable configured route creates no session and returns `ARCHIVIST_ROLE_MODEL_UNAVAILABLE`; all ordinary tests remain offline.

- [ ] **Step 5: Commit production isolated role execution**

```bash
git add src/roles/pi-role-runner.ts test/roles/pi-role-runner.test.ts test/helpers.ts
git commit -m "feat: run synthesis roles in isolated pi sessions"
```

### Task 4: Build deterministic synthesis dispatch and one-pass citation repair

**Files:**

- Create: `src/synthesis/synthesis-service.ts`
- Modify: `src/evidence/publication.ts`
- Create: `test/synthesis/synthesis-service.test.ts`
- Modify: `test/evidence/publication.test.ts`

**Interfaces:**

- Consumes: completed Layer 4 assessment/evidence selection, Task 1 `SynthesisRequest`/`SynthesisOutcome`, Task 2 validators, Task 3 `RoleRunner`, existing `RunEvidenceStore`, `validateCitations`, renderer, and trace sink.
- Produces: `SynthesisService.synthesize(request): Promise<SynthesisOutcome>` and publication that accepts only the service’s validated outcome.

- [ ] **Step 1: Write failing status and repair-boundary tests**

```ts
import { expect, it } from "vitest";
import { makeOfflineContainer } from "../helpers.js";

it("validates the synthesis draft before making exactly one citation-repair call", async () => {
  const app = await makeOfflineContainer({
    assessment: "strong",
    roleScript: [
      { role: "answer_synthesis", submission: { answer: { status: "grounded", sections: [{ heading: "Answer", claims: [{ text: "Fact", citations: [{ evidenceId: "ev_1", quote: "wrong" }] }] }], limitations: [] } },
      { role: "citation_repair", submission: { answer: { status: "grounded", sections: [{ heading: "Answer", claims: [{ text: "Fact", citations: [{ evidenceId: "ev_1", quote: "Exact fact" }] }] }], limitations: [] } },
    ],
    evidenceText: "Exact fact",
  });
  const outcome = await app.synthesis.synthesize({ queryRunId: "run_1" });
  expect(outcome).toMatchObject({ kind: "published", answer: { status: "grounded" } });
  expect(app.roles.calls.map((call) => call.role)).toEqual(["answer_synthesis", "citation_repair"]);
  expect(app.traces.get("run_1")?.events.map((event) => event.type)).toEqual(expect.arrayContaining(["citation_validation_failed", "citation_repair_started", "citation_repair_validated"]));
});

it("never repairs a missing structured answer and never runs repair twice", async () => {
  const app = await makeOfflineContainer({ assessment: "strong", roleScript: [{ role: "answer_synthesis", submission: undefined }] });
  const outcome = await app.synthesis.synthesize({ queryRunId: "run_1" });
  expect(outcome).toMatchObject({ kind: "abstained", error: { code: "ARCHIVIST_ROLE_OUTPUT_INVALID" } });
  expect(app.roles.calls.map((call) => call.role)).toEqual(["answer_synthesis"]);
});

it("maps completed retrieval states without allowing a role to relabel them", async () => {
  const absent = await makeOfflineContainer({ assessment: "absent" });
  await expect(absent.synthesis.synthesize({ queryRunId: "run_1" })).resolves.toMatchObject({ kind: "published", answer: { status: "no_evidence", sections: [] } });
  expect(absent.roles.calls).toHaveLength(0);

  const failed = await makeOfflineContainer({ retrievalFailure: "ARCHIVIST_VECTOR_SEARCH_FAILED" });
  await expect(failed.synthesis.synthesize({ queryRunId: "run_1" })).resolves.toMatchObject({ kind: "published", answer: { status: "retrieval_error", sections: [] } });
  expect(failed.roles.calls).toHaveLength(0);
});
```

- [ ] **Step 2: Run focused tests to verify they fail**

Run: `npm test -- test/synthesis/synthesis-service.test.ts test/evidence/publication.test.ts`

Expected: FAIL with module-not-found for `SynthesisService` and because direct Layer 1 answer publication remains accepted.

- [ ] **Step 3: Implement the finite synthesis state machine**

`SynthesisService.synthesize` loads only the query run, original question, completed retrieval result, Layer 4 assessment, and currently authorized selected evidence. It must reject an unknown/expired/cross-run request before role invocation with `ARCHIVIST_EVIDENCE_RUN_MISMATCH` or the existing stable deadline error. Convert authorized evidence to `AuthorizedEvidenceSchema` records; this is the only corpus material passed to a specialist.

Implement this exact dispatch table:

| Retrieval condition | Role invocation | Published result |
| --- | --- | --- |
| Retrieval infrastructure did not complete | none | `retrieval_error`, no sections/claims, stable retrieval explanation in `limitations` |
| Completed assessment is `absent` | none | `no_evidence`, no sections/claims, `limitations: ["The corpus search completed but found no supporting evidence."]` |
| Completed assessment is `strong` | `answer_synthesis` with `targetStatus: "grounded"`, `limitationsRequired: false` | Validated `grounded`, or abstention on role/validation failure |
| Completed assessment is `partial` | `answer_synthesis` with `targetStatus: "partial"`, `limitationsRequired: true` | Validated `partial`, or abstention on role/validation failure |
| Completed assessment is `weak` | `weak_evidence_synthesis` with `targetStatus: "weak_evidence"` | Validated `weak_evidence`, or abstention on role/validation failure |

For specialist outputs, first apply the Task 2 output validator and then `validateCitations(answer, run)`. If both pass, append `citation_validation_passed` and render/publish. If the structured answer exists but citation validation fails, append `citation_validation_failed` with only error codes/counts, call `citation_repair` once with the exact `CitationRepairInputSchema` payload, and append `citation_repair_started`. Validate the repair output with its target status and `validateCitations`; on success append `citation_repair_validated` and publish it. On repair role failure or repaired citation failure, append `citation_repair_failed` and return `{ kind: "abstained", error: stable("ARCHIVIST_CITATION_REPAIR_FAILED") }`. Do not invoke repair again.

If first role output is missing/malformed/target-invalid, return its `RoleResult` error directly as an abstention and do not create repair input. If a post-retrieval role cannot run, return an abstention; do not convert it to a published status. Keep the existing citation renderer as the only source-line generator.

Change `AnswerPublicationService` so its public method is `publishValidated(queryRunId, answer): Promise<SynthesisOutcome>`. It calls no role and no validator, requires the service’s validated internal capability token, renders only `published` outcomes, and makes the former `submit({ queryRunId, answer })` export unavailable. This prevents persistent-agent drafts from bypassing deterministic validation and repair.

- [ ] **Step 4: Run synthesis tests and regression suite**

Run: `npm test -- test/synthesis/synthesis-service.test.ts test/evidence/publication.test.ts && npm test && npm run typecheck`

Expected: invalid exact quotes trigger one repair and then publish only if the repair validates; missing initial output triggers no repair; absent/retrieval-failure paths invoke no roles and retain their distinct statuses; strict compilation and all existing offline tests pass.

- [ ] **Step 5: Commit synthesis and repair policy**

```bash
git add src/synthesis/synthesis-service.ts src/evidence/publication.ts test/synthesis/synthesis-service.test.ts test/evidence/publication.test.ts test/helpers.ts
git commit -m "feat: synthesize citation-validated specialist answers"
```

### Task 5: Integrate synthesis with the persistent orchestrator and traces

**Files:**

- Modify: `src/pi/tools.ts`
- Modify: `src/pi/runtime.ts`
- Modify: `src/trace/trace.ts`
- Modify: `src/app/container.ts`
- Modify: `resources/main-agent/AGENTS.md`
- Create: `test/pi/layer-5-tools.test.ts`
- Modify: `test/pi/runtime.test.ts`
- Modify: `test/trace/trace.test.ts`

**Interfaces:**

- Consumes: Task 4 `SynthesisService`, Task 1 `SynthesisRequestSchema`/accounting contracts, existing persistent runtime completion guard and process-local trace store.
- Produces: synthesis-only `submit_grounded_answer`, production service composition, trace records, and main-agent policy that cannot directly publish an answer.

- [ ] **Step 1: Write failing persistent-tool, guard, and trace-accounting tests**

```ts
import { expect, it } from "vitest";
import { createArchivistTools } from "../../src/pi/tools.js";
import { makeOfflineContainer } from "../helpers.js";

it("makes the persistent final tool request synthesis rather than accept an agent-authored answer", async () => {
  const app = await makeOfflineContainer({ assessment: "absent" });
  const tool = createArchivistTools(app).find((candidate) => candidate.name === "submit_grounded_answer")!;
  await expect(tool.execute("call_1", { queryRunId: "run_1" })).resolves.toMatchObject({ isFinal: true });
  await expect(tool.execute("call_2", { queryRunId: "run_1", answer: { status: "grounded" } } as never))
    .rejects.toMatchObject({ code: "ARCHIVIST_TOOL_INPUT_INVALID" });
});

it("records complete redacted per-attempt accounting without raw evidence", async () => {
  const app = await makeOfflineContainer({ assessment: "weak", roleScript: [{ role: "weak_evidence_synthesis", submission: { answer: { status: "weak_evidence", sections: [], limitations: ["Narrow only."] } }, usage: { inputTokens: 12, outputTokens: 4, cacheReadTokens: 2, costUsd: 0.03 } }] });
  await app.synthesis.synthesize({ queryRunId: "run_1" });
  const trace = app.traces.get("run_1")!;
  expect(trace.roleAttempts).toMatchObject([{ role: "weak_evidence_synthesis", attempt: 1, inputTokens: 12, cacheReadTokens: 2, costUsd: 0.03 }]);
  expect(JSON.stringify(trace)).not.toContain(app.evidenceText);
  expect(JSON.stringify(trace)).not.toContain(app.layout.home);
});
```

- [ ] **Step 2: Run focused tests to verify they fail**

Run: `npm test -- test/pi/layer-5-tools.test.ts test/pi/runtime.test.ts test/trace/trace.test.ts`

Expected: FAIL because the persistent tool still accepts an answer body and trace records do not include Layer 5 accounting/repair outcomes.

- [ ] **Step 3: Replace direct submission with an orchestrated synthesis request**

In `src/pi/tools.ts`, retain the tool name `submit_grounded_answer` and replace its parameter schema with `SynthesisRequestSchema`. Its handler validates TypeBox input, calls `container.synthesis.synthesize({ queryRunId })`, then returns a terminating result. For `{ kind: "published" }`, use the service-rendered final text and redacted `{ status, queryRunId }` details. For `{ kind: "abstained" }`, return a terminating error result with only stable code/user message and `{ queryRunId, code }` details. It never accepts `answer`, `sections`, `claims`, citations, line ranges, or arbitrary text from the persistent agent.

Update `resources/main-agent/AGENTS.md` to require this exact sequence for a corpus question: `search_corpus`; bounded `read_evidence` calls for relevant issued evidence; `submit_grounded_answer` with only the returned query-run ID. State that the final tool invokes an isolated specialist and that the persistent agent must not write a final answer, citation, source line, answer status, or unsupported limitation itself.

In `src/pi/runtime.ts`, keep the existing agent-end subscription but redefine an accepted final submission as a successful terminating `submit_grounded_answer` result. If a run has completed retrieval and ends without that result, issue one bounded follow-up: `Use submit_grounded_answer with the queryRunId from this run. Do not write the final answer in prose.` If it again ends without an accepted submission, record and show `ARCHIVIST_FINAL_SUBMISSION_REQUIRED` as an abstention. Do not synthesize automatically, reuse another query-run ID, or treat assistant text as final.

Extend trace storage with `roleAttempts: readonly RoleAttemptUsage[]` and TypeBox-safe events: `synthesis_requested`, `synthesis_dispatched`, `citation_validation_passed`, `citation_validation_failed`, `citation_repair_started`, `citation_repair_validated`, `citation_repair_failed`, `synthesis_published`, and `synthesis_abstained`. Each event contains role/status/attempt/count/code/duration fields only. `appendRoleAttempt` must append the exact accounting record returned by `PiRoleRunner`; it must omit provider usage fields whose values are `undefined` rather than serializing invented zeros. Redacted trace rendering may show configured provider/model/thinking level, latency, token/cost values when present, attempts, status, and codes, but never raw role inputs, drafts, quotes, evidence text, private paths, hashes, or credentials.

In `createArchivistContainer`, require the three validated routes and construct one production `PiRoleRunner` with the isolated model runtime/home. Inject that runner, retrieval/evidence readers, trace store, renderer, and `AnswerPublicationService` into `SynthesisService`. Preserve injectable fake role/session factories so ordinary tests never instantiate a provider runtime.

- [ ] **Step 4: Run orchestrator, trace, and full verification**

Run: `npm test -- test/pi/layer-5-tools.test.ts test/pi/runtime.test.ts test/trace/trace.test.ts && npm run check`

Expected: the final persistent tool accepts only `{ queryRunId }`, invokes the synthesis service, and terminates; a missing final tool submission receives one correction then abstains; traces contain attempt accounting and repair events without private text; typecheck, all offline tests, and build pass.

- [ ] **Step 5: Commit persistent orchestration and accounting**

```bash
git add src/pi/tools.ts src/pi/runtime.ts src/trace/trace.ts src/app/container.ts resources/main-agent/AGENTS.md test/pi/layer-5-tools.test.ts test/pi/runtime.test.ts test/trace/trace.test.ts test/helpers.ts
git commit -m "feat: orchestrate specialist synthesis from pi"
```

### Task 6: Prove all Layer 5 answer states and failure boundaries offline

**Files:**

- Create: `test/e2e/specialist-synthesis.test.ts`
- Modify: `test/helpers.ts`
- Modify: `package.json`

**Interfaces:**

- Consumes: the composed offline container, fake specialist scripts, Layer 4 assessment fixtures, and `SynthesisService` from Tasks 3–5.
- Produces: `npm run e2e:layer5` and an end-to-end proof of all five status semantics plus one-repair exhaustion.

- [ ] **Step 1: Write the failing Layer 5 end-to-end test**

```ts
import { expect, it } from "vitest";
import { makeOfflineContainer } from "../helpers.js";

it("publishes only the permitted complete, partial, weak, absent, and retrieval-error outcomes offline", async () => {
  const grounded = await makeOfflineContainer({ assessment: "strong", roleScript: [{ role: "answer_synthesis", submission: { answer: { status: "grounded", sections: [{ heading: "Answer", claims: [{ text: "Exact fact", citations: [{ evidenceId: "ev_1", quote: "Exact fact" }] }] }], limitations: [] } }], evidenceText: "Exact fact" });
  await expect(grounded.synthesis.synthesize({ queryRunId: "run_1" })).resolves.toMatchObject({ kind: "published", answer: { status: "grounded" } });

  const partial = await makeOfflineContainer({ assessment: "partial", roleScript: [{ role: "answer_synthesis", submission: { answer: { status: "partial", sections: [{ heading: "Supported", claims: [{ text: "Exact fact", citations: [{ evidenceId: "ev_1", quote: "Exact fact" }] }] }], limitations: ["The corpus does not support the requested comparison."] } }], evidenceText: "Exact fact" });
  await expect(partial.synthesis.synthesize({ queryRunId: "run_1" })).resolves.toMatchObject({ kind: "published", answer: { status: "partial" } });

  const weak = await makeOfflineContainer({ assessment: "weak", roleScript: [{ role: "weak_evidence_synthesis", submission: { answer: { status: "weak_evidence", sections: [{ heading: "Observation", claims: [{ text: "Exact fact", citations: [{ evidenceId: "ev_1", quote: "Exact fact" }] }] }], limitations: ["This narrow observation does not support a broader conclusion."] } }], evidenceText: "Exact fact" });
  await expect(weak.synthesis.synthesize({ queryRunId: "run_1" })).resolves.toMatchObject({ kind: "published", answer: { status: "weak_evidence" } });

  const absent = await makeOfflineContainer({ assessment: "absent" });
  await expect(absent.synthesis.synthesize({ queryRunId: "run_1" })).resolves.toMatchObject({ kind: "published", answer: { status: "no_evidence", sections: [] } });

  const failure = await makeOfflineContainer({ retrievalFailure: "ARCHIVIST_VECTOR_SEARCH_FAILED" });
  await expect(failure.synthesis.synthesize({ queryRunId: "run_1" })).resolves.toMatchObject({ kind: "published", answer: { status: "retrieval_error", sections: [] } });
});

it("abstains after the single citation repair still has an invalid quote", async () => {
  const app = await makeOfflineContainer({
    assessment: "strong", evidenceText: "Exact fact",
    roleScript: [
      { role: "answer_synthesis", submission: { answer: { status: "grounded", sections: [{ heading: "Answer", claims: [{ text: "Fact", citations: [{ evidenceId: "ev_1", quote: "wrong" }] }] }], limitations: [] } },
      { role: "citation_repair", submission: { answer: { status: "grounded", sections: [{ heading: "Answer", claims: [{ text: "Fact", citations: [{ evidenceId: "ev_1", quote: "still wrong" }] }] }], limitations: [] } },
    ],
  });
  await expect(app.synthesis.synthesize({ queryRunId: "run_1" })).resolves.toMatchObject({ kind: "abstained", error: { code: "ARCHIVIST_CITATION_REPAIR_FAILED" } });
  expect(app.roles.calls.map((call) => call.role)).toEqual(["answer_synthesis", "citation_repair"]);
});
```

- [ ] **Step 2: Run the E2E test to verify it fails**

Run: `npm run e2e:layer5`

Expected: FAIL because the Layer 5 script, final synthesis workflow, and complete fake-specialist fixtures are not yet available.

- [ ] **Step 3: Add the script and offline fixture support**

Add this exact script without changing existing `e2e`, `e2e:layer2`, `e2e:layer3`, or Layer 4 scripts:

```json
"e2e:layer5": "vitest --run test/e2e/specialist-synthesis.test.ts"
```

Extend `makeOfflineContainer` so its `assessment`, `retrievalFailure`, `roleScript`, `evidenceText`, and provider usage options create only in-memory fake dependencies. The fake role runner must assert the expected role in script order, record each invocation, return the supplied structured submission/usage, and never consult `process.env`, a real `ModelRuntime`, or network-capable adapter. Its test records must expose only the fake route identifiers and not actual prompt/evidence input in failure output.

- [ ] **Step 4: Run E2E and complete offline regression verification**

Run: `npm run e2e:layer5 && npm test && npm run typecheck`

Expected: the E2E test proves all five statuses, proves no role is called for absent/retrieval-error outcomes, proves partial/weak limitations exist, and proves exactly one repair invocation followed by abstention when repair remains invalid; all ordinary tests and strict typecheck pass without a network.

- [ ] **Step 5: Commit Layer 5 end-to-end proof**

```bash
git add package.json test/e2e/specialist-synthesis.test.ts test/helpers.ts
git commit -m "test: demonstrate specialist synthesis offline"
```

### Task 7: Document operation and run release-level verification

**Files:**

- Modify: `README.md`
- Create: `docs/layer-5.md`
- Modify: `package.json`

**Interfaces:**

- Consumes: required config schema, production role routes, tool behavior, trace/accounting renderer, E2E command, and existing real-provider test policy.
- Produces: accurate Layer 5 setup/operation documentation and an explicit opt-in specialist-provider test command.

- [ ] **Step 1: Write the failing documentation/package assertions**

```ts
import { expect, it } from "vitest";
import { readFile } from "node:fs/promises";

it("documents required specialist routes and the offline Layer 5 demo", async () => {
  const layer5 = await readFile("docs/layer-5.md", "utf8");
  const pkg = JSON.parse(await readFile("package.json", "utf8")) as { scripts: Record<string, string> };
  expect(pkg.scripts["e2e:layer5"]).toBe("vitest --run test/e2e/specialist-synthesis.test.ts");
  expect(layer5).toContain("roles.answerSynthesis.provider");
  expect(layer5).toContain("roles.citationRepair.maxAttempts");
  expect(layer5).toContain("roles.weakEvidenceSynthesis.thinkingLevel");
  expect(layer5).toContain("npm run e2e:layer5");
  expect(layer5).toContain("ARCHIVIST_REAL_PROVIDER_TEST=1");
});
```

- [ ] **Step 2: Run the documentation test to verify it fails**

Run: `npm test -- test/docs/layer-5.test.ts`

Expected: FAIL because `docs/layer-5.md` and the Layer 5 documentation assertion do not exist.

- [ ] **Step 3: Write exact Layer 5 documentation and opt-in provider test instructions**

Create `test/docs/layer-5.test.ts` with the Step 1 assertion. Create `docs/layer-5.md` with these sections: required config; isolated specialist execution; synthesis flow; exact status semantics; citation repair; accounting/traces; offline demonstration; optional real-provider check; privacy; and omissions.

The required-config section must name all twelve keys listed in Task 1, state that operators supply real `config.toml` values for every route, state that Archivist supplies no specialist provider/model/thinking/retry default, state that `roles.citationRepair.maxAttempts` must be `1`, and state that unavailable configured values fail the named role without substitution. Do not include a model/provider example or a copied default route.

The synthesis-flow section must state this exact order: completed retrieval assessment → deterministic status dispatch → isolated specialist structured submission → deterministic status/quote/occurrence/run validation → zero or one citation-repair role → final deterministic validation → application-generated source-line rendering. State that malformed initial output is not repairable, citation repair is invoked at most once, repair failure abstains with `ARCHIVIST_CITATION_REPAIR_FAILED`, and a successful retrieval with unavailable specialist is an abstention rather than `no_evidence` or `retrieval_error`.

The status section must reproduce the five Global Constraints status meanings, including that only retrieval infrastructure failure emits `retrieval_error`, only completed absent retrieval emits `no_evidence`, and partial/weak answers contain limitations. The accounting section must list role/provider/model/thinking/prompt version/attempt limit/attempt/latency/token/cache/cost/retry/outcome/error fields and state that unreported usage remains absent.

Add these exact commands to the offline/verification sections:

```bash
npm run e2e:layer5
npm test
npm run check
ARCHIVIST_REAL_PROVIDER_TEST=1 npm test -- test/real-provider.test.ts
npm run build
npm pack --dry-run
node dist/bin/archivist.js --check
```

Explain that the first three commands use fake role sessions and do not contact a provider; the fourth is explicit, sends only the checked-in real-provider fixture allowed by the existing test, may consume credits, and requires isolated credentials/configuration. Update `README.md` to link `docs/layer-5.md`, list `npm run e2e:layer5`, and say that Layer 5 needs all three configured role routes before a production synthesis request can run.

State these omissions verbatim in `docs/layer-5.md`: “Layer 5 does not extract or independently judge claims, regenerate an answer, publish grounded content after unavailable grounding review, create document cards, persist query history, or answer from general model knowledge.”

- [ ] **Step 4: Run release-level verification**

Run: `npm test -- test/docs/layer-5.test.ts && npm run typecheck && npm test && npm run e2e && npm run e2e:layer5 && npm run build && npm pack --dry-run && node dist/bin/archivist.js --check`

Expected: documentation assertions pass; strict typecheck, every ordinary test, existing E2E tests, and the Layer 5 fake-specialist demo pass offline; build/package checks include all three bundled Layer 5 prompts and `docs/layer-5.md`; `--check` remains redacted and does not contact a provider.

- [ ] **Step 5: Commit Layer 5 documentation and verification**

```bash
git add README.md docs/layer-5.md test/docs/layer-5.test.ts package.json
git commit -m "docs: describe specialist synthesis layer"
```

## Plan Self-Review

- **Spec coverage:** Task 1 adds required config-supplied routes and canonical TypeBox/accounting contracts. Task 2 supplies versioned prompts and role-specific structured submission schemas. Task 3 makes every specialist a fresh isolated in-memory Pi session with exact model/thinking selection, bounded configured retries, no substitution, accounting, and disposal. Task 4 implements deterministic status dispatch, citation validation before repair, exactly one repair, and abstention boundaries. Task 5 changes the persistent orchestrator to request—not author—final synthesis and records privacy-safe accounting. Task 6 proves all five statuses and repair exhaustion offline. Task 7 documents setup, privacy, limits, demos, and release checks.
- **Layer boundary check:** The plan uses completed Layer 4 assessment but does not change retrieval/ranking. It intentionally excludes Layer 6 claim extraction, independent review, and regeneration; Layer 7 cards; and Layer 8 durable history, trace explanation, evaluation reports, or general-knowledge behavior.
- **Placeholder scan:** Every task names concrete files, types, schemas, tool names, prompt files, test code, commands, expected results, and a commit. Documentation names required configuration keys and validation rules without placeholder values or model defaults.
- **Type consistency:** `SpecialistRoleRoute`, `RoleAttemptUsage`, `RoleResult`, `RoleRunOptions`, `SynthesisRequest`, `SynthesisOutcome`, `AuthorizedEvidenceSchema`, and the three specialist submission schemas are defined once and used unchanged in subsequent task interfaces and snippets.

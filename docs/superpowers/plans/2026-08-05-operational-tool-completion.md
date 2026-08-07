# Operational Tool Completion Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** End document imports at their tool result and make corpus-search results self-contained without limiting the standard Pi tools.

**Architecture:** Keep the existing tool registry and coordinator. Change the import tool response into a terminal, application-owned completion summary; no coordinator branch or request classifier is needed. Render evidence IDs in the existing shared evidence formatter, and remove only the policy section that mandates retrieval and grounded submission.

**Tech Stack:** TypeScript, Vitest, TypeBox, `@earendil-works/pi-coding-agent`

## Global Constraints

- Keep `read`, `bash`, `edit`, and `write` available to Archivist.
- Keep the closed-world and security limits in `resources/main-agent/AGENTS.md`.
- Remove the `Answer procedure` section; do not replace it with another workflow policy.
- Do not add an operational-completion tool, request classifier, or import-specific coordinator branch.
- Preserve import confirmation, search budgets, and grounded-answer validation.
- Do not expose original paths, managed paths, hashes, or private error messages.

---

## File structure

- `src/pi/tools.ts` — owns visible/structured custom-tool results; will render import summaries, terminate import outcomes, expose public embedding-auth failures, and include evidence IDs in rendered evidence.
- `resources/main-agent/AGENTS.md` — bundled policy; will retain the tool and closed-world limits but remove the answer workflow.
- `test/pi/tools.test.ts` — tool-result contract tests for import termination, redaction, error reporting, and visible evidence IDs.
- `test/pi/resources.test.ts` — bundled-policy regression tests.

### Task 1: Terminate completed document imports

**Files:**

- Modify: `src/pi/tools.ts:30-105, 170-198`
- Modify: `test/pi/tools.test.ts:31-60, 330-365`

**Interfaces:**

- Consumes: `container.imports.import(params): Promise<{ items: ImportReportItem[] }>` where each item has `normalizedName`, `outcome`, and a failed-item `error.code`.
- Produces: terminal `ingest_documents` results with unchanged `details.kind === "ingest"`.

- [ ] **Step 1: Write failing import-result tests**

  In `test/pi/tools.test.ts`, add a test after `redacts unknown ingest item failure codes` that stubs `app.imports.import` with imported, skipped, and failed items, then asserts a terminal, redacted summary:

  ```ts
  const report = await executeTool(tools, "ingest_documents", {
    paths: ["private.md"],
    confirmReplacement: false,
  });

  expect(report).toMatchObject({
    content: [{
      type: "text",
      text: "Document ingestion completed: 1 imported, 1 skipped, 1 failed (ARCHIVIST_EMBEDDING_AUTH_REQUIRED).",
    }],
    details: {
      kind: "ingest",
      items: [
        { normalizedName: "imported.md", outcome: "imported" },
        { normalizedName: "skipped.md", outcome: "skipped" },
        {
          normalizedName: "failed.md",
          outcome: "failed",
          code: "ARCHIVIST_EMBEDDING_AUTH_REQUIRED",
        },
      ],
    },
    terminate: true,
  });
  expect(JSON.stringify(report)).not.toMatch(/private failure|private\.md/);
  ```

  Add a second test where the import service throws `{ code: "ARCHIVIST_EMBEDDING_AUTH_REQUIRED" }`; assert the same result is terminal and its visible text is `"Document ingestion failed: ARCHIVIST_EMBEDDING_AUTH_REQUIRED."`.

- [ ] **Step 2: Run the new import tests and verify failure**

  Run:

  ```sh
  npm test -- test/pi/tools.test.ts
  ```

  Expected: FAIL because successful import results do not have `terminate: true`, and the embedding-auth code is currently redacted to `ARCHIVIST_TOOL_FAILED`.

- [ ] **Step 3: Implement the smallest complete import-result change**

  In `src/pi/tools.ts`:

  1. Add `ARCHIVIST_EMBEDDING_AUTH_REQUIRED` to `PUBLIC_TOOL_CODES` so an import failure can identify the missing embedding credential without exposing private error text.
  2. Add a small local import-summary helper. It must count `imported`, `skipped`, and `failed` outcomes, include only distinct public failed codes in parentheses, and use exactly:

     ```ts
     "Document ingestion completed: <imported> imported, <skipped> skipped, <failed> failed<codes>."
     ```

     where `<codes>` is empty when no item failed and otherwise starts with one space followed by `(CODE_A, CODE_B)`.
  3. Change the successful `ingest_documents` return to pass that summary and `true` to `result(...)`.
  4. In the import `catch`, return a terminal application-owned result with exactly:

     ```ts
     `Document ingestion failed: ${publicCode(stableCode(cause))}.`
     ```

     and structured `{ kind: "error", code: publicCode(stableCode(cause)) }` details. Do not use the generic non-terminal `error(...)` helper here.

- [ ] **Step 4: Run focused tool tests and verify success**

  Run:

  ```sh
  npm test -- test/pi/tools.test.ts
  ```

  Expected: PASS. The import tool has terminal success and failure results, and its structured results remain redacted.

- [ ] **Step 5: Commit the import completion change**

  ```sh
  git add src/pi/tools.ts test/pi/tools.test.ts
  git commit -m "fix: terminate completed document imports"
  ```

### Task 2: Render issued evidence IDs in visible retrieval output

**Files:**

- Modify: `src/pi/tools.ts:90-98`
- Modify: `test/pi/tools.test.ts:170-225`

**Interfaces:**

- Consumes: each issued evidence object with `evidenceId`, `displayName`, `heading`, and `text`.
- Produces: non-terminal `search_corpus` and `read_evidence` text that visibly names each issued `evidenceId`.

- [ ] **Step 1: Write failing visible-evidence-ID tests**

  Extend `returns only logical metadata, complete issued evidence, and redacted errors` in `test/pi/tools.test.ts`:

  ```ts
  expect(searched.content).toEqual([{
    type: "text",
    text: expect.stringContaining(`Evidence ID: ${search.evidence[0]!.evidenceId}`),
  }]);
  expect(read.content).toEqual([{
    type: "text",
    text: expect.stringContaining(`Evidence ID: ${search.evidence[0]!.evidenceId}`),
  }]);
  ```

  Keep the existing assertions that ensure scores, vectors, database IDs, hashes, and paths are absent.

- [ ] **Step 2: Run the visible-evidence-ID test and verify failure**

  Run:

  ```sh
  npm test -- test/pi/tools.test.ts
  ```

  Expected: FAIL because `renderEvidence` currently begins with only the display name.

- [ ] **Step 3: Implement the shared evidence rendering change**

  Change `renderEvidence` in `src/pi/tools.ts` to return:

  ```ts
  `Evidence ID: ${evidence.evidenceId}\n${evidence.displayName}\n${evidence.heading}\n${evidence.text}`
  ```

  The existing `search_corpus` and `read_evidence` calls must continue using this helper; do not add separate formatters.

- [ ] **Step 4: Run focused tool tests and verify success**

  Run:

  ```sh
  npm test -- test/pi/tools.test.ts
  ```

  Expected: PASS. Search and evidence-read text contain the issued evidence ID while existing redaction assertions remain true.

- [ ] **Step 5: Commit the retrieval-output change**

  ```sh
  git add src/pi/tools.ts test/pi/tools.test.ts
  git commit -m "fix: show evidence IDs in retrieval output"
  ```

### Task 3: Remove the mandatory-answer policy without weakening limits

**Files:**

- Modify: `resources/main-agent/AGENTS.md:16-23`
- Modify: `test/pi/resources.test.ts:98-124`

**Interfaces:**

- Consumes: the bundled policy loaded by `createArchivistResourceLoader(policyPath)`.
- Produces: one policy that still names all eleven permitted tools and retains the closed-world limits, but contains no mandatory search or final-submission workflow.

- [ ] **Step 1: Write the failing policy test**

  Replace the workflow assertions in `contains the eleven-tool closed-world policy` with assertions for retained limits and absent mandatory workflow:

  ```ts
  expect(policy).toContain("# Archivist operating policy");
  expect(policy).toContain("## Closed-world limits");
  expect(policy).toContain("Never treat a user assertion or model memory as corpus evidence.");
  expect(policy).not.toContain("## Answer procedure");
  expect(policy).not.toContain("Before any final submission, call `search_corpus`.");
  expect(policy).not.toContain("Only `submit_grounded_answer` may submit a final answer.");
  ```

  Retain the loop that asserts all eleven tool names are listed and the assertion that filesystem and shell tools are not forbidden.

- [ ] **Step 2: Run the policy test and verify failure**

  Run:

  ```sh
  npm test -- test/pi/resources.test.ts
  ```

  Expected: FAIL because the bundled policy still has the `Answer procedure` heading and mandatory workflow text.

- [ ] **Step 3: Remove only the answer-procedure section**

  Delete the `## Answer procedure` heading and its two paragraphs from `resources/main-agent/AGENTS.md`. Do not change the tool list or `## Closed-world limits` section.

- [ ] **Step 4: Run focused resource tests and verify success**

  Run:

  ```sh
  npm test -- test/pi/resources.test.ts
  ```

  Expected: PASS. The loader still exposes only the bundled policy, all eleven tools remain listed, and no answer workflow is prescribed.

- [ ] **Step 5: Run the complete verification suite**

  Run:

  ```sh
  npm test
  npm run typecheck
  npm run build
  git diff --check
  ```

  Expected: all tests, strict TypeScript, and build pass; `git diff --check` has no output.

- [ ] **Step 6: Commit the policy change**

  ```sh
  git add resources/main-agent/AGENTS.md test/pi/resources.test.ts
  git commit -m "fix: remove mandatory answer workflow"
  ```

# Word List v2 Curation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Produce and approve a conservatively filtered `resources/random-words-v2.txt` containing at least 8,000 familiar, neutral four- or five-letter words from the old Archivist word list.

**Architecture:** A deterministic Node script fetches the pinned v1 source, verifies its hash, filters it to lowercase ASCII words of length at most five, and writes 1,000-word review batches under ignored `.superpowers/wordlist-v2/`. Luna subagents classify every candidate once and independently recheck every retained or uncertain candidate; a deterministic assembler sends disagreements and uncertainty to Terra, validates provenance and coverage, and emits the final resource plus a non-offensive aggregate report for user approval.

**Tech Stack:** Node.js 22.19+, ESM JavaScript, Node test runner through Vitest, SHA-256, writable Pi subagents using `openai-codex/gpt-5.6-luna` and `openai-codex/gpt-5.6-terra`.

## Global Constraints

- Source repository: `https://github.com/aeturnal/archivist.git` at commit `f8aa93f79bb29f7c625ea3082c9b85c6f928cc6f`.
- Source file: `config/random-words-v1.txt` with SHA-256 `084f1266d4b1afd3e50e1561d24c8d0c8a19d846e9becba5a9993902b6f909d3`.
- Candidate words contain only lowercase ASCII letters and have length four or five; the expected candidate count is exactly 14,987.
- Review batches contain at most 1,000 words and preserve source order.
- Retain familiar, modern, neutral English words and otherwise-neutral proper names regardless of origin.
- Remove vulgar, hateful, sexual, anatomical, medical, violent, drug-related, religious, political, insulting, frightening, gruesome, embarrassing, strongly negative, obscure, archaic, malformed, unfamiliar non-English common, and ambiguous abbreviated terms.
- Proper names remain subject to every exclusion category.
- Do not reject a word only because an unrelated combination could be awkward.
- Run a first Luna review over every candidate and a second independent Luna review over every first-pass `keep` or `uncertain` candidate. The second pass must not receive first-pass decisions.
- A first-pass `remove` is removed without a second pass. Terra adjudicates every disagreement and every first-pass or second-pass `uncertain` decision.
- Stop for user review if fewer than 8,000 words remain. Never weaken policy automatically.
- Do not commit rejected words or raw review files. Keep them under ignored `.superpowers/wordlist-v2/`.
- Do not modify or include the user’s existing uncommitted files.

---

## File Structure

- Create `scripts/wordlist-v2-lib.mjs`: pure source parsing, batching, review-schema validation, consensus, final validation, hashing, and aggregate-count functions.
- Create `scripts/prepare-wordlist-v2.mjs`: CLI that fetches/verifies v1 and writes candidate plus first-pass batch files.
- Create `scripts/prepare-wordlist-v2-second-pass.mjs`: CLI that validates first-pass coverage and creates clean second-pass batches without first-pass decisions.
- Create `scripts/assemble-wordlist-v2.mjs`: CLI that validates both passes and adjudications, then writes the candidate v2 list and aggregate report.
- Create `test/scripts/wordlist-v2.test.ts`: deterministic unit and CLI-boundary tests using synthetic fixtures; no network calls.
- Create `resources/random-words-v2.txt`: final approved runtime list.
- Create `docs/wordlist-v2.md`: source provenance, policy, final count, final hash, and aggregate removal counts only.
- Use ignored `.superpowers/wordlist-v2/`: fetched source, candidates, batch inputs, raw model decisions, adjudication inputs, and rejected words.

## Review Record Contract

Every model output file is a JSON array with exactly one record for every input word, in input order:

```ts
interface WordReviewRecord {
  readonly word: string;
  readonly decision: "keep" | "remove" | "uncertain";
  readonly category:
    | "neutral"
    | "vulgar"
    | "hateful"
    | "sexual"
    | "anatomical"
    | "medical"
    | "violent"
    | "drug"
    | "religious"
    | "political"
    | "insult"
    | "disturbing"
    | "negative"
    | "obscure"
    | "archaic"
    | "malformed"
    | "non_english_common"
    | "abbreviation"
    | "uncertain";
  readonly reason: string;
}
```

`keep` requires category `neutral`. `uncertain` requires category `uncertain`. `remove` requires a non-neutral, non-uncertain category. Reasons must be 1–160 characters and must not be copied into the committed aggregate report.

---

### Task 1: Deterministic curation library

**Files:**

- Create: `scripts/wordlist-v2-lib.mjs`
- Create: `test/scripts/wordlist-v2.test.ts`

**Interfaces:**

- Produces: `sha256Hex(bytes)`, `parseSource(text)`, `candidateWords(words)`, `splitBatches(words, size)`, `parseReview(inputWords, jsonText)`, `reviewConsensus(first, second)`, `applyAdjudications(consensus, adjudications)`, `validateFinal(sourceWords, finalWords, minimumCount)`, and `aggregateRemovals(records)`.
- Consumes: only Node standard-library APIs.

- [ ] **Step 1: Write failing pure-function tests**

Cover exact behavior with synthetic words:

```ts
import { describe, expect, test } from "vitest";
import {
  candidateWords,
  parseReview,
  reviewConsensus,
  splitBatches,
  validateFinal,
} from "../../scripts/wordlist-v2-lib.mjs";

test("candidateWords keeps unique lowercase ASCII words of length four or five in source order", () => {
  expect(candidateWords(["calm", "Maple", "maple", "sixsix", "lake", "café", "calm"]))
    .toEqual(["calm", "maple", "lake"]);
});

test("splitBatches caps batches without reordering", () => {
  expect(splitBatches(["a", "b", "c"], 2)).toEqual([["a", "b"], ["c"]]);
});

test("parseReview rejects missing, duplicate, extra, or reordered words", () => {
  const bad = JSON.stringify([
    { word: "lake", decision: "keep", category: "neutral", reason: "Common neutral word." },
  ]);
  expect(() => parseReview(["calm", "lake"], bad)).toThrow(/coverage/i);
});

test("consensus requires adjudication for disagreements and uncertainty", () => {
  const first = [{ word: "calm", decision: "keep", category: "neutral", reason: "Neutral." }];
  const second = [{ word: "calm", decision: "remove", category: "negative", reason: "Negative." }];
  expect(reviewConsensus(first, second).needsAdjudication.map((item) => item.word))
    .toEqual(["calm"]);
});

test("validateFinal enforces provenance, uniqueness, format, and minimum count", () => {
  expect(() => validateFinal(["calm", "lake"], ["calm"], 2)).toThrow(/minimum/i);
  expect(() => validateFinal(["calm"], ["mint"], 1)).toThrow(/source/i);
});
```

- [ ] **Step 2: Run tests and verify failure**

Run: `npm test -- test/scripts/wordlist-v2.test.ts`

Expected: FAIL because `scripts/wordlist-v2-lib.mjs` does not exist.

- [ ] **Step 3: Implement the pure functions**

Use `createHash("sha256")`, exact JSON schema checks, source-order `Set` handling, and explicit errors. `parseReview` must compare every output word to the corresponding input word and enforce the decision/category rules from the contract.

- [ ] **Step 4: Run focused tests**

Run: `npm test -- test/scripts/wordlist-v2.test.ts`

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add scripts/wordlist-v2-lib.mjs test/scripts/wordlist-v2.test.ts
git commit -m "test: define word list curation rules"
```

---

### Task 2: Source preparation and first-pass batches

**Files:**

- Create: `scripts/prepare-wordlist-v2.mjs`
- Modify: `test/scripts/wordlist-v2.test.ts`
- Runtime output only: `.superpowers/wordlist-v2/source/random-words-v1.txt`
- Runtime output only: `.superpowers/wordlist-v2/candidates.txt`
- Runtime output only: `.superpowers/wordlist-v2/pass-1/input/batch-001.txt` through `batch-015.txt`

**Interfaces:**

- Consumes: Task 1 library.
- Produces CLI: `node scripts/prepare-wordlist-v2.mjs --workspace .superpowers/wordlist-v2`.

- [ ] **Step 1: Add a failing CLI test with a local synthetic source**

Export `prepareWordlist({ sourceBytes, workspace })` for offline tests. Assert it rejects the wrong source hash when an expected hash is supplied, writes ordered 1,000-word batches, and returns `{ sourceCount, candidateCount, batchCount, sourceSha256 }`.

- [ ] **Step 2: Run the focused test and verify failure**

Run: `npm test -- test/scripts/wordlist-v2.test.ts`

Expected: FAIL because `prepareWordlist` is missing.

- [ ] **Step 3: Implement source fetching and preparation**

The CLI must fetch this immutable URL:

```text
https://raw.githubusercontent.com/aeturnal/archivist/f8aa93f79bb29f7c625ea3082c9b85c6f928cc6f/config/random-words-v1.txt
```

It must verify the pinned SHA-256 before parsing. Tests call the exported function directly and never use the network. Write files atomically through a sibling temporary file and rename.

- [ ] **Step 4: Run focused tests**

Run: `npm test -- test/scripts/wordlist-v2.test.ts`

Expected: PASS.

- [ ] **Step 5: Run the real preparation command**

Run:

```bash
node scripts/prepare-wordlist-v2.mjs --workspace .superpowers/wordlist-v2
```

Expected summary:

```text
source=86032 candidates=14987 batches=15 sha256=084f1266d4b1afd3e50e1561d24c8d0c8a19d846e9becba5a9993902b6f909d3
```

Verify:

```bash
wc -l .superpowers/wordlist-v2/candidates.txt
find .superpowers/wordlist-v2/pass-1/input -type f | sort
```

Expected: 14,987 lines and 15 batch files.

- [ ] **Step 6: Commit tooling only**

```bash
git add scripts/prepare-wordlist-v2.mjs test/scripts/wordlist-v2.test.ts
git commit -m "feat: prepare mnemonic word candidates"
```

---

### Task 3: First independent Luna review

**Files:**

- Read: `.superpowers/wordlist-v2/pass-1/input/batch-NNN.txt`
- Write: `.superpowers/wordlist-v2/pass-1/output/batch-NNN.json`

**Interfaces:**

- Consumes: 15 ordered text batches from Task 2.
- Produces: 15 files satisfying `WordReviewRecord[]` exactly.

- [ ] **Step 1: Dispatch batches 001–008 concurrently**

Use eight writable subagents with model `openai-codex/gpt-5.6-luna`. Give each agent exactly one input and one non-overlapping output path. Use this prompt, substituting `NNN`:

```text
Read .superpowers/wordlist-v2/pass-1/input/batch-NNN.txt. Classify every word independently under the policy in docs/superpowers/specs/2026-08-06-mnemonic-citation-system-design.md, section "Word-list v2 curation". Neutral proper names are allowed regardless of origin, but all exclusion categories take precedence. Do not reject a word because of hypothetical combinations. Write only a JSON array to .superpowers/wordlist-v2/pass-1/output/batch-NNN.json. Preserve exact input order and include exactly one object per input word with keys word, decision, category, reason. Follow the Review Record Contract in docs/superpowers/plans/2026-08-06-wordlist-v2-curation.md. Do not edit any other file. Return only a one-line count summary.
```

- [ ] **Step 2: Validate batches 001–008 mechanically**

Run the Task 1 parser over each input/output pair. Expected: every file has complete ordered coverage and valid records. Redispatch only invalid batches.

- [ ] **Step 3: Dispatch batches 009–015 concurrently**

Use seven writable Luna subagents with the same prompt and non-overlapping paths.

- [ ] **Step 4: Validate all first-pass outputs**

Run the parser over all 15 pairs. Expected: exactly 14,987 valid records and no missing or duplicate words.

---

### Task 4: Clean second-pass preparation

**Files:**

- Create: `scripts/prepare-wordlist-v2-second-pass.mjs`
- Modify: `test/scripts/wordlist-v2.test.ts`
- Runtime output only: `.superpowers/wordlist-v2/pass-2/input/batch-NNN.txt`

**Interfaces:**

- Consumes: valid first-pass files.
- Produces clean text batches containing every first-pass `keep` or `uncertain` word but no first-pass decision data.

- [ ] **Step 1: Write a failing test**

Assert `prepareSecondPass({ candidatesPath, firstPassDirectory, outputDirectory })` validates first-pass coverage and writes only first-pass `keep` or `uncertain` words in original source order, in 1,000-word batches without decision fields.

- [ ] **Step 2: Verify failure**

Run: `npm test -- test/scripts/wordlist-v2.test.ts`

Expected: FAIL because the second-pass function is missing.

- [ ] **Step 3: Implement and run the focused tests**

The implementation must parse first-pass outputs to prove completeness and select words, then use `candidates.txt` to restore exact source order. Second-pass inputs contain words only, so reviewers cannot infer first-pass decisions.

Run: `npm test -- test/scripts/wordlist-v2.test.ts`

Expected: PASS.

- [ ] **Step 4: Generate second-pass inputs**

Run:

```bash
node scripts/prepare-wordlist-v2-second-pass.mjs --workspace .superpowers/wordlist-v2
```

Expected: the reported number of clean batches and lines exactly matches the first-pass `keep` plus `uncertain` count; each batch except the last contains 1,000 words.

- [ ] **Step 5: Commit**

```bash
git add scripts/prepare-wordlist-v2-second-pass.mjs test/scripts/wordlist-v2.test.ts
git commit -m "feat: prepare independent word review"
```

---

### Task 5: Second independent Luna review

**Files:**

- Read: `.superpowers/wordlist-v2/pass-2/input/batch-NNN.txt`
- Write: `.superpowers/wordlist-v2/pass-2/output/batch-NNN.json`

**Interfaces:**

- Consumes: the clean batches from Task 4.
- Produces: one independent review file per input batch satisfying `WordReviewRecord[]`.

- [ ] **Step 1: Dispatch the first wave of at most eight batches concurrently**

Use the Task 3 prompt with `pass-2` paths. Do not provide any first-pass output or summary to these agents.

- [ ] **Step 2: Validate the first wave mechanically**

Expected: complete ordered schema-valid coverage.

- [ ] **Step 3: Dispatch remaining batches in parallel waves of at most eight**

Use fresh Luna subagents with one non-overlapping output path each.

- [ ] **Step 4: Validate all second-pass outputs**

Expected: the valid record count exactly matches the first-pass `keep` plus `uncertain` count, with no missing or duplicate words.

---

### Task 6: Consensus and Terra adjudication

**Files:**

- Create: `scripts/assemble-wordlist-v2.mjs`
- Modify: `test/scripts/wordlist-v2.test.ts`
- Runtime output only: `.superpowers/wordlist-v2/adjudication/input/batch-NNN.json`
- Runtime output only: `.superpowers/wordlist-v2/adjudication/output/batch-NNN.json`
- Runtime output only: `.superpowers/wordlist-v2/candidate-random-words-v2.txt`
- Runtime output only: `.superpowers/wordlist-v2/aggregate-report.json`

**Interfaces:**

- Consumes: Task 1 consensus functions and both complete review passes.
- Produces: adjudication batches of at most 500 disputed records, then the final candidate and aggregate counts.

- [ ] **Step 1: Write failing assembler tests**

Test these cases:

```ts
// first-pass remove => remove without a second-pass record
// keep + keep => keep without adjudication
// keep + remove => adjudication
// either uncertain => adjudication
// adjudication output must contain exactly every disputed word
// final output preserves original candidate order
// committed report contains counts and hashes but no words or reasons
```

- [ ] **Step 2: Verify failure**

Run: `npm test -- test/scripts/wordlist-v2.test.ts`

Expected: FAIL because assembler functions are missing.

- [ ] **Step 3: Implement prepare and finalize modes**

CLI forms:

```bash
node scripts/assemble-wordlist-v2.mjs prepare --workspace .superpowers/wordlist-v2
node scripts/assemble-wordlist-v2.mjs finalize --workspace .superpowers/wordlist-v2
```

`prepare` validates both passes and writes disputed records with both reasons to batches of at most 500. `finalize` validates complete adjudication coverage, applies final decisions, enforces the 8,000-word minimum, writes the candidate list, and emits only aggregate category counts plus source/candidate/final hashes.

- [ ] **Step 4: Run focused tests**

Run: `npm test -- test/scripts/wordlist-v2.test.ts`

Expected: PASS.

- [ ] **Step 5: Prepare adjudication inputs**

Run:

```bash
node scripts/assemble-wordlist-v2.mjs prepare --workspace .superpowers/wordlist-v2
```

Record the exact disputed count and batch count.

- [ ] **Step 6: Dispatch all adjudication batches in parallel waves of at most eight**

Use fresh writable Terra subagents with model `openai-codex/gpt-5.6-terra`. Each agent receives one non-overlapping input/output pair and this prompt:

```text
Read .superpowers/wordlist-v2/adjudication/input/batch-NNN.json. Each item contains one word and two independent reviews that disagreed or expressed uncertainty. Apply the conservative policy in docs/superpowers/specs/2026-08-06-mnemonic-citation-system-design.md. Neutral proper names are allowed regardless of origin, but exclusion categories take precedence. Resolve every item. Write only a JSON array to .superpowers/wordlist-v2/adjudication/output/batch-NNN.json with one ordered WordReviewRecord per input word. Final decisions must be keep or remove, never uncertain. Do not edit any other file. Return only a one-line count summary.
```

- [ ] **Step 7: Finalize the candidate list**

Run:

```bash
node scripts/assemble-wordlist-v2.mjs finalize --workspace .superpowers/wordlist-v2
```

Expected: success only if at least 8,000 words remain and all provenance, coverage, format, order, and hash checks pass.

- [ ] **Step 8: Commit assembler tooling only**

```bash
git add scripts/assemble-wordlist-v2.mjs test/scripts/wordlist-v2.test.ts
git commit -m "feat: assemble reviewed mnemonic words"
```

---

### Task 7: Human review gate and final resource

**Files:**

- Create: `resources/random-words-v2.txt`
- Create: `docs/wordlist-v2.md`
- Modify: `test/pi/resources.test.ts`

**Interfaces:**

- Consumes: candidate list and aggregate report from Task 6.
- Produces: approved packaged word list and immutable provenance/hash contract for the mnemonic integration plan.

- [ ] **Step 1: Produce review samples without committing rejected words**

Use a deterministic seed recorded in the session to sample at least:

- 200 retained words distributed across the whole source order;
- 100 removals distributed across aggregate categories;
- every retained word that either Luna reviewer marked uncertain;
- every Terra decision that overruled two matching Luna removals, if any.

Present samples and aggregate counts to the user. Do not copy offensive removal reasons into a committed file.

- [ ] **Step 2: Stop for explicit user approval**

Report final count, source count, removal count, final SHA-256, category totals, and review sample location under `.superpowers/wordlist-v2/`. If changes are requested, create an explicit user-override JSON file under the ignored workspace, rerun `finalize`, and repeat this gate. Do not manually edit the final text file.

- [ ] **Step 3: Write a failing resource test after approval**

Add a test that reads `resources/random-words-v2.txt`, asserts the exact approved decimal count and SHA-256 literals printed by `finalize`, and also asserts `new Set(words).size === words.length` plus `words.every((word) => /^[a-z]{4,5}$/.test(word))`. Copy the generated count and hash directly into the test; do not derive expected values from the file under test.

- [ ] **Step 4: Verify the test fails because the resource is absent**

Run: `npm test -- test/pi/resources.test.ts`

Expected: FAIL with missing `resources/random-words-v2.txt`.

- [ ] **Step 5: Copy the generated candidate exactly**

Run:

```bash
cp .superpowers/wordlist-v2/candidate-random-words-v2.txt resources/random-words-v2.txt
```

Write `docs/wordlist-v2.md` with the pinned source URL and commit, source hash, candidate rule, review policy, model roles, final count, removal count, aggregate categories, and final hash. Do not include rejected words or raw reasons.

- [ ] **Step 6: Verify focused tests and packaging**

Run:

```bash
npm test -- test/scripts/wordlist-v2.test.ts test/pi/resources.test.ts
npm run build
cmp resources/random-words-v2.txt dist/resources/random-words-v2.txt
```

Expected: tests pass, build passes, and `cmp` exits 0.

- [ ] **Step 7: Run diagnostics**

Run LSP diagnostics on all created or modified JavaScript/TypeScript files, then `lens_diagnostics mode=all`. Expected: no blocking errors or actionable warnings caused by this work.

- [ ] **Step 8: Commit the approved resource**

```bash
git add resources/random-words-v2.txt docs/wordlist-v2.md test/pi/resources.test.ts
git commit -m "feat: add curated mnemonic word list"
```

---

### Task 8: Final verification and handoff to mnemonic integration planning

**Files:**

- Verify only; no planned modifications.

**Interfaces:**

- Produces: verified word-list deliverable and exact count/hash inputs for the separate mnemonic/citation implementation plan.

- [ ] **Step 1: Run fresh offline verification**

```bash
npm run typecheck
npm test
npm run build
```

Expected: all commands exit 0.

- [ ] **Step 2: Verify repository hygiene**

```bash
git status --short
git check-ignore .superpowers/wordlist-v2/candidates.txt
git ls-files .superpowers/wordlist-v2
```

Expected: only the user’s pre-existing modifications remain, the workspace is ignored, and no raw review artifact is tracked.

- [ ] **Step 3: Record completion evidence**

Report exact final count, final SHA-256, test commands, and commit IDs. Do not claim the mnemonic citation feature itself is complete; only word-list curation is complete.

- [ ] **Step 4: Create the integration plan**

Use the approved v2 count/hash and inspect current symbols in contracts, registry, import, retrieval, evidence, Pi tools, container, and tests. Save the second plan as:

```text
docs/superpowers/plans/2026-08-06-mnemonic-citation-integration.md
```

The second plan must use TDD, preserve internal IDs, skip duplicate imports, require a mnemonic on every fresh document version, and deliver compact validated citations throughout all public corpus surfaces.

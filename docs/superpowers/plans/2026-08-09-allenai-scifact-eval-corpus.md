# AllenAI SciFact Evaluation Corpus Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Adapt the existing NanoSciFact preparation tool into an AllenAI SciFact tool that produces one 5,183-document corpus, a balanced 50-claim smoke suite, complete training data, and the 300-claim development evaluation.

**Architecture:** Preserve the existing safe publication and batching code. Replace the NanoSciFact Parquet adapter with a pinned official-archive adapter, convert original SciFact claim records without exploding rationales, and write train, development, and deterministic smoke evaluation views.

**Tech Stack:** Node.js 22 ESM, Vitest, Node `fetch` and crypto, `tar` for archive extraction.

## Global Constraints

- Write generated data only to `~/Documents/Archivist/scifact/` and never modify `~/Documents/Archivist/nanoscifact/`.
- Require archive SHA-256 `11c621288d41ac144d29b13b0f8503b3820b7d6e8b1f6ff24dff335c196d76be`.
- Require 5,183 corpus documents, 809 training claims, and 300 development claims; exclude test claims.
- Smoke suite composition is exactly 20 `SUPPORT`, 15 `CONTRADICT`, and 15 no-evidence training claims.
- Corpus text contains only source title and abstract sentences; no IDs, labels, or generated metadata.
- Refuse existing destinations, clean up only owned temporary directories, and do not ingest or embed the corpus.

---

### Task 1: Adapt the converter and fixture tests

**Files:**

- Rename: `scripts/prepare-nanoscifact.mjs` → `scripts/prepare-scifact.mjs`
- Rename: `test/scripts/prepare-nanoscifact.test.ts` → `test/scripts/prepare-scifact.test.ts`
- Modify: `package.json`
- Modify: `package-lock.json`

**Interfaces:**

- Produces: `prepareSciFact({ destination, corpusRows, trainClaims, devClaims, expectedCounts, batchSize? })`.
- Produces: `selectSmokeClaims(trainClaims)` returning 50 original claim records.

- [ ] **Step 1: Rename the existing script and test, then replace fixtures with original SciFact shapes**

Use `git mv` to retain history. Fixture corpus rows use:

```js
{
  doc_id: 10,
  title: "Paper title",
  abstract: ["Sentence zero.", "Sentence one."],
  structured: false,
}
```

Fixture claims use the original shape:

```js
{
  id: 1,
  claim: "A scientific claim.",
  evidence: {
    "10": [{ label: "SUPPORT", sentences: [0, 1] }],
  },
  cited_doc_ids: [10],
}
```

Write tests proving:

- `10.md` equals `# Paper title\n\nSentence zero.\nSentence one.\n`;
- manifest row is `{ source_id: "10", path: "corpus/10.md" }`;
- queries preserve the exact claim text and string ID;
- qrels contain `{ query_id: "1", corpus_id: "10" }`;
- verification groups evidence by document and emits:

```json
{
  "claim_id": "1",
  "claim": "A scientific claim.",
  "cited_document_ids": ["10"],
  "evidence": [{
    "document_id": "10",
    "label": "SUPPORT",
    "rationales": [{
      "sentence_indices": [0, 1],
      "sentences": ["Sentence zero.", "Sentence one."]
    }]
  }]
}
```

Keep and adapt the existing tests for bounded batches, existing-destination preservation, temporary-sibling preservation, and safe publication. Add rejection tests for unknown evidence documents and out-of-range rationale indices.

- [ ] **Step 2: Add a failing deterministic smoke-selection test**

Generate fixture training claims with at least 20 support, 15 contradiction, and 15 no-evidence claims. Assert:

```ts
const first = selectSmokeClaims(trainClaims);
const second = selectSmokeClaims([...trainClaims].reverse());
expect(first.map((claim) => claim.id)).toEqual(second.map((claim) => claim.id));
expect(categoryCounts(first)).toEqual({ SUPPORT: 20, CONTRADICT: 15, NOINFO: 15 });
```

Also assert that mixed-label claims and insufficient category counts are rejected.

- [ ] **Step 3: Run tests and verify RED**

```bash
npm test -- test/scripts/prepare-scifact.test.ts
```

Expected: FAIL because the renamed implementation still exports NanoSciFact behavior and does not understand original SciFact rows.

- [ ] **Step 4: Implement the minimum local-row conversion**

Adapt the existing function under this exact interface:

```js
export async function prepareSciFact({
  destination,
  corpusRows,
  trainClaims,
  devClaims,
  expectedCounts,
  batchSize = 250,
})
```

Implementation rules:

1. Convert every numeric document and claim ID to a decimal string and reject non-integer, negative, duplicate, or unknown IDs.
2. Render Markdown as title heading, blank line, then source abstract sentences separated by newlines and one final newline.
3. Preserve every original claim as one query and verification row.
4. Sort documents and claims by numeric ID; sort evidence documents by numeric ID; preserve rationale order and sentence-index order from the source.
5. Derive rationale sentence text from the referenced corpus row and reject invalid indices or labels outside `SUPPORT` and `CONTRADICT`.
6. Write `eval/train` and `eval/dev`, then derive `eval/smoke` from selected training records using the same writers.
7. Select smoke claims within each category by ascending SHA-256 of `archivist-scifact-smoke-v1:<claim-id>`; reject mixed labels.
8. Retain the existing manifest, 250-file batching, 100 MiB bound, `mkdtemp` ownership, no-clobber rename, and cleanup behavior.

Update README generation for AllenAI SciFact, component licenses, and the command:

```sh
node scripts/prepare-scifact.mjs
```

- [ ] **Step 5: Replace no-longer-used Parquet dependencies**

Run:

```bash
npm uninstall --save-dev hyparquet hyparquet-compressors
```

Do not add the archive dependency until Task 2 uses it.

- [ ] **Step 6: Verify and commit Task 1**

```bash
npm test -- test/scripts/prepare-scifact.test.ts
npm run typecheck
git diff --check
git add scripts/prepare-scifact.mjs test/scripts/prepare-scifact.test.ts package.json package-lock.json
git commit -m "feat(eval): adapt preparation for AllenAI SciFact"
```

Expected: focused tests and typecheck pass.

---

### Task 2: Add the pinned archive adapter and generate the corpus

**Files:**

- Modify: `scripts/prepare-scifact.mjs`
- Modify: `test/scripts/prepare-scifact.test.ts`
- Modify: `package.json`
- Modify: `package-lock.json`
- Generate outside Git: `~/Documents/Archivist/scifact/`

**Interfaces:**

- Consumes: official `data.tar.gz` containing `data/corpus.jsonl`, `data/claims_train.jsonl`, and `data/claims_dev.jsonl`.
- Produces: the external layout defined in the design specification.

- [ ] **Step 1: Add failing source-adapter tests**

Export and test:

```js
export function sha256Hex(bytes)
export function assertSourceDigest(bytes, expectedDigest)
export function parseJsonLines(text, label)
```

Assertions:

```ts
expect(sha256Hex(Buffer.from("test"))).toBe(
  "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
);
expect(() => parseJsonLines("{bad}\n", "claims")).toThrow("Invalid claims JSONL row 1");
expect(() => assertSourceDigest(Buffer.from("wrong"), "expected")).toThrow(
  "SciFact archive digest mismatch.",
);
```

The CLI must call `assertSourceDigest` before writing or extracting archive members.

- [ ] **Step 2: Run tests and verify RED**

```bash
npm test -- test/scripts/prepare-scifact.test.ts
```

Expected: FAIL because the archive adapter exports do not exist.

- [ ] **Step 3: Implement the official archive adapter and CLI**

Install the exact archive dependency:

```bash
npm install --save-dev --save-exact tar@7.5.22
```

Use these constants:

```js
const sourceUrl = "https://scifact.s3-us-west-2.amazonaws.com/release/latest/data.tar.gz";
const sourceDigest = "11c621288d41ac144d29b13b0f8503b3820b7d6e8b1f6ff24dff335c196d76be";
const sourceRevision = "68b98a56d93e0f9da0d2aab4e6c3294699a0f72e";
const productionCounts = { corpus: 5183, train: 809, dev: 300 };
```

The CLI must:

1. Fetch the 3 MB archive and reject non-success HTTP responses.
2. Compute and verify SHA-256 before extraction.
3. Write the archive and extract only the exact members `data/corpus.jsonl`, `data/claims_train.jsonl`, and `data/claims_dev.jsonl` into an owned temporary source directory using a `tar` filter; ignore all other members and retain `tar`'s path-containment checks.
4. Parse nonempty JSONL lines and call `prepareSciFact` with production counts and destination `~/Documents/Archivist/scifact/`.
5. Remove the owned download/extraction directory in `finally`.
6. Print only a concise success count or a concise error.

Do not read `claims_test.jsonl` or cross-validation files.

- [ ] **Step 4: Run focused and full project verification**

```bash
npm test -- test/scripts/prepare-scifact.test.ts
npm run check
git diff --check
```

Expected: all commands pass.

- [ ] **Step 5: Generate the real external dataset**

```bash
test ! -e "$HOME/Documents/Archivist/scifact"
node scripts/prepare-scifact.mjs
```

Before running, capture a read-only tree digest of `~/Documents/Archivist/nanoscifact/`; compare it after generation. Expected: 5,183 documents, 809 train claims, 300 development claims, 50 smoke claims, and 21 import groups are reported. A second run must reject the existing destination without changing it.

- [ ] **Step 6: Validate the generated artifact**

Run a read-only Node validation that checks:

- 5,183 regular UTF-8 `.md` files and manifest rows;
- 809 train, 300 development, and 50 smoke query and verification rows;
- 20/15/15 smoke categories;
- all evidence, citation, qrel, and rationale references;
- every corpus path appears exactly once in 21 batches;
- each batch has at most 250 files and 100 MiB;
- generated README source, digest, revision, licenses, and portable command; and
- unchanged existence and contents of `~/Documents/Archivist/nanoscifact/`.

Expected: the validator prints one passing count summary and exits 0.

- [ ] **Step 7: Commit Task 2**

```bash
git add scripts/prepare-scifact.mjs test/scripts/prepare-scifact.test.ts package.json package-lock.json
git commit -m "feat(eval): prepare pinned SciFact corpus"
```

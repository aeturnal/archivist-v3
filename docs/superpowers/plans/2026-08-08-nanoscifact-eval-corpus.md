# NanoSciFact Evaluation Corpus Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Raise Archivist's per-operation ingestion limit to 250 files and prepare the pinned NanoSciFact corpus under `~/Documents/Archivist/nanoscifact/`.

**Architecture:** Keep ingestion behavior unchanged except for the shared 250-file boundary. Add one tested Node script that reads the three pinned Hugging Face Parquet files, validates their rows, and writes one Markdown file per corpus document plus evaluation and import mapping files.

**Tech Stack:** Node.js 22, JavaScript ESM, TypeScript, Vitest, TypeBox, `hyparquet`, `hyparquet-compressors`.

## Global Constraints

- Generated dataset files live only under `~/Documents/Archivist/nanoscifact/` and are not committed.
- Pin `zeta-alpha-ai/NanoSciFact` to revision `309f1d1ae3ae2e092444a8a0c25bed59b82318bc`.
- Require exactly 2,919 corpus rows, 50 query rows, and 56 qrel rows.
- Keep the 100 MiB operation limit and confirmation requirement above 10 files unchanged.
- Markdown files contain only the original document text followed by one final newline.

---

### Task 1: Raise the ingestion boundary to 250 files

**Files:**

- Modify: `test/documents/import-request.test.ts:75-145`
- Modify: `src/documents/import-request.ts:34-63`
- Modify: `src/documents/import-service.ts:116-126`
- Modify: `src/domain/contracts.ts:388-399`

**Interfaces:**

- Consumes: existing `selectImportFiles(request)` and `ImportRequestSchema`.
- Produces: the same interfaces with a maximum of 250 selected paths.

- [ ] **Step 1: Change the boundary tests first**

Update the existing tests so the path-limit check uses 251 paths, exactly 250 files are accepted, and a directory expanding to 251 files is rejected:

```ts
await expect(
  selectImportFiles({
    paths: Array.from({ length: 251 }, (_, index) => `/tmp/${index}.md`),
    confirmReplacement: false,
  }),
).rejects.toMatchObject({ code: "ARCHIVIST_IMPORT_PATH_LIMIT" });

it("accepts exactly one and exactly two hundred fifty selected files", async () => {
  const root = await temporaryDirectory();
  const paths = await Promise.all(
    Array.from({ length: 250 }, (_, index) =>
      writeFixture(root, `notes-${String(index).padStart(3, "0")}.md`, "x"),
    ),
  );

  expect(await selectImportFiles(request([paths[0] as string]))).toHaveLength(1);
  expect(await selectImportFiles(request(paths, true))).toHaveLength(250);
});

it("rejects more than two hundred fifty files produced by directory expansion", async () => {
  const root = await temporaryDirectory();
  await Promise.all(
    Array.from({ length: 251 }, (_, index) =>
      writeFixture(root, `expanded-${index}.txt`, "x"),
    ),
  );

  const failure = await captureFailure(selectImportFiles(request([root], true)));
  expectPathFreeError(failure, "ARCHIVIST_IMPORT_PATH_LIMIT", [root]);
});
```

- [ ] **Step 2: Run the focused tests and confirm the new acceptance test fails**

Run:

```bash
npm test -- test/documents/import-request.test.ts
```

Expected: FAIL because the current implementation rejects more than 50 files.

- [ ] **Step 3: Make the minimum production changes**

Set these exact values and messages:

```ts
// src/documents/import-request.ts
const maximumSelectedFiles = 250;

function failPathLimit(): never {
  fail(
    "ARCHIVIST_IMPORT_PATH_LIMIT",
    "An import cannot select more than 250 files.",
  );
}
```

```ts
// src/domain/contracts.ts
paths: Type.Array(Type.String({ minLength: 1 }), {
  minItems: 1,
  maxItems: 250,
}),
```

```ts
// src/documents/import-service.ts
ARCHIVIST_IMPORT_PATH_LIMIT: {
  code: "ARCHIVIST_IMPORT_PATH_LIMIT",
  message: "An import cannot select more than 250 files.",
},
```

- [ ] **Step 4: Verify the focused tests and type checks**

Run:

```bash
npm test -- test/documents/import-request.test.ts
npm run typecheck
```

Expected: both commands pass.

- [ ] **Step 5: Commit the boundary change**

```bash
git add src/domain/contracts.ts src/documents/import-request.ts src/documents/import-service.ts test/documents/import-request.test.ts
git commit -m "feat(documents): raise ingestion limit to 250"
```

---

### Task 2: Prepare the pinned NanoSciFact dataset

**Files:**

- Create: `scripts/prepare-nanoscifact.mjs`
- Create: `test/scripts/prepare-nanoscifact.test.ts`
- Modify: `package.json`
- Modify: `package-lock.json`
- Generate outside Git: `~/Documents/Archivist/nanoscifact/`

**Interfaces:**

- Consumes: three pinned Parquet artifacts with rows shaped as `{ _id, text }` or `{ "query-id", "corpus-id" }`.
- Produces: exported `prepareNanoSciFact(options)` for fixture tests and a CLI that writes the external corpus.

- [ ] **Step 1: Add only the Parquet reader dependencies**

Run:

```bash
npm install --save-dev hyparquet@1.28.1 hyparquet-compressors@1.1.1
```

Expected: `package.json` and `package-lock.json` contain the two pinned development dependencies.

- [ ] **Step 2: Write fixture tests before the script exists**

Create `test/scripts/prepare-nanoscifact.test.ts` with tests that call the intended export using small rows and an override batch size:

```ts
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { temporaryDirectory } from "../helpers.js";
import { prepareNanoSciFact } from "../../scripts/prepare-nanoscifact.mjs";

it("writes source-only Markdown, mappings, qrels, and bounded batches", async () => {
  const root = join(await temporaryDirectory(), "nanoscifact");
  await prepareNanoSciFact({
    destination: root,
    corpusRows: [
      { _id: "10", text: "First abstract." },
      { _id: "2", text: "Second abstract.\n\n" },
      { _id: "30", text: "Third abstract." },
    ],
    queryRows: [{ _id: "q1", text: "A scientific claim" }],
    qrelRows: [{ "query-id": "q1", "corpus-id": "10" }],
    expectedCounts: { corpus: 3, queries: 1, qrels: 1 },
    batchSize: 2,
  });

  expect(await readdir(join(root, "corpus"))).toHaveLength(3);
  expect(await readFile(join(root, "corpus", "10.md"), "utf8")).toBe("First abstract.\n");
  expect(await readFile(join(root, "corpus", "2.md"), "utf8")).toBe("Second abstract.\n");

  const manifest = (await readFile(join(root, "manifest.jsonl"), "utf8"))
    .trim().split("\n").map((line) => JSON.parse(line));
  expect(manifest).toContainEqual({ source_id: "10", path: "corpus/10.md" });

  const plan = JSON.parse(await readFile(join(root, "import-batches.json"), "utf8"));
  expect(plan.batches.map((batch: { paths: string[] }) => batch.paths.length)).toEqual([2, 1]);
});

it("rejects dangling qrels without publishing a destination", async () => {
  const root = join(await temporaryDirectory(), "nanoscifact");
  await expect(prepareNanoSciFact({
    destination: root,
    corpusRows: [{ _id: "10", text: "Abstract." }],
    queryRows: [{ _id: "q1", text: "Claim" }],
    qrelRows: [{ "query-id": "q1", "corpus-id": "missing" }],
    expectedCounts: { corpus: 1, queries: 1, qrels: 1 },
    batchSize: 250,
  })).rejects.toThrow("Unknown qrel corpus ID: missing");
  await expect(readdir(root)).rejects.toMatchObject({ code: "ENOENT" });
});

it("leaves a pre-existing temporary-looking sibling untouched", async () => {
  const root = join(await temporaryDirectory(), "nanoscifact");
  const sibling = `${root}.tmp-${process.pid}`;
  await writeFile(sibling, "pre-existing sibling", "utf8");

  await prepareNanoSciFact({
    destination: root,
    corpusRows: [{ _id: "10", text: "Abstract." }],
    queryRows: [{ _id: "q1", text: "Claim" }],
    qrelRows: [{ "query-id": "q1", "corpus-id": "10" }],
    expectedCounts: { corpus: 1, queries: 1, qrels: 1 },
  });

  expect(await readFile(sibling, "utf8")).toBe("pre-existing sibling");
});

it("leaves an existing completed destination untouched", async () => {
  const root = join(await temporaryDirectory(), "nanoscifact");
  await writeFile(root, "completed destination", "utf8");

  await expect(prepareNanoSciFact({
    destination: root,
    corpusRows: [{ _id: "10", text: "Abstract." }],
    queryRows: [{ _id: "q1", text: "Claim" }],
    qrelRows: [{ "query-id": "q1", "corpus-id": "10" }],
    expectedCounts: { corpus: 1, queries: 1, qrels: 1 },
  })).rejects.toThrow(`Destination already exists: ${root}`);

  expect(await readFile(root, "utf8")).toBe("completed destination");
});
```

Add the filename-collision test:

```ts
it("rejects case-insensitive filename collisions", async () => {
  const root = join(await temporaryDirectory(), "nanoscifact");
  await expect(prepareNanoSciFact({
    destination: root,
    corpusRows: [
      { _id: "A", text: "First." },
      { _id: "a", text: "Second." },
    ],
    queryRows: [{ _id: "q1", text: "Claim" }],
    qrelRows: [{ "query-id": "q1", "corpus-id": "A" }],
    expectedCounts: { corpus: 2, queries: 1, qrels: 1 },
    batchSize: 250,
  })).rejects.toThrow("Filename collision");
});
```

- [ ] **Step 3: Run the fixture tests and confirm they fail**

Run:

```bash
npm test -- test/scripts/prepare-nanoscifact.test.ts
```

Expected: FAIL because `scripts/prepare-nanoscifact.mjs` does not exist.

- [ ] **Step 4: Implement the preparation script**

Create `scripts/prepare-nanoscifact.mjs`. Implement these exact data rules:

```js
import { access, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { asyncBufferFromUrl, parquetReadObjects } from "hyparquet";
import { compressors } from "hyparquet-compressors";

const repository = "zeta-alpha-ai/NanoSciFact";
const revision = "309f1d1ae3ae2e092444a8a0c25bed59b82318bc";
const split = "train";
const productionCounts = { corpus: 2919, queries: 50, qrels: 56 };
const defaultDestination = join(homedir(), "Documents", "Archivist", "nanoscifact");
const maximumBatchBytes = 100 * 1024 * 1024;

function sourceUrl(config) {
  return `https://huggingface.co/datasets/${repository}/resolve/${revision}/${config}/${split}-00000-of-00001.parquet`;
}

function requiredString(row, key, label) {
  const value = row && typeof row === "object" ? row[key] : undefined;
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Invalid ${label} field: ${key}`);
  }
  return value;
}

function compareCodeUnits(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function jsonLines(rows) {
  return `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
}

function readme(counts) {
  return `# NanoSciFact for Archivist

Prepared from https://huggingface.co/datasets/${repository} at revision \`${revision}\`.

- Corpus configuration/split: \`corpus/${split}\` (${counts.corpus} documents)
- Query configuration/split: \`queries/${split}\` (${counts.queries} queries)
- Qrel configuration/split: \`qrels/${split}\` (${counts.qrels} pairs)

Run this command from the repository root:

\`\`\`sh
node scripts/prepare-nanoscifact.mjs
\`\`\`

Import each group in \`import-batches.json\` separately with batch confirmation. Do not pass the whole \`corpus/\` directory in one operation.

The [NanoSciFact dataset card](https://huggingface.co/datasets/${repository}) declares CC BY 4.0. Review it and [upstream SciFact licensing](https://github.com/allenai/scifact/blob/master/LICENSE.md) before sharing or reusing the data. This conversion grants no new rights.

`;
}

export async function prepareNanoSciFact({
  destination,
  corpusRows,
  queryRows,
  qrelRows,
  expectedCounts,
  batchSize = 250,
}) {
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 250) {
    throw new Error("Batch size must be an integer from 1 through 250.");
  }
  const actualCounts = {
    corpus: corpusRows.length,
    queries: queryRows.length,
    qrels: qrelRows.length,
  };
  for (const key of ["corpus", "queries", "qrels"]) {
    if (actualCounts[key] !== expectedCounts[key]) {
      throw new Error(`Expected ${expectedCounts[key]} ${key} rows, received ${actualCounts[key]}.`);
    }
  }

  const documents = corpusRows.map((row) => {
    const id = requiredString(row, "_id", "corpus");
    const text = requiredString(row, "text", "corpus").replace(/[\r\n]+$/u, "") + "\n";
    const filename = `${encodeURIComponent(id)}.md`;
    return { id, text, filename, relativePath: `corpus/${filename}` };
  }).sort((left, right) => compareCodeUnits(left.id, right.id));

  const corpusIds = new Set();
  const filenames = new Set();
  for (const document of documents) {
    if (corpusIds.has(document.id)) throw new Error(`Duplicate corpus ID: ${document.id}`);
    corpusIds.add(document.id);
    const identity = document.filename.normalize("NFC").toLowerCase();
    if (filenames.has(identity)) throw new Error(`Filename collision: ${document.filename}`);
    filenames.add(identity);
  }

  const queries = queryRows.map((row) => ({
    query_id: requiredString(row, "_id", "query"),
    text: requiredString(row, "text", "query"),
  }));
  const queryIds = new Set();
  for (const query of queries) {
    if (queryIds.has(query.query_id)) throw new Error(`Duplicate query ID: ${query.query_id}`);
    queryIds.add(query.query_id);
  }

  const qrels = qrelRows.map((row) => {
    const queryId = requiredString(row, "query-id", "qrel");
    const corpusId = requiredString(row, "corpus-id", "qrel");
    if (!queryIds.has(queryId)) throw new Error(`Unknown qrel query ID: ${queryId}`);
    if (!corpusIds.has(corpusId)) throw new Error(`Unknown qrel corpus ID: ${corpusId}`);
    return { query_id: queryId, corpus_id: corpusId };
  });

  const batches = [];
  for (let start = 0; start < documents.length; start += batchSize) {
    const group = documents.slice(start, start + batchSize);
    const byteLength = group.reduce((total, document) => total + Buffer.byteLength(document.text), 0);
    if (byteLength > maximumBatchBytes) throw new Error(`Import batch exceeds 100 MiB: ${batches.length + 1}`);
    batches.push({
      number: batches.length + 1,
      paths: group.map((document) => join(destination, "corpus", document.filename)),
    });
  }

  try {
    await access(destination);
    throw new Error(`Destination already exists: ${destination}`);
  } catch (error) {
    if (!(error && typeof error === "object" && error.code === "ENOENT")) throw error;
  }

  await mkdir(dirname(destination), { recursive: true });
  const temporary = await mkdtemp(`${destination}.tmp-`);
  try {
    await mkdir(join(temporary, "corpus"));
    await mkdir(join(temporary, "eval"));
    await Promise.all(documents.map((document) =>
      writeFile(join(temporary, "corpus", document.filename), document.text, "utf8")
    ));
    await Promise.all([
      writeFile(join(temporary, "manifest.jsonl"), jsonLines(documents.map((document) => ({
        source_id: document.id,
        path: document.relativePath,
      }))), "utf8"),
      writeFile(join(temporary, "eval", "queries.jsonl"), jsonLines(queries), "utf8"),
      writeFile(join(temporary, "eval", "qrels.jsonl"), jsonLines(qrels), "utf8"),
      writeFile(join(temporary, "import-batches.json"), `${JSON.stringify({ batch_size: batchSize, batches }, null, 2)}\n`, "utf8"),
      writeFile(join(temporary, "README.md"), readme(actualCounts), "utf8"),
    ]);
    await rename(temporary, destination);
  } catch (error) {
    await rm(temporary, { recursive: true, force: true });
    throw error;
  }

  return actualCounts;
}
```

Add the pinned download and CLI path:

```js
async function downloadRows(config) {
  const file = await asyncBufferFromUrl({ url: sourceUrl(config) });
  return parquetReadObjects({ file, compressors });
}

async function main() {
  const [corpusRows, queryRows, qrelRows] = await Promise.all([
    downloadRows("corpus"),
    downloadRows("queries"),
    downloadRows("qrels"),
  ]);
  const counts = await prepareNanoSciFact({
    destination: defaultDestination,
    corpusRows,
    queryRows,
    qrelRows,
    expectedCounts: productionCounts,
    batchSize: 250,
  });
  console.log(`Prepared ${counts.corpus} documents, ${counts.queries} queries, and ${counts.qrels} qrels at ${defaultDestination}.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
```

Create the temporary sibling with `mkdtemp`, then remove it only after `mkdtemp` has succeeded. Never remove a pre-existing sibling or overwrite an existing completed destination.

- [ ] **Step 5: Run fixture tests and project checks**

Run:

```bash
npm test -- test/scripts/prepare-nanoscifact.test.ts
npm run typecheck
```

Expected: both commands pass.

- [ ] **Step 6: Generate and validate the real external dataset**

First confirm that the destination does not already exist, then run:

```bash
test ! -e "$HOME/Documents/Archivist/nanoscifact"
node scripts/prepare-nanoscifact.mjs
```

Expected: the script reports 2,919 documents, 50 queries, 56 qrels, and the generated location. It exits nonzero rather than overwriting an existing destination.

Verify the external artifact:

```bash
test "$(find "$HOME/Documents/Archivist/nanoscifact/corpus" -type f -name '*.md' | wc -l | tr -d ' ')" = "2919"
test "$(wc -l < "$HOME/Documents/Archivist/nanoscifact/eval/queries.jsonl" | tr -d ' ')" = "50"
test "$(wc -l < "$HOME/Documents/Archivist/nanoscifact/eval/qrels.jsonl" | tr -d ' ')" = "56"
```

Expected: all commands exit with status 0.

- [ ] **Step 7: Run full verification**

Run:

```bash
npm run check
git status --short
```

Expected: checks pass; only the intended script, test, dependency, and lockfile changes are present. No generated dataset files appear in Git status.

- [ ] **Step 8: Commit the preparation tooling**

```bash
git add package.json package-lock.json scripts/prepare-nanoscifact.mjs test/scripts/prepare-nanoscifact.test.ts
git commit -m "feat(eval): prepare NanoSciFact corpus"
```

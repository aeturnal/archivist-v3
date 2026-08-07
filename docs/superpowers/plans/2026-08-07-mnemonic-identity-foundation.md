# Mnemonic Identity Foundation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Freeze the sorted mnemonic vocabulary and provide tested generation, validation, and production loading for stable `word-word-word-0000` document mnemonics.

**Architecture:** Keep mnemonic behavior in one focused identity module. Build it through four small deliverables: freeze the resource, generate identities, validate public input, and load the packaged resource. Storage, lifecycle, tools, and citations remain outside this plan and will consume the finished identity interface later.

**Tech Stack:** TypeScript 5.9, Node.js 22.19+ built-ins, Vitest 4.1.

## Global Constraints

- The word list contains exactly 11,939 unique lowercase ASCII words of four or five letters.
- Sort the list once in lowercase ASCII byte order, then freeze its exact bytes and ordering.
- The sorted resource SHA-256 is `43d5aeacf03f5be9711300b17bd4e5ceda9df916c1dcbd1018019b0bdf6aaf67`.
- A mnemonic contains exactly three canonical words and four decimal checksum digits, with no prefix.
- Generation consumes an existing lowercase 64-character SHA-256 content hash. It does not hash document bytes again.
- Public mnemonic input is trimmed before canonical validation.
- Failures are stable and redacted. Messages do not expose paths, hashes, candidate mnemonics, or vocabulary contents.
- Add no dependencies. All tests run offline.

---

### Task 1: Sort and freeze the curated vocabulary

**Files:**

- Modify: `resources/random-words-v2.txt`
- Create: `test/identity/mnemonic.test.ts`

**Interfaces:**

- Consumes: the approved 11,939-line curated vocabulary.
- Produces: the sorted resource with SHA-256 `43d5aeacf03f5be9711300b17bd4e5ceda9df916c1dcbd1018019b0bdf6aaf67`.

- [ ] **Step 1: Write the failing frozen-resource test**

Create `test/identity/mnemonic.test.ts`:

```ts
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, it } from "vitest";

const WORD_LIST_PATH = resolve(
 import.meta.dirname,
 "../../resources/random-words-v2.txt",
);
const WORD_LIST_COUNT = 11_939;
const WORD_LIST_SHA256 =
 "43d5aeacf03f5be9711300b17bd4e5ceda9df916c1dcbd1018019b0bdf6aaf67";

async function frozenWordList(): Promise<{
 readonly bytes: Buffer;
 readonly words: readonly string[];
}> {
 const bytes = await readFile(WORD_LIST_PATH);
 const text = bytes.toString("utf8");
 expect(text.endsWith("\n")).toBe(true);
 return { bytes, words: text.slice(0, -1).split("\n") };
}

it("freezes the sorted mnemonic vocabulary", async () => {
 const { bytes, words } = await frozenWordList();

 expect(words).toHaveLength(WORD_LIST_COUNT);
 expect(new Set(words).size).toBe(WORD_LIST_COUNT);
 expect(words.every((word) => /^[a-z]{4,5}$/.test(word))).toBe(true);
 expect(words).toEqual([...words].sort());
 expect(createHash("sha256").update(bytes).digest("hex")).toBe(
  WORD_LIST_SHA256,
 );
});
```

- [ ] **Step 2: Run the test and verify the unsorted resource fails**

Run:

```bash
npm test -- test/identity/mnemonic.test.ts
```

Expected: FAIL because the current list is not sorted and has the old SHA-256 `14db9bbdcc69ee7fa277c51282c169ca79b37240ca3108a99a5e1c40bb310929`.

- [ ] **Step 3: Sort the resource without changing its vocabulary**

Run:

```bash
python3 - <<'PY'
from pathlib import Path

path = Path("resources/random-words-v2.txt")
words = path.read_text(encoding="ascii").splitlines()
assert len(words) == 11_939
assert len(set(words)) == 11_939
assert all(len(word) in (4, 5) and word.isascii() and word.islower() and word.isalpha() for word in words)
path.write_text("\n".join(sorted(words)) + "\n", encoding="ascii")
PY
```

- [ ] **Step 4: Verify the frozen resource**

Run:

```bash
npm test -- test/identity/mnemonic.test.ts
git diff --check
```

Expected: the focused test passes and `git diff --check` reports no errors.

- [ ] **Step 5: Commit**

```bash
git add resources/random-words-v2.txt test/identity/mnemonic.test.ts
git commit -m "feat: freeze sorted mnemonic vocabulary"
```

---

### Task 2: Generate deterministic document mnemonics

**Files:**

- Create: `src/identity/mnemonic.ts`
- Modify: `src/domain/contracts.ts:4-10`
- Modify: `test/identity/mnemonic.test.ts`

**Interfaces:**

- Consumes: frozen resource bytes and an existing lowercase SHA-256 content hash.
- Produces: `DocumentMnemonic`, `MnemonicIdentity.fromContentHash(contentHash)`, and `createMnemonicIdentity(resource)`.

- [ ] **Step 1: Write failing generation and corruption tests**

Add this import to `test/identity/mnemonic.test.ts`:

```ts
import {
 createMnemonicIdentity,
 type MnemonicIdentity,
} from "../../src/identity/mnemonic.js";
```

Append:

```ts
const WORD_LIST_ERROR = {
 code: "ARCHIVIST_MNEMONIC_WORDLIST_INVALID",
 message: "The mnemonic word list could not be verified.",
} as const;
const CONTENT_HASH_ERROR = {
 code: "ARCHIVIST_MNEMONIC_CONTENT_HASH_INVALID",
 message: "The document identity could not be generated.",
} as const;

function thrownBy(operation: () => unknown): unknown {
 try {
  operation();
 } catch (error) {
  return error;
 }
 throw new Error("Expected operation to throw.");
}

async function identity(): Promise<MnemonicIdentity> {
 return createMnemonicIdentity((await frozenWordList()).bytes);
}

it.each([
 [
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
  "stith-icing-smoos-5249",
 ],
 [
  "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  "senso-udell-coarb-3389",
 ],
 [
  "88188255522dd7473bf7ac2d87f8c47e8aea9b09fb200834529fc985d1445892",
  "nolo-nilot-ream-3562",
 ],
] as const)("generates the fixed mnemonic for %s", async (contentHash, expected) => {
 const mnemonics = await identity();
 expect(mnemonics.fromContentHash(contentHash)).toBe(expected);
});

it.each([
 "",
 "abc",
 "BA7816BF8F01CFEA414140DE5DAE2223B00361A396177A9CB410FF61F20015AD",
 "g".repeat(64),
 "0".repeat(63),
] as const)("rejects malformed content hash %s", async (contentHash) => {
 const mnemonics = await identity();
 expect(thrownBy(() => mnemonics.fromContentHash(contentHash))).toStrictEqual(
  CONTENT_HASH_ERROR,
 );
});

it("rejects modified word-list bytes with one redacted failure", async () => {
 const { bytes } = await frozenWordList();
 const modified = Uint8Array.from(bytes);
 modified[0] = modified[0] === 97 ? 98 : 97;

 expect(thrownBy(() => createMnemonicIdentity(modified))).toStrictEqual(
  WORD_LIST_ERROR,
 );
});
```

- [ ] **Step 2: Run the focused test and verify it fails**

Run:

```bash
npm test -- test/identity/mnemonic.test.ts
```

Expected: FAIL because `src/identity/mnemonic.ts` does not exist.

- [ ] **Step 3: Add the branded public identity type**

Add beside the existing identity brands in `src/domain/contracts.ts`:

```ts
export type DocumentMnemonic = Brand<string, "DocumentMnemonic">;
```

- [ ] **Step 4: Implement resource verification and generation**

Create `src/identity/mnemonic.ts`:

```ts
import { createHash } from "node:crypto";
import type {
 DocumentMnemonic,
 StableError,
} from "../domain/contracts.js";

const WORD_LIST_SHA256 =
 "43d5aeacf03f5be9711300b17bd4e5ceda9df916c1dcbd1018019b0bdf6aaf67";
const CONTENT_HASH_PATTERN = /^[0-9a-f]{64}$/;

export interface MnemonicIdentity {
 fromContentHash(contentHash: string): DocumentMnemonic;
}

function stableError(code: string, message: string): StableError {
 return { code, message };
}

function wordListError(): StableError {
 return stableError(
  "ARCHIVIST_MNEMONIC_WORDLIST_INVALID",
  "The mnemonic word list could not be verified.",
 );
}

function contentHashError(): StableError {
 return stableError(
  "ARCHIVIST_MNEMONIC_CONTENT_HASH_INVALID",
  "The document identity could not be generated.",
 );
}

function checksum(words: readonly string[]): string {
 const digest = createHash("sha256").update(words.join("-"), "utf8").digest();
 return (digest.readBigUInt64BE(0) % 10_000n).toString().padStart(4, "0");
}

function frozenWords(resource: Uint8Array): readonly string[] {
 if (createHash("sha256").update(resource).digest("hex") !== WORD_LIST_SHA256) {
  throw wordListError();
 }
 const text = new TextDecoder("utf-8", { fatal: true }).decode(resource);
 return Object.freeze(text.slice(0, -1).split("\n"));
}

export function createMnemonicIdentity(resource: Uint8Array): MnemonicIdentity {
 const words = frozenWords(resource);
 const base = BigInt(words.length);

 return Object.freeze({
  fromContentHash(contentHash: string): DocumentMnemonic {
   if (!CONTENT_HASH_PATTERN.test(contentHash)) throw contentHashError();
   let value = BigInt(`0x${contentHash}`);
   const selected: string[] = [];
   for (let index = 0; index < 3; index += 1) {
    const word = words[Number(value % base)];
    if (word === undefined) throw wordListError();
    selected.push(word);
    value /= base;
   }
   return `${selected.join("-")}-${checksum(selected)}` as DocumentMnemonic;
  },
 });
}
```

The runtime hash check is the only resource-integrity check. Task 1 tests count, uniqueness, format, ordering, and newline structure.

- [ ] **Step 5: Run focused tests and type checking**

Run:

```bash
npm test -- test/identity/mnemonic.test.ts
npm run typecheck
```

Expected: all focused tests pass and TypeScript reports no errors.

- [ ] **Step 6: Commit**

```bash
git add src/domain/contracts.ts src/identity/mnemonic.ts test/identity/mnemonic.test.ts
git commit -m "feat: generate document mnemonics"
```

---

### Task 3: Normalize and validate public mnemonic input

**Files:**

- Modify: `src/identity/mnemonic.ts`
- Modify: `test/identity/mnemonic.test.ts`

**Interfaces:**

- Consumes: the verified words already held by `MnemonicIdentity`.
- Produces: `MnemonicIdentity.normalize(value: string): DocumentMnemonic`.

- [ ] **Step 1: Write failing normalization tests**

Add this constant and these tests to `test/identity/mnemonic.test.ts`:

```ts
const MNEMONIC_ERROR = {
 code: "ARCHIVIST_MNEMONIC_INVALID",
 message: "The document mnemonic is invalid.",
} as const;

it("trims and validates canonical public input", async () => {
 const mnemonics = await identity();

 expect(mnemonics.normalize("  senso-udell-coarb-3389\n")).toBe(
  "senso-udell-coarb-3389",
 );
});

it.each([
 "",
 "mn1:senso-udell-coarb-3389",
 "Senso-udell-coarb-3389",
 "senso-udell-coarb-3388",
 "senso-udell-3389",
 "senso-udell-coarb-extra-3389",
 "xxxx-udell-coarb-3389",
 "senso_udell_coarb_3389",
] as const)("rejects invalid public mnemonic %s", async (candidate) => {
 const mnemonics = await identity();
 expect(thrownBy(() => mnemonics.normalize(candidate))).toStrictEqual(
  MNEMONIC_ERROR,
 );
});
```

- [ ] **Step 2: Run the focused test and verify it fails**

Run:

```bash
npm test -- test/identity/mnemonic.test.ts
```

Expected: FAIL because `MnemonicIdentity` has no `normalize` operation.

- [ ] **Step 3: Implement canonical validation**

Add this pattern near the other constants in `src/identity/mnemonic.ts`:

```ts
const MNEMONIC_PATTERN = /^([a-z]{4,5})-([a-z]{4,5})-([a-z]{4,5})-(\d{4})$/;
```

Add `normalize` to the interface:

```ts
normalize(value: string): DocumentMnemonic;
```

Create `const members = new Set(words);` beside `base` in `createMnemonicIdentity`, then add this method to the returned object:

```ts
normalize(value: string): DocumentMnemonic {
 const candidate = value.trim();
 const match = MNEMONIC_PATTERN.exec(candidate);
 if (match === null) throw mnemonicError();
 const first = match[1];
 const second = match[2];
 const third = match[3];
 const digits = match[4];
 if (
  first === undefined ||
  second === undefined ||
  third === undefined ||
  digits === undefined
 ) {
  throw mnemonicError();
 }
 const selected = [first, second, third];
 if (
  selected.some((word) => !members.has(word)) ||
  checksum(selected) !== digits
 ) {
  throw mnemonicError();
 }
 return candidate as DocumentMnemonic;
},
```

Add the stable error helper used above:

```ts
function mnemonicError(): StableError {
 return stableError(
  "ARCHIVIST_MNEMONIC_INVALID",
  "The document mnemonic is invalid.",
 );
}
```

- [ ] **Step 4: Run focused tests and type checking**

Run:

```bash
npm test -- test/identity/mnemonic.test.ts
npm run typecheck
```

Expected: normalization tests pass and TypeScript reports no errors.

- [ ] **Step 5: Commit**

```bash
git add src/identity/mnemonic.ts test/identity/mnemonic.test.ts
git commit -m "feat: validate document mnemonics"
```

---

### Task 4: Load and package the frozen resource

**Files:**

- Modify: `src/identity/mnemonic.ts`
- Modify: `test/identity/mnemonic.test.ts`
- Modify: `test/release/layer-1-contract.test.ts:250-280`

**Interfaces:**

- Consumes: `createMnemonicIdentity(resource)` and the fixed package resource.
- Produces: `loadMnemonicIdentity(): Promise<MnemonicIdentity>` for later application composition.

- [ ] **Step 1: Write failing production-loader and package tests**

Extend the identity-module import in `test/identity/mnemonic.test.ts` with `loadMnemonicIdentity`, then append:

```ts
it("loads the bundled frozen vocabulary", async () => {
 const mnemonics = await loadMnemonicIdentity();

 expect(
  mnemonics.fromContentHash(
   "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  ),
 ).toBe("senso-udell-coarb-3389");
});
```

In the existing npm-pack `arrayContaining` assertion in `test/release/layer-1-contract.test.ts`, add:

```ts
"resources/random-words-v2.txt",
```

- [ ] **Step 2: Run focused tests and verify the loader test fails**

Run:

```bash
npm test -- test/identity/mnemonic.test.ts test/release/layer-1-contract.test.ts
```

Expected: FAIL because `loadMnemonicIdentity` is not exported.

- [ ] **Step 3: Implement fixed package-relative loading**

Add this import and constant to `src/identity/mnemonic.ts`:

```ts
import { readFile } from "node:fs/promises";

const BUNDLED_WORD_LIST_URL = new URL(
 "../../resources/random-words-v2.txt",
 import.meta.url,
);
```

Append:

```ts
export async function loadMnemonicIdentity(): Promise<MnemonicIdentity> {
 try {
  return createMnemonicIdentity(await readFile(BUNDLED_WORD_LIST_URL));
 } catch {
  throw wordListError();
 }
}
```

The loader accepts no caller-supplied path. Resource correctness comes from the frozen SHA-256 check in `createMnemonicIdentity`.

- [ ] **Step 4: Run focused and full verification**

Run:

```bash
npm test -- test/identity/mnemonic.test.ts test/release/layer-1-contract.test.ts
npm run check
```

Expected: focused tests pass; then typecheck, all offline tests, and the production build pass.

- [ ] **Step 5: Inspect diagnostics and the final diff**

Run:

```bash
git diff --check
git status --short
git diff --stat
```

Run LSP diagnostics for:

- `src/domain/contracts.ts`
- `src/identity/mnemonic.ts`
- `test/identity/mnemonic.test.ts`
- `test/release/layer-1-contract.test.ts`

Expected: no blocking diagnostics and only planned files are modified.

- [ ] **Step 6: Commit**

```bash
git add src/identity/mnemonic.ts test/identity/mnemonic.test.ts test/release/layer-1-contract.test.ts
git commit -m "feat: load packaged mnemonic vocabulary"
```

---

## Final Verification

After all tasks are committed, run:

```bash
npm run check
git status --short --branch
```

Expected:

- TypeScript typecheck passes.
- All offline tests pass.
- The production build passes.
- The working tree is clean.
- The resource SHA-256 is `43d5aeacf03f5be9711300b17bd4e5ceda9df916c1dcbd1018019b0bdf6aaf67`.

The next plan will consume `DocumentMnemonic`, `MnemonicIdentity`, and `loadMnemonicIdentity()` to add storage, duplicate detection, collision handling, and lifecycle verification without changing the frozen algorithm.

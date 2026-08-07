import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import {
 createMnemonicIdentity,
 loadMnemonicIdentity,
 type MnemonicIdentity,
} from "../../src/identity/mnemonic.js";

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

const WORD_LIST_ERROR = {
 code: "ARCHIVIST_MNEMONIC_WORDLIST_INVALID",
 message: "The mnemonic word list could not be verified.",
} as const;
const CONTENT_HASH_ERROR = {
 code: "ARCHIVIST_MNEMONIC_CONTENT_HASH_INVALID",
 message: "The document identity could not be generated.",
} as const;
const MNEMONIC_ERROR = {
 code: "ARCHIVIST_MNEMONIC_INVALID",
 message: "The document mnemonic is invalid.",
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

it("rejects modified word-list bytes with one redacted failure", async () => {
 const { bytes } = await frozenWordList();
 const modified = Uint8Array.from(bytes);
 modified[0] = modified[0] === 97 ? 98 : 97;

 expect(thrownBy(() => createMnemonicIdentity(modified))).toStrictEqual(
  WORD_LIST_ERROR,
 );
});

it("loads the bundled frozen vocabulary", async () => {
 const mnemonics = await loadMnemonicIdentity();

 expect(
  mnemonics.fromContentHash(
   "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  ),
 ).toBe("senso-udell-coarb-3389");
});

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

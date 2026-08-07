import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type {
 DocumentMnemonic,
 StableError,
} from "../domain/contracts.js";

const BUNDLED_WORD_LIST_URL = new URL(
 "../../resources/random-words-v2.txt",
 import.meta.url,
);
const WORD_LIST_SHA256 =
 "43d5aeacf03f5be9711300b17bd4e5ceda9df916c1dcbd1018019b0bdf6aaf67";
const CONTENT_HASH_PATTERN = /^[0-9a-f]{64}$/;
const MNEMONIC_PATTERN = /^([a-z]{4,5})-([a-z]{4,5})-([a-z]{4,5})-(\d{4})$/;

export interface MnemonicIdentity {
 fromContentHash(contentHash: string): DocumentMnemonic;
 normalize(value: string): DocumentMnemonic;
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

function mnemonicError(): StableError {
 return stableError(
  "ARCHIVIST_MNEMONIC_INVALID",
  "The document mnemonic is invalid.",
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

export async function loadMnemonicIdentity(): Promise<MnemonicIdentity> {
 try {
  return createMnemonicIdentity(await readFile(BUNDLED_WORD_LIST_URL));
 } catch {
  throw wordListError();
 }
}

export function createMnemonicIdentity(resource: Uint8Array): MnemonicIdentity {
 const words = frozenWords(resource);
 const base = BigInt(words.length);
 const members = new Set(words);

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
 });
}

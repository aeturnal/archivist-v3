# Docling Markdown and text ingestion design

## Goal

Replace Archivist's current Markdown chunker with one Docling-backed ingestion path for `.md`, `.markdown`, and `.txt` files.

The replacement must produce useful token-bounded chunks with stable canonical text for citations. PDF, Office formats, OCR, and retrieval changes are deferred.

## Scope

The first release supports only:

- Markdown;
- plain text; and
- local, offline Docling conversion and chunking.

It does not add PDF, DOCX, XLSX, images, OCR, BM25, reranking, document cards, late chunking, parent retrieval, or neighboring-chunk expansion.

`markdown-atomic-v2` is removed after the replacement is complete. Existing corpora are rebuilt from source; no compatibility, migration, fallback, or special mismatch path is added.

## Worker boundary

Docling runs in a repository-managed Python environment with exact locked dependencies. Node starts one local worker for an import operation and communicates through a bounded versioned JSON-lines protocol over standard input and output.

Node sends normalized UTF-8 text and its media type. The worker returns stock Docling `HybridChunker` candidates and contextualized text. It never reads arbitrary paths, embeds text, accesses credentials, or uses remote services. A malformed response, worker crash, timeout, or output-limit violation fails the affected import.

Markdown and text processing requires no OCR or document-analysis model artifacts.

## Canonical source and artifacts

Archivist retains the managed newline-normalized input as the immutable original. Docling's stock `chunk.text` output is the authoritative citable representation. Whitespace, links, tables, and Markdown formatting may therefore be normalized by Docling.

The indexed chunk text and its integrity digest are the durable canonical citation artifact. Archivist does not persist a second Docling JSON sidecar and does not map chunks back to raw Markdown offsets. Recovery reproduces the same canonical chunks from the managed original by using the pinned worker and fingerprint.

Every citation quote must match the stored canonical chunk text exactly. The original file remains available for inspection, but character-for-character agreement with it is not guaranteed.

## Chunk records

Each worker candidate contains:

- canonical citable `sourceText` from stock `chunk.text`;
- separate `embeddingText` from stock `chunker.contextualize(chunk)`;
- heading path and Docling item references; and
- contextualized token count.

Node validates these fields, assigns stable chunk identity, and stores `sourceText` as the indexed evidence text. Existing position fields describe the deterministic virtual canonical stream formed by joining candidate `sourceText` values with two newlines; they do not claim raw-source positions. `embeddingText`, item references, and token count are transient ingestion data and need not be added to the vector-index schema.

Only `sourceText` is exposed as evidence or accepted for quotation. Added heading context is never citable.

## Chunking policy

Use Docling's `HybridChunker` with the tokenizer for `text-embedding-3-small`.

Initial policy:

- initial maximum contextualized embedding input candidate: 1,024 tokens;
- merge compatible undersized peers;
- no source overlap;
- preserve structural boundaries when they fit;
- split oversized prose at semantic boundaries; and
- use Docling's structure-aware handling for Markdown tables, lists, and fenced code.

The token limit includes title and heading context. No chunk may exceed it. Compare 512, 768, 1,024, and 1,536-token candidates on fixtures and SciFact, then pin the selected production value. The comparison must confirm that the selected setting does not create pathological tiny chunks before ingestion is approved.

Node validates all worker output independently before storing or embedding it.

## Fingerprint and rebuild

The new fingerprint includes the worker protocol, locked Docling and tokenizer versions, conversion options, stock serializer and `HybridChunker` settings, contextualization format, virtual canonical-stream rule, chunk schema, and embedding model configuration.

The old chunker, fingerprint literals, and chunker-specific tests are removed. A clean corpus rebuild is an operational prerequisite. Archivist does not delete or rebuild an existing corpus automatically.

## Safety and verification

Tests use local fixtures and never call OpenAI or another remote service. They cover:

- deterministic repeated conversion;
- exact quotation from stored canonical chunk text;
- deterministic virtual canonical-stream coordinates;
- Unicode and newline handling;
- nested headings, paragraphs, lists, tables, and fences;
- token-limit enforcement and small-tail behavior;
- separation of source and embedding text;
- malformed, oversized, timed-out, and truncated worker responses;
- fingerprint and recovery integrity; and
- removal of the old chunker path.

Before real ingestion, run the new chunker over all 5,183 SciFact documents and report chunk counts, token distribution, undersized chunks, worker failures, and maximum embedding size. This dry run performs no embedding-provider calls. Retrieval evaluation is a separate follow-up after the new ingestion path is complete.

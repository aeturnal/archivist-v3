# Layer 2 Task 4 Report — Atomic Markdown Chunking and Managed Source Cleanup

## Status

Completed and committed.

## Commit

`a138a38 feat: add atomic markdown v2 chunking`

## RED proof

Before production changes, ran:

```text
npm test -- test/documents/chunker.test.ts test/documents/chunker-atomic.test.ts test/documents/managed-source.test.ts
```

Result: exit 1; 3 test files failed, with 13 failed and 26 passed tests. The intended failures proved the missing behavior:

- v1 `ChunkDraft` output lacked `chunkingVersion`.
- `chunkMarkdownAtomicV2` was absent, so all atomic segmentation assertions received no v2 chunks.
- `ManagedSourceStore.readStaged` and `readFinal` were absent.
- `discard` left an empty document directory behind.

## GREEN proof

After the minimal implementation and test refactor, ran:

```text
npm test -- test/documents/chunker.test.ts test/documents/chunker-atomic.test.ts test/documents/managed-source.test.ts && npm run typecheck
```

Result: exit 0; 3 test files passed, 39 tests passed, and `tsc -p tsconfig.json --noEmit` passed. `git diff --check` also passed before commit.

## Changed files

- `src/documents/chunker.ts`
  - Added `ChunkDraft.chunkingVersion`, preserving `heading-v1` output.
  - Added line-aware `chunkMarkdownAtomicV2` with normalized newlines, heading paths, atomic fenced blocks and tables, deterministic IDs, and exact non-overlapping source ranges.
- `src/documents/managed-source.ts`
  - Added exact `readStaged` and `readFinal` operations using the established directory, no-follow, and inode/device checks.
  - Made `discard` idempotently remove an empty opaque document directory while preserving non-empty directories for other versions.
- `test/documents/chunker.test.ts`
  - Added the v1 chunking-version assertion.
- `test/documents/chunker-atomic.test.ts`
  - Added v2 tests for fences, tables, prose splits, headings, newline normalization, stable IDs, empty input, and oversized prose.
- `test/documents/managed-source.test.ts`
  - Added exact staged/final read, idempotent cleanup, traversal, symlink, extension, and concurrent-finalize coverage.

## Self-review

Reviewed the final diff against the Task 4 brief. v1 chunking remains on its original path apart from the required version field. v2 only splits ordinary prose; fences and recognized tables are emitted as whole source slices. Exact managed reads reuse the existing verified-file path, and cleanup only ignores `ENOENT` and `ENOTEMPTY` during directory removal.

## Concerns

- Node emitted its standard experimental SQLite warning during the focused tests; it was not a test failure.
- Only the requested focused document tests and typecheck were run. The full repository suite and build were not run.

## Review follow-up — 2026-08-02

### Status

Completed and committed: `53378c9 fix: address task 4 review findings`.

### TDD evidence

Added the review regression tests before changing production code, then ran:

```text
npm test -- test/documents/chunker.test.ts test/documents/chunker-atomic.test.ts test/documents/managed-source.test.ts
```

Observed RED: exit 1; the new fence test failed because `~~~~ trailing text` was accepted as a closer, and the repeated-heading test failed because both physical `# Same` sections were combined. The command reported 2 failed and 47 passed tests. The new staged/final managed-read coverage passed against the existing shared verified-entry path.

### Fixes

- Fence closers now require the same delimiter character, sufficient run length, and only trailing spaces or tabs through the end of the line.
- Atomic segments carry a small numeric physical-section key, so matching heading paths no longer merge distinct heading boundaries.
- Added table-driven staged/final read tests for private modes, non-regular entries, supported-extension collisions, and inode swaps. The swap test replaces the path immediately before its verified open and confirms the inode/device check rejects it.

### Verification

```text
npm test -- test/documents/chunker.test.ts test/documents/chunker-atomic.test.ts test/documents/managed-source.test.ts && npm run typecheck && git diff --check
```

Result: exit 0; 3 test files passed, 49 tests passed, TypeScript typecheck passed, and the diff check passed. Node emitted its standard experimental SQLite warning during the focused tests.

### Concerns

Only the requested focused document tests and typecheck were run. The full repository suite and build were not run.

## Re-review follow-up — Windows mode assertions

Updated the staged/final exact-read table test so its Unix-only `0700` directory and `0600` file-mode assertions run only when `process.platform !== "win32"`. The exact-byte read assertion remains outside that condition and therefore runs on every platform.

### Verification

```text
npm test -- test/documents/managed-source.test.ts
```

Result: exit 0; 1 test file passed and 29 tests passed. Node emitted its standard experimental SQLite warning.

```text
npm run typecheck
```

Result: exit 0; `tsc -p tsconfig.json --noEmit` passed.

`git diff --check` passed.

### Concerns

The focused test and typecheck ran on this non-Windows environment; the Windows-specific skipped-assertion path was not executed here. The full repository suite and build were not run.

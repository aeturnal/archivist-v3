# Final Fix 1 Report: Reject malformed UTF-8 worker responses

## Scope

Implemented only final review fix task 1 from `final-fix-1-brief.md`.

## Root cause

Completed worker response frames were decoded with `Buffer.toString("utf8")`. That API replaces malformed byte sequences with U+FFFD, allowing invalid worker output to continue into JSON and protocol processing.

## TDD evidence

### RED

Added `rejects malformed UTF-8 and poisons the session` to `test/documents/docling-worker-client.test.ts`. Its fake child sends an otherwise valid JSON response whose `sourceText` string contains the invalid UTF-8 sequence `C3 28`.

Command:

```sh
npx vitest --run test/documents/docling-worker-client.test.ts
```

Result before production change: 20 passed, 1 failed. The new test expected `Docling worker returned invalid UTF-8.` but received `Docling worker returned invalid contextual text.` This proves the former decoder accepted malformed bytes, substituted text, and reached later response processing rather than rejecting at the byte-decoding boundary.

### GREEN

Replaced the complete-frame `Buffer.toString("utf8")` call with fatal `TextDecoder("utf-8", { fatal: true })` decoding. Decode errors call the existing `poison()` path, which rejects the pending request, retains the poison error for later requests, and begins normal session cleanup.

Re-ran:

```sh
npx vitest --run test/documents/docling-worker-client.test.ts
```

Result: 1 test file passed; 21 tests passed.

## Changed files

- `src/documents/docling-worker-client.ts`
  - Validate each complete worker response frame with fatal UTF-8 decoding.
  - Poison the worker session with a clear process/protocol error when decoding fails.
- `test/documents/docling-worker-client.test.ts`
  - Add the malformed-byte fake-child regression. It asserts that the initial request rejects, the later request rejects with the retained poison error, and no second worker/request is started.

## Verification

```sh
npx vitest --run test/documents/docling-worker-client.test.ts
```

Passed: 1 file, 21 tests.

```sh
npm run typecheck
```

Passed: `tsc -p tsconfig.json --noEmit` exited 0.

```sh
npm test
```

Passed: 49 files passed, 1 skipped; 1013 tests passed, 3 skipped. The run emitted Node SQLite experimental-feature warnings only.

```sh
git diff --check
```

Passed with no whitespace errors.

## Self-review

- The byte limit is still checked before decoding and still applies to the same frame bytes.
- Framing is unchanged: decoding occurs only after a complete newline-delimited response frame is collected.
- Fatal decoding has no replacement-text path.
- Decode errors use `poison()`, rather than request-local `ok:false` handling, so pending rejection, retained failure, no respawn, close behavior, listener cleanup, and timer handling remain on the established lifecycle path.
- The existing focused suite covers request-local `ok:false`, malformed JSON, protocol failures, response and stderr limits, stdout termination, timeouts, cleanup, and successful sequential behavior. All passed.
- No optional review minors, compatibility paths, provider/corpus operations, dependencies, or unrelated files were changed.

## Concerns

None identified. The full test suite has pre-existing Node experimental SQLite warnings, but no test or typecheck failures.

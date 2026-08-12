# Task 5 Report: Fresh normal Archivist session runner

## RED

Created `test/evaluation/scifact-e2e-session.test.ts` before the module.

```text
$ npx vitest --run test/evaluation/scifact-e2e-session.test.ts
FAIL  test/evaluation/scifact-e2e-session.test.ts
Error: Cannot find module '../../src/evaluation/scifact-e2e-session.js'
Test Files  1 failed (1)
Tests  no tests
```

Added a disposal-path regression after GREEN:

```text
× disposes a created runtime when subscription setup fails
AssertionError: expected "vi.fn()" to be called once, but got 0 times
Test Files  1 failed | 6 passed (7)
```

## Files

- `src/evaluation/scifact-e2e-session.ts`
  - Thin composition over `createArchivistRuntime(..., { inMemory: true })` and Task 2's collector.
  - Creates one fresh runtime per public question, sends that question exactly once, aggregates public usage/latency, and always unsubscribes/disposes.
  - Throws provider/infrastructure errors. Missing/malformed publication and confirmed destructive tool attempts become stable public attempt failures.
- `test/evaluation/scifact-e2e-session.test.ts`
  - Provider-free fake-runtime coverage for fresh runtime/disposal, zero/one/three/four-search behavior, evidence reads, grounded/partial/no-evidence publication, missing/malformed/destructive behavior, provider failures, and usage/latency aggregation.

## GREEN / verification

```text
$ npx vitest --run test/evaluation/scifact-e2e-session.test.ts test/pi/runtime.test.ts test/pi/tools.test.ts
Test Files  3 passed (3)
Tests  108 passed (108)
```

```text
$ npm run typecheck
> tsc -p tsconfig.json --noEmit
(exit 0)
```

The Vitest command emitted Node's existing SQLite experimental warning only. All tests use fake runtimes/embeddings; no provider or development data was used.

## Self-review

- The runner delegates all runtime/policy/tool/schema setup to Task 4. It adds no system text, stance tool, schema, tool, retry, or runtime copy.
- It uses Task 2's allowlisted collector directly and returns only reduced trace, validated answer, latency, usage, and stable failure.
- It starts timing before runtime creation, uses the configured model identity, and invokes Task 4 with exactly `{ inMemory: true }` for every call.
- Subscription setup is inside `try/finally`, so a created runtime is disposed even if subscribing fails.

## Concerns

A fourth gate-rejected `search_corpus` event is intentionally recorded as `invalid_tool_output`: it is a normal safe tool response to invalid model behavior, but Task 2 marks the unmatched public search result malformed rather than retaining opaque error details.

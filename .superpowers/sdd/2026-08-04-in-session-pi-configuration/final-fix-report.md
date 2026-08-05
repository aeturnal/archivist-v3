# Final-review fix report

## Status

Both Important findings were fixed together.

- New blank sessions now resolve the current persisted provider, model, and thinking level from the shared `SettingsManager` at replacement time.
- Initial startup still honors the explicit startup selection. Resume and fork replacements receive no model or thinking override, so Pi restores their session history.
- Deferred OpenAI embeddings now read isolated auth and create a client for every embedding operation. No environment or Codex fallback was added.

## RED evidence

### Runtime

Command:

```text
npm test -- test/pi/runtime.test.ts -t "latest live model and thinking"
```

Exact result summary:

```text
FAIL  test/pi/runtime.test.ts > uses the latest live model and thinking settings for a new blank session
AssertionError: expected { id: 'gpt-5', name: 'GPT-5', …(10) } to match object { provider: 'openai', id: 'gpt-5.5' }

- Expected
+ Received

  {
-   "id": "gpt-5.5",
+   "id": "gpt-5",
    "provider": "openai",
  }

 Test Files  1 failed (1)
      Tests  1 failed | 77 skipped (78)
```

### Embeddings

Command:

```text
npm test -- test/embeddings/openai.test.ts -t "refreshes the isolated API key"
```

Exact result summary:

```text
FAIL  test/embeddings/openai.test.ts > refreshes the isolated API key for each embedding operation
AssertionError: expected 2nd "vi.fn()" call to have been called with [ { apiKey: 'sk-second-operation' } ], but called only 1 times

 Test Files  1 failed (1)
      Tests  1 failed | 25 skipped (26)
```

## GREEN evidence

### Individual regressions

```text
npm test -- test/pi/runtime.test.ts -t "latest live model and thinking"

 Test Files  1 passed (1)
      Tests  1 passed | 77 skipped (78)

npm test -- test/embeddings/openai.test.ts -t "refreshes the isolated API key"

 Test Files  1 passed (1)
      Tests  1 passed | 25 skipped (26)
```

### Focused runtime, embedding, and credential tests

Command:

```text
npm test -- test/pi/runtime.test.ts test/embeddings/openai.test.ts test/pi/credential-store.test.ts
```

Exact result:

```text
 Test Files  3 passed (3)
      Tests  127 passed (127)
   Duration  3.19s (transform 187ms, setup 0ms, import 1.66s, tests 3.33s, environment 0ms)
```

### Typecheck

Command and exact result:

```text
npm run typecheck
> tsc -p tsconfig.json --noEmit
```

Exit status: 0.

### Full check

Command:

```text
npm run check
```

Exact test/build result:

```text
 Test Files  30 passed | 1 skipped (31)
      Tests  550 passed | 3 skipped (553)
   Duration  7.66s (transform 1.08s, setup 0ms, import 18.69s, tests 32.92s, environment 2ms)

> archivist@0.1.0 build
> tsc -p tsconfig.json && node scripts/copy-resources.mjs
```

Exit status: 0.

### End-to-end

Command and exact result:

```text
npm run e2e

 Test Files  1 passed (1)
      Tests  1 passed (1)
   Duration  662ms (transform 69ms, setup 0ms, import 515ms, tests 60ms, environment 0ms)
```

## Concerns

- Tests print Node's existing `ExperimentalWarning` for SQLite. It does not fail any command.
- Per-operation OpenAI client creation intentionally trades client reuse for strict credential isolation and immediate key replacement.
- Untracked `dist/` and `node_modules/` directories were present and were not added to the commit.

# Task 11 Report: Live Embedding Credential Integration

## Status

Implemented the live post-start embedding login regression.

- Created `DeferredOpenAiEmbeddingProvider` before `auth.json` existed.
- Stored `openai-codex` OAuth first, then stored `openai` through `IsolatedCredentialStore`.
- Mocked one 1,536-dimensional embedding response and verified the OpenAI client received the newly stored API key.
- Verified the existing Codex OAuth credential remained unchanged.
- No production compatibility change was needed; the existing lazy literal isolated-key loader passed unchanged.
- Existing isolation regressions continue to cover OAuth, command/interpolated keys, environment fallback, wrong modes, symlinks, FIFOs, malformed files, and related unsafe inputs.

## Verification

- Focused: `npm test -- test/embeddings/openai.test.ts -t "post-start login|coexist"` — 1 passed, 26 skipped.
- Focused integration: `npm test -- test/embeddings/openai.test.ts test/pi/credential-store.test.ts` — 50 passed.
- Type check: `npm run typecheck` — passed.
- Full suite: `npm test` — 541 passed, 3 skipped; 30 files passed, 1 skipped.

## Concerns

None identified. The test emitted the repository's existing Node SQLite experimental warnings.

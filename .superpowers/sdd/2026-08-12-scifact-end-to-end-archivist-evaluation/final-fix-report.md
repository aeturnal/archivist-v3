# Final review fix wave

## RED evidence

`npx vitest --run test/evaluation/scifact-e2e-score.test.ts test/evaluation/scifact-e2e-trace.test.ts test/evaluation/scifact-e2e-checkpoint.test.ts test/evaluation/scifact-e2e.test.ts test/scripts/evaluate-scifact-e2e.test.ts` exited 1 before the fix wave. It showed: trace-only publication incorrectly scored `SUPPORT`/valid citation/publication success; chunk IDs and document/chunk diagnostics were absent; strict checkpoint identity rejected the new public-question contract; previews/CLI omitted the 7/7/6 and 10/10 counts.

## Files

- `src/evaluation/scifact-e2e-{trace,score,checkpoint}.ts`, `src/evaluation/scifact-e2e.ts`
- `src/retrieval/search-service.ts`, `src/pi/tools.ts`, `scripts/evaluate-scifact-e2e.ts`
- Focused E2E, checkpoint, trace, score, CLI, tool, and search-service tests.

## Verification

- `npx vitest --run test/evaluation/scifact-e2e-manifest.test.ts test/evaluation/scifact-e2e-trace.test.ts test/evaluation/scifact-e2e-score.test.ts test/evaluation/scifact-e2e-session.test.ts test/evaluation/scifact-e2e-checkpoint.test.ts test/evaluation/scifact-e2e.test.ts test/scripts/evaluate-scifact-e2e.test.ts test/pi/tools.test.ts test/retrieval/search-service.test.ts test/release/layer-1-contract.test.ts` — 127 passed, 1 skipped.
- `npm run typecheck` — passed.
- `npm run build` — passed.
- `npm run test:scifact-metrics` — 1 passed.
- `npm test` — 1243 passed, 4 skipped.

## Self-review

Scoring and publication success now require the accepted `attempt.answer`; trace publication remains diagnostics only. Natural citation rates exclude null values and return null with no applicable rows. Public rows include exact question text, strict v4 checkpoint identity binds it, diagnostics retain only IDs (including public chunk IDs), and final output remains two files. No provider/dev data or credentials were used.

## Final pack and preview

- `npm pack --dry-run --json > /tmp/archivist-e2e-pack.json` plus the forbidden-path check — `PACK_OK 60`.
- `git diff --check` — passed.
- `npm run eval:scifact:e2e -- --source "$HOME/Documents/Archivist/scifact" --home "$HOME/Documents/Archivist/scifact-eval-home" --split train --output "$HOME/Documents/Archivist/scifact-e2e-baseline"` — provider-free preview printed `total:25`, `verificationExpectedLabels:{7,7,6}`, `verificationSelectionGroups:{10,10}`, `completed:0`, `remaining:25`; before and after checks printed `NO_OUTPUT_DIRECTORY`.

# Task 13 Report: First-Run TUI, CLI, and Documentation

## Status

Implemented.

## Changes

- Added the fixed, nonsecret first-launch fallback message to the Archivist runtime when no model is selected.
- Passed that existing runtime message to Pi `InteractiveMode`; Pi displays the startup notice once.
- Extended `archivist --check` with Task 12’s redacted `embeddingCredential`, `conversationalSelection`, and `conversationalCredential` fields.
- Replaced the external Pi setup command in the Layer 1 documents with the plain Archivist TUI workflow. The documents now state isolated persistence, same-session activation without restarting, separate `openai` and `openai-codex` conversational credentials, and the separate `/login openai` embedding API key.

## TDD Evidence

- RED: `npm test -- test/pi/runtime.test.ts test/bin/archivist.test.ts -t "first launch|setup notice"` failed because the CLI did not pass the runtime fallback message into the interactive launch options.
- GREEN: the same focused command passed after the minimal runtime and CLI propagation change.
- Documentation RED: `npm test -- test/release/layer-1-contract.test.ts` failed because the documents lacked `/login openai` and still instructed users to run external Pi.

## Verification

- `npm test -- test/pi/runtime.test.ts test/bin/archivist.test.ts test/release/layer-1-contract.test.ts` — 112 passed.
- `npm run e2e` — 1 passed.
- `npm run typecheck` — passed.
- `npm run check` — 30 files passed, 1 skipped; 550 passed, 3 skipped; build passed.
- `npm pack --dry-run --json` — passed.
- `git diff --check` — passed.

## Concerns

- Test commands emit the repository’s existing Node SQLite experimental warnings. They did not cause failures.
- `dist/` and `node_modules/` were already untracked local artifacts and were left untouched.

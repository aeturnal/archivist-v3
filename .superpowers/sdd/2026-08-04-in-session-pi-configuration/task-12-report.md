# Task 12 Report: Expanded Redacted Configuration Health

## Status
Implemented.

## Changes
- Added redacted `embeddingCredential`, `conversationalSelection`, and `conversationalCredential` states to `HealthReport`.
- Probes use the existing isolated credential store and settings manager only. They do not construct a provider, refresh OAuth, resolve environment credentials, or make network calls.
- Maps only the stable isolated auth/settings validation codes to `invalid`; unexpected failures still reject the health check.
- Covers missing, ready, malformed, wrong-permission, and symlink configuration states. Tests confirm symlink targets remain unchanged and health data contains no tested credential values, conversational provider/model identifiers, paths, or validation codes.

## TDD Evidence
- RED: `npm test -- test/app/container.test.ts -t "configuration"` — 7 failures because the three fields did not exist.
- GREEN: the same focused command — 7 passed, 29 skipped.

## Verification
- `npm test -- test/app/container.test.ts` — 36 passed.
- `npm run build` — passed.
- Denied network: `ARCHIVIST_HOME="$home" sandbox-exec -p '(version 1) (allow default) (deny network*)' node dist/bin/archivist.js --check` — passed.
- `npm run typecheck` — passed.
- `npm test` — 30 files passed, 1 skipped; 548 passed, 3 skipped.
- `git diff --check` — passed.

## Concerns
- The existing `--check` formatter currently emits its pre-existing allowlist and does not yet serialize the three new `HealthReport` fields. Task 13 already owns `src/bin/archivist.ts` and its CLI tests; this task intentionally kept its specified scope to the container interface and tests.
- The test runner emits the repository's existing Node SQLite experimental warnings. They did not cause failures.
- The harness has no subagent-dispatch tool, so an independent subagent review could not be requested.

## Fix Round 1

### Changes
- Replaced the health probe's settings-manager construction with `readIsolatedPiSettingsSelection`, a verified private JSON read that never takes the settings write lock.
- Preserved the existing `ready`, `missing`, and `invalid` redacted health states.
- Added container and isolated-settings regressions. The isolated test records `mkdirSync` calls and verifies the probe creates neither a lock nor another file.

### Verification
- `npm test -- test/app/container.test.ts test/pi/isolated-config.test.ts` — 45 passed.
- `npm run typecheck` — passed.
- `npm run build` — passed.
- Denied network: `ARCHIVIST_HOME="$home" sandbox-exec -p '(version 1) (allow default) (deny network*)' node dist/bin/archivist.js --check` — passed.
- `git diff --check` — passed.

### Concerns
- The focused tests and build emit the repository's existing Node SQLite experimental warning; no command failed.

# Dependency upgrade compatibility

Keep the targeted Pi, LanceDB, tar, and Vitest upgrades without weakening credential isolation, session isolation, grounded-answer validation, or index verification. Pi fixtures should use supported models and resolve test helpers independently of npm hoisting. Existing saved selections that Pi still supports must restore; unavailable models must not be silently sent to another provider. LanceDB must open and search an index written by the previous supported version; malformed vectors must still be rejected.

## Verification

Run the full suite, build, both npm audits, and the Windows CLI health smoke test. Compare Windows failures by test name with pre-upgrade commit `00453b7` (18 failures; no unloadable suites). The acceptance gate is no new failures or newly unloadable suites and no high or critical npm audit findings. Rerun inconsistent release tests before classifying them as regressions.

## Pre-existing Windows failures (separate follow-up)

The baseline failures cover POSIX permission/path assertions, policy line endings, SQLite file cleanup, a packed-install test, and existing Pi runtime assertions. Track them separately; do not skip those tests or relax production checks to hide them.

Before the Windows follow-up, a full run had 17 failures matching the baseline: `app/container` (2), `config/layout` (1), `pi/isolated-config` (2), `pi/private-json` (3), `pi/resources` (1), `pi/runtime` (7), and `storage/registry` (1). The remaining failure was `release/layer-1-contract`'s package allowlist test: a build hit `ENOTEMPTY` removing `dist` during the full run, but the same test passed in isolation. That build contention was separate from dependency API regressions.

The follow-up retained the POSIX-specific assertions on POSIX, made the Windows assertions portable, fixed SQLite test cleanup, and put release tests that share `dist` in one suite. A clean Windows checkout with the follow-up passed `npm run check` (1,289 passed, 59 skipped). Both npm audits also passed after overriding Pi's pinned `semver` to the patched version.

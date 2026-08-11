# Task 9 packaging clarification report

## Scope

Added one concise sentence to the SciFact retrieval evaluation section of `README.md` stating that SciFact evaluation commands are supported only from a development/source checkout, not from the packed npm installation. Existing commands and safety wording were preserved.

## Verification

- `npm test -- test/release/layer-1-contract.test.ts` passed: 1 file, 9 tests.
- `git diff --check` passed with no output.

## Changed files

- `README.md`
- `.superpowers/sdd/2026-08-09-scifact-retrieval-evaluation/final-fix-task-9-packaging-report.md`

## Concerns and unverified points

- The full test suite was not run; the requested README/release contract test and whitespace check were run.

# Task 1 Report: Sort and freeze the curated vocabulary

## Status

DONE

## Files changed

- `resources/random-words-v2.txt` — sorted the existing 11,939-word vocabulary without changing its entries.
- `test/identity/mnemonic.test.ts` — added the frozen-resource test with the required count, format, sort, uniqueness, newline, and SHA-256 checks.
- `.superpowers/sdd/2026-08-07-mnemonic-identity-foundation/task-1-report.md` — this report.

## Commit hash

Implementation commit: `84796f2` (`feat: freeze sorted mnemonic vocabulary`)

The report was written after the implementation commit.

## Commands and outcomes

1. `npm test -- test/identity/mnemonic.test.ts` before sorting — **FAIL**, as required. The resource was unsorted and the frozen assertions did not pass.
2. The required Python sorting and validation command — **PASS** with no output. It confirmed 11,939 entries, uniqueness, and the required ASCII lowercase 4–5 character format before sorting.
3. `npm test -- test/identity/mnemonic.test.ts` after sorting — **PASS**: 1 test file and 1 test passed.
4. `git diff --check` — **PASS**, with no errors.
5. Independent resource verification — **PASS**: 11,939 entries and SHA-256 `43d5aeacf03f5be9711300b17bd4e5ceda9df916c1dcbd1018019b0bdf6aaf67`.
6. `git commit -m "feat: freeze sorted mnemonic vocabulary"` — **PASS**, created commit `84796f2`.

## Concerns

None.

# Task 7 Report: Fail Closed on Corpus Integrity

## Original Task 7 Evidence

No prior report existed at this ignored path. This section records only verifiable original-task evidence from the tracked Task 7 brief and commit.

- Brief: `.superpowers/sdd/2026-08-02-02-durable-ingestion/task-7-brief.md`.
- Original implementation commit: `a4d5218c87dfe217ea3de079f8fd7ce017870b3c` — `feat: fail closed on corpus integrity`.
- The commit changed the seven Task 7 implementation/test files named by the brief: `src/app/container.ts`, `src/app/corpus-health.ts`, `src/retrieval/search-service.ts`, `test/app/container.test.ts`, `test/helpers.ts`, `test/retrieval/integrity-fence.test.ts`, and `test/retrieval/search-service.test.ts`.
- The brief's focused verification command was:

  ```text
  npm test -- test/retrieval/search-service.test.ts test/retrieval/integrity-fence.test.ts test/pi/tools.test.ts test/trace/trace.test.ts
  ```

- No historical command output was available in the repository, so this report does not claim a historical test result.

## Review Fix: Canonical Public Health Failures

### Finding and Root Cause

`publicFailure()` in `src/retrieval/search-service.ts` recognized allowlisted health codes but returned the caught `StableError` object unchanged. A non-health dependency could therefore throw an allowlisted code with a private message, and that message would be returned to the caller and recorded in the response.

### RED

Added a table-driven regression in `test/retrieval/search-service.test.ts`. It makes the embedding provider, rather than the health service, throw each allowlisted health code with:

```text
credential=private-token path=/private/corpus
```

The test requires the canonical public `StableError` for each code and asserts that the private text is absent from the serialized response.

Command:

```text
npm test -- test/retrieval/search-service.test.ts
```

Result: exit `1`; 1 test file failed; 5 table cases failed; 21 tests passed. Each failure showed the caught private message in the returned response, confirming the regression covered the reviewed leak.

### GREEN

Replaced the health-code set with a minimal static mapping from each of the five existing allowlisted health codes to its canonical `StableError`. `publicFailure()` now returns the mapped value instead of any caught message. Deadline and generic retrieval handling are unchanged.

Command:

```text
npm test -- test/retrieval/search-service.test.ts
```

Result: exit `0`; 1 test file passed; 26 tests passed; 0 failed.

### Focused Task 7 Verification

Command:

```text
npm test -- test/retrieval/search-service.test.ts test/retrieval/integrity-fence.test.ts test/pi/tools.test.ts test/trace/trace.test.ts
```

Result: exit `0`; 4 test files passed; 62 tests passed; 0 failed. The existing Node SQLite experimental warnings were printed.

Command:

```text
npm run typecheck
```

Result: exit `0`; `tsc -p tsconfig.json --noEmit` completed with no diagnostics.

## Scope

This review fix changes only the public failure reconstruction in search and its targeted regression test. It adds no dependencies and does not change health status evaluation, search ordering, evidence issuance, or trace behavior.

## Concerns

No blocking concerns. The original Task 7 focused command was rerun after this fix, but its historical pre-fix output was not retained in the repository.

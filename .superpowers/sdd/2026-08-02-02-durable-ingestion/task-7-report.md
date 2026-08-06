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

## Re-review Fix: Prototype-Safe Public Health Lookup

### Finding and Root Cause

`publicHealthFailures` was a normal object typed as `Readonly<Record<string, StableError>>`. Looking up an untrusted caught code such as `constructor` or `__proto__` therefore traversed `Object.prototype` and returned an inherited value instead of the generic retrieval failure. This could place a function or prototype object in the public error response rather than a `StableError`.

### RED

Added a table-driven regression in `test/retrieval/search-service.test.ts`. The embedding boundary throws each inherited lookup key with private details. The test requires the search promise to resolve to the sanitized `ARCHIVIST_RETRIEVAL_FAILED` response, verifies the resulting `search_failed` trace has the same stable code and empty details, and checks that private text is absent from both response and rendered trace.

Command:

```text
npm test -- test/retrieval/search-service.test.ts
```

Result: exit `1`; 1 test file failed; 2 new table cases failed; 26 tests passed. The `constructor` case returned `[Function Object]` as `error`, and the `__proto__` case returned `{}`, confirming the inherited-property lookup.

### GREEN

Replaced the public health object with a `ReadonlyMap<string, StableError>` and use `Map#get` in `publicFailure()`. Unknown caught codes now have no inherited lookup path and fall back to the existing canonical `ARCHIVIST_RETRIEVAL_FAILED` value. The five allowlisted health mappings and deadline behavior remain unchanged.

Command:

```text
npm test -- test/retrieval/search-service.test.ts
```

Result: exit `0`; 1 test file passed; 28 tests passed; 0 failed.

### Re-review Verification

Command:

```text
npm test -- test/retrieval/search-service.test.ts test/trace/trace.test.ts
```

Result: exit `0`; 2 test files passed; 40 tests passed; 0 failed. Node printed its existing SQLite experimental warning.

Command:

```text
npm run typecheck
```

Result: exit `0`; `tsc -p tsconfig.json --noEmit` completed with no diagnostics.

### Scope

This re-review fix only makes public health failure lookup prototype-safe, adds focused caught-code regressions, and appends this evidence. It adds no dependencies and does not change health evaluation, evidence issuance, or trace rendering.

## Diagnostic Note: Stale Registry Recovery Tests

`test/storage/registry.test.ts` still called the removed `registry.recover()` API. Recovery is owned by `RecoveryService`; the pending-to-copied lifecycle behavior remains covered by the registry transition matrix, so the two obsolete assertions were removed without production changes.

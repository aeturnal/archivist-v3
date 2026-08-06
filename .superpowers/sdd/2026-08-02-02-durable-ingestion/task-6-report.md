# Layer 2 Task 6 Report — DONE

## Commit

`feat: add bounded corpus startup recovery`

## TDD evidence

The focused recovery suite was added before recovery production code. Its required RED run was:

```text
npm test -- test/documents/recovery.test.ts test/storage/registry-lifecycle.test.ts test/app/container.test.ts
```

Exit 1: `test/documents/recovery.test.ts` could not import the missing `src/documents/recovery-service.ts`. The existing lifecycle and container tests passed (65 tests).

## Completed work

- Added one shared fixed recovery bound of 25 for incomplete versions and cleanup records.
- Added local-only recovery that requires matching v2 profile, registry, and Lance fingerprints with no rebuild operation before it touches incomplete versions.
- Resumes only exact, hashed, fully indexed staged or final managed sources; all other incomplete work is failed and durably cleaned without embedding calls.
- Marks an interrupted rebuild failed without rebuilding or changing target index rows.
- Added bounded, retryable cleanup progress. Each completed external cleanup boundary is persisted, failed records stay for a later pass, and active targets are not touched.
- Runs exactly one recovery pass during container construction before return.

## Verification

```text
npm test -- test/documents/recovery.test.ts test/storage/registry-lifecycle.test.ts test/app/container.test.ts test/embeddings/openai.test.ts && npm run typecheck && git diff --check
```

Exit 0: 4 test files and 99 tests passed; typecheck and diff check passed.

## Concerns

None.

## Review follow-up

### Commit

`fix: address Task 6 recovery review findings`

### RED/GREEN evidence

RED:

```text
npm test -- test/app/container.test.ts test/documents/recovery.test.ts test/storage/lance-index.test.ts
```

Exit 1: the new tests exposed premature startup fingerprint enforcement, cleanup blocked by an unavailable configured fingerprint, zeroed readable health counts, malformed incomplete records stopping the recovery queue, and unconfigured Lance deletion rejection.

GREEN:

```text
npm test -- test/documents/recovery.test.ts test/storage/registry-lifecycle.test.ts test/storage/lance-index.test.ts test/storage/lance-index-verification.test.ts test/app/container.test.ts && npm run typecheck
```

Exit 0: 5 test files and 110 tests passed; TypeScript typecheck passed.

### Review fixes

- Startup now opens existing stores without forcing cross-store agreement, so interrupted rebuilds are marked failed before health blocks disagreement.
- Cleanup can delete a non-active version using Lance's independently validated stored metadata when profile/configured fingerprint state is unavailable or disagrees.
- Blocked health retains readable registry counts and uses zero only when counting fails.
- Recovery classifies malformed incomplete fingerprints per record, atomically schedules their cleanup, and continues the bounded ordered queue.

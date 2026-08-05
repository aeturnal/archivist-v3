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

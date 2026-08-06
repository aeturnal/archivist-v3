# Final Fix 3 report

## Scope

This change only closes the removal/import reactivation race.

- Confirmed removal now rejects any selected document with an incomplete version in the same SQLite transaction.
- Pending-version creation now rejects an existing document when its active pointer is missing or does not point to a ready version.
- First imports remain allowed because the creation check only applies when the document already exists.
- Rebuild gates remain unchanged.

## Race outcomes

1. A pending replacement prevents confirmed removal. The active version remains active.
2. Once removal commits, a replacement that already selected that logical document fails before it can create or activate a new version.
3. Registry errors are stable. The admin and import surfaces return their existing redacted public errors.

## Test evidence

- Red phase: `npm test -- test/storage/registry-lifecycle.test.ts` failed as expected before the registry guard, with both race operations resolving instead of rejecting.
- Green phase: registry lifecycle, corpus admin, import service, and durable import tests passed: 119 tests in 4 files.
- Typecheck passed: `npm run typecheck`.

## Stash handling

Only the registry race hunks in `stash@{0}` were inspected. The stash was not applied.

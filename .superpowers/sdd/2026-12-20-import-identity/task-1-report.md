# Task 1 report: registry schema marker

- Base: `b74aae2067def5ae2a9cebd05d6b9ae6cc50d8de`; branch: `feature/import-identity`.
- Changed only `src/storage/registry.ts` and `test/storage/registry.test.ts`.
- Test added first. RED command: `npm test -- test/storage/registry.test.ts -t "rejects schema 3 and opens and reopens schema 4"` (exit 1). Failure assertion: expected `ARCHIVIST_REGISTRY_SCHEMA_INCOMPATIBLE`; promise resolved with `SqliteCorpusRegistry` (schema 3 was accepted). A temporary-file EBUSY followed because the initial test form left that resolved registry open; test was adjusted to close it.
- Implementation: `SCHEMA_VERSION` 3 → 4; existing compatibility check and bootstrap unchanged. Updated marker assertion/title and covered schema-3 rejection plus fresh schema-4 open/reopen fingerprint.
- GREEN focused command: `npm test -- test/storage/registry.test.ts -t "rejects schema 3 and opens and reopens schema 4"` — exit 0, 1 passed, 24 skipped.
- Specified full-file command: `npm test -- test/storage/registry.test.ts` — attempted twice, each exit 1 due to unrelated existing test `preserves the sanitized open error when failed-open close throws`, which fails with Windows `EBUSY` unlink of temp SQLite DB/WAL. Other result: 22 passed, 2 skipped, 1 failed. This environmental baseline noise was not changed.
- Typecheck: `npm run typecheck` — exit 0.
- `git diff --check` — exit 0.
- Self-review: marker and existing rejection path are the only production changes; no bootstrap or other schema behavior changed. Concern: full registry suite remains blocked by the unrelated Windows EBUSY test noted above.
- Commit: pending at report creation.

# File publication recovery progress

Branch: `trial/file-publication`; docs baseline commit `a0b050a`; app baseline `7c97cc3`, Pi 0.84.1.

- Task 1: `npm test -- test/documents/managed-source.test.ts test/e2e/durable-ingestion.test.ts`. Debian WSL: 39 passed. Native Windows: 3 passed, 28 failed, 8 skipped. Ordinary staging fails before the import can complete; the total also includes tests affected by that failure or by platform assumptions.
- Task 2: A Windows disposable process-stop probe flushed a staged regular file, published a hard link without overwriting an occupied destination, and verified both destination contents after killing the writer. A folder handle's `sync()` failed with `EPERM` (`fsync`). This was not a power-loss test.
- [Microsoft's FlushFileBuffers documentation](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-flushfilebuffers) requires administrative privileges for a volume flush and does not establish a supported ordinary-user directory flush. [MoveFileExW](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-movefileexw) specifically guarantees flushing for copy-and-delete with `MOVEFILE_WRITE_THROUGH`; that does not establish equivalent guarantees for Archivist's hard-link publication and cleanup.
- Ruling: Stop at Task 2 — no verified replacement for directory durability under the current contract — making a process-stop result a durability guarantee would risk saved files diverging from the registry following power loss.

User approved the revised Windows contract: keep regular-file flush and no-clobber publication, omit the unsupported directory flush, and refuse stale evidence if managed source bytes cannot be verified. Linux behavior is unchanged at the filesystem layer.

- Tasks 3–4: Windows staging test reproduced the failure, then passed after guarding directory-only operations. The Windows managed-source suite passes, with its existing skips.
- Task 6: Missing/changed active source regressions failed before verification and now pass. The production search container checks the source against the active registry version before issuing evidence.
- Task 7: Legacy Windows rebuild reproduced an index reset before profile failure. It now fails before resetting if the profile needs changing; an unchanged profile can be reused. The Windows lifecycle regression passes.
- Task 8 partial: builds passed on both platforms. Linux: 87 focused tests passed. Windows: all 6 end-to-end cases passed; the wider managed-source/corpus-admin run had 47 passes, 26 failures, and 8 skips. The remaining failures are in corpus-admin; triage them rather than treating them all as equivalent. A separate real-Docling smoke test passed import, search, and clean reopen on both platforms using fake embeddings.

Still open: Task 5 forced-stop recovery cases for the file backend, Windows corpus-admin test triage, and final review. Nothing was pushed; keep labels and same-name imports separate.

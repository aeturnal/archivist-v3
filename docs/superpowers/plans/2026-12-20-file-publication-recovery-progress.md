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

## Checkpoint follow-up

- Task 5: Killed the importing child after the registry recorded `embedding` or `indexed`. On both platforms, opening the corpus made zero fake-embedding calls. Incomplete or damaged work preserved old evidence and was cleaned up; intact indexed work became active and returned new evidence.
- Task 7: Reproduced all 26 Windows corpus-admin failures from `063ea07`. Ruling: test shared rebuild behavior with current-profile fixtures; keep real legacy/profile writes on Linux, and test rejection without index reset or fingerprint changes on Windows. Windows corpus-admin and profile suites now pass with platform-specific skips.
- Final review: confirmed and fixed two issues with red-to-green durable-import regressions. Staging must still match the selected hash and length before indexing. If staged and final names coexist but aren't proven to name the same file, cleanup leaves them intact and keeps its retry record; manual inspection is needed before cleanup can finish. Current-profile tests also verify the injected rebuild-start failure is reached.
- Final rulings: retain whole-query failure when candidate source integrity fails, matching the existing fail-closed retrieval contract; this can suppress healthy candidates in a mixed query. Preserve baseline Linux directory-sync behavior, including its existing handling of explicitly unsupported filesystem errors; verification covered Debian WSL on ext4, not filesystems lacking directory sync. Windows still has no equivalent power-loss guarantee.
- Task 8: Builds and real Docling import, evidence-backed search, and reopen passed on native Windows and Debian WSL using fake embeddings. Seven focused files: Windows 147 passed, 21 skipped; Linux 167 passed, 2 skipped. Full Windows suite: 1,141 passed, 98 failed, 51 skipped; every remaining failure title also occurred at `7c97cc3` (normalize the runtime-generated test timestamp). Fresh Linux snapshot: 1,283 passed, 2 failed, 7 skipped; both Pi failures reproduced at `7c97cc3`.

## Local integration

- Storage follow-up commit `5a549df` completed the focused verification above. The separate Windows settings-lock fix, `4575862`, passed a native Windows console launch and an offline Pi/Docling import, cited-answer, and reopen check.
- Local `main` was fast-forwarded to `4575862`. The post-integration Windows run of `test/e2e/durable-ingestion.test.ts`, `test/e2e/secure-vertical-slice.test.ts`, and `test/pi/credential-store.test.ts` passed all 32 tests.
- The storage milestone is closed under the revised Windows contract. This is not a release sign-off: full app suites are not green, equivalent Windows power-loss durability is not established, and nothing was pushed or installed. Duplicate filenames, import labels, and replacement by citation ID remain a separate milestone.

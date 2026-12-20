# File publication recovery progress

Branch: `trial/file-publication`; docs baseline commit `a0b050a`; app baseline `7c97cc3`, Pi 0.84.1.

- Task 1: `npm test -- test/documents/managed-source.test.ts test/e2e/durable-ingestion.test.ts`. Debian WSL: 39 passed. Native Windows: 3 passed, 28 failed, 8 skipped. Ordinary staging fails before the import can complete; the total also includes tests affected by that failure or by platform assumptions.
- Task 2: A Windows disposable process-stop probe flushed a staged regular file, published a hard link without overwriting an occupied destination, and verified both destination contents after killing the writer. A folder handle's `sync()` failed with `EPERM` (`fsync`). This was not a power-loss test.
- [Microsoft's FlushFileBuffers documentation](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-flushfilebuffers) requires administrative privileges for a volume flush and does not establish a supported ordinary-user directory flush. [MoveFileExW](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-movefileexw) specifically guarantees flushing for copy-and-delete with `MOVEFILE_WRITE_THROUGH`; that does not establish equivalent guarantees for Archivist's hard-link publication and cleanup.
- Ruling: Stop at Task 2 — no verified replacement for directory durability under the current contract — making a process-stop result a durability guarantee would risk saved files diverging from the registry following power loss.

No app changes. Resume from this gate, not Task 3: either establish a supported durability mechanism or explicitly revise the Windows contract to detect missing or damaged sources and withhold evidence, without claiming equivalent power-loss durability. Labels and same-name imports remain separate.

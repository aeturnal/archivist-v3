# Task 7 report — verify staged input before chunking

- Base SHA: `90d7a005402309b7a5b46c763d3ae6429260841e`.
- RED: `npm test -- test/documents/durable-import.test.ts` — **40 passed, 1 failed**. Root assertion: `durable-import.test.ts:651` expected the corrupted staged read to fail, but got `outcome: "imported"`; the wrong bytes reached successful chunking/embedding/activation.
- GREEN: `npm test -- test/documents/durable-import.test.ts test/documents/recovery.test.ts` — **2 files passed; 60 passed, 1 skipped (61)**.
- Typecheck: `npm run typecheck` — exit 0.
- Self-review: only `readStaged` bytes are SHA-256-checked against `created.contentHash`, before normalization/chunking. Existing final-byte and index checks remain unchanged. Regression asserts no chunk, embedding, activation, or incomplete version for corrupted bytes.
- Scope exclusions: no full suite (Task 14), network, live corpora, or subagents. SQLite emitted its existing Node experimental warning in test runs; no observed test/typecheck failures beyond the intentional RED.
- Task commit SHA: recorded in Git history by the requested commit; base SHA above identifies the tested parent.

# Context Chunk Deduplication Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Send one full copy of repeated search passages while retaining the current query's citation IDs.

**Architecture:** Apply a stateless Pi `context` extension to copies of eligible search results, keeping the first full copy in the outgoing context. Reuse the search renderer to recognize intact results and replace bodies without parsing source text.

**Tech Stack:** TypeScript, Pi SDK, Vitest, Pi faux provider.

**Spec:** `docs/superpowers/specs/2026-12-23-context-chunk-deduplication-design.md`

## Global Constraints

- Keep earliest full text, preserving the earlier prompt prefix where possible.
- Do not modify stored tool results, search ranking, issuance, traces, validation, explicit evidence reads, or user-visible citations.
- Only deduplicate successful, intact `search_corpus` results by matching `chunkId` and exact text. No dependencies or persistent tracking.

## Review Focus

- A removed or edited first copy cannot suppress a later intact full passage.
- Unrelated, failed, malformed, or explicit read results are not rewritten or treated as sources.
- Distinct chunks with identical wording and changed text under one chunk ID are kept.
- Appending a follow-up does not change the prior transformed context prefix.
- Replacing one passage in a mixed result does not alter neighboring passages or headers.

---

### Task 1: Deduplicate outgoing evidence and verify citation continuity

**Files:** Create `src/pi/evidence-context.ts` and `test/pi/evidence-context.test.ts`. Modify `src/pi/tools.ts`, `src/pi/runtime.ts`, and `test/pi/publication-reminder-loop.test.ts`.

**Interfaces:** Export `deduplicateEvidenceContext(messages: AgentMessage[]): AgentMessage[]` and `createEvidenceContextExtension(isEnabled: () => boolean): InlineExtension` from `src/pi/evidence-context.ts`. Use the Pi types from `@earendil-works/pi-agent-core` and `@earendil-works/pi-coding-agent`. Export the existing `renderEvidence` and `searchHeader` from `src/pi/tools.ts` for reuse.

- [ ] **Write failing tests.** In `evidence-context.test.ts`, assert one body per repeated chunk, the original header and fresh evidence ID retained, and the pointer naming both IDs. Assert identical earlier output when appending a turn, original input unchanged, full text when the earlier result is omitted or edited, unchanged failed/malformed/unrelated/read results, and unchanged distinct chunks and changed text. Include a mixed result and a repeated chunk within a single result. In `publication-reminder-loop.test.ts`, seed a searchable passage with the offline container and use the faux stream to observe model-bound tool messages across two prompts. Assert the second search carries the new ID but no second body; old-turn submission fails, a corrected submission with the new ID passes, and the raw session still has both bodies.
- [ ] **Run the tests red.** `npm test -- test/pi/evidence-context.test.ts test/pi/publication-reminder-loop.test.ts` should report the missing transform/duplicate-body failure, not a broken fixture.
- [ ] **Implement the transform and wire the extension.** Check tool role, name, success/details shape, and exact single text block equality to the original render before considering a result. Walk eligible results in order using a request-local `Map` keyed by chunk ID and passage text. Keep the first full body. Render later occurrences with their own metadata and `Passage text appears earlier under <earlier ID>. For this answer, cite <current ID> from the current search.` Replace only the outgoing text block, not result details. Register the extension alongside the publication guard in `createArchivistRuntime` using Pi's `context` event, consulting `isEnabled()` at each request (initially pass `() => true` until Task 2). Fall back to unchanged messages whenever the original structure is not recognized.
- [ ] **Run verification.** `npm test -- test/pi/evidence-context.test.ts test/pi/publication-reminder-loop.test.ts test/pi/tools.test.ts test/pi/runtime.test.ts test/evidence/publication.test.ts`, then `npm run check`. Expect all to pass; report any environment blocker. Make no claim about live cache hit rates or model reference-following from faux tests.
- [ ] **Commit only the scoped implementation and test files** after verification.

### Task 2: Add the default-on Archivist preference in Pi

**Files:** Create `src/pi/archivist-settings.ts` and `test/pi/archivist-settings.test.ts`. Modify `src/pi/runtime.ts` and `README.md`. Reuse `src/pi/private-json.ts` without changing the fixed TOML schema or Pi settings.

**Interface:** Export `createArchivistSettings(layout: ArchivistLayout): { readonly extension: InlineExtension; readonly isDeduplicationEnabled: () => boolean }`. Construct once per runtime; pass the reader to the evidence-context extension and load the settings extension through the existing resource loader.

- [ ] **Write failing tests.** Verify no preference file means on; invoking the registered `archivist-settings` command displays the current choice; cancel leaves it unchanged; selecting off bypasses the context transform on the next request; opening the same profile again remembers off; selecting on restores deduplication; a failed write leaves the previous preference active. Verify noninteractive invocation cannot change it.
- [ ] **Run tests red.** `npm test -- test/pi/archivist-settings.test.ts test/pi/evidence-context.test.ts` should fail on the missing settings behavior.
- [ ] **Implement the preference and command.** Register `archivist-settings` with Pi's inline extension API. Use `ctx.ui.select` for an On/Off choice labeled `Deduplicate retrieved passages` with the current state in the picker title. Do nothing on cancellation or when `ctx.hasUI` is false. Store only `{ deduplicateRetrievedPassages: boolean }` in `archivist-settings.json` next to the private Pi profile files using the existing private JSON helpers. Publish changes in memory only after persistence succeeds; report save failure without exposing the path. Leave the file untouched on malformed reads, use the default in memory, and report the read issue when the picker opens. Document the command, default, and when changes take effect in `README.md`.
- [ ] **Verify and commit.** `npm test -- test/pi/archivist-settings.test.ts test/pi/evidence-context.test.ts test/pi/publication-reminder-loop.test.ts`, then `npm run check`. Commit the scoped changes only after verification.

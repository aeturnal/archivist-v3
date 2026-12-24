# Deduplicate evidence text in model context

Keep conversation continuity while sending at most one full copy of a repeated chunk in eligible search results. This is a model-context change, not a change to retrieval, stored tool results, or citation validation.

## Approaches

- **Deduplicate in each outgoing context (recommended).** Use Pi's `context` hook to inspect the messages available for this request. No session-wide cache or persisted aliases.
- **Track everything ever retrieved.** Simpler at retrieval time, but can suppress text that has been compacted away or is absent from the active branch.
- **Reset between questions.** Bounds history but loses follow-ups; not a good default for interactive use.

## Behavior

For successful `search_corpus` tool results with recognized structured evidence and intact rendered content, walk messages in order. Keep the first full copy of each chunk, keyed by `chunkId` and requiring identical text. Prefer leaving the earlier context unchanged as new turns arrive so it stays eligible for prompt-cache reuse; actual cache hits depend on the provider. For subsequent copies keep the result header, document metadata, and the newly issued evidence ID; replace only the body with an explicit reference to the earlier copy, telling the model to cite the current query run and evidence ID rather than the earlier one. Recompute from the original input on each request. If the earlier full copy isn't present, keep the current body. Leave unrecognized or edited tool content alone. Do not rewrite arbitrary messages, explicit `read_evidence` results, or saved transcripts. Explicit reads can still supply the full passage close to the answer when needed. They are a fallback, not a required step before citing a repeated chunk.

Search ranking, evidence issuance, publication checks, traces, and user-visible citations stay unchanged. This removes duplicate search text, not growth from unique chunks, metadata, or transcripts.

## Archivist preference

Inside the Archivist Pi session, `/archivist-settings` opens a native picker with **Deduplicate retrieved passages** as its first preference. Default to on when no preference is saved. Save a change in the private Archivist profile, and apply it to the next model request without restarting. Off bypasses the transform entirely. Cancel or a failed save leaves the current preference unchanged. Keep Pi's controls, credentials, and fixed Archivist configuration out of the menu.

## Tests

- Verify default-on, cancel, failed save, immediate bypass when off, and retention after reopening the same profile.

- Repeated chunks within and across search results retain one body and each run's evidence IDs; distinct chunks and changed text are retained.
- A follow-up reusing a chunk can submit its freshly issued evidence ID and publish a validated citation. Attempting to cite the previous turn's ID is rejected. Verify the model-bound messages and that the stored tool output remains intact.
- Rebuild context without the earlier result and verify the later result contains its full text again. Verify explicit reads and unrelated or unrecognized results are unchanged.

## Trade-offs

A distant body and its newer evidence ID may be harder for the model to connect than a self-contained result. Smaller model inputs do not guarantee lower billed cost or better answers. Deduplication does not bound session growth or reduce saved transcript size.

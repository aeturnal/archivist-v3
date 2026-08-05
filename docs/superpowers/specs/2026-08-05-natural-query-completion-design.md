# Natural Query Completion Design

## Goal

A corpus question should produce one normal assistant response. Archivist may retrieve evidence several times when refinement is useful, but it must not force a second answer, inject a synthetic user message, or require answer publication through a terminal tool result.

## User-visible query flow

1. A user message starts a budget of three `search_corpus` calls.
2. The model may answer without retrieval or call `search_corpus`.
3. Each allowed search returns its ordinal budget use, query-run ID, and up to eight complete evidence chunks with visible evidence IDs.
4. The model may refine the search while budget remains.
5. The model writes one normal assistant response. When it cites corpus evidence, the available citation identifiers are the issued `ev_...` evidence IDs.
6. The response ends normally. Archivist does not inject a correction or require a publication tool.

The model remains responsible for its prose. Archivist no longer performs application-level validation of every final claim or quote. Closed-world policy still prohibits treating user assertions or model memory as corpus evidence.

## Shelving `submit_grounded_answer`

`submit_grounded_answer` is removed from the active Archivist tool set and from the bundled permitted-tool list. It is not left active with a deprecation label because the model could continue selecting it.

The automatic correction text and all coordinator behavior that queues it are removed. A direct assistant answer after search is a valid completion and must not be recorded as `ARCHIVIST_FINAL_SUBMISSION_REQUIRED`.

The underlying answer schemas, citation validators, publication service, and deterministic answer renderer remain in the repository as dormant application modules. Their direct unit tests remain. Historical sessions containing old `submit_grounded_answer` calls or results remain readable, but resumed sessions cannot make new calls to the inactive tool.

## Search budget

The Pi-facing search allowance changes from one to three calls per user message.

- The budget resets on each user-role message and on session replacement.
- Every valid `search_corpus` invocation consumes one slot before asynchronous retrieval begins. This keeps concurrent calls within the same atomic limit.
- Retrieval failures consume a slot. The remaining slots provide bounded retry room.
- Calls rejected before valid tool input do not consume a slot.
- The fourth call does not invoke the search service. It returns visible text containing `ARCHIVIST_SEARCH_LIMIT` and stating that three searches were used for the request.
- No limit result injects advice, corrections, or another user message.

Existing per-search limits remain: candidate count, maximum eight complete evidence chunks, evidence-read limits, retrieval deadline, fingerprint and active-version checks, and redaction boundaries. The service-level rule that an individual query run performs one bounded search remains; each allowed public tool call creates its own query run.

The turn budget is a counter, not a request classifier. It does not decide whether a prompt is a question or tell the model when to search.

## Search result contract

Successful model-facing search text begins with safe control metadata:

```text
Search 1 of 3
Query Run ID: run_...
```

Each result then retains the existing evidence rendering:

```text
Evidence ID: ev_...
<display name>
<heading>
<complete chunk text>
```

The query-run ID must be visible because `read_evidence` requires both `queryRunId` and `evidenceId`. Structured details retain the same values for programmatic consumers.

A retrieval failure visibly reports its public stable code and budget position. It no longer says to submit a claim-free `retrieval_error` answer because the submission tool is inactive.

## Runtime and trace lifecycle

The current `ArchivistCoordinator` no longer tracks an active answer run, accepted submissions, pending corrections, or queued follow-ups. Its remaining runtime responsibility is limited to resetting the three-search budget on user messages and session replacement. Prompt credential protection and session-boundary security remain unchanged.

A search trace must no longer wait for answer publication. The Pi search-tool boundary closes each trace after the search result is finalized for the model:

- `retrieval_complete` for an issued successful result;
- `retrieval_error` for a completed retrieval failure; and
- `retrieval_cancelled` when cancellation prevents delivery after a run was created.

Add a `QueryTraceStatus` schema containing those three values. Process traces accept `QueryTraceStatus | AnswerStatus`: live Pi retrieval uses the query statuses, while the dormant publication service continues using answer statuses in direct application tests and future redesign work. Closing traces at the Pi tool boundary avoids changing direct search-plus-publication service tests while ensuring live Archivist searches do not remain unfinished.

## Error handling

Search-budget exhaustion must be explicit rather than the current generic `The Archivist request could not be completed.` text. Other private errors remain redacted. Visible output may contain only public stable codes and safe counts; it must not expose database IDs, vectors, scores, managed paths, original paths, hashes, credentials, or private exception text.

If a model has enough evidence before using all three searches, no component encourages further retrieval. If all three attempts fail or are insufficient, Archivist still does not inject a fallback instruction; the model decides how to respond using the visible results.

## Compatibility and documentation

Update the current operating contract and bundled policy to describe ten active tools: four standard Pi tools and six Archivist corpus tools. Historic design documents remain historical; this design supersedes their mandatory-publication and one-search public-flow decisions.

The browser, print, JSON, and RPC modes retain the normal Pi representation of assistant responses. No custom answer renderer or assistant-message rewriting is introduced.

## Tests

Tests must prove:

1. `submit_grounded_answer` is absent from active runtime tools and the bundled permitted-tool list.
2. A searched assistant prose response does not queue a follow-up and does not produce `ARCHIVIST_FINAL_SUBMISSION_REQUIRED`.
3. Three sequential searches succeed within one user message and the fourth returns a visible `ARCHIVIST_SEARCH_LIMIT` without calling retrieval.
4. Parallel search calls cannot exceed three service invocations.
5. A new user message and session replacement reset the budget.
6. Search output visibly includes `Search N of 3`, the issued query-run ID, and every evidence ID.
7. Retrieval-error output contains its public code and no submission instruction.
8. Successful, failed, and cancelled live search traces close with the new retrieval statuses.
9. Existing search integrity, evidence scoping, redaction, deadline, import completion, and dormant publication-service tests remain green.
10. Old session fixtures containing historical submission results still load without requiring the removed tool.

## Non-goals

- Deleting the citation-validation or answer-publication implementation.
- Automatically validating or rewriting normal assistant prose.
- Adding a prompt classifier, answer coordinator, synthetic correction, or replacement tool-selection procedure.
- Removing `read`, `bash`, `edit`, or `write`.
- Changing embedding, ranking, chunk selection, import confirmation, or corpus-integrity behavior.
- Making search calls unbounded.

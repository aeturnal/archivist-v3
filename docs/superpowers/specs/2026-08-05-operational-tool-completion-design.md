# Operational Tool Completion Design

## Goal

An import request must end when `ingest_documents` completes. It must not start corpus retrieval, attempt a grounded answer, or inspect unrelated files merely to report its result.

## Scope

- Keep the standard Pi tools: `read`, `bash`, `edit`, and `write`.
- Keep the closed-world and security limits in `resources/main-agent/AGENTS.md`.
- Remove the `Answer procedure` section from that policy. In particular, remove the universal requirement to call `search_corpus` before a final response and to use `submit_grounded_answer` for every response.
- Do not add a replacement workflow policy that tells the model when to call tools.

## Tool contracts

### `ingest_documents`

`ingest_documents` is an operational command. Its result must be terminal for both successful and failed imports.

The visible result must summarize imported, skipped, and failed items. A failure summary must include the stable, actionable error code when one is available. This lets the user see the outcome without a model-authored follow-up.

The tool must retain its existing confirmation behavior and structured details for programmatic consumers.

### `search_corpus`

`search_corpus` remains a non-terminal retrieval tool because a model may use its output to answer a question. Each rendered evidence item must visibly include its `evidenceId`, along with the document name, heading, and full chunk text. The ID is required by `submit_grounded_answer`; omitting it makes the public tool result incomplete and encourages unnecessary investigation.

## Runtime behavior

The coordinator continues to enforce final-answer completion only after a successful `search_corpus` run creates an active query. It must not create an active query from import, status, or document-administration tools. No import-specific coordinator logic is needed: the terminal import tool result ends the agent turn before additional tool calls can be generated.

## Error handling

A failed import is still terminal. The result reports each failed item and its public stable code. It does not trigger corpus search or answer publication.

Search limits remain unchanged. They are a retrieval budget, not a recovery mechanism for operational commands.

## Tests

Add or update tests to prove:

1. an import tool result is terminal for all-imported, mixed-result, and all-failed batches;
2. successful import output has a count-based summary and no raw path leakage;
3. a missing embedding credential is rendered as its public actionable code in the failed import summary;
4. rendered search results include each issued evidence ID;
5. the bundled policy contains the retained limits but no `Answer procedure`, mandatory search, or mandatory final-submission language.

## Non-goals

- Removing or restricting standard Pi tools.
- Adding a new operational-completion tool or request classifier.
- Changing search budgets, import confirmation rules, or grounded-answer validation.

# Grounded publication turn design

Status: proposed for review.

## Goal

Deepen the grounded publication turn so one module owns the policy decisions across search, evidence reads, answer submission, one correction, one reminder and terminal trusted rendering. Preserve the actual user-visible Archivist query behavior and current Pi integration.

This is the fourth recommendation from the architecture review at `00453b7`.

## Current friction

`src/pi/publication-turn.ts` owns turn state, including current search snapshots, evidence-read attempts, submission flags, reminder/correction flags, provider failures and accepted rendering. Its callers in `src/pi/publication-guard.ts` and `src/pi/tools.ts` must know how to order and combine its public operations to enforce the policy.

The guard chooses whether to finalize a submission, request a reminder, permit preparatory calls, fail or consume rendering. The tools separately check reminder/correction state and decide when a submission may start or be corrected. The runtime also resets the shared state on session/user changes. Tests often reproduce the orchestration using the turn's individual getters and setters.

The current operating contract is `resources/main-agent/AGENTS.md` and the actual Pi publication behavior. Historical natural-query designs predating the restored mandatory submission policy do not define the current flow.

## Proposed module

Keep the publication turn in `src/pi/`, with an interface that expresses meaningful turn events and returns complete publication decisions. Consolidate policy decisions currently spread across the guard and tools. Internally maintain explicit state for collection, reminder, submission, correction, accepted rendering and completion, along with the existing evidence and provider-failure observations.

The module owns these responsibilities.

- Start or reset a turn for a new user request or session and isolate current issued search results from prior requests.
- Record actual search outcomes and evidence-read attempts. Decide whether a preparatory call is permitted and whether an evidence pair belongs to the current successful searches.
- Decide how a finalized assistant message should progress: pass through, retain the first submission call, request the one reminder, publish trusted rendering, emit safe failure, or suppress subsequent output.
- Authorize one submission execution per attempt, including the direct tool-execution path. Handle strict pre-execution schema failure and permitted answer correction transitions consistently.
- Accept a successfully validated rendering once, preserve it for the next finalized assistant message, and expose the terminal accepted rendering and provider-failure observation needed by the normal runtime and evaluator.

Use the smallest practical interface for these responsibilities. Avoid public flag setters and combinations that force callers to reconstruct lifecycle decisions. The turn can contain internal pure logic and state without an additional adapter abstraction. Keep the existing `SearchTurnGate` as the independent three-search budget module.

The Pi guard remains the adapter for role/content inspection, stop reasons, pending-message context, message rewriting, streaming suppression and reminder delivery. The tool module remains the adapter for tool schema handling, actual calls into retrieval/evidence/publication and redacted output. `AnswerPublicationService` continues to own structured answer validation, issued-evidence citation checks, deadlines and deterministic rendering. The turn owns whether and when a validated rendering can be published.

```mermaid
flowchart LR
    G[Pi guard adapter] --> T[Grounded publication turn]
    U[Corpus tool adapter] --> T
    T --> D[Complete policy decision]
    U --> V[Answer publication]
    V --> T
    D --> G
    D --> U
```

## Behavioral contract

Preserve the current policy, tool count, schemas, error codes, visible safe-failure message, reminder text and trusted output. The state/event table describes the expected decisions without prescribing a particular internal representation.

| Situation | Required decision |
| --- | --- |
| Ordinary finalized assistant message with no corpus activity or submission | Pass through under normal Pi semantics. |
| Valid search or read in the collection phase | Allow the normal preparatory operation within the existing search/evidence limits. Record actual search outcomes and read attempts with the current ordering. |
| Stale or malformed evidence-read attempt | Preserve existing redacted failure and enforce publication after the observed attempt. Only evidence pairs from successful current searches are readable. |
| First safe finalized message with one or more submission calls | Keep only the first submission call, stripping draft prose and other tool calls. |
| Valid submission execution | Authorize once, invoke existing answer publication with current search snapshots, and store the validated rendering for trusted publication. |
| Correctable input or answer failure | Permit one correction for `ARCHIVIST_TOOL_INPUT_INVALID` or `ARCHIVIST_CITATION_EVIDENCE_INVALID`, using the existing public-code classification. `prepareArguments` can reopen the attempt after recognized strict schema rejection before `execute`. |
| Second rejected submission or non-correctable failure | Terminate safely without another correction. |
| Corpus activity followed by safe unsent ordinary prose | Permit one narrow internal reminder, provided the provider has not failed and there is no queued user message. |
| Reminder or correction pending | Preparatory tools are blocked. A safe submission may proceed or an ignored reminder/correction fails safely. |
| Corpus activity with unsafe stop or mixed non-preparatory tool execution | Preserve existing safe-failure behavior, including error, abort and length-stopped messages. |
| Queued user input when a reminder would be delivered | Fail the old turn safely and avoid sending a steer across the user-message transition. |
| Validated rendering pending when assistant message finalizes | Publish the stored rendering exactly once using the existing replacement semantics, strip unsafe message error metadata, then mark complete. |
| Completed turn before reset | Suppress subsequent guarded assistant output and reject repeat submission. |
| New user message or session replacement | Clear all turn-local evidence, state and rendering; reset the separate search budget. |

The guard must continue tracking an actual provider error even when trusted rendering is pending, because evaluation distinguishes provider failure from publication. Preserve the ordinary-message pass-through and exact enforcement precedence when multiple facts are present. Keep streaming assistant and thinking Markdown suppressed as it is today before the guard has determined whether publication is required.

## Ordering and cancellation

The tool adapter must continue to consume search allowance atomically after valid request validation and before asynchronous retrieval. Rejected invalid inputs and blocked reminder/correction tools do not spend the allowance. Retrieval failure consumes a slot. Preserve cancellation checkpoints, query trace terminalization and result redaction. The publication module should be able to make the relevant policy decision without a caller performing a separate check followed by its corresponding transition.

Keep the distinction between a finalized submission call and an authorized execution. Pi may perform argument validation before execution, skip unsafe calls or invoke tools directly in tests. The turn must account for those entry paths without requiring the tool adapter to read and manipulate unrelated lifecycle flags. A new session must never inherit turn state or evidence from an earlier session.

## Acceptance criteria

- Test whole message/tool event sequences through the publication turn interface, with direct decisions observable through that same interface. Include collection, mixed submission messages, correction, reminder, ignored continuation, pending rendering, terminal state and reset.
- Preserve one reminder and one correction independently. Tests cover strict schema rejections before execution, valid second submissions, noncorrectable failures, repeated or completed execution and blocked preparatory calls.
- Retain current-turn evidence scoping, stale reads before store access, immutable search snapshots and correct reset behavior. Test three concurrent search reservations and visible fourth-search rejection through the normal tool adapter.
- Exercise the real Pi continuation with offline scripted responses via `test/pi/publication-reminder-loop.test.ts`, including prequeued user input and exact trusted rendering. Retain representative runtime, tool, guard, evidence-publication and secure vertical-slice tests.
- Verify exact stable public output and classifications, streaming suppression, unsafe-stop handling, and evaluator observations of accepted rendering and provider failure. Preserve existing cancellation and retrieval trace behavior.
- Run `npm run typecheck` and the focused Pi, evidence and E2E evaluator tests without using real providers.

## Scope

This design deepens coordination of the existing grounded publication turn. It leaves retrieval quality, semantic claim support, citation format, answer schemas, normal bundled policy, model selection, search limits and evaluation scoring decisions to their current modules and contracts. It does not require a Pi upgrade or a change to the number of sessions or model calls.

This work is independent of the two document lifecycle specs. Coordinate its integration with the [SciFact public attempt design](2026-12-21-scifact-public-attempt-design.md) by preserving the observable accepted-rendering and provider-failure facts used by the evaluator.

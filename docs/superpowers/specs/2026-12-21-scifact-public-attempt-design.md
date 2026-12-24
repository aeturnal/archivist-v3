# SciFact public attempt design

Status: proposed for review.

## Goal

Deepen the public attempt model for SciFact end-to-end evaluation. A trace collected during a normal Archivist session should satisfy the same public diagnostic and consistency rules when scored, saved, reopened and published. Malformed tool output should be recorded as a safe failed attempt wherever the existing checkpoint format can represent it.

This is the third recommendation from the architecture review at `00453b7`. It is grounded in the [SciFact end-to-end evaluation design](2026-08-12-scifact-end-to-end-archivist-evaluation-design.md).

## Current friction

`src/evaluation/scifact-e2e-trace.ts` defines and constructs public submission diagnostics. `src/evaluation/scifact-e2e-session.ts` independently correlates the observed rendering with trusted rendering from the normal Archivist turn and chooses the attempt failure. `src/evaluation/scifact-e2e-checkpoint.ts` defines the allowable persisted fields and reimplements submission-history and publication consistency checks.

There is a concrete disagreement. The trace collector accepts a public submission error with a missing or unrecognized failure stage and omits the stage. The v7 checkpoint requires the stage for that error outcome. Both behaviors have existing tests. An evaluation can therefore spend on a question, record a trace with an unrecognized stage, and fail to save the resulting row. The next resume may then repeat the question.

## Proposed module

Place the public attempt model under `src/evaluation/` and keep it source-only. It owns the existing `SciFactE2ETrace`, `SciFactE2ESubmissionDiagnostic` and `SciFactE2EAttempt` representations and their structural and consistency rules. The model provides the same domain rules to collection, attempt finalization and strict checkpoint decoding.

The module should support these responsibilities at its seam.

- Reduce observed public submission outcomes to one of the allowed diagnostic variants. Retain only public code and stage values recognized by the existing product definitions.
- Assemble an ordered public trace from safe search, evidence-read and submission observations. Derive the final submission summary from the attempt history, correlate publication with the corresponding attempt, and return a defensive snapshot.
- Finalize a question attempt using that snapshot, the trusted-rendering observation, measured usage and latency, and the destructive-confirmation observation. Preserve the existing failure precedence and scoring contract.
- Decode and validate a persisted public attempt with the same allowed variants, history and consistency rules. Require exact keys and reject malformed persisted values before any write or resume.

The live Pi event adapter in `scifact-e2e-trace.ts` remains responsible for recognizing event types, pairing starts and ends by tool-call ID, timing calls, validating raw public arguments and extracting safe fields. The checkpoint module remains responsible for provenance, question identity, result and metrics files, atomic publication, checkpoint recovery and strict result-row validation unrelated to a single attempt. The runner owns normal runtime creation/disposal, provider-error detection and measurement; it passes observations into the attempt module. Reuse the existing exported product answer schema and public code/stage definitions.

```mermaid
flowchart LR
    E[Pi public events] --> A[Live event adapter]
    A --> M[Public attempt model]
    T[Trusted render and measurements] --> M
    M --> R[Final public attempt]
    R --> S[Scoring]
    R --> P[Checkpoint store]
    P -->|Strict decode| M
```

The live adapter may normalize untrusted events to safe diagnostic outcomes. Strict persisted decoding rejects invalid input as supplied. Both paths use the same model-defined representations and invariants.

## Diagnostic contract

Preserve the v7 persisted representation and accepted valid rows. The maximum recorded submission history remains two (initial submission and one correction). Preserve start-order correlation when tool completions arrive in reverse order.

| Observation | Public diagnostic |
| --- | --- |
| No submission observed | Empty history with `{ started: false, ended: false }` summary |
| Submission started, no completion | `{ started: true, ended: false }` as the last attempt |
| Matched validated result | `validated_final` with recognized status and `statusMatched: true` |
| Unmatched or status-mismatched validated result | Existing `validated_final` variant without a match or with `statusMatched: false` |
| Public tool error with an allowlisted failure stage | `error` with public code and required stage |
| Strict pre-execution input rejection recognized from Pi's empty-details error | `error` with `ARCHIVIST_TOOL_INPUT_INVALID` and `input_validation` |
| Public tool cancellation | `cancelled` with `ARCHIVIST_TOOL_CANCELLED` |
| Pi execution error | `runtime_error` |
| Unknown result shape, nonpublic code, or missing/unrecognized stage for a non-cancellation error | `invalid_result` with a fixed malformed-event diagnostic |

The proposed correction is to change the live collector's missing-stage behavior to `invalid_result`. This is an existing v7 persisted outcome. Do not invent a stage or store the unrecognized string. A missing stage on a cancellation is valid. Legitimate error outcomes retain their stages, including `unexpected_internal` when explicitly produced by Archivist.

Keep all currently legal persisted variants. In public output, `submission` is always the last history entry or the absent default. The final matched validated submission and publication must agree in status, and the published answer must satisfy the existing structured answer schema. Only a final matched validated submission can supply publication. For a live history that cannot be represented by v7, retain the representable prefix and record a fixed malformed-event diagnostic. An incomplete earlier attempt must never be reported as completed, and a discarded or contradictory later attempt cannot establish publication. On disk, reject the contradictory history instead of repairing it.

Preserve search starts in actual call order, public result IDs, search latency, evidence-read attempts and successes, and existing overlap and rationale scoring inputs. Do not retain tool call IDs, full raw events, rejected answer arguments, arbitrary event diagnostics, passage text from search results, vectors, credentials, hidden reasoning or provider payloads.

## Trusted publication and failures

An accepted answer requires the final matched validated publication, a nonempty observed rendering, and exact equality with the rendering accepted by the normal Archivist publication turn. Preserve trace diagnostics even when no answer was accepted.

The runner continues to throw on provider and infrastructure failures, preserving the existing checkpoint for explicit resume without automatic paid retries. For completed local outcomes, retain the existing precedence among destructive confirmation, malformed public tool output and missing publication. A trace with malformed diagnostics can retain an otherwise valid independently accepted answer where the current scoring contract permits it. A malformed or inconsistent submission cannot itself establish an accepted answer.

The proposed fix changes the representation of previously unsavable malformed error results into a legal v7 failure row. Keep checkpoint and evaluator version v7 if contract tests demonstrate that previously valid rows, scoring and output shapes are identical. If implementation requires a change to the valid persisted representation or scoring semantics, make evaluator/checkpoint versioning an explicit design decision before implementation of that change.

## Acceptance criteria

- Drive the public event adapter with provider-free fixtures and round-trip every valid diagnostic variant through attempt finalization, checkpoint save and reopen. Compare public data exactly across the seam.
- A submission error with missing or unrecognized failure stage produces a safe `invalid_result`, a redacted malformed diagnostic, and a checkpointable failure row. The raw stage or payload does not occur in serialized outputs.
- Verify malformed pre-execution arguments, two diagnosed submission failures, a valid correction, reversed completions, omitted submission, incomplete history, excess attempts, trusted rendering mismatch and inconsistent final publication.
- Retain strict rejection of unsafe or contradictory persisted keys, missing required error stages, out-of-order incomplete histories, mismatched final summaries, mismatched publication/answer status and older checkpoint versions.
- Keep all currently valid v7 fixtures readable and resumable. Test that the fixed malformed attempt is saved and skipped on resume and that the next question can run without repeating paid work in the fake runner.
- Retain train-only provenance, provider-free/no-output preview, explicit provider cost confirmation, redaction, atomic checkpoint publication, exact final output files and package exclusion.
- Run `npm run typecheck` and the existing E2E trace, session, checkpoint, score, orchestrator and evaluation command tests locally. No benchmark provider call is required.

## Scope

This design affects the diagnostic and attempt model in the source-only E2E evaluator. The normal Archivist policy, tool schemas, publication enforcement, query/ranking behavior, benchmark manifest, question count, rubric and scoring rules remain as specified. Reasoning-evaluation checkpoint consolidation and new metrics are separate opportunities.

# SciFact End-to-End Archivist Evaluation Design

## Purpose

Measure whether normal Archivist can answer scientific corpus questions end to end: formulate searches, retrieve and read evidence, reason under its normal policy, publish a validated grounded answer, and cite correctly.

This evaluation complements, rather than replaces, the existing direct retrieval and fixed-passage reasoning evaluations. It uses only the SciFact training split. The development split remains untouched.

## Binding constraints

- Use the dedicated SciFact evaluation home and its existing 5,183-document corpus.
- Never use the personal Archivist corpus.
- Use the normal bundled Archivist policy from `resources/main-agent/AGENTS.md` unchanged.
- Use normal Archivist tools, budgets, three-search limit, `submit_grounded_answer`, configured conversational provider/model, and thinking level unchanged.
- Add no query distillation, search rewriting, benchmark-specific system instructions, or product behavior changes.
- Give each question a fresh memory-only Pi session. Do not share history or evidence between questions.
- Use training data only. Do not read or run development questions while preparing or executing this baseline.
- Require explicit `--source`, `--home`, `--split train`, `--output`, and `--confirm-provider-cost` before provider work. Preview must be provider-free and create no output.
- Credential staging and removal remain explicit operational actions outside the evaluator.
- Automated verification must be local and provider-free.
- Store no credentials, vectors, hidden reasoning, complete prompts, or raw provider payloads.
- Evaluation tooling is source-checkout-only and excluded from npm packages.

## Evaluation set

The set contains exactly 25 deterministic training-only questions. A checked-in manifest records source claim/paper identifiers, selection group, expected scoring data, and the public user question. It contains no corpus passage text.

### Claim verification: 20 questions

Use seven official SUPPORT claims, seven official CONTRADICT claims, and six official no-evidence claims.

The user-facing form is:

> According to the corpus, does the evidence support or contradict this statement: “<claim>”? If the available evidence is insufficient, say so. Explain your answer and cite the evidence.

Ten claims are selected by a seeded deterministic sample from eligible training claims, balanced as closely as possible across the three labels. Ten are selected from documented difficult training patterns, again preserving the final 7/7/6 label totals. The manifest labels each row `random` or `difficult`; metrics report the groups separately. Smoke claims and the 41 manually audited claims may be used only in the difficult group and must be identified as previously inspected.

### Natural research questions: 5 questions

Hand-write five realistic scientific questions from training papers. Each must have a known answer in one or more official training evidence papers, require explanation rather than yes/no classification, and not be a direct claim rewrite. Record expected evidence document IDs and a short public reference-answer checklist derived from official rationale content.

A local validation test proves that all 25 source identifiers belong to training, no development identifier is loaded, question IDs are unique, the verification balance is 7/7/6, groups contain 10 random and 10 difficult verification rows, and five natural questions are present.

## Runtime

For each question, create the same isolated runtime used by normal Archivist and a fresh memory-only Pi session with:

- the configured model and thinking level;
- the bundled Archivist policy as the only agent policy;
- normal Archivist custom tools and standard tools;
- normal search, evidence-read, answer-validation, and publication behavior;
- retries and compaction disabled for deterministic failure handling;
- no session persistence, ambient agents, extensions, skills, prompts, or themes.

The evaluator submits the public question exactly once. The model autonomously chooses zero to three `search_corpus` queries, evidence reads, and its grounded answer. Provider errors stop the run without automatic retry; normal checkpoint resume avoids repeating completed questions.

## Stance collection without changing Archivist

Do not add a stance field to `submit_grounded_answer` and do not change the normal policy or tool schema.

After a verification question completes, derive its benchmark stance locally from the validated structured answer claims:

- `SUPPORT` when the answer clearly affirms the quoted statement;
- `CONTRADICT` when it clearly denies or states the opposite;
- `NOT_ENOUGH_EVIDENCE` when publication status is insufficient or the answer explicitly says the evidence cannot establish either direction;
- `UNSCORABLE` when the validated answer is nuanced or ambiguous enough that the deterministic rules cannot assign one stance.

The derivation must use structured claim text and publication status, not the rendered prose alone. Implement the smallest deterministic rule set and retain `UNSCORABLE`; do not use a second model or provider call. A manual-review field in the external report allows correction only as a separately reported sensitivity analysis. Official automatic metrics never silently replace `UNSCORABLE` or post-hoc labels.

## Recorded public trace

Capture public tool events and validated output for each question:

- question ID, group, kind, and public question;
- provider, model, thinking level, prompt/policy fingerprint, corpus/index fingerprint, and source manifest digest;
- exact `search_corpus` query strings in order;
- search count, query-run IDs, latency, and public result document/chunk/evidence identifiers;
- per-search result overlap;
- evidence-read attempts and successful public evidence identifiers;
- first search rank that retrieved an official evidence paper;
- whether official rationale text was present in an issued chunk, using local post-run scoring only;
- validated structured answer, rendered answer, publication status, and exact public citations;
- derived stance and scoring flags;
- total latency, token usage, and provider cost;
- stable public errors.

Do not store full tool prompts, complete raw event streams, vectors, provider payloads, or hidden reasoning. Passage text is stored only when already part of the validated public answer citation; search-result passage text is reduced to identifiers before publication.

## Metrics

### Verification questions

Report overall, random-group, difficult-group, and expected-label breakdowns:

- scorable count and `UNSCORABLE` count;
- three-way SciFact agreement;
- confusion matrix;
- official evidence-paper retrieval at any search and by search number;
- official rationale availability;
- exact citation validity;
- correct stance plus valid citation;
- search count distribution;
- duplicate document/chunk rate across searches;
- fraction where search two or three first finds official evidence;
- evidence-read and publication success rates;
- latency, usage, and cost.

Official SciFact agreement remains benchmark fidelity. The report explicitly notes that empty official evidence is a finite annotation, not proof that no retrieved corpus paper can answer the claim.

### Natural research questions

Automatically report:

- successful grounded publication;
- expected evidence-paper retrieval;
- exact citation validity;
- search/evidence-read behavior;
- latency, usage, and cost.

The external Markdown report includes a manual 0–2 rubric for:

- correctness;
- completeness;
- clarity;
- appropriate uncertainty.

The evaluator does not fill these subjective scores automatically.

## Outputs and checkpointing

Before paid work, print a bounded preview containing the 25-question counts, verification balance/groups, expected maximum searches, selected model identity, and completed/remaining checkpoint counts. Preview makes no provider or embedding call and creates no output.

A confirmed run creates an output directory containing exactly:

- `run.jsonl` — 25 public per-question rows;
- `metrics.json` — aggregate metrics and provenance.

Use a private atomic checkpoint while incomplete. Checkpoint before the first provider call and after every completed question. On success, atomically publish the two public files and remove the checkpoint. Re-running the same command and paths resumes only if all provenance and policy fingerprints match.

An optional external Markdown report may be generated locally from the final artifacts. It is not placed inside the output directory.

## Failure handling and safety

- Reject source, home, or output path overlap using existing symlink-safe path checks.
- Reject non-training splits.
- Reject missing or stale corpus/index/retrieval provenance.
- Reject output reuse after successful publication.
- Treat invalid model/tool behavior as a stable per-question row when normal Archivist can safely terminate; throw provider and infrastructure failures so checkpoint resume remains possible.
- Never retry paid provider failures automatically.
- Never copy or remove credentials from evaluator code.
- No destructive corpus tools are expected; the session may expose normal tools, but the evaluation policy/question never authorizes confirmation. Record and fail the row if a destructive confirmation is attempted.

## Testing

Provider-free tests cover:

- manifest determinism, train-only provenance, balance, and uniqueness;
- fresh-session creation and normal policy/tool configuration;
- no query rewriting between model tool arguments and embedding input;
- public trace reduction and secret/raw-event exclusion;
- search order, overlap, official-paper/rationale scoring, and query diagnostics;
- stance derivation including `UNSCORABLE`;
- metric denominators and group breakdowns;
- checkpoint resume and provenance rejection;
- cost preview/gate and no-output preview;
- symlink-safe path isolation;
- exact two-file publication and npm package exclusion.

Use fake sessions, embeddings, corpus services, and public tool events. No automated test makes an embedding or conversational provider call.

## Interpretation and next decision

This 25-question run is a diagnostic baseline, not a final quality estimate. Its main purpose is to locate failures among:

1. model query formulation;
2. dense retrieval;
3. evidence selection and reading;
4. normal grounded reasoning;
5. answer validation and citation publication.

Do not add query distillation before this baseline. If searches are repetitive or fail to retrieve evidence that direct claim retrieval found, use the recorded failures to design the smallest query-distillation experiment. Expand to 100 verification questions only after the 25-question workflow and scoring are shown to measure the intended behavior.

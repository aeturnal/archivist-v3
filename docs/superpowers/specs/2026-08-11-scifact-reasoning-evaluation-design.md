# SciFact reasoning and citation evaluation design

## Goal

Measure whether Archivist's selected conversational model can judge a SciFact claim from fixed retrieved evidence and cite the passages that justify its judgment.

The evaluator separates model reasoning from search behavior for evidence-bearing claims by reusing the completed retrieval run. It also measures realistic abstention on no-evidence claims by retrieving passages for those claims before asking the model to judge them.

This is source-checkout evaluation tooling. It does not change Archivist's normal answer schema, tools, prompts, or user-facing behavior.

## Scope

The first run uses all 50 smoke claims:

- 35 claims with official SciFact evidence; and
- 15 claims with no official evidence.

Every claim receives one of three expected judgments:

- `SUPPORT` when all official evidence labels are SUPPORT;
- `CONTRADICT` when all official evidence labels are CONTRADICT; or
- `NOT_ENOUGH_EVIDENCE` when the claim has no official evidence.

The trusted source loader rejects an evidence-bearing claim whose official documents have conflicting labels. It never guesses one expected label.

The implementation supports explicit `smoke`, `train`, and `dev` splits so the same frozen evaluator can be used later. The first paid run is smoke only. There is no multi-model runner, model matrix, or automatic model comparison.

## Command and inputs

Add one source-checkout command:

```text
npm run eval:scifact:reasoning -- \
  --source <prepared-scifact-root> \
  --home <dedicated-evaluation-home> \
  --retrieval <completed-retrieval-run> \
  --split smoke|train|dev \
  --output <new-output-path> \
  [--confirm-provider-cost]
```

Every path and the split are explicit. The command refuses Archivist's normal default home and uses the same dedicated-home and trusted-source checks as setup and retrieval evaluation.

The retrieval directory must contain only a valid `run.jsonl` and `metrics.json`. Its split, source SHA-256 digests, index fingerprint, embedding identity, candidate depth 100, document depth 10, claim coverage, rank ordering, document IDs, chunk IDs, and finite scores must match the prepared source and dedicated corpus.

The output path must be absent for a new run or contain a matching incomplete checkpoint. A completed output is never overwritten.

## Model selection and isolation

The evaluator uses the provider, model, and thinking level selected in the dedicated evaluation home's isolated Pi settings. There are no model or provider command-line overrides and no fallback to normal Pi or environment credentials.

The selected conversational credential and OpenAI embedding API-key credential must both be usable in the dedicated evaluation home for a confirmed run. The evaluator never copies, prints, stores, or removes credentials itself.

Each claim runs in a fresh in-memory Pi session. The session has:

- a fixed evaluation system prompt;
- no discovered extensions, skills, prompt templates, themes, context files, or project settings;
- no built-in file, shell, or editing tools; and
- exactly one terminating custom tool, `submit_scifact_judgment`.

A claim cannot see previous claims or answers. Session state is disposed after each claim.

## Evidence construction

### Evidence-bearing claims

For each claim with official evidence, the evaluator uses the ten documents already recorded in the supplied retrieval run. It does not embed the claim or search again.

### No-evidence claims

The existing retrieval run intentionally excluded no-evidence claims and recorded no documents for them. A confirmed reasoning run therefore:

1. embeds each exact no-evidence claim once;
2. retrieves 100 raw chunks through the same dense retrieval boundary;
3. applies the existing active-version checks and deterministic best-chunk-per-document ranking;
4. retains ten documents; and
5. writes those ranked document IDs, chunk IDs, and similarity scores to the incomplete checkpoint before starting that claim's conversational-model request.

A resumed run reuses validated checkpointed retrieval results and does not embed completed no-evidence queries again.

### Model-visible evidence

Every model receives ten passages in recorded rank order. Each passage contains:

- rank;
- SciFact document ID;
- chunk ID;
- heading path; and
- complete canonical chunk text.

Similarity scores are saved for later analysis but hidden from the model. Gold labels, qrels, official evidence IDs, and rationale annotations are never included in the model prompt.

## Judgment tool

The only available tool is `submit_scifact_judgment`. It terminates the model turn and accepts exactly:

```text
judgment: SUPPORT | CONTRADICT | NOT_ENOUGH_EVIDENCE
citations: [{ documentId, chunkId, quote }]
explanation: non-empty string
```

The tool accepts at most ten citations. IDs and quotes must be non-empty, and the short explanation is limited to 2,000 characters. Citation quotes are also bounded by the supplied canonical chunk length during validation.

The fixed instructions tell the model to:

- use only the supplied passages;
- choose SUPPORT only when the passages establish the claim;
- choose CONTRADICT only when the passages establish the opposite;
- otherwise choose NOT_ENOUGH_EVIDENCE;
- cite only passages that directly justify the judgment;
- copy citation quotes exactly; and
- submit exactly one final judgment.

SUPPORT and CONTRADICT require at least one citation. NOT_ENOUGH_EVIDENCE requires no citations. The explanation is retained for diagnosis but is not scored for prose quality.

A missing, repeated, or malformed tool submission is a model-output failure. The evaluator does not repair it or request a second judgment.

## Scoring

### Decision metrics

The evaluator reports:

- three-way accuracy across all claims;
- SUPPORT/CONTRADICT accuracy across evidence-bearing claims;
- correct-abstention rate across no-evidence claims; and
- false-assertion rate: no-evidence claims judged SUPPORT or CONTRADICT.

### Citation metrics

For evidence-bearing claims, it reports:

- valid-citation rate: every scored citation names one offered document/chunk pair and its quote is an exact substring of that canonical chunk;
- evidence-paper citation rate: at least one valid citation names an official SciFact evidence document;
- complete-rationale citation rate: the valid quotes collectively contain every sentence from at least one official rationale set for one official evidence document; and
- joint accuracy: correct decision, valid citations, an official evidence paper, and one complete official rationale set.

Rationale comparison uses Unicode NFKC normalization and whitespace collapse for sentence containment while exact-quote validation remains a literal canonical-text substring check.

NOT_ENOUGH_EVIDENCE is citation-valid only when its citation list is empty. A false SUPPORT or CONTRADICT judgment on a no-evidence claim contributes to the false-assertion rate even if its quote is copied correctly from an offered distractor.

### Operational metrics

The evaluator records per-claim and aggregate:

- model latency using a monotonic clock;
- provider-reported input, output, reasoning, and cache tokens when available;
- provider-reported cost when available; and
- model-output and validation-failure counts.

Similarity scores are not treated as probabilities. They are retained only to analyze score margins, distractors, citation rank, and possible future abstention thresholds.

## Outputs and recovery

A completed output directory contains only:

```text
run.jsonl
metrics.json
```

### `run.jsonl`

There is one stable claim-ID-ordered row per claim containing:

- claim ID and expected judgment;
- model judgment, explanation, and citations;
- all ten offered document IDs, chunk IDs, ranks, and similarity scores;
- citation-validation and rationale-scoring results;
- decision and joint correctness flags;
- latency and provider-reported usage/cost; and
- a stable outcome for invalid model output.

The file may contain public SciFact quotes and model explanations. It never contains complete prompt passages, credentials, vectors, raw provider payloads, or hidden model reasoning.

### `metrics.json`

The summary contains:

- split and prepared-source digests;
- retrieval `run.jsonl` and `metrics.json` SHA-256 digests;
- index fingerprint and embedding identity;
- conversational provider, model, and thinking level;
- evaluation prompt/schema version;
- claim and outcome counts;
- decision, citation, rationale, and joint metrics;
- latency and provider-reported usage/cost totals; and
- Archivist version.

### Checkpoint

An incomplete output uses a checkpoint file containing:

- immutable source, retrieval, index, model, thinking-level, and prompt/schema identities;
- checkpointed no-evidence retrieval rows; and
- completed claim result rows.

Checkpoint writes are atomic. Resume validates the complete identity block and every stored row before making another provider request. Any mismatch stops without modifying the checkpoint. On success, the evaluator atomically publishes `run.jsonl` and `metrics.json`, removes the checkpoint, and leaves only the two completed artifacts.

## Cost and failure boundaries

Without `--confirm-provider-cost`, the command performs provider-free validation and reports:

- split;
- total, evidence-bearing, and no-evidence claim counts;
- no-evidence query embeddings required or already checkpointed;
- completed and remaining model judgments; and
- selected provider, model, and thinking level in redacted form.

It makes no embedding or conversational-model request.

A confirmed run uses one approval boundary for both missing no-evidence query embeddings and remaining conversational-model judgments. Resume requires confirmation again.

Claims execute sequentially in stable claim-ID order. Provider, network, deadline, index, checkpoint, or system errors stop the run and preserve validated progress. They are not counted as model-quality failures. A structurally invalid or absent final judgment after a successful model turn is recorded as a model-output failure and evaluation continues.

The command never imports, rebuilds, removes, or mutates corpus/index data.

## Testing

Automated tests are provider-free. They use fixtures, fake embeddings, a fake model session boundary, and a local test index.

Tests cover:

- explicit source, home, retrieval, split, and output inputs;
- normal-home refusal and exact corpus/fingerprint matching;
- retrieval artifact digest, split, depth, rank, ID, score, and coverage validation;
- no provider calls without cost confirmation;
- reuse of evidence-claim retrieval rows without query embedding;
- no-evidence-only retrieval and checkpoint reuse;
- fixed rank ordering and omission of scores/gold data from model prompts;
- isolated per-claim sessions with only the judgment tool;
- all three judgments and their citation cardinality rules;
- exact-quote, official-document, complete-rationale, and joint scoring;
- false assertions on no-evidence claims;
- malformed, missing, and repeated tool submissions;
- monotonic latency and provider-reported usage aggregation;
- atomic checkpoint creation, interruption, validation, resume, and cleanup;
- completed-output no-clobber behavior;
- final two-file output and forbidden-field checks; and
- no mutation of the prepared source, retrieval run, corpus, or credentials.

Real smoke, train, and dev reasoning runs require separate explicit provider-cost approval. Automated verification never performs them.

## Deferred scope

The first version deliberately excludes:

- multiple-model comparison or model matrices;
- free-form answer-quality judging;
- full autonomous Archivist search/tool behavior;
- prompt repair, judgment retries, majority voting, or self-critique;
- score thresholds or tuned abstention rules;
- reranking, BM25, query expansion, neighbor expansion, or parent retrieval;
- model-specific prompts;
- persistent model-response caching beyond interruption checkpoints; and
- supported execution from the packed npm installation.

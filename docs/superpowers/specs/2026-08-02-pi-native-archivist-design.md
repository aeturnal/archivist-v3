# Pi-Native Archivist Design

**Date:** 2026-08-02  
**Status:** Approved  
**Target:** A new TypeScript application with fresh storage and no compatibility requirement for existing Archivist databases

## 1. Summary

Archivist will be a dedicated application for asking grounded questions about a private document corpus through Pi's terminal interface. It will embed Pi through the TypeScript SDK and install an `archivist` command. It will not run as a normal project-local Pi extension.

The first working version will import Markdown and text files into managed storage, create embeddings through OpenAI, store vectors and chunks in embedded LanceDB, and require every corpus answer to pass deterministic citation checks. The product will grow in independent layers until it supports query distillation, expansion, reranking, evidence selection, structured synthesis, citation repair, independent grounding review, regeneration, document cards, durable traces, and evaluation.

TypeScript owns the application, document lifecycle, schemas, retrieval policy, validation, rendering, configuration, and traces. There is no Python worker in the initial design. Original files are copied into an Archivist-managed corpus during one-time import. Archivist does not depend on the original path afterward.

Grounded behavior fails closed. Retrieval failure, invalid citations, or unavailable required review cannot become an answer from model memory. General-knowledge answers are disabled.

## 2. Goals

1. Provide a dedicated Pi user interface through an `archivist` command.
2. Keep Pi credentials, models, settings, keybindings, sessions, instructions, and tools isolated from normal Pi.
3. Import and own managed copies of Markdown and text documents.
4. Use OpenAI as the embedding provider while keeping vectors and corpus state local.
5. Use embedded LanceDB for local vector storage and search.
6. Build the complete system in working layers, starting with the smallest useful vertical slice.
7. Require structured final answers with deterministic evidence and citation validation.
8. Preserve strict separation between retrieval failure, weak evidence, and genuine absence of evidence.
9. Make each module independently understandable, testable, and replaceable.
10. Produce structured traces suitable for debugging, history, and evaluation.
11. Eventually reproduce the valuable query-quality and grounding behavior of Archivist v2 without porting its Python implementation line by line.

## 3. Non-goals

1. Running as a normal Pi extension.
2. Reusing `~/.pi/agent` credentials, models, settings, extensions, skills, prompts, sessions, or context files.
3. Giving the agent general `bash`, `read`, `write`, or `edit` tools.
4. Migrating existing Chroma, LanceDB, registry, or query-history data.
5. Preserving the existing Archivist CLI or Python APIs.
6. Using Chroma or a Python worker in the initial architecture.
7. Keeping source files linked to their original import paths.
8. Supporting PDF extraction or Docling in the first release.
9. Supporting multiple corpus profiles in the first release.
10. Providing general model knowledge when corpus evidence is insufficient.
11. Shipping document cards, reranking, query expansion, repair, regeneration, or durable history in Layer 1.
12. Claiming complete Archivist v2 replacement or quality parity after the first working layer.

## 4. System principles

- **Pi is the interface and model runtime.** It provides conversation, streaming, provider access, model selection, and sessions.
- **TypeScript owns product policy.** Schemas, state transitions, retrieval rules, validation, rendering, and traces live in TypeScript.
- **Capabilities enforce policy.** Corpus access and grounded publication do not depend only on prompts.
- **Managed sources are authoritative.** After import, the managed copy is the source of truth.
- **Grounded answers fail closed.** A required failed check prevents grounded publication.
- **Every important boundary is structured.** TypeBox schemas validate tools, role inputs, role outputs, stored records, traces, and final answers.
- **Retrieval policy is deterministic code.** Prompts do not define score fusion, evidence strength, publication thresholds, or budgets.
- **Every layer remains usable.** Later layers add capabilities through stable interfaces rather than replacing the earlier system.
- **No silent fallback.** Archivist never silently changes models, providers, credentials, evidence sources, or answer policy.
- **Original paths and secrets are private.** Normal output and traces exclude private paths, credentials, and raw hashes.

## 5. Top-level architecture

```text
User
  |
  v
Dedicated Archivist application (TypeScript + Pi SDK)
  |- isolated Pi runtime
  |- versioned Archivist instructions
  |- Archivist-only tools
  |- TypeBox schemas and semantic validators
  |- document lifecycle and registry
  |- query-quality policy
  |- role routing and RoleRunner
  |- trace events
  `- structured answer renderer
  |
  +--> OpenAI embeddings API
  |
  v
Managed local corpus
  |- managed source copies
  |- LanceDB chunk and document-card tables
  |- SQLite document registry
  `- SQLite history and traces (later layer)
```

The first corpus is named `default`. Profile-management commands are deferred, but the on-disk layout leaves room for future isolated profiles.

## 6. Application and state layout

The default application home is `~/.archivist`. Tests and development may override it with `ARCHIVIST_HOME`.

```text
~/.archivist/
|- config.toml
|- pi/
|  |- auth.json
|  |- models.json
|  |- settings.json
|  |- keybindings.json
|  `- sessions/
`- data/
   `- corpora/
      `- default/
         |- profile.json
         |- sources/
         |- lancedb/
         |- registry.sqlite3
         `- history.sqlite3
```

Sensitive directories and files are created with restrictive permissions where the platform supports them.

Archivist does not discover resources from:

- `~/.pi/agent`;
- project-local `.pi` directories;
- ambient `AGENTS.md` files;
- normal Pi extensions, skills, prompts, or themes.

The application ships a versioned main-agent policy under `resources/main-agent/AGENTS.md` and loads it explicitly.

## 7. Dedicated Pi runtime

Running `archivist` opens Pi's stock interactive terminal experience through the Pi SDK. Archivist constructs its own `ModelRuntime`, settings manager, session manager, and controlled resource loader rooted under `<ARCHIVIST_HOME>/pi`. By explicit product ruling, Layer 1 preserves the stock Pi TUI's host capabilities, including its built-in commands, shell mode, keybindings and optional logging behavior, sharing/export actions, and live model/thinking controls; Archivist does not add a private-API hardening adapter around them. The isolation rules below govern Archivist's application-loaded resources, tools, managed corpus, and automatic credential/configuration fallback rather than explicit user actions through the stock host interface.

The agent receives only Archivist capabilities. Layer 1 includes:

- `ingest_documents`
- `list_documents`
- `inspect_document`
- `search_corpus`
- `read_evidence`
- `corpus_status`
- `submit_grounded_answer`

Later layers add removal, explicit rebuild, trace explanation, history, and administration capabilities.

The agent does not receive general filesystem, shell, mutation, or coding tools. User-provided import paths are accepted only by `ingest_documents`, validated by application code, and never become general path access.

A free-form assistant message is not accepted as a final corpus answer. A final answer must arrive through `submit_grounded_answer`. A valid published submission returns `details.kind = "validated_final"` and the Pi SDK 0.83.0 tool result `terminate: true`; every other tool result is nonterminal. If the model stops without a valid submission, Archivist replaces the attempted answer with a bounded correction request or an abstaining error response. Only explicit public Archivist answer/citation validation codes cross the tool boundary as `invalid_final`; unknown publication errors are generic, and unknown codes are reported as `ARCHIVIST_TOOL_FAILED`.

## 8. Credential and model isolation

Archivist uses only its own Pi credential and model files:

```text
<ARCHIVIST_HOME>/pi/auth.json
<ARCHIVIST_HOME>/pi/models.json
```

Normal Pi credentials are never an implicit fallback. Process environment variables are not treated as implicit Archivist credentials. Setup occurs through Archivist's isolated login or credential flow.

OpenAI embeddings require an OpenAI API-key credential from Archivist's isolated credential store. ChatGPT or Codex OAuth is not accepted as embedding authorization. Missing embedding authorization produces a clear setup error.

Conversational and specialist roles use Pi's provider system. Each role identifies a Pi model and thinking level. For the Layer 1 conversational role, bare `archivist` resolves the exact default provider, model, and thinking level from Archivist's isolated Pi global settings under `~/.archivist/pi`; it does not require CLI model flags and never reads ambient normal-Pi or project `.pi` settings. Missing authentication, an unavailable model, or an incompatible thinking level identifies the affected role and stops that role without selecting a substitute.

Embedding and reranking models are infrastructure settings, separate from conversational role routes.

## 9. Managed document import

Import is a one-time operation. Archivist does not watch or rescan the original source path after a successful import.

### 9.1 Import flow

```text
request -> validate -> copy -> register -> normalize -> chunk
        -> embed -> index -> verify -> activate -> report
```

Detailed flow:

1. The user asks Archivist to import a file or bounded directory selection.
2. `ingest_documents` validates path scope, supported type, file count, size limits, and request shape.
3. Large or ambiguous batches require confirmation.
4. Archivist copies each source into a temporary managed location.
5. It calculates the content hash and creates a pending version record.
6. It normalizes canonical newlines from the managed copy.
7. It creates stable section-aware chunks with source coordinates.
8. It sends chunk text to OpenAI's embeddings API in bounded batches.
9. It writes versioned chunk rows to LanceDB.
10. It verifies the expected chunk IDs, count, vector dimensions, and index fingerprint.
11. It moves the managed source to its final opaque location.
12. It activates the version in the registry and marks it ready.
13. It reports imported, skipped, replaced, or failed outcomes without exposing private internal paths.

Only active ready versions are searchable.

### 9.2 Supported files

Layer 1 supports UTF-8 Markdown and plain text. Invalid byte sequences use a deterministic documented replacement policy. PDF and richer formats require a later extraction-layer design.

Markdown chunking uses headings as preferred boundaries. The initial defaults are:

- target size: 1,800 characters;
- minimum size before splitting: 400 characters;
- stable canonical newline normalization;
- source character and line coordinates retained for every chunk.

Layer 2 strengthens parsing so fenced code blocks and Markdown tables remain atomic unless a versioned future chunker explicitly changes that rule.

### 9.3 Stable identity

Each logical document has an opaque stable document ID. Each import attempt creates an opaque version ID. Each chunk ID is deterministic within a version.

The normalized replacement key is the Unicode-normalized, case-folded source basename. Importing identical content skips it after registry and LanceDB integrity verification.

Importing changed content with the same normalized filename is a replacement and requires explicit confirmation. Files from different original directories with the same normalized basename therefore identify the same logical document.

### 9.4 Replacement

Replacement is non-destructive until the new version is complete:

1. confirm replacement;
2. retain the active version as searchable;
3. create and index a separate version;
4. verify the managed source, rows, vectors, and fingerprint;
5. atomically update the registry's active-version pointer;
6. delete the previous managed source and vector rows;
7. record cleanup completion.

A failed replacement leaves the previous version untouched. After successful activation, the previous version is deleted immediately rather than retained for rollback. Interrupted post-activation cleanup is detected and completed during startup recovery.

## 10. Document lifecycle and registry

SQLite is authoritative for logical document and lifecycle state. A small repository interface isolates the concrete SQLite driver.

### 10.1 Logical documents

```text
documents
- document_id
- normalized_name
- display_name
- active_version_id
- created_at
- updated_at
```

### 10.2 Versions

```text
document_versions
- version_id
- document_id
- content_hash
- media_type
- state
- expected_chunk_count
- actual_chunk_count
- index_fingerprint
- stable_error_code
- created_at
- updated_at
```

States are:

```text
pending -> copied -> chunking -> embedding -> indexed -> ready
                                                 `-> failed
```

Only a version referenced as active and marked ready is searchable.

Zero-chunk extraction is an explicit failure in Layer 1. It cannot appear as a ready searchable document.

## 11. LanceDB storage

The primary chunk table contains:

- row ID;
- document ID;
- version ID;
- chunk ID;
- chunk text;
- embedding vector;
- heading path;
- source character start and end;
- source line start and end;
- content hash;
- chunking version;
- index fingerprint.

Rows for a new version never overwrite active rows during ingestion. Search filters or post-validates candidates against the registry's active ready versions.

SQLite and LanceDB cannot provide one shared transaction. Correctness therefore comes from versioned state, idempotent operations, verification across both stores, and bounded startup recovery. The design does not claim cross-store transactional atomicity.

A storage adapter hides LanceDB-specific APIs from document, retrieval, and evidence modules.

## 12. Index fingerprint

`profile.json`, registry records, and LanceDB metadata carry the same versioned fingerprint:

- embedding provider;
- exact embedding model;
- vector dimensions;
- normalization policy;
- distance metric;
- embedding implementation version;
- chunking algorithm and version;
- target chunk size;
- overlap policy;
- application schema version.

Layer 1 uses OpenAI `text-embedding-3-small` with its default 1,536 dimensions, float vectors, explicit L2 normalization, and cosine similarity.

A fingerprint mismatch blocks search and new indexing. Archivist does not silently mix vectors or rebuild the corpus. Inspection, deletion, export, and explicit rebuild remain available for recovery.

## 13. Query-run and evidence authorization

Every corpus question creates a unique query-run ID. Search results receive opaque evidence IDs scoped to that run.

An evidence record contains:

- evidence ID;
- query-run ID;
- document ID;
- version and chunk identity;
- selected source span;
- bounded preview;
- full authorized text;
- retrieval and later rerank scores;
- heading and display metadata.

`read_evidence` and `submit_grounded_answer` reject:

- unknown evidence IDs;
- IDs belonging to another run;
- evidence from an inactive document version;
- arbitrary file paths;
- reads beyond configured budgets;
- evidence that was not exposed to the current answer workflow.

Layer 1 keeps active query-run evidence in process memory and emits trace events. A later layer persists completed traces and evidence references in history SQLite.

## 14. Layer 1 query flow

```text
question -> successful search -> complete exact evidence chunks -> evidence reads
         -> structured answer -> deterministic validation -> render
```

Detailed behavior:

1. Create a query-run ID.
2. Require the agent to call `search_corpus`.
3. Embed the question once through OpenAI.
4. Search active LanceDB records.
5. Return at most 8 complete exact chunks after active-ready filtering, with run-scoped evidence IDs. Active-version lookup supplies the actual registry `displayName`; do not derive display names from heading text, and use the filename/normalized name only as a fallback when the registry display name is absent.
6. Allow at most 8 explicit `read_evidence` re-reads for selected IDs.
7. Require `submit_grounded_answer`.
8. Validate answer structure, evidence ownership, quotes, and status semantics.
9. Permit one bounded correction for an invalid submission.
10. Render the accepted answer with application-generated source and line references.
11. Otherwise abstain with a stable error explanation.

At every Layer 1 service boundary, the caller checks the cancellation signal immediately before and immediately after each service call. A call that resolves after cancellation cannot be reported as success. The signal is not propagated through Tasks 5–17, and Layer 1 does not promise rollback of work that was already running.

Layer 1 uses these configurable defaults:

- one search per question;
- at most 12 candidates requested from vector search;
- at most 8 complete exact evidence chunks returned;
- no aggregate evidence-character limit;
- at most 24 final claims;
- at most 4 citations per claim;
- one answer-correction attempt;
- a 120-second total query deadline, excluding time spent waiting for explicit user interaction.

Later layers may change versioned defaults when evaluation supports the change. The schemas always require finite positive upper bounds; no unbounded adaptive loop is permitted.

## 15. Structured final answers

TypeBox is canonical for the JSON shape and generated TypeScript type.

```typescript
type AnswerStatus =
  | "grounded"
  | "partial"
  | "weak_evidence"
  | "no_evidence"
  | "retrieval_error";

interface GroundedAnswer {
  status: AnswerStatus;
  sections: AnswerSection[];
  limitations: string[];
}

interface AnswerSection {
  heading: string;
  claims: AnswerClaim[];
}

interface AnswerClaim {
  text: string;
  citations: Citation[];
}

interface Citation {
  evidenceId: string;
  quote: string;
  occurrence?: number;
}
```

Status meaning:

- `grounded`: the corpus supports the complete answer;
- `partial`: only the supported portion is answered and missing support is listed;
- `weak_evidence`: only narrow supported observations are allowed, without a broader conclusion;
- `no_evidence`: search succeeded but the corpus does not answer the question; a successful empty search permits only this status and no claims;
- `retrieval_error`: required retrieval did not complete, so no corpus claims are published.

Semantic validators enforce:

- every factual corpus claim has at least one citation;
- every evidence ID belongs to the active query run;
- every quote is a non-empty exact substring of the cited evidence;
- when `occurrence` is absent, the quote occurs exactly once;
- `occurrence` is one-based and identifies a real occurrence when present;
- models never supply character offsets or line numbers;
- Archivist resolves quote offsets and line references itself;
- `no_evidence` requires at least one completed successful search and no claims;
- `retrieval_error` contains no factual answer claims;
- unsupported parts of a partial answer appear in `limitations`, not uncited prose;
- general-knowledge sections and claims are rejected.

Rendered citations show a friendly document name and managed-source line range. Internal managed paths remain hidden.

## 16. Query-quality policy

A TypeScript `QueryQualityPolicy` module gradually gains responsibility across Layers 3 and 4. Its stable interface and tests enforce:

- each distinct query is embedded once per attempt and its vector is reused;
- base-query results survive failed or unhelpful expansion;
- candidates merge by full document, version, chunk, and source-span identity;
- the best attributable score is retained;
- score normalization and fusion use one documented versioned algorithm;
- near-duplicate text is removed deterministically;
- candidate, rerank, per-document, evidence, time, and retry budgets are finite;
- evidence diversity uses a deterministic per-document cap and MMR policy;
- evidence is classified as strong, partial, weak, or absent with traceable reasons;
- infrastructure failure remains distinct from genuine absence of evidence;
- optional document-card or reranker failure preserves valid raw retrieval.

Layer 3 adds structured query distillation and exactly five alternate queries when initial evidence is weak. Expanded searches run concurrently within configured limits. Layer 4 adds a cross-encoder reranker, candidate diversification, post-rerank evidence assessment, and MMR selection. The exact reranker implementation and model are selected and evaluated in the Layer 4 design rather than fixed by this architecture specification.

## 17. RoleRunner and model routing

Every semantic specialist eventually runs through a shared TypeScript `RoleRunner`:

```typescript
interface RoleRunner {
  run<Input, Output>(
    role: RoleName,
    input: Input,
    options?: RoleRunOptions,
  ): Promise<RoleResult<Output>>;
}
```

For each specialist invocation, `RoleRunner`:

1. resolves the configured Pi model and thinking level;
2. creates an isolated in-memory Pi session;
3. supplies a versioned role prompt and TypeBox-validated input;
4. disables filesystem, shell, corpus, and unrelated tools;
5. enables only the role's structured submission tool;
6. validates the output shape and semantics;
7. applies the role's bounded retry policy;
8. records model, thinking level, tokens, cost, latency, retries, and outcome;
9. disposes of the isolated session.

Role rollout:

| Layer | Roles |
| --- | --- |
| 1 | Persistent orchestration and answer session; stable `RoleRunner` interface |
| 3 | Query distillation and query expansion |
| 5 | Answer synthesis, citation repair, and weak-evidence synthesis |
| 6 | Claim extraction, grounding judge, and answer regeneration |
| 7 | Document-card generation and repair |
| 8 | Suggested prompts and trace explanation |

Specialist sessions cannot invoke other roles or communicate directly with the user.

## 18. Grounding review

Layer 6 adds independent semantic review after deterministic citation validation.

The flow is:

1. extract reviewable factual claims from the accepted structured draft;
2. require exactly one verdict for every in-scope claim;
3. classify each claim as `supported`, `refuted`, or `not_in_context`;
4. validate every reviewer evidence ID and exact quote;
5. reject unknown or duplicate claim IDs and evidence IDs;
6. fail closed if a non-empty factual answer produces no reviewable claims;
7. regenerate with failed claims and evidence under a bounded retry policy;
8. publish only after review passes;
9. otherwise produce a weak-evidence response or abstain.

Grounded and partial answers require independent review once Layer 6 is enabled. Reviewer unavailability prevents grounded publication. It does not become a `no_evidence` result and does not unlock model memory.

## 19. Document cards and hybrid retrieval

Layer 7 adds optional structured document cards in a separate LanceDB table.

After raw chunks are ready, a specialist role may generate a bounded document summary and searchable claims. Card generation and repair are best-effort. Failure never rolls back or invalidates the raw index.

Retrieval modes become:

- `raw`: chunk search only;
- `summary`: document-card search followed by authorized chunk reads;
- `hybrid`: merge valid raw and summary candidates.

A failed summary branch degrades to valid raw retrieval and records the failure.

## 20. Failure and recovery policy

Required stages fail closed:

- OpenAI embedding failure during a question produces `retrieval_error`;
- LanceDB or registry search failure produces `retrieval_error`;
- invalid citations after bounded correction cause abstention;
- unavailable required grounding review blocks grounded publication;
- exhausted regeneration causes a weak-evidence answer or abstention;
- fingerprint mismatch blocks search and indexing;
- missing role configuration or authentication identifies the role and stops it.

Optional stages degrade safely:

- query expansion failure preserves base results;
- reranker failure preserves valid vector ordering;
- document-card failure preserves raw retrieval;
- suggested-prompt failure omits suggestions.

Logging failure may allow an already validated answer to render, but Archivist warns that history was not saved.

Errors use short stable internal codes and plain user-facing explanations. Credentials, raw hashes, private paths, and provider secrets are excluded from normal output and traces. Only the explicit public Archivist code allowlist is exposed in tool details; unknown publication or tool codes become the generic `ARCHIVIST_TOOL_FAILED` result.

## 21. Startup recovery

Startup performs bounded health and recovery work:

1. validate configuration and path containment;
2. open and check SQLite and LanceDB;
3. validate the index fingerprint in all stores;
4. inspect incomplete document versions;
5. resume an idempotent stage when sufficient managed input remains;
6. otherwise mark the version failed and offer cleanup;
7. finish interrupted deletion of superseded versions;
8. verify active ready versions remain internally consistent.

No automatic destructive rebuild or broad cleanup occurs without an explicit command and confirmation. Previously active ready documents remain searchable unless their index integrity is uncertain. Integrity uncertainty blocks affected search rather than returning unverified candidates.

## 22. Privacy policy

- Managed internal paths are not exposed to the agent.
- Corpus tools accept opaque document and evidence IDs rather than internal paths.
- The import capability is the only boundary that accepts user filesystem paths.
- Only selected evidence enters conversational or specialist model context.
- OpenAI receives imported document chunks to create embeddings.
- A hosted answer or specialist model receives only the evidence needed for its role.
- Normal output and traces exclude credentials, raw content hashes, and private original paths.
- Archivist never falls back to normal Pi credentials or discovered resources.
- General model knowledge is disabled when corpus evidence is insufficient.
- Infrastructure failure never changes the answer policy.

## 23. Trace model

Every query emits structured trace events from Layer 1. The process-local trace records:

- query-run ID;
- original question;
- searches and budgets;
- embedding and retrieval outcomes;
- candidate and evidence counts;
- evidence issued and read;
- structured answer submission;
- validation errors and correction attempts;
- final status;
- stable errors;
- stage timings;
- later role model, thinking, token, cost, and retry data.

Layer 8 persists traces in `history.sqlite3` and adds `explain_last_run`, history listing, detail, and search.

Trace rendering is privacy-safe by default. Full evidence text is stored only where required for citation inspection and is never printed in normal diagnostic output.

## 24. Module boundaries

```text
src/
|- app/          application bootstrap and lifecycle
|- config/       validated configuration and fingerprints
|- domain/       canonical TypeBox schemas and identifiers
|- documents/    import, normalization, chunking, and managed sources
|- embeddings/   OpenAI embedding adapter
|- storage/      registry and LanceDB adapters
|- retrieval/    vector search and candidate merging
|- ranking/      deduplication, reranking, and MMR
|- evidence/     run authorization, gates, and citation resolution
|- roles/        specialist RoleRunner and routing
|- synthesis/    structured answer and repair workflows
|- grounding/    claim extraction, judging, and regeneration
|- history/      durable query history
|- trace/        trace events and renderers
`- pi/           Pi runtime, tools, events, and TUI rendering
```

Each module exposes a narrow interface. Domain modules do not import Pi or LanceDB directly. Provider and storage-specific details remain behind adapters.

## 25. Layered delivery

### Layer 1: secure vertical slice

- installable `archivist` command;
- dedicated isolated Pi SDK runtime;
- no general coding tools;
- managed Markdown and text import;
- basic section-aware chunking;
- OpenAI embeddings;
- embedded LanceDB;
- SQLite registry;
- successful-search requirement;
- run-scoped evidence IDs;
- structured answer submission;
- exact-quote citation validation;
- application-generated source and line citations;
- retrieval failure versus no-evidence distinction;
- process-local trace.

### Layer 2: durable ingestion

- complete lifecycle state machine;
- versioned replacement and activation;
- fingerprint enforcement;
- chunk-count and identity verification;
- bounded startup recovery;
- interrupted cleanup completion;
- fenced-code and table-aware chunking;
- corpus status and explicit rebuild operations.

### Layer 3: query intelligence

- query-distillation role;
- initial evidence gate;
- five-query conditional expansion;
- bounded concurrent searches;
- base-result preservation;
- documented score fusion;
- stable identity merging;
- near-duplicate removal.

### Layer 4: ranking

- diversified candidate pool;
- cross-encoder reranking;
- safe reranker fallback;
- per-document limits;
- post-rerank evidence assessment;
- MMR final selection.

### Layer 5: specialist synthesis

- isolated answer-synthesis role;
- structured citation repair;
- partial and weak-evidence synthesis;
- role-specific model configuration;
- usage and latency accounting.

### Layer 6: grounding

- claim extraction;
- supported, refuted, and absent verdicts;
- reviewer evidence validation;
- bounded regeneration;
- final abstention policy;
- no grounded publication when review is unavailable.

### Layer 7: document cards

- structured document summaries;
- separate LanceDB table;
- raw, summary, and hybrid retrieval;
- best-effort card generation and repair;
- raw availability unaffected by card failure.

### Layer 8: operations and evaluation

- durable history and traces;
- explain-last-run;
- corpus administration;
- retrieval and grounding fixtures;
- cost, latency, and quality reports;
- opt-in real-provider evaluations;
- packaging and privacy hardening.

## 26. Testing strategy

### 26.1 Unit tests

- TypeBox schemas and semantic validators;
- newline normalization and chunk boundaries;
- source character and line coordinates;
- stable IDs and replacement-key normalization;
- fingerprint comparisons;
- document state transitions;
- query budgets and retry limits;
- candidate merging, deduplication, and score fusion;
- evidence classification and MMR selection;
- citation quote and occurrence validation;
- grounding verdict coverage;
- trace construction and safe rendering.

### 26.2 Integration tests

Tests use temporary Archivist homes and fake provider boundaries:

- managed import and confirmed replacement;
- duplicate-content skip;
- failed replacement preserving the active version;
- previous-version deletion only after activation;
- interrupted ingestion and startup recovery;
- LanceDB indexing, filtering, and deletion;
- registry and LanceDB disagreement;
- fingerprint mismatch;
- retrieval failure versus genuine no evidence;
- isolated Pi resource and credential discovery;
- missing embedding authorization;
- structured answer acceptance and rejection;
- cross-run evidence rejection.

### 26.3 Agent scenarios

A small checked-in corpus covers:

- grounded answer;
- partial answer;
- weak evidence;
- no evidence;
- retrieval failure;
- misleading question;
- query expansion;
- duplicate retrieval;
- malformed citation;
- fabricated quote;
- unknown and cross-run evidence IDs;
- unsupported claim;
- grounding rejection;
- successful repair and regeneration;
- exhausted regeneration and abstention;
- unavailable reviewer.

### 26.4 Network policy

Ordinary tests never contact OpenAI or another provider. They use deterministic fake embeddings and fake structured role outputs.

Real-provider tests are explicit and opt-in because they transmit fixture text, consume API credits, and may vary over time.

## 27. Layer completion rule

Every layer ends with:

1. passing unit and integration tests;
2. a runnable `archivist` command;
3. an end-to-end demonstration of that layer;
4. updated trace events and rendering;
5. no regression in earlier layers;
6. documented omissions and next capabilities.

A completed layer is not a claim that later grounding, quality, operational, or replacement goals are already satisfied.

## 28. Layer 1 acceptance criteria

Layer 1 is successful when:

1. A development checkout installs an `archivist` command and opens Pi's interactive terminal interface.
2. The runtime reads and writes state only under `ARCHIVIST_HOME` and loads only bundled Archivist policy.
3. The agent has no general coding or arbitrary filesystem tools.
4. A user can import one Markdown or text file and Archivist retains a managed copy.
5. Only active ready documents are searchable.
6. OpenAI creates embeddings and LanceDB stores and searches them locally.
7. Search results use evidence IDs scoped to one query run.
8. A final corpus answer must use `submit_grounded_answer`.
9. Every factual claim cites issued evidence with an exact validated quote.
10. Archivist computes and renders friendly source line references.
11. A successful empty search is distinct from an embedding, registry, or LanceDB failure.
12. Missing credentials and fingerprint mismatches fail clearly without fallback.
13. The process-local trace explains the completed query stages.
14. Offline tests cover success, failure, bypass, isolation, and abstention paths.
15. Documentation clearly states which later capabilities are not yet implemented.

## 29. Later design decisions

Some implementation choices belong to the layer that introduces them and are intentionally deferred without weakening this architecture:

- the evaluated cross-encoder and runtime used by Layer 4;
- default model and thinking-level profiles for specialist roles;
- PDF extraction and richer document formats;
- multiple corpus profiles;
- durable trace retention and pruning policy;
- packaging beyond a development checkout;
- general-knowledge permission, which remains disabled unless separately designed and approved.

These decisions must preserve the contracts, failure policy, privacy boundaries, and layered delivery defined here.

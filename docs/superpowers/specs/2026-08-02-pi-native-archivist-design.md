# Pi-Native Archivist Design

**Origin date:** 2026-08-02

**Current revision:** 2026-08-05

**Status:** Approved and authoritative as revised

**History:** This document originated as the 2026-08-02 whole-system design. The 2026-08-05 revision incorporates the approved natural-query-completion design and defines the baseline for future Layer 2 durable ingestion.

**Target:** The current TypeScript Archivist application, its completed Layer 1 contract, and the approved direction for later layers

## 1. Summary

Archivist is a dedicated application for asking closed-world questions about a private Markdown and text corpus through Pi's terminal interface. It embeds Pi through the TypeScript SDK and installs an `archivist` command. It is not a normal project-local Pi extension.

Layer 1 is implemented. It imports files into Archivist-managed storage, creates OpenAI embeddings, stores vectors and chunks in embedded LanceDB, tracks documents in SQLite, and returns bounded, run-scoped evidence. A corpus query completes as normal assistant prose. The live Pi path does not require a final-answer tool, does not validate or rewrite the assistant's prose, and does not inject a follow-up message.

TypeScript owns application configuration, managed-corpus lifecycle, schemas, retrieval policy, evidence authorization, redaction, and traces. Pi owns conversation, model execution, standard tools, sessions, and the terminal interface. Original files are copied into managed storage during import; successful import does not leave the corpus dependent on the original path.

Archivist is closed-world for corpus claims. User assertions and model memory are not corpus evidence, and there is no general-knowledge fallback when corpus evidence is absent or retrieval fails. Retrieval and storage boundaries fail closed. Normal assistant prose is governed by the bundled policy rather than by an active application-level final-answer validator.

Layer 2 is future work. It is limited to durable storage, ingestion, integrity, recovery, and corpus administration. It preserves the current query contract.

## 2. Goals

1. Provide a dedicated Pi terminal application through the `archivist` command.
2. Keep Archivist's Pi credentials, model configuration, sessions, instructions, and private application state isolated from normal Pi discovery.
3. Import and own managed copies of Markdown and text documents.
4. Use OpenAI as the embedding provider while keeping registry, vectors, managed sources, and traces local unless a later design says otherwise.
5. Use SQLite for authoritative document state and embedded LanceDB for local vector storage and search.
6. Preserve a strict closed-world evidence policy with no general-knowledge fallback.
7. Keep retrieval failure distinct from a successful search with no evidence.
8. Return bounded evidence with opaque query-run and evidence identifiers.
9. Keep important boundaries structured, redacted, testable, and replaceable.
10. Deliver later capabilities in layers without silently changing the current public query flow.
11. Make Layer 2 ingestion and administration durable without expanding into query intelligence or answer synthesis.
12. Eventually recover useful query-quality and grounding behavior from Archivist v2 without porting its Python implementation line by line.

## 3. Non-goals

1. Running Archivist as a normal Pi extension.
2. Reusing normal Pi credentials, settings, models, sessions, extensions, skills, prompts, or project context through implicit discovery.
3. Treating the four standard Pi tools as corpus storage APIs or allowing corpus APIs to reveal managed private paths.
4. Preserving the old Python CLI or APIs.
5. Using Chroma or a Python worker in the current architecture.
6. Keeping managed documents linked to their original import paths.
7. Supporting PDF extraction or richer formats in Layer 1 or Layer 2.
8. Supporting multiple corpus profiles in Layer 1 or Layer 2.
9. Providing general model knowledge when corpus evidence is insufficient.
10. Claiming that current normal assistant prose receives deterministic claim or citation validation.
11. Adding query expansion, reranking, specialist synthesis, grounding review, document cards, or durable query history in Layer 2.
12. Providing rollback or retained document-version history in Layer 2.
13. Reading an existing `heading-v1` corpus through a compatibility mode or migrating it implicitly.
14. Claiming complete Archivist v2 replacement or quality parity from the early layers.

## 4. System principles

- **Pi is the interface and model runtime.** It provides conversation, streaming, providers, model selection, standard tools, and sessions.
- **TypeScript owns product policy.** Configuration, corpus state transitions, retrieval rules, evidence authorization, redaction, and traces live in TypeScript.
- **Managed sources are authoritative.** After import, the managed copy is the source of truth.
- **Closed-world answers use corpus evidence.** User text and model memory never become corpus evidence, and there is no general-knowledge fallback.
- **Retrieval fails closed.** A fingerprint mismatch, integrity uncertainty, embedding failure, registry failure, or vector-search failure cannot be presented as successful absence of evidence.
- **Public completion is normal prose.** The live Pi path neither requires a public final-answer tool nor rewrites the final assistant message.
- **Capabilities enforce corpus boundaries.** Corpus tools use validated requests, opaque identifiers, active-ready filtering, bounded reads, and redacted output.
- **Standard tools are acknowledged.** `read`, `bash`, `edit`, and `write` provide broader local-machine access from the launch working directory; they are not described as unavailable or as a hard privacy sandbox.
- **Every important application boundary is structured.** TypeBox schemas validate corpus tools, stored records, trace events, and future isolated role inputs and outputs.
- **Retrieval policy is deterministic code.** Prompts do not define vector limits, active-version filtering, evidence-read limits, deadlines, or search-budget accounting.
- **Every layer remains usable.** Later work preserves established interfaces unless an explicit later design approves a public behavior change.
- **No silent fallback.** Archivist never silently changes credentials, providers, models, evidence sources, fingerprints, or answer policy.
- **Private values stay out of normal output.** Credentials, vectors, raw hashes, private exceptions, and original or managed paths are redacted from corpus-tool output and traces.

## 5. Top-level architecture

```text
User
  |
  v
Dedicated Archivist application (TypeScript + Pi SDK)
  |- isolated Archivist Pi configuration and sessions
  |- bundled versioned operating policy
  |- four standard Pi tools
  |- six current corpus tools
  |- TypeBox schemas and semantic validators
  |- document import and registry
  |- search service and evidence authorization
  |- process-local retrieval traces
  `- normal Pi assistant-message completion
  |
  +--> conversational provider selected in isolated Pi settings
  +--> OpenAI embeddings API
  |
  v
Managed local corpus
  |- managed source copies
  |- LanceDB chunk table
  `- SQLite document registry
```

The current corpus is named `default`. Profile-management commands are deferred, but the state layout leaves room for future isolated profiles.

Dormant direct-application modules for answer schema validation, citation validation, answer publication, and deterministic rendering remain in the repository. They are not connected to the live Pi completion path. Later layers may reuse or redesign them only under an explicit later synthesis and grounding design.

## 6. Application and state layout

The default application home is `~/.archivist`. Tests and development may override it with an absolute `ARCHIVIST_HOME`.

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
         `- history.sqlite3        # reserved for a later durable-history layer
```

Sensitive files and directories use restrictive permissions where the platform supports them.

Archivist does not automatically discover resources from:

- `~/.pi/agent`;
- project-local `.pi` directories;
- ambient `AGENTS.md` files;
- normal Pi extensions, skills, prompts, or themes.

The application loads its versioned main-agent policy directly from `resources/main-agent/AGENTS.md`.

## 7. Dedicated Pi runtime and active tools

Running `archivist` opens Pi's interactive terminal experience through the Pi SDK. Archivist constructs isolated model, settings, credential, resource, and session boundaries rooted under `<ARCHIVIST_HOME>/pi`. Bare `archivist` uses the exact provider, model, and thinking defaults from the isolated settings file. It has no model-selection CLI flags and no ambient normal-Pi fallback.

Layer 1 intentionally retains stock Pi host behavior, including built-in commands, shell mode, keybindings, optional logging, sharing or export actions, and live model or thinking controls. The isolation claims apply to application-loaded resources, managed corpus APIs, automatic configuration discovery, and credential fallback. They do not claim that the stock host or its standard tools form an operating-system sandbox.

There are ten active tools:

**Four standard Pi tools**

- `read`
- `bash`
- `edit`
- `write`

**Six corpus tools**

- `ingest_documents`
- `list_documents`
- `inspect_document`
- `search_corpus`
- `read_evidence`
- `corpus_status`

The standard tools operate from the directory where Archivist was launched and can access local files according to the host process's permissions. Corpus tools remain the only supported interface to managed corpus records, opaque document identities, vector search, and run-scoped evidence. Their output never intentionally reveals internal managed paths.

`submit_grounded_answer` is a historical tool name and is not active. Old sessions containing calls or results for it remain readable, but a resumed session cannot make a new call because no active tool definition exists.

A normal assistant message is a valid completion. Archivist does not require a tool result to publish the response, does not queue a synthetic user message, and does not replace the response with a generated correction. Browser, print, JSON, and RPC views retain Pi's normal representation of assistant messages.

A valid `ingest_documents` execution is terminal at the Pi tool boundary: its completed report, including a handled service failure report, ends that agent turn. This prevents an import operation from flowing directly into unrelated follow-up tool use. Input rejected before execution and cancellation retain their normal error behavior.

## 8. Credential and model isolation

Archivist uses only its own Pi files:

```text
<ARCHIVIST_HOME>/pi/auth.json
<ARCHIVIST_HOME>/pi/models.json
<ARCHIVIST_HOME>/pi/settings.json
```

Normal Pi credentials and project configuration are never implicit fallbacks. Process environment variables are not implicit Archivist credentials. Setup occurs through Archivist's isolated login and model flow.

OpenAI embeddings require a literal OpenAI API-key credential in Archivist's isolated credential store. ChatGPT or Codex OAuth does not authorize embeddings. Missing embedding authorization produces `ARCHIVIST_EMBEDDING_AUTH_REQUIRED` and does not trigger another credential source.

Conversation uses Pi's provider system. Missing authentication, an unavailable configured model, or an incompatible thinking level stops the affected operation without selecting a substitute. Embedding settings are infrastructure settings and are separate from conversational model settings.

## 9. Current Layer 1 managed import

Layer 1 supports one-time import of UTF-8 Markdown and plain text. Archivist does not watch or rescan an original path after successful import.

### 9.1 Import flow

```text
request -> validate -> stage managed copy -> register pending version
        -> normalize -> heading-v1 chunk -> embed -> index -> verify
        -> finalize managed source -> activate ready -> terminal report
```

The service:

1. validates request shape, path containment, supported file type, file count, and size limits;
2. requires confirmation for a large or ambiguous batch;
3. creates opaque document and version identities;
4. copies input into a temporary managed location;
5. computes a content hash and writes a pending registry version;
6. normalizes canonical newlines from the managed copy;
7. creates section-aware `heading-v1` chunks with source coordinates;
8. embeds chunk text through OpenAI in bounded batches;
9. writes versioned chunk rows to LanceDB;
10. verifies expected chunk IDs and the current fingerprint;
11. finalizes the managed source;
12. marks the version ready and active; and
13. returns a redacted imported, skipped, confirmation-required, or failed result.

Only active ready versions are searchable. Zero chunks is an explicit `ARCHIVIST_ZERO_CHUNKS` failure.

Layer 1 best-effort compensation marks a failed pending version, deletes its index rows and managed source, and discards never-active metadata. Layer 1 does not claim durable restart recovery for an interrupted import or cleanup.

### 9.2 Current chunking

Layer 1 uses `heading-v1`:

- Markdown headings are preferred boundaries;
- target size is 1,800 characters;
- overlap is 0 characters;
- canonical newline normalization is stable;
- character and line coordinates are retained for every chunk.

Fenced code and Markdown tables are not yet guaranteed atomic. That guarantee belongs to Layer 2's `markdown-atomic-v2` format.

### 9.3 Current identity and replacement behavior

A logical document has an opaque document ID. An import attempt has an opaque version ID. Chunk IDs are deterministic within a version. The replacement key is the Unicode-normalized, case-folded source basename, so equal normalized basenames refer to the same logical document even when original directories differ.

Importing identical content skips only after the active managed copy and index pass verification. Importing changed content under the same replacement key can request confirmation, but Layer 1 then returns `ARCHIVIST_REPLACEMENT_NOT_AVAILABLE`. Safe replacement is Layer 2 work.

## 10. Current Layer 1 registry and vector storage

SQLite is authoritative for logical document identity, versions, active-version selection, and lifecycle state. A repository interface hides the concrete SQLite driver.

Logical document records include:

```text
documents
- document_id
- normalized_name
- display_name
- active_version_id
- created_at
- updated_at
```

Version records include:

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

Current states follow the implemented ingestion sequence:

```text
pending -> copied -> chunking -> embedding -> indexed -> ready
     \-----------------------------------------------> failed
```

The LanceDB chunk table stores row, document, version, and chunk IDs; complete chunk text; embedding vector; heading path; source character and line coordinates; content hash; chunking version; and index fingerprint.

Rows for a pending version do not overwrite active rows. Search obtains the registry's active versions and filters vector hits to those versions before issuing evidence. The registry display name is authoritative; heading text is not used as a document name.

SQLite and LanceDB do not share a transaction. Layer 1 uses versioned rows, state checks, verification, and compensation, but it does not claim cross-store atomicity or complete crash recovery.

## 11. Current fingerprint contract

`profile.json`, registry records, and LanceDB metadata carry a versioned fingerprint covering:

- embedding provider and exact model;
- vector dimensions;
- normalization policy;
- distance metric;
- embedding implementation version;
- chunking algorithm and version;
- target chunk size;
- overlap policy; and
- application schema version.

Layer 1 uses OpenAI `text-embedding-3-small`, 1,536 float dimensions, explicit L2 normalization, cosine similarity, `heading-v1`, target 1,800 characters, overlap 0, and schema version 1.

A mismatch blocks search and indexing. Archivist does not mix incompatible vectors or silently rebuild. Layer 1 offers inspection and redacted status but no supported destructive repair.

## 12. Current public query contract

### 12.1 Normal completion

A corpus request may use search and evidence tools, then ends with one normal assistant response. The model may refine its query while allowance remains. No component asks for a second answer or injects another user message.

The assistant is responsible for its prose. The bundled closed-world policy requires corpus claims to rely on issued evidence and forbids model memory or user assertions as corpus evidence. Archivist does not currently inspect every final claim, validate every final quote, or transform the assistant message. A response without retrieval is appropriate only when it makes no corpus factual claim, for example to request clarification or explain that no supported answer was obtained.

### 12.2 Three-valid-search public ceiling

Each real user-role message starts an allowance of three valid `search_corpus` calls. Session replacement also resets the allowance. This is a ceiling, not a target: no component encourages use of all three calls.

The gate follows these rules:

- a request rejected before valid tool input does not consume the allowance;
- each valid invocation consumes a slot atomically before asynchronous retrieval starts;
- a retrieval failure consumes its slot;
- concurrent calls cannot exceed the same three-call ceiling;
- an allowed call creates a new query run and invokes one bounded service-level retrieval attempt;
- a fourth valid call does not invoke retrieval and returns `ARCHIVIST_SEARCH_LIMIT` with safe used and limit counts;
- a limit result does not inject advice, a correction, or a follow-up message.

This specification records the current visible behavior; any change to its disclosure requires its own design.

Each successful or retrieval-error result begins with safe public control data:

```text
Search N of 3
Query Run ID: run_...
```

Successful evidence entries include:

```text
Evidence ID: ev_...
<display name>
<heading>
<complete chunk text>
```

The same search ordinal, query-run ID, and evidence IDs are available in structured tool details. Query-run and evidence IDs are opaque and safe to show. A retrieval failure reports only its allowlisted public code and budget position, not private exception data.

### 12.3 Per-search limits

Every allowed public call creates a separate bounded query run with the current limits:

- at most 12 vector candidates requested;
- at most 8 complete exact evidence chunks returned after active-ready filtering;
- at most 8 explicit `read_evidence` operations for that run;
- a 120-second query deadline, excluding explicit user interaction; and
- no aggregate evidence-character limit.

The 1,800-character target is not a hard chunk maximum in future formats, and the search limit is a result-count bound rather than a character budget. Layer 1's service policy permits a single bounded vector-search operation inside each query run. The three-call public allowance therefore creates up to three independent query runs; it does not make one run perform repeated vector searches.

### 12.4 Search response discriminant

The current search service returns exactly this discriminated result family:

```typescript
type SearchResponse =
  | {
      kind: "success";
      queryRunId: QueryRunId;
      results: readonly SearchResult[];
    }
  | {
      kind: "retrieval_error";
      queryRunId: QueryRunId;
      results: readonly [];
      error: StableError;
    };
```

A successful empty result is `kind: "success"` with `results: []`. It means search completed but found no usable active evidence. It is not a retrieval error and must not be converted into one.

### 12.5 Run-scoped evidence

Every service search creates a query-run ID. Every returned evidence ID is scoped to that run. Evidence records retain document, version, chunk and source-span identity; bounded text; display metadata; and retrieval score data used internally.

`read_evidence` requires both `queryRunId` and `evidenceId` and rejects:

- an unknown run;
- an unknown evidence ID;
- an evidence ID from another run;
- arbitrary paths;
- reads beyond the run's limit; and
- evidence that was not issued by that query run.

Only active-ready vector hits are issued. Managed and original paths, hashes, vectors, and scores are not included in the model-facing evidence rendering.

## 13. Current trace lifecycle

Layer 1 traces are process-local. The search service starts a trace when it creates a query run and records retrieval events. The live Pi search-tool boundary finishes that trace once the final tool result is known; it does not wait for an assistant answer.

The required live mappings are:

| Search-tool outcome | Trace status | Terminal event |
| --- | --- | --- |
| successful result delivered | `retrieval_complete` | `query_completed` |
| retrieval failure delivered | `retrieval_error` | `query_failed` |
| cancellation prevents delivery after run creation | `retrieval_cancelled` | `query_cancelled` |

Cancellation before query-run creation has no query trace. Cancellation checked after the search service returns cannot be reported as success; it closes an unfinished created run as cancelled.

`ProcessTraceStatus` accepts both `QueryTraceStatus` and the dormant `AnswerStatus` values. Live Pi retrieval uses only the three query statuses above. Answer-oriented statuses and events remain for historical records, direct-application tests, and future redesign work; they do not mean that answer publication is active.

Trace rendering allowlists safe event names, stable public codes, counts, booleans, and elapsed times. It excludes question text, evidence text, credentials, vectors, raw hashes, paths, and private exceptions from normal diagnostics.

## 14. Dormant grounded-answer application modules

The repository retains the TypeBox `GroundedAnswer` schema and direct-application validation modules:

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

These modules can validate structure, evidence ownership, exact quote occurrence, claim-free error states, and application-generated line references. The citation validator, publication service, and deterministic renderer are dormant direct-application modules. Their focused unit tests remain useful.

They are not on the live Pi completion path. In particular:

- the public agent does not submit this shape;
- normal assistant prose is not accepted or rejected by these validators;
- no renderer replaces the assistant's prose;
- no failed validation generates a synthetic correction; and
- no answer status closes a live search trace.

The schema is retained as an implementation asset, not as the current user-facing answer contract. Any future use for public synthesis, grounding, repair, or rendering needs an explicit later design. Historical sessions and traces that contain the former final-answer tool or answer-oriented events remain readable.

## 15. Layer 1 failure policy

Required retrieval and corpus-integrity stages fail closed:

- embedding failure returns `kind: "retrieval_error"`;
- registry or LanceDB search failure returns `kind: "retrieval_error"`;
- a deadline failure returns a public deadline code inside `kind: "retrieval_error"`;
- fingerprint mismatch blocks search and indexing;
- active-version or row-integrity uncertainty prevents the affected evidence from being issued;
- missing isolated embedding authorization stops embedding work;
- zero-chunk import fails rather than creating a ready document.

A successful empty search remains a successful retrieval with no evidence. It is distinct from all infrastructure failures.

The public tool boundary exposes only allowlisted stable codes and safe counts. Unknown internal errors become `ARCHIVIST_TOOL_FAILED`. It never prints private exception text, database row IDs, vectors, scores, credentials, hashes, original paths, or managed paths.

The live runtime does not generate an abstaining replacement message when the assistant's prose is weak or unsupported. The closed-world instruction still prohibits fallback to model memory; enforcement of standard-tool and model behavior is a policy boundary, while corpus retrieval, evidence authorization, and redaction remain code boundaries.

## 16. Privacy and trust boundaries

- Archivist-managed corpus state and sessions live under `ARCHIVIST_HOME`.
- Corpus tools use opaque document, version, query-run, and evidence identities.
- Corpus-tool output and traces do not intentionally reveal original paths, managed paths, credentials, raw hashes, vectors, scores, or private exceptions.
- `ingest_documents` is the corpus boundary that accepts user filesystem paths and validates them before copying.
- OpenAI receives imported chunks for embedding.
- The conversational provider receives evidence returned into the active Pi session and any local data the model or user accesses through standard Pi tools.
- The four standard tools provide broad local-file and shell capabilities under the host process's permissions. This is an accepted Layer 1 capability, not a managed-corpus privacy guarantee.
- Archivist does not automatically expose internal corpus paths through those tools, does not load ambient Pi resources, and does not fall back to ambient credentials.
- A user can explicitly direct standard tools to local paths. Users must therefore treat the selected model and stock Pi host as trusted for the local files available to the process.
- Hosted specialist roles, when later introduced, receive only their validated role input and selected evidence; they do not inherit public-session tools.
- General model knowledge remains unavailable as a substitute for corpus evidence.
- Infrastructure failure never relaxes the closed-world policy.

## 17. Current module boundaries

```text
src/
|- app/          application assembly and health checks
|- bin/          archivist command entry point
|- config/       isolated layout, settings, profile, and fingerprints
|- domain/       canonical TypeBox schemas, identifiers, and interfaces
|- documents/    import requests, managed sources, normalization, and chunking
|- embeddings/   OpenAI and deterministic fake embedding adapters
|- storage/      SQLite registry and LanceDB adapters
|- retrieval/    bounded search service and active-ready filtering
|- evidence/     run authorization plus dormant citation/publication/render modules
|- trace/        process-local trace store and safe rendering
`- pi/           isolated runtime, active corpus tools, search gate, and resources
```

Domain code does not import Pi or LanceDB directly. Provider and storage details remain behind interfaces. The live path is:

```text
Pi search tool -> SearchService -> embeddings/index/registry
               -> run evidence store -> redacted tool result
               -> trace completion at the Pi tool boundary
```

The dormant path is direct application code under `evidence/`; it is not registered as a Pi tool or coordinator completion flow.

## 18. Layer 2 scope: durable ingestion and administration

Layer 2 is future work. It changes storage and ingestion behavior only. It preserves the current public query contract, normal assistant prose completion, `SearchResponse` discriminant, active-ready filtering, per-search limits, evidence authorization, redaction, and live trace mappings.

Layer 2 includes:

- persisted lifecycle stages, active-version pointers, cleanup intent, and rebuild-operation state;
- safe confirmed replacement;
- `markdown-atomic-v2` chunking;
- fingerprint agreement plus exact chunk identity/count, canonical non-vector payload digest, and vector verification before activation, recovery activation, rebuild completion, and candidate evidence issuance;
- local-only startup recovery bounded to 25 incomplete versions and 25 cleanup records;
- durable idempotent cleanup;
- readiness reporting through `corpus_status`; and
- confirmed `remove_documents` and `rebuild_corpus` that terminate the agent turn after execution.

Layer 2 excludes query expansion, ranking changes, answer synthesis, citation repair, grounding review, durable query history, and changes to how a public assistant response completes.

## 19. Layer 2 durable lifecycle

SQLite remains authoritative. LanceDB and managed source storage remain separate stores, so Layer 2 does not claim a cross-store transaction. It obtains correctness from immutable version identities, persisted lifecycle stages, active-version pointers, cleanup intent, rebuild-operation state, atomic SQLite pointer changes, idempotent operations, and bounded recovery.

A document version advances through durable stages:

```text
pending -> copied -> chunking -> embedding -> indexed -> ready
     \-------------------------------------------------> failed
```

Each transition is persisted only after its stage output is durable. The Layer 2 registry remains schema2. Durable records retain enough document and version identity, fingerprint, expected chunk count, exact chunk/row identity, and the canonical non-vector payload digest to verify activation and to resume a stage safely or fail it safely. A stage can be retried only when those durable inputs and prior output identity prove retry is safe. Otherwise recovery marks the version failed and schedules safe cleanup.

Only a ready version selected by the document's active-version pointer is searchable.

## 20. Layer 2 `markdown-atomic-v2`

Layer 2 introduces one required chunking fingerprint:

```text
chunking version: markdown-atomic-v2
target characters: 1800
overlap characters: 0
```

Its rules are:

1. canonical newline normalization remains deterministic;
2. headings remain preferred semantic boundaries;
3. fenced code blocks are indivisible;
4. Markdown tables are indivisible;
5. ordinary prose can be split deterministically near the 1,800-character target;
6. adjacent chunks do not overlap; and
7. an indivisible fenced block or table may exceed 1,800 characters rather than being split.

The target is not a maximum. Oversized indivisible blocks are allowed and remain one complete evidence chunk. Character and line coordinates continue to refer to the normalized managed source.

The chunker name and all parameters are part of the corpus fingerprint. `heading-v1` and `markdown-atomic-v2` rows can never be searched together.

## 21. Layer 2 exact integrity verification

Before activation, Layer 2 verifies the durable version records and all relevant stores.

### 21.1 Fingerprint verification

The profile, registry, and LanceDB metadata must agree on the exact fingerprint. A partial or semantically similar match is not accepted.

### 21.2 Identity verification

For the pending version, verification requires the expected and actual chunk counts to be equal and the exact expected chunk and row identities to exist once each, with no unexpected row for that version. The managed source must agree with the persisted version identity.

### 21.3 Canonical non-vector payload digest

Each persisted expected identity is `{ chunkId, rowId, payloadDigest }`. `payloadDigest` is the lowercase 64-hex SHA-256 digest of a canonical JSON array containing, in this exact order: row ID, document ID, version ID, chunk ID, content hash, chunking version, index fingerprint, heading path, complete chunk text, character start/end, and line start/end. These are all non-vector indexed payload fields. Vectors, scores, and distances are explicitly excluded; no vector digest exists.

The expected digest is persisted with the identity and recomputed from the stored row before activation, local recovery activation, confirmed rebuild completion, and candidate evidence issuance. Any mismatch fails closed. Corrupted payload never produces partial evidence: search returns `kind: "retrieval_error"`, `results: []`, zero issued evidence, and the stable `ARCHIVIST_RETRIEVAL_FAILED` error.

### 21.4 Vector verification

Every expected chunk has exactly one vector attached to its row. Vector dimensions must be exact, every component finite, and the required normalization must hold. Missing, duplicate, extra, or malformed vector rows fail verification.

Verification failure cannot activate the version. It records a stable public failure code and leaves the prior active version unchanged.

## 22. Layer 2 safe replacement

Replacement requires explicit confirmation. The old active-ready version remains searchable while a new immutable version is built and verified. Only after verification succeeds may one SQLite transaction mark the replacement ready, switch the active-version pointer, and record durable cleanup intent for the superseded version.

A crash before that activation transaction leaves the old version active. A crash after it leaves the new version active with cleanup that recovery can finish. Search never intentionally sees a half-built version.

The superseded version exists only as temporary cleanup state. Cleanup deletes its vector rows first, then its managed source, then eligible registry metadata, persisting progress after each boundary. Layer 2 provides no rollback command and retains no version history after cleanup succeeds.

Once activation commits, the replacement is successful even if immediate cleanup fails. The operation reports success with a safe cleanup-pending indication, and `corpus_status` remains `recovering` until idempotent cleanup completes.

## 23. Layer 2 durable removal and cleanup

`remove_documents` is a new confirmed corpus tool. It accepts opaque logical document identities, shows only safe confirmation information, and performs no deletion without explicit confirmation.

Confirmed removal atomically makes the selected document inactive and records durable cleanup intent before external deletion begins. Search stops issuing its rows after the transaction. Cleanup then removes vector rows, removes the managed source, verifies absence, and finally removes eligible registry metadata, persisting progress after each boundary.

Cleanup operations are idempotent:

- an already absent row or source is treated as completed work;
- partial progress is stored durably;
- retries never reactivate a document;
- cleanup is bounded per startup and per command; and
- unrelated active-ready documents remain available unless corpus-wide integrity is uncertain.

Failed cleanup is visible through redacted health state and can be retried. It does not expose private paths or silently discard the cleanup record.

## 24. Layer 2 existing-corpus rebuild rule

An existing `heading-v1` corpus is incompatible with Layer 2. Layer 2 must block normal search and indexing for that corpus until an explicit, confirmed `rebuild_corpus` succeeds.

There is:

- no compatibility search mode;
- no mixed `heading-v1` and `markdown-atomic-v2` operation;
- no implicit migration on startup, import, search, or status;
- no automatic destructive rebuild; and
- no switch to the new fingerprint before verification succeeds.

Inspection, redacted status, confirmed removal, and confirmed rebuild remain available while blocked.

`rebuild_corpus` is the second new corpus tool. An unconfirmed legacy preview may disclose only a count and warning for never-active legacy incomplete attempts; it never exposes their identities or storage details. After explicit confirmation, one `BEGIN IMMEDIATE` transaction may consume only exact-v1, never-active nonterminal attempts: it rejects current-v2 incomplete work, existing cleanup, and a running rebuild; marks each approved legacy attempt failed; records its cleanup; and establishes the running rebuild fence. The service completes those authorized cleanup records in vector, source, metadata order before resetting index data or reading rebuild sources. A cleanup failure fails the rebuild and retains both the cleanup record and fence. It then rebuilds the single existing index target in place from authoritative managed sources, verifies each rebuilt row's expected identity and canonical non-vector payload digest before rebuild completion, and permits search only after the rebuilt corpus verifies successfully. Search remains blocked throughout the operation. A missing profile may be repaired after target verification through exclusive no-clobber publication with file and parent-directory `fsync`. A malformed existing profile fails closed and remains byte-for-byte untouched; the user must manually move or remove it before a fresh confirmed rebuild may create the now-missing profile. A valid v1 profile follows the secure validated expected-fingerprint replacement path. If rebuilding fails or is interrupted, active-ready authoritative managed sources remain available and the corpus stays blocked until a fresh explicit confirmation starts another rebuild. Startup never resumes or continues a rebuild operation that changes index target data.

## 25. Layer 2 bounded startup recovery

Startup examines at most 25 incomplete versions and 25 cleanup records per launch. It performs no embedding or other provider call. When all stores already agree on v2 and no rebuild operation exists, it may locally verify the source-derived identities and canonical non-vector payload digests, finalize, and activate a fully indexed version. It marks earlier or unsafe never-active stages failed and records cleanup rather than repeating chunking or embedding.

Startup may resume durable cleanup created by completed activation or removal, and may finish cleanup already authorized by a confirmed rebuild. It cannot schedule new legacy failure transitions, or resume or continue a rebuild operation that changes index target data. In legacy, blocked, or rebuild state it performs only that idempotent cleanup and never activates incomplete work. A failed or interrupted rebuild remains blocked until a fresh explicit confirmation starts another rebuild. Startup never performs an implicit migration, broad destructive cleanup, or rebuild. Work beyond either 25-item bound remains durable and visible through health reporting.

A `recovering` corpus may search verified active-ready versions, but it cannot start a new import. A `blocked` corpus cannot search or import.

## 26. Layer 2 status and administration surface

Layer 2 expands the existing `corpus_status` tool to report only a readiness value of `ready`, `blocked`, or `recovering`; safe counts needed to explain outstanding work; and stable public codes. It does not report paths, hashes, vectors, evidence text, credentials, private database identities, or exception text.

Layer 2 adds only these corpus tools:

- `remove_documents`
- `rebuild_corpus`

An unconfirmed preview is nonterminal. After a confirmed removal or rebuild begins, cancellation cannot roll back committed storage work, so the tool reports the actual service outcome and terminates the agent turn on success or handled failure. Invalid input and cancellation before execution remain nonterminal.

The Layer 2 tool count is therefore eight corpus tools plus the same four standard Pi tools, for twelve active tools total.

## 27. Future query intelligence and specialist roles

Layers after Layer 2 require their own explicit designs. They may add query distillation, conditional expansion, reranking, evidence selection, isolated synthesis, semantic grounding review, document cards, durable history, and evaluation. They must preserve closed-world restrictions, bounded work, safe fallbacks, and clear retrieval-error semantics.

A future shared `RoleRunner` may execute a specialist in an isolated in-memory Pi session:

```typescript
interface RoleRunner {
  run<Input, Output>(
    role: RoleName,
    input: Input,
    options?: RoleRunOptions,
  ): Promise<RoleResult<Output>>;
}
```

A specialist session may receive a versioned prompt, TypeBox-validated input, selected evidence, a configured model and thinking level, and only its role-specific structured output tool. It must not inherit filesystem, shell, corpus, or public-conversation tools. Role-specific structured submission is allowed only inside such isolated specialist sessions.

That internal pattern does not reinstate a required public final-answer tool. Any future synthesis, citation repair, grounding gate, regeneration, or custom rendering for the public response requires a separate approved design that explains how it coexists with normal public prose completion. Until then, specialist and grounding descriptions are architectural direction, not active user-facing gates.

Expected later layers are:

### Layer 3: query intelligence

- structured query distillation in an isolated role;
- an initial evidence gate;
- exactly five alternate queries only when evidence is weak or absent;
- bounded concurrent retrieval;
- preservation of valid base results;
- versioned score fusion;
- full document/version/chunk/span identity merging; and
- deterministic near-duplicate removal.

### Layer 4: ranking

- a diversified candidate pool;
- an evaluated cross-encoder reranker;
- safe fallback to valid vector order;
- deterministic per-document limits;
- post-rerank evidence assessment; and
- bounded MMR selection.

The reranker and model are selected by the Layer 4 design and evaluation rather than fixed here.

### Layer 5: isolated synthesis research

- isolated answer-synthesis and weak-evidence roles;
- structured citation-repair output inside specialist sessions;
- role-specific model configuration; and
- usage, cost, and latency accounting.

Layer 5 must explicitly design whether and how specialist output affects normal assistant prose. It cannot silently activate the dormant publication or renderer modules.

### Layer 6: grounding research

- claim extraction;
- supported, refuted, and not-in-context verdicts;
- reviewer evidence validation;
- bounded regeneration; and
- explicit abstention policy.

Layer 6 must define a new public integration contract before grounding review can gate a user-visible response. Reviewer failure never unlocks model-memory fallback.

### Layer 7: document cards

- structured document summaries in a separate table;
- raw, summary, and hybrid retrieval;
- best-effort card generation and repair; and
- raw chunk availability when a card branch fails.

### Layer 8: operations and evaluation

- durable query history and traces;
- trace explanation;
- retrieval and grounding fixtures;
- cost, latency, and quality reports;
- opt-in real-provider evaluations; and
- packaging and privacy hardening.

## 28. Query-quality invariants for later layers

Later query-quality work must retain these invariants:

- each distinct query is embedded once per attempt and reuses its vector;
- base-query results survive failed or unhelpful expansion;
- candidates merge by full document, version, chunk, and source-span identity;
- the best attributable score is retained;
- score normalization and fusion use one documented versioned algorithm;
- near-duplicate text is removed deterministically;
- candidate, rerank, per-document, evidence, time, and retry budgets are finite;
- evidence diversity uses a deterministic per-document cap and MMR policy;
- infrastructure failure remains distinct from genuine absence of evidence; and
- optional reranker or document-card failure preserves valid raw retrieval.

These rules do not change Layer 2's storage-only scope.

## 29. Testing strategy

### 29.1 Current Layer 1 unit tests

Layer 1 tests cover:

- TypeBox schemas and semantic validators, including dormant answer modules;
- newline normalization and `heading-v1` boundaries;
- source character and line coordinates;
- stable IDs and replacement-key normalization;
- fingerprint comparison;
- document state transitions and import compensation;
- per-run retrieval and evidence-read limits;
- the three-call public search gate, including parallel calls and reset boundaries;
- active-ready filtering and display-name selection;
- run-scoped evidence authorization;
- `SearchResponse` success and retrieval-error branches;
- successful empty retrieval;
- process trace construction, terminal mappings, and safe rendering; and
- public-code allowlisting and redaction.

### 29.2 Current Layer 1 integration and runtime tests

Tests use temporary Archivist homes and fake provider boundaries. They prove:

- managed import and duplicate-content skip;
- changed-content replacement remains unavailable in Layer 1;
- zero-chunk and failed-import behavior;
- LanceDB indexing, filtering, verification, and deletion;
- registry and LanceDB disagreement fails closed;
- fingerprint mismatch blocks search and indexing;
- retrieval failure remains distinct from success with no evidence;
- isolated Pi resource and credential discovery;
- missing embedding authorization has no fallback;
- exactly ten active tools are present;
- a searched normal assistant response completes without a queued follow-up;
- the historical final-answer tool is absent from active runtime tools and bundled policy;
- three valid sequential calls are allowed and a fourth returns `ARCHIVIST_SEARCH_LIMIT` without retrieval;
- parallel calls cannot exceed three service invocations;
- a real user message and session replacement reset the allowance;
- invalid tool input does not consume the allowance;
- output includes safe search ordinal, query-run ID, and evidence IDs;
- successful, failed, and cancelled live traces close with the required status/event pairs;
- historical session fixtures with old final-answer calls remain readable; and
- valid ingestion execution is terminal.

### 29.3 Required Layer 2 tests

Layer 2 adds focused tests for:

- every durable lifecycle transition and illegal transition;
- deterministic `markdown-atomic-v2` output;
- fenced-code and table atomicity;
- oversized indivisible blocks;
- zero overlap and stable source coordinates;
- exact cross-store fingerprint agreement;
- missing, duplicate, extra, or malformed vector rows;
- canonical non-vector payload digest coverage and exact persisted-digest verification;
- corrupted payload before activation, recovery, rebuild completion, and candidate evidence issuance, with zero evidence and stable failure;
- safe replacement failure before activation;
- atomic active-pointer switch plus durable cleanup intent;
- restart before and after activation;
- vector-then-source-then-metadata cleanup with persisted idempotent progress;
- replacement success with a safe cleanup-pending result after committed activation;
- fixed 25-version and 25-cleanup recovery bounds with work remaining;
- no provider calls during startup recovery;
- local activation only for fully indexed, verified v2 work;
- verified active-ready search but no new import while recovering;
- blocked `heading-v1` search and indexing;
- no implicit migration or automatic rebuild;
- interrupted rebuild remains blocked and cannot continue at startup without fresh confirmation;
- safe preview, confirmed cleanup, restart, active-pointer, and race behavior for never-active schema-1 incomplete attempts;
- successful confirmed rebuild;
- confirmed removal and cancellation before confirmation;
- truthful completed administration results when cancellation arrives after work starts;
- terminal confirmed administration and nonterminal previews;
- `corpus_status` readiness, safe-count, stable-code, and redaction behavior;
- exactly twelve Layer 2 active tools; and
- no change to the current public query, evidence, redaction, or trace contracts.

### 29.4 Network policy

Ordinary tests never contact OpenAI or another provider. They use deterministic fake embeddings and fake role outputs.

Real-provider connectivity or evaluation is explicit and opt-in because it transmits fixture text, consumes API credits, and can vary with provider or network behavior.

## 30. Layered delivery

### Layer 1: current secure corpus vertical slice

- installable `archivist` command;
- dedicated Pi SDK runtime with isolated application configuration;
- four standard Pi tools and six corpus tools;
- managed Markdown and text import;
- `heading-v1` chunking;
- OpenAI embeddings and embedded LanceDB;
- SQLite registry;
- active-ready filtering;
- three-valid-search public ceiling;
- one bounded query run per allowed call;
- run-scoped evidence IDs and bounded rereads;
- normal assistant prose completion;
- no active public final-answer tool or synthetic follow-up;
- retrieval error versus successful no-evidence distinction; and
- process-local traces closed at the search-tool boundary.

### Layer 2: future durable ingestion and administration

- complete durable lifecycle;
- safe confirmed replacement and atomic activation;
- `markdown-atomic-v2`;
- exact cross-store fingerprint, identity, and vector verification;
- bounded startup recovery;
- durable idempotent cleanup;
- blocked legacy corpus until confirmed successful rebuild;
- corpus readiness reporting;
- confirmed removal and rebuild tools; and
- unchanged query contract.

### Layers 3-8: future query quality and evaluation

Later layers may add the capabilities described in Sections 27 and 28 only under layer-specific designs. Internal specialist output tools remain isolated from the public session. Public synthesis or grounding cannot replace normal prose completion without a separately approved contract.

## 31. Layer completion rule

Every layer ends with:

1. passing focused unit and integration tests;
2. a runnable `archivist` command;
3. an end-to-end demonstration of that layer;
4. updated safe traces and documentation;
5. no regression in earlier contracts; and
6. a clear list of capabilities still deferred.

A completed layer does not claim that later query quality, semantic grounding, durable history, or evaluation work already exists.

## 32. Layer 1 acceptance criteria

Layer 1 is accepted when:

1. A development checkout installs `archivist` and opens Pi's interactive terminal interface.
2. Archivist automatically reads and writes private application state only under `ARCHIVIST_HOME` and loads only bundled Archivist policy.
3. The active tool set is exactly `read`, `bash`, `edit`, `write`, `ingest_documents`, `list_documents`, `inspect_document`, `search_corpus`, `read_evidence`, and `corpus_status`.
4. Documentation states that the four standard tools provide broad host access and does not misstate them as unavailable.
5. A user can import a supported Markdown or text file and Archivist retains a managed copy.
6. Valid ingestion execution returns a terminal report.
7. Only active-ready documents are searchable.
8. OpenAI creates embeddings and LanceDB stores and searches them locally.
9. The public allowance is at most three valid searches per real user message, invalid input consumes none, and session replacement resets it.
10. Each allowed search creates a bounded query run and returns safe ordinal, query-run, and evidence IDs.
11. Search results contain at most eight complete exact chunks and evidence rereads remain bounded and run-scoped.
12. `SearchResponse` remains discriminated by `kind: "success" | "retrieval_error"`, with successful empty search distinct from failure.
13. A final corpus response is normal assistant prose; no active final-answer submission, synthetic follow-up, prose validator, or custom renderer is required.
14. Historical sessions containing the removed final-answer tool remain readable.
15. Live traces close at the search-tool boundary with `retrieval_complete`/`query_completed`, `retrieval_error`/`query_failed`, or `retrieval_cancelled`/`query_cancelled`.
16. Missing credentials, integrity uncertainty, and fingerprint mismatch fail clearly without fallback.
17. Corpus output and traces redact credentials, vectors, hashes, private errors, and original or managed paths.
18. Closed-world policy forbids user assertions or model memory as corpus evidence and provides no general-knowledge fallback.
19. Offline tests cover success, failure, cancellation, budget, evidence scoping, isolation, redaction, import completion, and historical-session readability.
20. Documentation clearly separates current Layer 1 behavior from future Layer 2 and later work.

## 33. Layer 2 acceptance criteria

Layer 2 is accepted only when:

1. new imports use `markdown-atomic-v2` with target 1,800, overlap 0, atomic fenced code and tables, and allowed oversized indivisible blocks;
2. no version activates before exact source, fingerprint, chunk identity, row identity, canonical non-vector payload digest, and vector verification succeeds; corrupted candidate payload returns zero evidence with a stable retrieval error;
3. confirmed replacement leaves the old version active until verified atomic activation;
4. superseded versions are deleted in vector/source/metadata order through durable idempotent cleanup and are not kept for rollback or history;
5. startup recovery examines at most 25 incomplete versions and 25 cleanup records, makes no provider call, locally resumes only fully indexed verifiable v2 work, finishes only already-authorized cleanup in legacy or interrupted-rebuild state, and reports remaining work;
6. confirmed removal is durable and cannot expose inactive rows through search;
7. any existing `heading-v1` corpus is blocked until an explicit confirmed rebuild succeeds; its safe preview may count never-active nonterminal legacy attempts, and a confirmed rebuild may abandon only those attempts through durable cleanup;
8. there is no compatibility mode, implicit migration, automatic destructive rebuild, or mixed-fingerprint search;
9. failed or interrupted in-place rebuild preserves active-ready authoritative managed sources, leaves the corpus blocked, never schedules new legacy failure transitions or resumes target changes at startup, rejects current-v2 incomplete work, and requires a fresh explicit confirmation to start another rebuild;
10. a recovering corpus permits search of verified active-ready versions but blocks new import;
11. committed activation remains successful when cleanup is pending and reports that state safely;
12. confirmed removal/rebuild reports the actual result and terminates the agent turn even if cancellation arrives after work begins, while previews remain nonterminal;
13. `corpus_status` reports only `ready`, `blocked`, or `recovering`, safe counts needed to explain outstanding work, and stable public codes with required redaction;
14. the only new corpus tools are `remove_documents` and `rebuild_corpus`, producing eight corpus tools and twelve tools total; and
15. Layer 1's public query, evidence, failure, redaction, and trace contracts remain unchanged, including zero evidence and a stable retrieval error for corrupted candidate payloads.

## 34. Deferred decisions

These choices belong to later designs:

- evaluated reranker model and runtime;
- specialist model and thinking profiles;
- public integration for synthesis, citation repair, semantic review, regeneration, or custom rendering;
- PDF and richer document extraction;
- multiple corpus profiles;
- durable query-trace retention and pruning;
- packaging beyond a development checkout; and
- any general-knowledge permission, which remains disabled unless separately designed and approved.

Later decisions must preserve managed-corpus integrity, closed-world restrictions, explicit failure semantics, privacy boundaries, and bounded execution unless an approved design explicitly replaces a contract.

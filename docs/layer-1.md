# Layer 1 operating contract

## Home and isolated Pi files

Archivist uses `ARCHIVIST_HOME` when it is set to an absolute path; otherwise its home is `~/.archivist`. Plain `archivist` always starts the Archivist TUI and reads exact conversational provider, model, and thinking defaults only from `<ARCHIVIST_HOME>/pi/settings.json`. No provider, model, or thinking CLI flags exist. It uses only `<ARCHIVIST_HOME>/pi/auth.json` and `<ARCHIVIST_HOME>/pi/models.json` for credentials and models. Normal Pi and project `.pi` settings, credentials, and models are not fallbacks.

First launch shows one TUI setup notice. Use this workflow in the same TUI:

```text
archivist
/login
/model
/login openai
```

`/login` and `/model` write only Archivist’s isolated `auth.json` and `settings.json` and activate without restarting. `openai` and `openai-codex` are separate conversational credentials. `/login openai` stores the separate literal OpenAI API-key credential required for embeddings.

`archivist --check` is a redacted, provider-free health operation: it does not initialize a provider or make a provider request. It reports isolated storage and credential state without printing credentials, original paths, managed paths, raw hashes, or evidence text.

Embeddings need a literal OpenAI API-key credential in the isolated auth file. Conversational OAuth does not authorize embeddings, and there is no `OPENAI_API_KEY`, normal Pi, or project Pi fallback.

## Safe recovery

`ARCHIVIST_EMBEDDING_AUTH_REQUIRED` means the isolated auth file has no usable OpenAI API-key credential. Use `/login openai` in Archivist. Add or correct that credential, then retry the import or search without restarting. Do not use `OPENAI_API_KEY`, normal Pi credentials, or conversational OAuth as a fallback.

`ARCHIVIST_FINGERPRINT_MISMATCH` means the local registry or index does not match the Layer 1 embedding and chunking fingerprint. Stop indexing and searching, preserve the existing corpus state, and use a compatible corpus or supported future recovery procedure. Layer 1 makes no automatic rebuild or destructive repair claim.

## Query and retrieval limits

- exactly three `search_corpus` calls per user message;
- one bounded service search per query run;
- max 12 candidates;
- max 8 complete exact search chunks;
- max 8 explicit rereads;
- 120-second query deadline excluding user interaction;
- no aggregate evidence-character limit;
- ~1,800-char chunks/~14,400 automatic exposure.

Evidence is scoped to the current user request. Document versions use three-word/four-digit mnemonic references, and public corpus tools accept and display mnemonics instead of internal IDs. Search results provide mnemonic citation labels alongside the temporary query-run and evidence IDs used for validation. Corpus answers are validated through `submit_grounded_answer` and the validated text appears once as a normal assistant response. The corpus uses managed copies. The three process-local retrieval trace outcomes are `retrieval_complete`, `retrieval_error`, and `retrieval_cancelled`. A retrieval error is distinct from a successful empty search: this is the error/no-evidence distinction.

Archivist uses the directory where Archivist was launched as its working directory. The `read`, `bash`, `edit`, and `write` tools are available alongside Archivist's nine corpus tools: `ingest_documents`, `list_documents`, `inspect_document`, `search_corpus`, `read_evidence`, `submit_grounded_answer`, `corpus_status`, `remove_documents`, and `rebuild_corpus`. Private application state and sessions remain under `ARCHIVIST_HOME`. These standard tools give the selected model broader local-file access, which is currently accepted for natural-language control. There is no general-knowledge fallback.

## Offline verification

Ordinary offline commands are:

```sh
npm test
npm run e2e
npm run check
```

The opt-in connectivity check is:

```sh
ARCHIVIST_REAL_PROVIDER_TEST=1 npm test -- test/real-provider.test.ts
```

It transmits the fixed fixture text `Archivist real-provider connectivity fixture.` to the provider. It can incur API credit cost and has provider/network variability. This connectivity test is not a real-provider evaluation.

## Not available in Layer 1

The following omissions are deliberate: replacement/activation recovery; fenced-code/table atomicity; query expansion; reranking; specialist synthesis; grounding review; document cards; durable history; corpus administration; real-provider evaluations.

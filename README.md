# Archivist

Archivist is a private terminal interface for a Markdown/text corpus. It requires Node >=22.19.0.

## Development checkout

```sh
npm install
npm run build
npm config set prefix "$HOME/.local"
npm link
archivist
```

Ensure `$HOME/.local/bin` is before system-wide package directories in `PATH`. This keeps `npm link` user-owned and avoids `sudo` or root-owned global links. Open a new shell after changing `PATH`.

Use `archivist --check` for a redacted health operation. It is not an install or use replacement.

## SciFact retrieval evaluation

```sh
npm run scifact-eval:sync
npm run eval:scifact:setup -- --source <scifact-root> --home <eval-home>
npm run eval:scifact:setup -- --source <scifact-root> --home <eval-home> --confirm-provider-cost
npm run eval:scifact:retrieval -- --source <scifact-root> --home <eval-home> --split smoke --output <new-retrieval-output-dir> --confirm-provider-cost
npm run eval:scifact:reasoning -- --source <scifact-root> --home <eval-home> --retrieval <retrieval-output-dir> --split smoke --output <reasoning-output-dir> --confirm-provider-cost
```

SciFact evaluation commands are supported only from a development/source checkout, not from the packed npm installation.

Every evaluation run requires an explicit dedicated evaluation home, and every retrieval or reasoning run requires an explicit `smoke`, `train`, or `dev` split; no split is selected by default. Do not treat `train` or `dev` as automatically approved. No-evidence claims are excluded from retrieval metrics. Real setup or evaluation spends embedding-provider credits.

### SciFact end-to-end evaluation

```sh
npm run eval:scifact:e2e -- --source <scifact-root> --home <dedicated-eval-home> --split train --output <new-or-resumable-output-dir>
npm run eval:scifact:e2e -- --source <scifact-root> --home <dedicated-eval-home> --split train --output <new-or-resumable-output-dir> --confirm-provider-cost
```

This command is source-checkout-only and accepts only explicit `--source`, `--home`, `--split train`, and `--output` flags. The unconfirmed command prints one bounded JSON preview and creates neither output nor provider/embedding work. A confirmed run may make at most 75 searches and 25 conversational judgments; `--confirm-provider-cost` is the explicit approval for paid provider use. Temporarily place the required isolated embedding and conversational credentials in the dedicated evaluation home only for this external operation, then remove them after the final run.

A confirmed interrupted run resumes from its checkpoint when all inputs and the output directory match. Final output contains only `run.jsonl` and `metrics.json`. Normal Archivist policy and query behavior do not change. There is no permanent report command: after one baseline run, create any optional Markdown review outside the checkout with a disposable local script that reads those two artifacts.

### SciFact reasoning evaluation

Reasoning evaluation is source-checkout-only. It uses the configured conversational model in the dedicated evaluation home's isolated Pi settings; it has no model flags. Run the command above only after setup and retrieval for the same explicit split. The smoke run makes up to 15 no-evidence embeddings and 50 conversational judgments. `--confirm-provider-cost` is the one explicit approval for both costs; without it, the command prints a bounded preview and makes no provider call.

The evaluation home needs isolated embedding and conversational credentials: the embedding credential is the literal OpenAI API key, while the selected conversational provider needs its own credential. A confirmed interrupted run resumes from its checkpoint when re-run with the same output directory and inputs. Its final public files are `run.jsonl`, containing only public citation quotes, judgments, and explanations, and `metrics.json`, containing aggregate metrics and model/run identity. After the last approved run, manually remove any copied evaluation credentials from the dedicated evaluation home.

## Isolated Pi configuration

Plain `archivist` always starts the Archivist TUI. No provider, model, or thinking CLI flags exist. The bare command uses the exact provider, model, and thinking defaults in `<ARCHIVIST_HOME>/pi/settings.json`. Its credentials and models come only from `<ARCHIVIST_HOME>/pi/auth.json` and `<ARCHIVIST_HOME>/pi/models.json`. No normal Pi or project `.pi` settings are a fallback.

On Windows, the default home is `%USERPROFILE%\.archivist`. If you set `ARCHIVIST_HOME`, use an absolute path to a private local folder. Archivist relies on Windows permissions inherited from the parent folder; it does not make a shared or synced folder private. The home can contain login credentials, session logs, and managed document copies.

On first launch, the TUI shows one setup notice. Complete the setup in that same TUI:

```text
archivist
/login
/model
/login openai
```

`/login` and `/model` persist only in Archivist’s isolated `auth.json` and `settings.json`, and take effect in the current session without restarting. Use Shift+Tab to choose and persist the thinking level. `openai` and `openai-codex` are separate conversational credentials. Use `/login openai` to store the separate literal OpenAI API key required for embeddings. Inside Archivist, only the bundled policy loads. The minimal settings file is:

```json
{
  "defaultProvider": "<provider-selected-in-Pi>",
  "defaultModel": "<model-selected-in-Pi>",
  "defaultThinkingLevel": "medium"
}
```

Embeddings require a literal isolated OpenAI API-key credential in `<ARCHIVIST_HOME>/pi/auth.json`; conversational OAuth does not authorize embeddings, and there is no `OPENAI_API_KEY`, normal or project Pi fallback. Keep the required isolated settings, auth, and models files under `ARCHIVIST_HOME`.

Archivist imports UTF-8 Markdown/text only. Run `npm run docling:sync` once to perform the one-time Docling sync; the runtime is offline. Stock Docling `chunk.text` is the canonical citable text/source for citations; canonical citations may normalize Markdown whitespace, links, and tables. Original files remain inspectable, while Archivist retains private managed copies for browsing or copying; do not edit managed copies in place. Imports with different content create independent documents even when filenames match; replacement is not selected by filename. Verified duplicate content is skipped without changing existing labels or consuming a generated batch-label suffix. To replace, request a preview for one file and its current citation mnemonic, then confirm with the same file and mnemonic, the same `batchLabel` (or omit it in both requests), and the returned `previewRef`. A matching `previewRef` is consumed by its first confirmation attempt, including rejected stale attempts. Document versions use three-word/four-digit mnemonic references, and public corpus tools accept and display mnemonics instead of internal IDs. Search results provide mnemonic citation labels. Archivist returns bounded corpus evidence for normal assistant responses. Corpus answers are validated through `submit_grounded_answer` and appear once as a normal assistant response. Archivist uses the directory where Archivist was launched as its working directory. Archivist has thirteen active tools total: four standard tools and nine corpus tools. The `read`, `bash`, `edit`, and `write` tools are available alongside the corpus tools. Private application state and sessions remain under `ARCHIVIST_HOME`. These standard tools give the selected model broader local-file access, which is currently accepted for natural-language control. No general-knowledge fallback is available when corpus evidence is insufficient.

Archivist requires a schema-4 registry; other registry schema versions are rejected with `ARCHIVIST_REGISTRY_SCHEMA_INCOMPATIBLE`, with no migration, automatic reset, or corpus deletion. Registry schema and index/profile fingerprint are separate: a valid v1 index/profile fingerprint in a schema-4 registry opens blocked until a confirmed rebuild. See [the Layer 1 operating contract](docs/layer-1.md) for the retrieval boundary and [the Layer 2 durable ingestion contract](docs/layer-2.md) for lifecycle, recovery, and administration.

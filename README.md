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
npm run eval:scifact:retrieval -- --source <scifact-root> --home <eval-home> --split smoke --output <new-output-dir> --confirm-provider-cost
```

SciFact evaluation commands are supported only from a development/source checkout, not from the packed npm installation.

Every evaluation run requires an explicit dedicated evaluation home, and every retrieval run requires an explicit `smoke`, `train`, or `dev` split; `dev` is never selected by default. No-evidence claims are excluded from metrics. Real setup or evaluation spends embedding-provider credits.

## Isolated Pi configuration

Plain `archivist` always starts the Archivist TUI. No provider, model, or thinking CLI flags exist. The bare command uses the exact provider, model, and thinking defaults in `<ARCHIVIST_HOME>/pi/settings.json`. Its credentials and models come only from `<ARCHIVIST_HOME>/pi/auth.json` and `<ARCHIVIST_HOME>/pi/models.json`. No normal Pi or project `.pi` settings are a fallback.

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

Archivist imports UTF-8 Markdown/text only. Run `npm run docling:sync` once to perform the one-time Docling sync; the runtime is offline. Stock Docling `chunk.text` is the canonical citable text/source for citations; canonical citations may normalize Markdown whitespace, links, and tables. Original files remain inspectable, while Archivist retains private managed copies and returns bounded corpus evidence for normal assistant responses. Existing corpora require manual removal and re-import. Document versions use three-word/four-digit mnemonic references, and public corpus tools accept and display mnemonics instead of internal IDs. Search results provide mnemonic citation labels. Corpus answers are validated through `submit_grounded_answer` and appear once as a normal assistant response. Archivist uses the directory where Archivist was launched as its working directory. Archivist has thirteen active tools total: four standard tools and nine corpus tools. The `read`, `bash`, `edit`, and `write` tools are available alongside the corpus tools. Private application state and sessions remain under `ARCHIVIST_HOME`. These standard tools give the selected model broader local-file access, which is currently accepted for natural-language control. No general-knowledge fallback is available when corpus evidence is insufficient.

A valid v1 corpus opens blocked until a confirmed rebuild creates the current durable format. A schema-v2 corpus requires manual deletion and fresh ingestion. See [the Layer 1 operating contract](docs/layer-1.md) for the retrieval boundary and [the Layer 2 durable ingestion contract](docs/layer-2.md) for lifecycle, recovery, and administration.

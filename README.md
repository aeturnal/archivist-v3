# Archivist

Archivist is a private, citation-grounded terminal interface for a Markdown/text corpus. It requires Node >=22.19.0.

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

## Isolated Pi configuration

Run plain `archivist`. No provider, model, or thinking CLI flags exist. The bare command uses the exact provider, model, and thinking defaults in `<ARCHIVIST_HOME>/pi/settings.json`. Its credentials and models come only from `<ARCHIVIST_HOME>/pi/auth.json` and `<ARCHIVIST_HOME>/pi/models.json`. No normal Pi or project `.pi` settings are a fallback.

For first-run setup, run the checkout-local Pi 0.83 dependency; no global `pi` is required:

```sh
PI_CODING_AGENT_DIR="${ARCHIVIST_HOME:-$HOME/.archivist}/pi" npm exec -- pi --no-approve --no-context-files --no-extensions --no-skills --no-prompt-templates --no-themes --no-tools
```

These flags isolate setup only: they prevent project and ambient Pi resources from loading. In that session, use `/login`, then `/model`, then Shift+Tab to choose and persist the isolated global provider, model, and thinking choices. `/login` must persist the provider credential or OAuth in the isolated auth file as applicable; it is not an environment-credential fallback. For embeddings, persist a literal OpenAI API key in that file. Inside Archivist, only the bundled policy loads. The minimal settings file is:

```json
{
  "defaultProvider": "<provider-selected-in-Pi>",
  "defaultModel": "<model-selected-in-Pi>",
  "defaultThinkingLevel": "medium"
}
```

Embeddings require a literal isolated OpenAI API-key credential in `<ARCHIVIST_HOME>/pi/auth.json`; conversational OAuth does not authorize embeddings, and there is no `OPENAI_API_KEY`, normal or project Pi fallback. Keep the required isolated settings, auth, and models files under `ARCHIVIST_HOME`.

Layer 1 imports UTF-8 Markdown/text only. It retains private managed copies and publishes only citation-grounded answers. No general filesystem, shell, or coding tools are available. No general-knowledge fallback is available when corpus evidence is insufficient.

See [the Layer 1 operating contract](docs/layer-1.md) for limits, recovery, tests, and omissions.

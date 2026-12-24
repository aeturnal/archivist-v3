# Archivist

Archivist is a terminal app for asking questions about your own documents. Import UTF-8 Markdown or plain-text files, then ask questions in everyday language. Answers cite passages from your collection so you can check them. If the collection doesn’t contain enough evidence, Archivist says so instead of answering from general knowledge.

## Quickstart

From a source checkout, with Node.js 22.19.0 or later and `uv` installed:

```sh
npm ci
npm run build
npm run docling:sync
node dist/bin/archivist.js
```

`docling:sync` is a one-time setup step for local document parsing. If you’ve already linked the checkout with `npm link`, you can launch it with `archivist` instead.

On first launch, enter these commands in the Archivist interface:

1. `/login` — sign in to your conversational provider.
2. `/model` — choose a conversational model. Use Shift+Tab to set the thinking level.
3. `/login openai` — supply an OpenAI API key for embeddings, which Archivist uses to index and search documents. A conversational OAuth login (including `openai-codex`) doesn’t replace this key.

## Import a file and ask a question

Try these prompts in Archivist, substituting an actual file path:

> Import `./meeting-notes.md` into my collection.
>
> What did we decide about the launch date? Cite the meeting notes.

Archivist keeps a managed copy and leaves your original alone. Don’t edit managed copies in place. Citations refer to parsed text, so whitespace, links, and tables may look different from the original Markdown.

Use `/archivist-settings` to open the Archivist settings picker. **Deduplicate retrieved passages** is on by default: repeated search passages are sent to the model only once when possible, while saved session results remain complete. Choose Off or On to change it; the saved preference applies to the next model request without restarting.

## Local storage and provider access

Archivist keeps managed documents, session logs, and credentials in `~/.archivist` (`%USERPROFILE%\.archivist` on Windows) by default. To override it, set `ARCHIVIST_HOME` to an absolute path in a private local folder. Archivist uses its own Pi settings and credentials, not your regular Pi setup.

Document parsing runs locally, but indexing and search send text to OpenAI for embeddings, and conversation uses your selected model provider. The model also has local read, shell, edit, and write tools in the directory where you launch Archivist. Keep that in mind when choosing where to launch it and what to import.

For a redacted health check that makes no provider calls, run `node dist/bin/archivist.js --check` (or `archivist --check` if linked). See the [configuration and retrieval guide](docs/layer-1.md) and the [ingestion and recovery guide](docs/layer-2.md) for more detail.

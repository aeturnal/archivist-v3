# Standard Pi Tools and Launch Working Directory Design

## Status

Approved in conversation on 2026-08-05.

## Goal

Let users control Archivist with natural language when work requires finding, reading, creating, or editing local files. Archivist must expose Pi's four default coding tools and must always use the directory from which the `archivist` process was launched as the session working directory.

## User-visible behavior

Running:

```bash
cd ~/Documents
archivist
```

captures `~/Documents` at process startup. The initial session and every replacement session use that fixed directory as their working directory. Relative paths used by Pi's tools resolve from that directory.

Archivist exposes these standard Pi tools:

- `read`
- `bash`
- `edit`
- `write`

These are available alongside all seven existing Archivist corpus tools. They remain available after `/new`, `/resume`, and `/fork`.

Users can ask in natural language for operations such as finding likely documents, inspecting them, preparing files, and importing selected paths. The agent uses `ingest_documents` for the actual managed import.

## Runtime composition

The CLI captures `process.cwd()` once before creating the Archivist runtime. This captured launch directory is passed explicitly into runtime creation rather than read again during session replacement.

Every session uses the captured launch directory for:

- Pi's session `cwd`
- standard tool path resolution
- the initial session
- `/new`
- `/resume`
- `/fork`

Runtime replacement must reject attempts to change to another working directory. It must compare against the captured launch directory, not `ARCHIVIST_HOME`.

Pi's supported session tool allowlist will contain the four standard tool names plus the seven Archivist tool names. Tools are supplied during each call to session creation rather than injected afterward. This makes replacement sessions inherit the same tool set naturally.

## State isolation

Changing the working directory does not change Archivist's state locations. The following remain under `ARCHIVIST_HOME`:

- credentials
- settings
- custom model configuration
- session files
- managed document copies
- SQLite data
- LanceDB data
- profile and fingerprint state

The session manager uses the captured launch directory as session metadata while continuing to store session files in Archivist's explicit private sessions directory.

Archivist continues using its bundled resource loader. It does not discover project or normal-Pi extensions, skills, prompts, themes, context files, credentials, settings, or models from the launch directory.

## Agent policy and grounding

The bundled agent policy will explain that standard tools may be used to discover, inspect, create, and edit local source files. It will direct the agent to call `ingest_documents` for managed import rather than copying files directly into Archivist's private corpus directories.

Corpus answers remain subject to the existing grounding and publication rules. Standard filesystem tools do not replace `search_corpus`, `read_evidence`, or `submit_grounded_answer` for answering questions about the managed corpus.

## Accepted security trade-off

This design intentionally broadens model access. The selected conversational model can use `read` and `bash` to inspect local files and paths, and can use `bash`, `edit`, and `write` to modify files. Tool input and output may be sent to the selected model provider.

The user explicitly accepts this risk for the current product stage in favor of natural-language filesystem control. No sandbox, path allowlist, confirmation layer, or read-only restriction is added in this change.

Direct mutation of Archivist's private managed state remains unsupported and is prohibited by agent policy, but this design does not claim that policy text is a security boundary against unrestricted shell access.

## Error handling

An invalid or unavailable launch directory must fail startup with a stable Archivist error instead of silently falling back to `ARCHIVIST_HOME` or another directory.

Session replacement requests that attempt to change the fixed working directory must fail closed and leave the active session unchanged.

Existing authentication, model selection, settings persistence, and first-run behavior remain unchanged.

## Tests

Automated tests will prove:

1. The initial agent receives exactly the four standard Pi tools and seven Archivist tools.
2. Standard tools resolve relative paths from the captured launch directory.
3. `/new`, `/resume`, and `/fork` retain the fixed launch directory and complete eleven-tool set.
4. Runtime replacement rejects a different working directory.
5. Session files and all other private application state remain under `ARCHIVIST_HOME`.
6. The bundled resource loader still prevents launch-directory Pi resource discovery.
7. Existing corpus grounding and publication tests continue to pass.
8. Release tests and documentation no longer claim that Archivist exposes no general filesystem, shell, or coding tools.

## Documentation

The README and Layer 1 documentation will state:

- Archivist starts in the directory where it was launched.
- Relative tool paths resolve from that fixed directory.
- The four standard Pi tools are available.
- Archivist state remains under `ARCHIVIST_HOME`.
- Filesystem contents and paths accessed through tools may be sent to the conversational model provider.
- Imports must still use Archivist's managed import operation.

## Out of scope

This change does not add:

- a file picker
- a new filesystem search tool
- a path sandbox or allowlist
- per-tool permission prompts
- a read-only mode
- automatic secret detection
- rollback for filesystem changes
- changes to embedding credential isolation
- changes to corpus storage or import-copy semantics

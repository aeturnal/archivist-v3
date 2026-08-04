# In-Session Pi Configuration Design

**Date:** 2026-08-04  
**Status:** Approved design, pending written-spec review

## 1. Purpose

Launching plain `archivist` must always open Archivist's normal Pi TUI, including on a fresh installation with no credentials or settings. The human must be able to use Pi's built-in `/login`, `/logout`, `/model`, and thinking controls inside that session. Successful configuration must become usable immediately without restarting Archivist or running a separate setup command.

This change replaces the current bootstrap requirement that asks the human to launch a separate checkout-local Pi command before Archivist can start.

## 2. User experience

### 2.1 First launch

On an empty `ARCHIVIST_HOME`, plain `archivist`:

1. Creates the private Archivist and Pi directories.
2. Opens the full stock Pi TUI with Archivist's bundled policy and application boundary.
3. Shows a short, nonblocking setup notice:

   ```text
   No authenticated model is selected. Use /login, then /model.
   Corpus import and search require an OpenAI API key from /login openai.
   ```

4. Keeps slash commands and human-controlled TUI functions available.
5. Rejects ordinary model prompts until the active model has a directly stored, usable isolated credential.

There is no setup wizard and no separate setup process.

### 2.2 Configuration inside Archivist

The human uses normal Pi controls:

```text
/login
/model
/login openai
```

`/login` authenticates a chosen conversational provider. `/model` selects the active provider and model. Existing Pi thinking controls select and persist the thinking level. `/login openai` stores the regular OpenAI API key needed by Archivist's embedding provider.

Login and model selection may occur in either order where Pi supports it. Archivist becomes usable as soon as the active model has a usable directly stored credential. No process or TUI restart is required.

### 2.3 OpenAI and Codex credentials

Pi identifies these as different providers:

- `openai-codex`: ChatGPT Plus/Pro OAuth for Codex models;
- `openai`: regular OpenAI API-key authentication, including Archivist embeddings.

Both entries coexist in the same isolated Pi credential store. Logging in or out of one must not overwrite or delete the other.

### 2.4 Later launches

A later `archivist` launch restores the isolated default provider, model, and thinking level. If the credential was removed or became unusable, the TUI still opens and asks the human to use `/login`; it does not read ambient credentials or fail before opening the interface.

## 3. Isolation boundary

Archivist continues to use only:

```text
<ARCHIVIST_HOME>/pi/auth.json
<ARCHIVIST_HOME>/pi/settings.json
<ARCHIVIST_HOME>/pi/models.json
```

It must not read or fall back to:

- normal Pi credentials, settings, or models;
- project `.pi` resources;
- provider environment variables such as `OPENAI_API_KEY` or `ANTHROPIC_API_KEY`;
- ambient extensions, skills, prompts, themes, context files, or tools.

The model still receives exactly the seven Archivist tools. Pi's stock human-facing TUI commands, shell mode, keybindings, logging, sharing/export, and live model/thinking controls remain accepted host behavior.

A prompt preflight guard checks the active provider against the isolated persistent credential store. It blocks ordinary prompts when no usable directly stored credential exists. Slash commands remain available so `/login`, `/logout`, and `/model` can repair the state. This guard prevents Pi's normal environment-variable fallback from authorizing a model request.

## 4. Architecture

### 4.1 One continuous runtime

Archivist uses one `AgentSessionRuntime` and one `InteractiveMode` from startup through configuration and normal use. It does not create a separate bootstrap TUI or replace the session after login.

The runtime may begin with no active model. Pi supports a model-less session for interactive configuration. Archivist no longer requires a complete `RuntimeSelection` or provider credential before constructing the runtime.

When isolated settings identify an available model, Archivist restores it. Otherwise Pi starts model-less. The selected thinking level is restored when valid and is clamped by Pi to the selected model's supported levels.

### 4.2 Secure persistent credential store

Archivist supplies `ModelRuntime` with an application-owned implementation of Pi's standard `CredentialStore` interface. The store supports Pi's canonical API-key and OAuth credential shapes and is the live store used by `/login`, `/logout`, request authentication, and OAuth refresh.

The store:

- treats a missing file as an empty first-run store;
- securely reads a bounded UTF-8 JSON object from a single no-follow handle;
- verifies regular-file identity, owner, and mode `0600`;
- runs inside the verified mode-`0700` isolated Pi directory;
- serializes mutations, including login, logout, and OAuth refresh;
- writes a complete new file to an exclusive private temporary file;
- syncs and atomically renames the new file into place;
- preserves unrelated provider entries;
- rejects invalid credential shapes;
- never resolves shell commands, environment interpolation, or ambient provider variables as stored credentials;
- reports stable redacted storage failures.

Cross-process mutations use a bounded private lock in the isolated Pi directory. A failed mutation leaves the last valid file intact and does not claim persistence succeeded.

### 4.3 Secure persistent settings storage

Archivist supplies `SettingsManager.fromStorage` with an application-owned implementation of Pi's `SettingsStorage` interface. Only the global isolated settings scope is active; project settings are always absent and untrusted.

The settings backend uses the same verified, bounded, mode-checked, atomic-write discipline as credential storage. A missing file means empty first-run settings. Pi's normal setters persist model, provider, thinking, and other human TUI preferences to the isolated global file.

Resource-related settings do not expand Archivist's model-facing capability boundary. Archivist's literal bundled resource loader and seven-tool allowlist remain authoritative even if standard Pi settings contain package, extension, skill, prompt, theme, or tool-related fields.

Settings persistence errors are drained from `SettingsManager` and surfaced as redacted TUI notifications. In-memory selection may continue for the current process, but Archivist must not claim that a failed write will survive restart.

### 4.4 Models configuration

The existing secure no-follow snapshot for optional isolated `models.json` remains. Missing `models.json` means built-in models only. Custom model configuration is not edited by this feature because normal Pi does not provide a general in-session `models.json` editor.

### 4.5 Live embedding authentication

The OpenAI embedding provider reads the same isolated credential state lazily for each embedding operation. A successful `/login openai` is therefore visible to import and search immediately.

Embedding authentication requires the `openai` entry to contain a literal API-key credential. `openai-codex` OAuth cannot authorize embeddings. Environment variables and normal Pi credentials remain excluded.

## 5. Prompt and command behavior

The preflight guard distinguishes slash commands from ordinary prompts:

- Slash commands are passed to Pi unchanged.
- Ordinary prompts require an active model and a usable directly stored credential for that model's provider.
- A rejected ordinary prompt remains in the editor or receives a concise setup notification; it is not sent to a provider and does not start an Archivist query run.
- After `/login` and `/model`, the next ordinary prompt is accepted in the same session.
- `/logout` immediately causes later ordinary prompts for that provider to be blocked.

The guard is reapplied after `/new`, `/resume`, `/fork`, clone, and import session replacement. Session replacement does not reset or replace the process-wide isolated credential and settings stores.

## 6. Health and errors

`archivist --check` remains provider-free and network-free. It works before configuration and reports redacted states for:

- corpus registry and index;
- embedding credential;
- conversational selection;
- conversational credential;
- isolated settings and credential storage validity.

Expected first-run absence is reported as `missing`, not as `ARCHIVIST_COMMAND_FAILED`.

Invalid existing files fail closed with stable public codes such as:

- `ARCHIVIST_PI_AUTH_INVALID`;
- `ARCHIVIST_PI_SETTINGS_INVALID`;
- `ARCHIVIST_PI_MODELS_INVALID`.

Errors and health output never include credential values, original document paths, private managed paths, raw hashes, or provider error bodies.

## 7. Testing

Implementation follows strict test-driven development. Tests cover:

1. Empty `ARCHIVIST_HOME` opens the stock interactive TUI.
2. Missing auth and settings files are normal first-run state.
3. Ordinary prompts are blocked before setup while slash commands remain available.
4. Pi login persists isolated API-key and OAuth credentials.
5. `openai` and `openai-codex` entries coexist and mutate independently.
6. Model and thinking controls persist isolated defaults.
7. The configured model becomes usable in the same session.
8. Logout blocks later prompts immediately.
9. A newly stored OpenAI API key becomes visible to embeddings without restart.
10. Normal Pi files, project Pi files, and environment credentials remain ignored.
11. Credential and settings symlinks, wrong modes, wrong owners, nonregular files, malformed JSON, oversized files, and identity replacement fail closed.
12. Atomic-write and lock failures preserve the previous valid files and report persistence failure.
13. Concurrent login, logout, and OAuth refresh mutations do not lose unrelated provider entries.
14. Runtime session replacement keeps the prompt guard and live stores bound.
15. `archivist --check` succeeds before setup and reports redacted missing/ready/invalid states.
16. Existing valid configured installations still start normally.
17. npm-linked and packaged executables retain the same behavior.
18. README and Layer 1 documentation contain only the in-session setup workflow.

## 8. Documentation changes

The README removes the separate `npm exec -- pi ...` bootstrap command. The primary setup becomes:

```text
archivist
/login
/model
/login openai    # required for embedding-backed import and search
```

Documentation explains that Pi still persists credentials in `auth.json`; the change is that Pi owns login through the Archivist TUI and Archivist supplies secure isolated persistence behind that standard API.

## 9. Alternatives rejected

### Separate hidden bootstrap runtime

A setup-only runtime followed by disposal and replacement was rejected because it adds session, TUI, and failure-state transitions without user value.

### Pi's default file stores

Passing isolated paths directly to Pi's default file stores was rejected because it would weaken Archivist's no-follow, identity, ownership, bounded-read, and atomic-write requirements.

### Shared normal Pi state

Using `~/.pi/agent` was rejected because it would couple Archivist login/logout and settings to normal Pi and violate the approved isolation boundary.

### Environment credential fallback

Normal Pi environment fallback was rejected for Archivist because unrelated shell credentials must not silently authorize corpus operations or conversational requests.

## 10. Scope

This change includes in-session authentication, model selection, thinking selection, secure persistence, live activation, prompt gating, health reporting, tests, and documentation.

It does not add corpus migration, a custom setup wizard, custom-model editing, new agent tools, general filesystem tools, or changes to the accepted stock Pi TUI host capabilities.

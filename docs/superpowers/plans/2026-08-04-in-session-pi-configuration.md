# In-Session Pi Configuration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make plain `archivist` open its normal Pi TUI on first launch and support isolated `/login`, `/logout`, `/model`, and thinking configuration that becomes usable immediately without a separate setup command.

**Architecture:** Keep one continuous Pi `AgentSessionRuntime`. Back Pi's standard authentication and settings APIs with small Archivist-owned secure stores. Guard ordinary prompts against ambient credentials while leaving slash commands and stock human-facing TUI behavior available.

**Tech Stack:** TypeScript ESM, Node.js `>=22.19.0`, Pi SDK `0.83.0`, TypeBox, Vitest, Node filesystem APIs.

## Global Constraints

- Missing isolated auth and settings files are normal first-run state.
- Configuration happens inside plain `archivist`; there is no second setup process or wizard.
- `/login`, `/logout`, `/model`, and thinking controls take effect without restart.
- Only `<ARCHIVIST_HOME>/pi` stores credentials, settings, models, and sessions.
- Normal Pi files, project Pi files, and environment credentials remain excluded.
- `openai-codex` OAuth and `openai` API-key credentials coexist independently.
- Embeddings still require a literal isolated `openai` API key.
- Auth and settings files are bounded UTF-8 JSON objects, mode `0600`, current-user-owned, under a verified mode-`0700` Pi directory.
- Reads reject symlinks, nonregular files, identity changes, wrong ownership, and wrong modes.
- Writes use private temporary files and atomic rename. Failed writes preserve the prior file.
- Cross-process mutation uses one bounded private lock primitive; do not add a transaction framework.
- `archivist --check` remains provider-free and reports redacted missing, ready, and invalid configuration states.
- The model still receives exactly the seven Archivist tools and bundled policy.
- Stock Pi TUI host capabilities remain available to the human.
- Add no dependencies. Keep modules direct and small.
- Every behavior change follows RED/GREEN TDD and ends with one independently reviewable commit.

## Planned Modules

- Create `src/pi/private-json.ts`: verified reads, atomic replacement, and private locks only.
- Create `src/pi/credential-store.ts`: Pi-compatible isolated credential storage only.
- Modify `src/pi/isolated-config.ts`: Pi `SettingsStorage` adapter only.
- Modify `src/pi/runtime.ts`: first-run startup, prompt guard, and durability binding.
- Keep embedding, health, CLI, and documentation changes in their own tasks.

---

### Task 1: Secure Private JSON Reads

**Files:**

- Create: `src/pi/private-json.ts`
- Create: `test/pi/private-json.test.ts`

**Interfaces:**

- Produces:

  ```ts
  export interface PrivateJsonFile {
    readonly directory: string;
    readonly path: string;
    readonly maxBytes: number;
    readonly invalidCode: string;
  }

  export function readPrivateJsonObject(
    file: PrivateJsonFile,
  ): Record<string, unknown> | undefined;
  ```

- [ ] **Step 1: Write failing missing/valid tests**

  ```ts
  function privateAuth(layout: ArchivistLayout): PrivateJsonFile {
    return {
      directory: dirname(layout.piAuth),
      path: layout.piAuth,
      maxBytes: 64 * 1024,
      invalidCode: "ARCHIVIST_PI_AUTH_INVALID",
    };
  }

  it("returns undefined for a missing private JSON file", async () => {
    const layout = await temporaryLayout();
    expect(readPrivateJsonObject(privateAuth(layout))).toBeUndefined();
  });

  it("reads a valid private JSON object", async () => {
    const layout = await temporaryLayout();
    await writeFile(layout.piAuth, '{"openai":{"type":"api_key","key":"secret"}}', { mode: 0o600 });
    expect(readPrivateJsonObject(privateAuth(layout))).toEqual({
      openai: { type: "api_key", key: "secret" },
    });
  });
  ```

- [ ] **Step 2: Verify RED**

  Run: `npm test -- test/pi/private-json.test.ts`

  Expected: FAIL because the module does not exist.

- [ ] **Step 3: Implement the bounded single-handle reader**

  Use synchronous descriptor APIs because Pi's `SettingsStorage` callback is synchronous. Open with `O_NOFOLLOW`, read into a fixed-size buffer, decode fatal UTF-8, require one JSON object, and return `undefined` only for `ENOENT`.

- [ ] **Step 4: Add failing trust-boundary tests**

  Add table-driven tests for symlink, directory, mode `0644`, wrong owner where supported, malformed JSON, array JSON, oversized input, and opened/path identity mismatch. Assert only the configured stable code and verify external symlink targets remain unchanged.

- [ ] **Step 5: Verify trust-boundary RED**

  Run: `npm test -- test/pi/private-json.test.ts -t "reject|invalid|oversized"`

- [ ] **Step 6: Add trust validation**

  Verify the containing directory with a no-follow directory descriptor. Compare opened and named device/inode values. Require a regular file, mode `0600`, current UID, and bounded size. Convert validation and parse failures to the configured stable error.

- [ ] **Step 7: Verify GREEN**

  Run:

  ```bash
  npm test -- test/pi/private-json.test.ts
  npm run typecheck
  ```

- [ ] **Step 8: Commit**

  ```bash
  git add src/pi/private-json.ts test/pi/private-json.test.ts
  git commit -m "feat: securely read private pi json"
  ```

---

### Task 2: Atomic Writes and Cross-Process Locking

**Files:**

- Modify: `src/pi/private-json.ts`
- Modify: `test/pi/private-json.test.ts`

**Interfaces:**

- Produces:

  ```ts
  export function replacePrivateJsonObject(
    file: PrivateJsonFile,
    value: Record<string, unknown>,
  ): void;

  export function withPrivateLock<T>(
    file: PrivateJsonFile,
    fn: () => Promise<T>,
  ): Promise<T>;

  export function withPrivateLockSync<T>(
    file: PrivateJsonFile,
    fn: () => T,
  ): T;
  ```

- [ ] **Step 1: Write failing atomic replacement tests**

  Test initial creation, replacement, resulting mode `0600`, no temporary-file residue, and forced write/rename failure preserving the previous valid object.

- [ ] **Step 2: Verify replacement RED**

  Run: `npm test -- test/pi/private-json.test.ts -t "replace"`

- [ ] **Step 3: Implement same-directory atomic replacement**

  Create a random temporary file with `O_CREAT | O_EXCL | O_NOFOLLOW`, write one JSON object, `fchmod(0o600)`, `fsync`, close, and rename. Verify the parent before creation and rename. Unlink temporary files during failure cleanup.

- [ ] **Step 4: Write failing lock tests**

  Test async serialization, sync acquisition, bounded timeout, and cleanup after callback rejection. Coordinate the first holder with a deferred promise before starting the second holder.

- [ ] **Step 5: Verify lock RED**

  Run: `npm test -- test/pi/private-json.test.ts -t "lock|serialize"`

- [ ] **Step 6: Implement the bounded lock**

  Use an atomic mode-`0700` lock directory beside the destination. Retry for one fixed bounded interval and remove it in `finally`. Do not auto-delete an existing lock because another process may own it.

- [ ] **Step 7: Verify GREEN**

  Run:

  ```bash
  npm test -- test/pi/private-json.test.ts
  npm run typecheck
  ```

- [ ] **Step 8: Commit**

  ```bash
  git add src/pi/private-json.ts test/pi/private-json.test.ts
  git commit -m "feat: atomically update private pi json"
  ```

---

### Task 3: Isolated Credential Loading

**Files:**

- Create: `src/pi/credential-store.ts`
- Create: `test/pi/credential-store.test.ts`

**Interfaces:**

- Produces:

  ```ts
  export type IsolatedCredential =
    | { readonly type: "api_key"; readonly key?: string; readonly env?: Readonly<Record<string, string>> }
    | ({ readonly type: "oauth"; readonly access: string; readonly refresh: string; readonly expires: number } & Readonly<Record<string, unknown>>);

  export class IsolatedCredentialStore {
    static load(layout: ArchivistLayout): IsolatedCredentialStore;
    read(providerId: string): Promise<IsolatedCredential | undefined>;
    list(): Promise<readonly { providerId: string; type: "api_key" | "oauth" }[]>;
    hasUsableCredential(providerId: string): Promise<boolean>;
  }
  ```

- [ ] **Step 1: Write failing load/list tests**

  Cover missing auth as an empty store, valid API-key and OAuth entries, deterministic metadata-only listing, and independent `openai` and `openai-codex` entries.

- [ ] **Step 2: Verify RED**

  Run: `npm test -- test/pi/credential-store.test.ts`

- [ ] **Step 3: Implement immutable load/read/list behavior**

  Use Task 1's reader. Require canonical Pi credential shapes. Literal nonempty API keys and canonical OAuth records are usable. Command/interpolated/empty keys are not usable. Preserve valid OAuth extension fields and literal provider-scoped environment fields, but never resolve process environment values. One malformed provider invalidates the complete file.

- [ ] **Step 4: Add redaction and validation tests**

  Assert invalid provider IDs and malformed credentials fail with `ARCHIVIST_PI_AUTH_INVALID`. Assert `list()` contains no key, access token, refresh token, expiry, or path.

- [ ] **Step 5: Verify GREEN**

  Run:

  ```bash
  npm test -- test/pi/credential-store.test.ts
  npm run typecheck
  ```

- [ ] **Step 6: Commit**

  ```bash
  git add src/pi/credential-store.ts test/pi/credential-store.test.ts
  git commit -m "feat: load isolated pi credentials"
  ```

---

### Task 4: Credential Mutations and Pi Authentication

**Files:**

- Modify: `src/pi/credential-store.ts`
- Modify: `test/pi/credential-store.test.ts`

**Interfaces:**

- Adds Pi-compatible mutation methods:

  ```ts
  modify(
    providerId: string,
    fn: (current: IsolatedCredential | undefined) => Promise<IsolatedCredential | undefined>,
  ): Promise<IsolatedCredential | undefined>;

  delete(providerId: string): Promise<void>;
  ```

- [ ] **Step 1: Write failing `modify` tests**

  Test first creation, same-provider replacement, callback receiving current state, `undefined` preserving current state, invalid returned credential rejection, and persistence failure preserving disk and memory.

- [ ] **Step 2: Verify `modify` RED**

  Run: `npm test -- test/pi/credential-store.test.ts -t "modify|replacement"`

- [ ] **Step 3: Implement `modify` under the async lock**

  Reload the complete file while locked, invoke and validate the callback, replace one provider, atomically persist, then update memory. Never update memory before disk succeeds.

- [ ] **Step 4: Write failing `delete` and coexistence tests**

  Store `openai-codex` OAuth and `openai` API-key credentials. Delete one and assert the other remains unchanged. Deleting a missing provider is a no-op.

- [ ] **Step 5: Verify `delete` RED**

  Run: `npm test -- test/pi/credential-store.test.ts -t "delete|logout"`

- [ ] **Step 6: Implement `delete` through the same mutation path**

  Reload, remove one provider, atomically persist, then update memory.

- [ ] **Step 7: Add Pi login/logout integration**

  ```ts
  const models = await ModelRuntime.create({ credentials: store, modelsPath: null });
  await models.login("openai", "api_key", {
    prompt: async () => "sk-from-pi-login",
    notify: () => {},
  });
  expect(await store.read("openai")).toEqual({ type: "api_key", key: "sk-from-pi-login" });
  await models.logout("openai");
  expect(await store.read("openai")).toBeUndefined();
  ```

- [ ] **Step 8: Add OAuth refresh serialization regression**

  Start two same-provider `modify()` operations. Hold the first with a deferred promise. Assert the second observes the first result and unrelated provider entries remain unchanged.

- [ ] **Step 9: Verify GREEN**

  Run:

  ```bash
  npm test -- test/pi/credential-store.test.ts
  npm run typecheck
  ```

- [ ] **Step 10: Commit**

  ```bash
  git add src/pi/credential-store.ts test/pi/credential-store.test.ts
  git commit -m "feat: persist pi authentication"
  ```

---

### Task 5: Persistent Isolated Settings

**Files:**

- Modify: `src/pi/isolated-config.ts`
- Create: `test/pi/isolated-config.test.ts`
- Modify: `test/pi/resources.test.ts`

**Interfaces:**

- Keeps:

  ```ts
  export async function createIsolatedPiSettingsManager(
    layout: ArchivistLayout,
  ): Promise<SettingsManager>;
  ```

- [ ] **Step 1: Write failing first-run and persistence tests**

  Missing settings must produce an empty manager. Set provider/model/thinking, flush, recreate the manager, and assert exact restoration from a mode-`0600` file.

- [ ] **Step 2: Verify RED**

  Run: `npm test -- test/pi/isolated-config.test.ts`

- [ ] **Step 3: Implement one global SettingsStorage adapter**

  Use `SettingsManager.fromStorage(storage, { projectTrusted: false })`. For global scope, acquire Task 2's synchronous lock, read current JSON, call Pi's callback with JSON text, validate the returned object, and atomically replace the file.

- [ ] **Step 4: Add settings security tests**

  Cover symlink, wrong mode, malformed JSON, oversized JSON, and failed write. Assert stable redacted `ARCHIVIST_PI_SETTINGS_INVALID` and preservation of prior settings.

- [ ] **Step 5: Add project/resource isolation regressions**

  Assert project trust is false and project settings remain empty. Store package, extension, skill, prompt, theme, and tool-related global fields; assert the literal resource loader still returns no ambient resources and runtime tools remain exactly seven.

- [ ] **Step 6: Verify GREEN**

  Run:

  ```bash
  npm test -- test/pi/isolated-config.test.ts test/pi/resources.test.ts test/pi/runtime.test.ts
  npm run typecheck
  ```

- [ ] **Step 7: Commit**

  ```bash
  git add src/pi/isolated-config.ts test/pi/isolated-config.test.ts test/pi/resources.test.ts
  git commit -m "feat: persist isolated pi settings"
  ```

---

### Task 6: First-Run Runtime Startup

**Files:**

- Modify: `src/pi/runtime.ts`
- Modify: `test/pi/runtime.test.ts`

**Interfaces:**

- Keeps:

  ```ts
  export async function createArchivistRuntime(
    container: ArchivistContainer,
    selection?: RuntimeSelection,
  ): Promise<AgentSessionRuntime>;
  ```

- [ ] **Step 1: Write the failing empty-home test**

  Remove isolated auth/settings, call `createArchivistRuntime(app)`, and assert a session exists with exactly the seven Archivist tools and bundled policy.

- [ ] **Step 2: Verify RED**

  Run: `npm test -- test/pi/runtime.test.ts -t "without configuration"`

- [ ] **Step 3: Remove startup auth/selection requirements only**

  Load `IsolatedCredentialStore`, pass it to `ModelRuntime.create`, and treat missing production selection/auth as first-run state. Pass model/thinking options only when resolved. Preserve explicit `RuntimeSelection` validation for programmatic callers.

- [ ] **Step 4: Add isolation regressions**

  Assert normal Pi/project files and `OPENAI_API_KEY`/other environment credentials do not satisfy Archivist's direct stored credential state. Missing configuration must not load ambient resources.

- [ ] **Step 5: Verify GREEN**

  Run:

  ```bash
  npm test -- test/pi/runtime.test.ts -t "without configuration|ambient"
  npm run typecheck
  ```

- [ ] **Step 6: Commit**

  ```bash
  git add src/pi/runtime.ts test/pi/runtime.test.ts
  git commit -m "feat: start archivist before login"
  ```

---

### Task 7: Restore Existing Pi Selection

**Files:**

- Modify: `src/pi/runtime.ts`
- Modify: `test/pi/runtime.test.ts`

**Interfaces:**

- Consumes Task 5 settings and the existing private model snapshot.
- Keeps runtime API unchanged.

- [ ] **Step 1: Write valid built-in restoration test**

  Persist provider/model/thinking, create runtime without explicit selection, and assert exact session restoration.

- [ ] **Step 2: Write partial/unavailable tests**

  An incomplete provider/model pair opens safely as unconfigured. A complete pair absent from the isolated runtime returns the existing stable unavailable-model code.

- [ ] **Step 3: Write custom-model preservation regression**

  Restore a custom model only through the private snapshot. Replace original `models.json` after creation and assert the live runtime remains on the snapshot.

- [ ] **Step 4: Verify RED**

  Run: `npm test -- test/pi/runtime.test.ts -t "restore|partial selection|custom model"`

- [ ] **Step 5: Implement selection restoration**

  Read provider/model/thinking from the persistent manager and resolve through the snapshot-backed isolated `ModelRuntime`. Do not require a credential to open the TUI. Keep snapshot cleanup unchanged.

- [ ] **Step 6: Verify GREEN**

  Run:

  ```bash
  npm test -- test/pi/runtime.test.ts -t "restore|partial selection|custom model"
  npm run typecheck
  ```

- [ ] **Step 7: Commit**

  ```bash
  git add src/pi/runtime.ts test/pi/runtime.test.ts
  git commit -m "feat: restore isolated pi selection"
  ```

---

### Task 8: Prompt Authentication Guard

**Files:**

- Modify: `src/pi/runtime.ts`
- Modify: `test/pi/runtime.test.ts`

**Interfaces:**

- Produces one internal helper:

  ```ts
  function installPromptGuard(
    session: AgentSession,
    credentials: IsolatedCredentialStore,
    settingsManager: SettingsManager,
  ): void;
  ```

- [ ] **Step 1: Write failing guard tests**

  Extend the existing fake session with `model` and an original prompt spy. Ordinary text must reject with `ARCHIVIST_PI_AUTH_REQUIRED`, invoke `preflightResult(false)`, create no user message/query/trace, and make no provider call. Slash-prefixed text delegates unchanged.

- [ ] **Step 2: Verify RED**

  Run: `npm test -- test/pi/runtime.test.ts -t "prompt guard"`

- [ ] **Step 3: Implement the narrow prompt wrapper**

  Pass slash commands through. For ordinary text, require an active model and `credentials.hasUsableCredential(model.provider)`. Never use `ModelRuntime.hasConfiguredAuth()` because it includes ambient sources. Use a `WeakSet` to avoid duplicate wrappers.

- [ ] **Step 4: Verify GREEN**

  Run:

  ```bash
  npm test -- test/pi/runtime.test.ts -t "prompt guard"
  npm run typecheck
  ```

- [ ] **Step 5: Commit**

  ```bash
  git add src/pi/runtime.ts test/pi/runtime.test.ts
  git commit -m "feat: gate prompts on isolated login"
  ```

---

### Task 9: Live Login, Logout, and Session Replacement

**Files:**

- Modify: `src/pi/runtime.ts`
- Modify: `test/pi/runtime.test.ts`

**Interfaces:**

- Consumes the live store and Task 8 guard.
- Keeps public API unchanged.

- [ ] **Step 1: Add same-session activation test**

  Create one runtime, confirm an ordinary prompt is blocked, save the active provider through the captured live credential store, then confirm the next prompt delegates without recreating runtime/session.

- [ ] **Step 2: Add same-session logout test**

  Delete the active provider and confirm the next prompt blocks again.

- [ ] **Step 3: Write replacement guard tests**

  Exercise new/resume/fork replacement paths. Each new session gets exactly one guard; rebinding the same session does not double-wrap. Old pending work cannot change the replacement guard.

- [ ] **Step 4: Verify RED**

  Run: `npm test -- test/pi/runtime.test.ts -t "same session|logout|replacement.*guard"`

- [ ] **Step 5: Bind the guard beside the coordinator**

  Install it whenever `ArchivistCoordinator.bind()` receives a different session. Do not alter search-gate, correction, or trace behavior.

- [ ] **Step 6: Verify GREEN**

  Run:

  ```bash
  npm test -- test/pi/runtime.test.ts -t "same session|logout|replacement.*guard"
  npm run typecheck
  ```

- [ ] **Step 7: Commit**

  ```bash
  git add src/pi/runtime.ts test/pi/runtime.test.ts
  git commit -m "feat: activate pi login without restart"
  ```

---

### Task 10: Pi Preference Durability and Errors

**Files:**

- Modify: `src/pi/runtime.ts`
- Modify: `test/pi/runtime.test.ts`

**Interfaces:**

- Consumes the shared persistent `SettingsManager`.
- Produces stable `ARCHIVIST_PI_SETTINGS_INVALID` when persistence fails.

- [ ] **Step 1: Add model persistence test**

  Select another authenticated model with `session.setModel()`, flush/dispose, recreate settings, and assert provider/model persistence and immediate current-session change.

- [ ] **Step 2: Add thinking persistence test**

  Select a supported different thinking level, flush/dispose, recreate settings, and assert persistence and immediate current-session change.

- [ ] **Step 3: Add prompt-boundary persistence-error test**

  Force a settings write failure. Assert the next ordinary prompt fails with the stable settings code before provider use.

- [ ] **Step 4: Add disposal durability tests**

  If no prompt drained the failure, disposal returns the settings error. If Pi disposal also fails, its error remains primary while settings and snapshot cleanup still run. Concurrent disposal callers await the same result.

- [ ] **Step 5: Verify RED**

  Run: `npm test -- test/pi/runtime.test.ts -t "persists model|persists thinking|settings failure"`

- [ ] **Step 6: Implement one flush/check helper**

  Flush and drain before ordinary prompt delegation and during disposal. Reuse the same manager already passed to Pi. Do not add preference writers or rollback.

- [ ] **Step 7: Verify GREEN**

  Run:

  ```bash
  npm test -- test/pi/runtime.test.ts -t "persists model|persists thinking|settings failure"
  npm run typecheck
  ```

- [ ] **Step 8: Commit**

  ```bash
  git add src/pi/runtime.ts test/pi/runtime.test.ts
  git commit -m "feat: persist pi session preferences"
  ```

---

### Task 11: Live Embedding Credential Integration

**Files:**

- Modify: `test/embeddings/openai.test.ts`
- Modify: `src/embeddings/openai.ts` only if canonical store output exposes a compatibility gap.

**Interfaces:**

- Consumes `DeferredOpenAiEmbeddingProvider` and `IsolatedCredentialStore`.
- Keeps embedding API and policy unchanged.

- [ ] **Step 1: Add post-start login regression**

  Create the deferred provider before `auth.json` exists. Save `openai` through the credential store, mock one 1,536-dimension response, call `embed`, and assert the OpenAI mock receives the new key.

- [ ] **Step 2: Add coexistence and isolation assertions**

  Pre-store `openai-codex` OAuth, add `openai`, and assert Codex remains unchanged. Continue rejecting OAuth for embeddings, command/interpolated keys, environment fallback, wrong modes, and symlinks.

- [ ] **Step 3: Run the focused integration test**

  Run: `npm test -- test/embeddings/openai.test.ts -t "post-start login|coexist"`

  Expected: PASS with the existing lazy loader. If canonical store output exposes a compatibility failure, continue to Step 4.

- [ ] **Step 4: Make only canonical-shape compatibility changes exposed by the focused test**

  Preserve lazy loading. Do not cache the key before the embedding call or duplicate credential persistence.

- [ ] **Step 5: Verify GREEN**

  Run:

  ```bash
  npm test -- test/embeddings/openai.test.ts test/pi/credential-store.test.ts
  npm run typecheck
  ```

- [ ] **Step 6: Commit**

  ```bash
  git add src/embeddings/openai.ts test/embeddings/openai.test.ts
  git commit -m "test: prove live embedding login"
  ```

  Omit unchanged source paths.

---

### Task 12: Expanded Redacted Configuration Health

**Files:**

- Modify: `src/app/container.ts`
- Modify: `test/app/container.test.ts`

**Interfaces:**

- Adds:

  ```ts
  readonly embeddingCredential: "ready" | "missing" | "invalid";
  readonly conversationalSelection: "ready" | "missing" | "invalid";
  readonly conversationalCredential: "ready" | "missing" | "invalid";
  ```

- [ ] **Step 1: Write failing missing/ready tests**

  Missing auth/settings resolve health with `missing`, not an exception. Valid settings and matching direct credential report conversational `ready`; literal `openai` API key reports embedding `ready`.

- [ ] **Step 2: Write invalid-state tests**

  Malformed, wrong-mode, and symlink auth/settings report `invalid`. Output contains no provider/model IDs, paths, credential values, OAuth fields, hashes, or raw errors. External symlink targets remain untouched.

- [ ] **Step 3: Verify RED**

  Run: `npm test -- test/app/container.test.ts -t "configuration"`

- [ ] **Step 4: Add side-effect-free probes**

  Reuse verified readers. Do not construct a provider, refresh OAuth, resolve environment values, or make network requests. Convert only known auth/settings validation errors to `invalid`; keep unexpected registry/index failures as failures.

- [ ] **Step 5: Verify GREEN and denied-network behavior**

  Run:

  ```bash
  npm test -- test/app/container.test.ts
  npm run build
  home=$(mktemp -d)
  ARCHIVIST_HOME="$home" sandbox-exec -p '(version 1) (allow default) (deny network*)' node dist/bin/archivist.js --check
  rm -rf "$home"
  npm run typecheck
  ```

- [ ] **Step 6: Commit**

  ```bash
  git add src/app/container.ts test/app/container.test.ts
  git commit -m "feat: report pi configuration health"
  ```

---

### Task 13: First-Run TUI, CLI, and Documentation

**Files:**

- Modify: `src/pi/runtime.ts`
- Modify: `src/bin/archivist.ts`
- Modify: `test/pi/runtime.test.ts`
- Modify: `test/bin/archivist.test.ts`
- Modify: `README.md`
- Modify: `docs/layer-1.md`
- Modify: `test/release/layer-1-contract.test.ts`

**Interfaces:**

- Produces one fixed notice:

  ```text
  No authenticated model is selected. Use /login, then /model. Corpus import and search require an OpenAI API key from /login openai.
  ```

- Produces the public workflow:

  ```text
  archivist
  /login
  /model
  /login openai
  ```

- [ ] **Step 1: Write failing runtime/CLI tests**

  Missing configuration returns the fixed nonsecret `modelFallbackMessage`. Injected `main([])` calls `runInteractive` once with that message instead of returning `ARCHIVIST_COMMAND_FAILED`. Keep signal/shutdown behavior unchanged.

- [ ] **Step 2: Verify runtime/CLI RED**

  Run: `npm test -- test/pi/runtime.test.ts test/bin/archivist.test.ts -t "first launch|setup notice"`

- [ ] **Step 3: Implement notice propagation**

  Return the fixed message from runtime creation and pass the existing runtime value into InteractiveMode. Do not create a custom component or duplicate the message in multiple production modules.

- [ ] **Step 4: Write failing documentation contract**

  Require the four commands, isolated `auth.json`/`settings.json`, separate `openai` and `openai-codex`, and “without restarting.” Reject `npm exec -- pi` and `PI_CODING_AGENT_DIR=`.

- [ ] **Step 5: Verify documentation RED**

  Run: `npm test -- test/release/layer-1-contract.test.ts`

- [ ] **Step 6: Rewrite setup/recovery text only**

  Explain isolated persistence, no environment/normal-Pi fallback, immediate same-session activation, and the separate embedding API key. Keep install, limits, privacy, omissions, and provider-test text unchanged.

- [ ] **Step 7: Verify GREEN**

  Run:

  ```bash
  npm test -- test/pi/runtime.test.ts test/bin/archivist.test.ts test/release/layer-1-contract.test.ts
  npm run e2e
  npm run typecheck
  ```

- [ ] **Step 8: Commit**

  ```bash
  git add src/pi/runtime.ts src/bin/archivist.ts test/pi/runtime.test.ts test/bin/archivist.test.ts README.md docs/layer-1.md test/release/layer-1-contract.test.ts
  git commit -m "feat: configure pi inside archivist"
  ```

---

### Task 14: Whole-Feature Verification

**Files:**

- No product changes when verification is green.
- Any proven defect receives its own focused test/fix/commit before this task is rerun.

**Interfaces:**

- Consumes Tasks 1-13.
- Produces release evidence only.

- [ ] **Step 1: Run LSP diagnostics**

  Check every changed source and test file. Expected: zero TypeScript errors.

- [ ] **Step 2: Run complete offline verification**

  ```bash
  npm run check
  npm run e2e
  npm test -- test/real-provider.test.ts
  ```

  Expected: typecheck/build/tests pass; the real-provider test remains skipped without opt-in.

- [ ] **Step 3: Verify package and user-local link**

  ```bash
  npm pack --dry-run --json
  npm link
  command -v archivist
  ```

  Expected: package paths remain allowlisted and `archivist` resolves under `$HOME/.local/bin`.

- [ ] **Step 4: Verify first-run boundaries**

  Re-run the injected plain-TUI launch test. Run linked `archivist --check` with a fresh temporary `ARCHIVIST_HOME` under denied network. Expected: plain launch reaches InteractiveMode and health exits zero with redacted missing states.

- [ ] **Step 5: Verify scope and cleanliness**

  ```bash
  git diff --check
  git status --short
  git log --oneline --decorate -20
  ```

  Expected: only generated `dist/` and `node_modules/` are untracked. No credentials, settings, corpus state, sessions, locks, temporary files, or tarballs are tracked.

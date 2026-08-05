# Standard Pi Tools Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give Archivist Pi's `read`, `bash`, `edit`, and `write` tools and make every session use the directory from which Archivist was launched.

**Architecture:** Capture the launch directory once in the CLI and pass it explicitly into `createArchivistRuntime`. Use that fixed directory for Pi services, session metadata, replacement checks, and built-in tool resolution while retaining Archivist's explicit private session directory under `ARCHIVIST_HOME`. Configure all four built-ins and all seven existing corpus tools through Pi's supported session tool allowlist on every session creation.

**Tech Stack:** TypeScript, strict ESM, Node.js `>=22.19.0`, `@earendil-works/pi-coding-agent`, Vitest.

## Global Constraints

- Expose all four standard Pi coding tools: `read`, `bash`, `edit`, and `write`.
- Keep all seven existing Archivist corpus tools available.
- Capture the launch directory once; do not re-read `process.cwd()` during session replacement.
- Use the captured launch directory for the initial session, `/new`, `/resume`, `/fork`, and every standard Pi tool.
- Do not change Archivist's working directory to `ARCHIVIST_HOME`.
- Keep private application state and sessions under `ARCHIVIST_HOME`.
- Do not add Archivist-specific filesystem discovery tools.
- Accept the broader local-file access of standard Pi tools without adding new restrictions in this change.
- Preserve isolated Archivist credentials, settings, models, resources, corpus storage, and embedding behavior.
- Use strict TDD: add each regression first, run it and observe the expected failure, then implement the smallest passing change.
- Do not modify or discard the pre-existing uncommitted formatting change in the main checkout's `src/bin/archivist.ts`.

## File Structure

- Modify `src/bin/archivist.ts`: capture the launch directory once and pass it to runtime creation.
- Modify `src/pi/runtime.ts`: accept the fixed launch directory, use it as Pi/session cwd, retain private session storage, and enable eleven tools.
- Modify `resources/main-agent/AGENTS.md`: describe the four standard tools alongside the seven corpus tools.
- Modify `test/bin/archivist.test.ts`: prove the CLI captures and forwards cwd once.
- Modify `test/pi/runtime.test.ts`: prove initial/replacement cwd, private session storage, and the eleven-tool set.
- Modify `README.md`: document launch-directory behavior and standard tools.
- Modify `docs/layer-1.md`: update the Layer 1 runtime/tool description.
- Modify `test/release/layer-1-contract.test.ts`: enforce the revised public documentation contract.

---

### Task 1: Fixed Launch Working Directory

**Files:**

- Modify: `src/bin/archivist.ts:37-57, 120-170, 170-220`
- Modify: `src/pi/runtime.ts:354-439, 668-812`
- Test: `test/bin/archivist.test.ts:18-83`
- Test: `test/pi/runtime.test.ts:255-340, 1228-1410`

**Interfaces:**

- Produces: `createArchivistRuntime(container: ArchivistContainer, launchCwd: string, selection?: RuntimeSelection): Promise<AgentSessionRuntime>`.
- Produces: `CliDependencies.createRuntime(container, launchCwd)` and `CliDependencies.getWorkingDirectory(): string`.
- Preserves: `SessionManager.create(launchCwd, container.layout.sessionsDir)` so session metadata uses the launch directory while files stay in the private sessions directory.
- Preserves: all existing auth, settings, model, session-path, and runtime-disposal behavior.

- [ ] **Step 1: Add a failing CLI test that proves cwd is captured once and forwarded**

Add `getWorkingDirectory` to the fake dependency builder and write a focused test in `test/bin/archivist.test.ts`:

```ts
it("captures the launch directory once and passes it to runtime creation", async () => {
 const fixture = dependencies();
 const getWorkingDirectory = vi
  .fn<() => string>()
  .mockReturnValue("/workspace/from-launch");
 fixture.values.getWorkingDirectory = getWorkingDirectory;

 await main([], fixture.values);

 expect(getWorkingDirectory).toHaveBeenCalledOnce();
 expect(fixture.values.createRuntime).toHaveBeenCalledWith(
  fixture.app,
  "/workspace/from-launch",
 );
});
```

Update the test-only dependency shape enough for the test to compile, but do not change production behavior yet:

```ts
getWorkingDirectory: vi.fn(() => "/test-launch-directory"),
createRuntime: vi.fn(async (_container, _launchCwd) => runtime),
```

- [ ] **Step 2: Run the CLI regression and verify RED**

Run:

```bash
npm test -- test/bin/archivist.test.ts -t "captures the launch directory once"
```

Expected: FAIL because `main()` does not call `getWorkingDirectory()` and calls `createRuntime` with only the container.

- [ ] **Step 3: Add failing runtime tests for initial and replacement cwd**

Change existing expectations that use `app.layout.home` as cwd to use a distinct launch directory created under the test temporary root:

```ts
const launchCwd = resolve(app.layout.home, "launch-workspace");
await mkdir(launchCwd);
const runtime = await createArchivistRuntime(app, launchCwd, selection);

expect(runtime.cwd).toBe(launchCwd);
expect(runtime.session.sessionManager.getCwd()).toBe(launchCwd);
expect(runtime.session.sessionManager.getSessionDir()).toBe(app.layout.sessionsDir);
expect(sessionCreates).toEqual([[launchCwd, app.layout.sessionsDir]]);
```

Capture the runtime factory and prove it accepts only the fixed launch cwd:

```ts
await expect(capturedFactory?.({
 cwd: resolve(launchCwd, "other"),
 agentDir: dirname(app.layout.piAuth),
 sessionManager: SessionManager.inMemory(resolve(launchCwd, "other")),
})).rejects.toMatchObject({ code: "ARCHIVIST_PI_CWD_INVALID" });
```

Update resume/import fixtures to serialize `launchCwd` in the JSONL header and prove a contained session with that cwd is accepted while a `cwdOverride` to another directory is rejected.

- [ ] **Step 4: Run the runtime cwd regressions and verify RED**

Run:

```bash
npm test -- test/pi/runtime.test.ts -t "launch|working directory|runtime factory cwd|resume and import"
```

Expected: FAIL because `createArchivistRuntime` still uses `app.layout.home` as the Pi and session cwd.

- [ ] **Step 5: Implement one-time CLI cwd capture**

Change `CliDependencies` and production dependencies in `src/bin/archivist.ts`:

```ts
export interface CliDependencies<
 Container extends CliContainer = ArchivistContainer,
 Runtime extends CliRuntime = AgentSessionRuntime,
> {
 readonly nodeVersion: string;
 getWorkingDirectory(): string;
 createContainer(): Promise<Container>;
 createRuntime(container: Container, launchCwd: string): Promise<Runtime>;
 // existing members remain unchanged
}
```

```ts
const productionCliDependencies: CliDependencies = {
 nodeVersion: process.versions.node,
 getWorkingDirectory: () => process.cwd(),
 createContainer: createArchivistContainer,
 createRuntime: createArchivistRuntime,
 // existing members remain unchanged
};
```

In the interactive path of `main()`, capture once before runtime creation and pass the value through:

```ts
const launchCwd = dependencies.getWorkingDirectory();
const container = await dependencies.createContainer();
// --check keeps its existing provider-free flow
runtime = await dependencies.createRuntime(container, launchCwd);
```

Do not call `getWorkingDirectory()` from a replacement-session callback.

- [ ] **Step 6: Implement fixed runtime cwd with private session storage**

Change the runtime signature in `src/pi/runtime.ts`:

```ts
export async function createArchivistRuntime(
 container: ArchivistContainer,
 launchCwd: string,
 selection?: RuntimeSelection,
): Promise<AgentSessionRuntime> {
```

Use `launchCwd` consistently:

```ts
const services: AgentSessionServices = {
 cwd: launchCwd,
 agentDir: piDir,
 modelRuntime,
 settingsManager,
 resourceLoader,
 diagnostics: [],
};
```

```ts
if (
 cwd !== launchCwd ||
 agentDir !== piDir ||
 sessionManager.getCwd() !== launchCwd
) {
 throw stableError(
  "ARCHIVIST_PI_CWD_INVALID",
  "The Archivist session working directory cannot change.",
 );
}
```

```ts
const sessionManager = SessionManager.create(
 launchCwd,
 container.layout.sessionsDir,
);
const runtime = await createAgentSessionRuntime(createRuntime, {
 cwd: launchCwd,
 agentDir: piDir,
 sessionManager,
});
```

Thread `launchCwd` through `installSessionBoundary` and `assertSafeResume`. Validate session-file containment against `container.layout.sessionsDir` exactly as before, but compare `sessionManager.getCwd()` with `launchCwd` instead of `layout.home`.

Do not move any path from `container.layout` and do not use `launchCwd` for credentials, settings, models, registry, index, managed documents, or session-file storage.

- [ ] **Step 7: Update all call sites and fixtures for the explicit signature**

Every test call must pass an explicit launch cwd before an optional selection:

```ts
await createArchivistRuntime(app, launchCwd);
await createArchivistRuntime(app, launchCwd, selection);
```

For tests unrelated to cwd, use a small helper rather than repeating `app.layout.home`:

```ts
const launchCwdFor = (app: ArchivistContainer): string => app.layout.home;
```

Do not use an optional/default launch cwd in production; an explicit argument prevents accidental fallback to `ARCHIVIST_HOME`.

- [ ] **Step 8: Run focused tests and verify GREEN**

Run:

```bash
npm test -- test/bin/archivist.test.ts test/pi/runtime.test.ts
```

Expected: PASS with the CLI calling the cwd dependency once, runtime/session cwd equal to the captured launch directory, replacement checks fixed to that directory, and session files still under `app.layout.sessionsDir`.

- [ ] **Step 9: Run proactive diagnostics**

Run LSP diagnostics on:

```text
src/bin/archivist.ts
src/pi/runtime.ts
test/bin/archivist.test.ts
test/pi/runtime.test.ts
```

Expected: zero TypeScript diagnostics.

- [ ] **Step 10: Commit Task 1**

```bash
git add src/bin/archivist.ts src/pi/runtime.ts test/bin/archivist.test.ts test/pi/runtime.test.ts
git commit -m "feat: use archivist launch directory"
```

---

### Task 2: Standard Pi Coding Tools

**Files:**

- Modify: `src/pi/runtime.ts:690-790`
- Modify: `resources/main-agent/AGENTS.md:1-24`
- Test: `test/pi/runtime.test.ts:255-335`
- Test: `test/pi/resources.test.ts`

**Interfaces:**

- Consumes: `createArchivistRuntime(container, launchCwd, selection?)` from Task 1.
- Produces: a session allowlist containing `read`, `bash`, `edit`, `write`, plus all values from the existing `TOOL_NAMES` tuple.
- Produces: the same eleven-tool set on initial, first-run, `/new`, `/resume`, and `/fork` session creation.

- [ ] **Step 1: Add a failing exact-tool-set test**

In `test/pi/runtime.test.ts`, define the expected names without changing production constants:

```ts
const standardToolNames = ["read", "bash", "edit", "write"] as const;
const allToolNames = [...standardToolNames, ...toolNames];
```

Replace the initial configured and first-run assertions with exact set assertions:

```ts
expect(runtime.session.getActiveToolNames()).toEqual(allToolNames);
expect(runtime.session.agent.state.tools.map((tool) => tool.name)).toEqual(
 allToolNames,
);
```

Add a replacement regression by capturing successive calls to `createAgentSessionFromServices`, invoking the existing runtime replacement flows, and asserting each call receives:

```ts
expect.objectContaining({ tools: allToolNames })
```

The test must cover the initial session and the test suite's existing `/new`, resume, and fork replacement paths.

- [ ] **Step 2: Run the tool-set regressions and verify RED**

Run:

```bash
npm test -- test/pi/runtime.test.ts -t "tools|new|resume|fork"
```

Expected: FAIL because only the seven values from `TOOL_NAMES` are currently passed to Pi.

- [ ] **Step 3: Add a failing bundled-policy test**

In `test/pi/resources.test.ts`, change the policy assertion so it requires the four standard tool names and all seven Archivist tool names:

```ts
for (const name of ["read", "bash", "edit", "write", ...toolNames]) {
 expect(policy).toContain(`\`${name}\``);
}
expect(policy).not.toContain("Do not use filesystem, shell, coding");
```

- [ ] **Step 4: Run the policy regression and verify RED**

Run:

```bash
npm test -- test/pi/resources.test.ts
```

Expected: FAIL because the bundled policy currently says only seven tools exist and forbids filesystem, shell, and coding tools.

- [ ] **Step 5: Enable all four built-ins through Pi's supported allowlist**

In `src/pi/runtime.ts`, define a local immutable allowlist next to the custom-tool creation:

```ts
const standardToolNames = ["read", "bash", "edit", "write"] as const;
const enabledToolNames = [...standardToolNames, ...TOOL_NAMES];
```

Pass it during every session creation:

```ts
const created = await createAgentSessionFromServices({
 services,
 sessionManager,
 // existing model/session options
 tools: enabledToolNames,
 customTools,
});
```

Do not mutate `session.agent.state.tools` after creation. Pi must construct its standard tools using the fixed `services.cwd` from Task 1.

- [ ] **Step 6: Update the bundled policy only for the agreed tool behavior**

Revise `resources/main-agent/AGENTS.md` so it names the four standard Pi tools and seven Archivist tools. Remove statements that prohibit filesystem, shell, and coding tools. State that the agent can use the standard tools to work with local files through natural-language requests and can use the existing Archivist tools to import and query the corpus.

Do not add a sandbox, path restrictions, confirmation requirements, new filesystem tools, or unrelated policy changes.

- [ ] **Step 7: Run focused tests and verify GREEN**

Run:

```bash
npm test -- test/pi/runtime.test.ts test/pi/resources.test.ts
```

Expected: PASS with the exact eleven-tool set on every covered session and an updated bundled policy.

- [ ] **Step 8: Run proactive diagnostics**

Run LSP diagnostics on:

```text
src/pi/runtime.ts
test/pi/runtime.test.ts
test/pi/resources.test.ts
```

Expected: zero TypeScript diagnostics.

- [ ] **Step 9: Commit Task 2**

```bash
git add src/pi/runtime.ts resources/main-agent/AGENTS.md test/pi/runtime.test.ts test/pi/resources.test.ts
git commit -m "feat: enable standard pi tools"
```

---

### Task 3: Public Contract and Whole-Feature Verification

**Files:**

- Modify: `README.md:38-48`
- Modify: `docs/layer-1.md:35-50`
- Modify: `test/release/layer-1-contract.test.ts:85-155`

**Interfaces:**

- Consumes: fixed launch cwd from Task 1 and eleven-tool runtime from Task 2.
- Produces: release documentation that states only the behavior approved in `docs/superpowers/specs/2026-08-05-standard-pi-tools-design.md`.

- [ ] **Step 1: Change release assertions first**

In `test/release/layer-1-contract.test.ts`, remove assertions that require:

```text
No general filesystem, shell, or coding tools
no general tools
```

Add assertions for the agreed public behavior:

```ts
for (const document of [readme, layerOne]) {
 expect(document).toContain("read");
 expect(document).toContain("bash");
 expect(document).toContain("edit");
 expect(document).toContain("write");
 expect(document).toContain("directory where Archivist was launched");
 expect(document).toContain("ARCHIVIST_HOME");
}
```

Keep existing assertions for all seven Archivist corpus tool names.

- [ ] **Step 2: Run the release regression and verify RED**

Run:

```bash
npm test -- test/release/layer-1-contract.test.ts -t "documents"
```

Expected: FAIL because README and Layer 1 documentation still say no general filesystem, shell, or coding tools are available and do not state launch-directory behavior.

- [ ] **Step 3: Update README and Layer 1 documentation**

Make the smallest documentation change matching the approved spec:

```md
Archivist uses the directory where it was launched as its working directory. The `read`, `bash`, `edit`, and `write` tools are available alongside Archivist's seven corpus tools. Private application state and sessions remain under `ARCHIVIST_HOME`.
```

Also state that these standard tools give the selected model broader access to local files and that this trade-off is currently accepted for natural-language control. Do not introduce unapproved sandbox, permission, fallback, or policy claims.

- [ ] **Step 4: Run release tests and verify GREEN**

Run:

```bash
npm test -- test/release/layer-1-contract.test.ts
```

Expected: PASS.

- [ ] **Step 5: Run the complete verification matrix**

Run:

```bash
npm run check
npm run e2e
```

Expected:

- TypeScript typecheck passes.
- All non-opt-in tests pass.
- Build passes.
- End-to-end test passes.
- The real-provider test remains skipped unless explicitly enabled.

- [ ] **Step 6: Run diagnostics on every changed TypeScript file**

Run LSP diagnostics on:

```text
src/bin/archivist.ts
src/pi/runtime.ts
test/bin/archivist.test.ts
test/pi/runtime.test.ts
test/pi/resources.test.ts
test/release/layer-1-contract.test.ts
```

Expected: zero TypeScript diagnostics.

- [ ] **Step 7: Verify release packaging and executable behavior**

Run:

```bash
npm pack --dry-run --json
ARCHIVIST_HOME="$(mktemp -d)" archivist --check
```

Expected:

- Package contents remain within the existing release allowlist.
- `archivist --check` exits successfully without network access.
- Health output remains redacted.

Then launch from a temporary directory and manually confirm the TUI starts there:

```bash
launch_dir="$(mktemp -d)"
cd "$launch_dir"
archivist
```

In the TUI, ask Archivist to report its working directory with `bash`. Expected: the reported directory equals `launch_dir`. Exit without changing files.

- [ ] **Step 8: Check repository cleanliness**

Run:

```bash
git diff --check
git status --short
git log --oneline --decorate -8
```

Expected: no whitespace errors; only known generated `dist/` and `node_modules/` entries or pre-existing main-checkout files are untracked/modified. No secrets, private Pi state, sessions, managed documents, or temporary launch-directory files are staged.

- [ ] **Step 9: Commit Task 3**

```bash
git add README.md docs/layer-1.md test/release/layer-1-contract.test.ts
git commit -m "docs: describe standard archivist tools"
```

- [ ] **Step 10: Request final whole-branch review**

Review the complete branch diff against:

```text
docs/superpowers/specs/2026-08-05-standard-pi-tools-design.md
docs/superpowers/plans/2026-08-05-standard-pi-tools.md
```

The review must confirm:

- Exactly the four standard Pi tools and seven existing Archivist tools are enabled.
- Every initial and replacement session uses the captured launch directory.
- Private state and session files remain under `ARCHIVIST_HOME`.
- No new Archivist-specific filesystem tool or unapproved behavior was added.
- Tests and documentation match the approved spec.

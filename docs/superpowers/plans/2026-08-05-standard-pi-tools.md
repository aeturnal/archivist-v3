# Standard Pi Tools Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give Archivist Pi's `read`, `bash`, `edit`, and `write` tools and make every session use the directory from which Archivist was launched.

**Architecture:** Capture the launch directory once in the CLI and pass it into the Archivist runtime. Use that directory as the working directory for every initial and replacement session. Configure Pi's four standard tools alongside the seven existing Archivist tools while keeping private state and session files under `ARCHIVIST_HOME`.

**Tech Stack:** TypeScript, strict ESM, Node.js `>=22.19.0`, `@earendil-works/pi-coding-agent`, Vitest.

## Global Constraints

- Expose `read`, `bash`, `edit`, and `write`.
- Keep all seven existing Archivist corpus tools available.
- Do not create new Archivist-specific tools for finding or reading files.
- Capture the launch directory once.
- Use the launch directory for the initial session, `/new`, `/resume`, `/fork`, and all four standard tools.
- Do not change Archivist's working directory to `ARCHIVIST_HOME`.
- Keep private application state and sessions under `ARCHIVIST_HOME`.
- Accept the broader local-file access of standard Pi tools for natural-language control.
- Use test-driven development: add each regression first, observe the expected failure, and then make the smallest passing change.

## File Structure

- Modify `src/bin/archivist.ts`: capture and forward the launch directory.
- Modify `src/pi/runtime.ts`: use the launch directory for sessions and enable the four standard tools.
- Modify `resources/main-agent/AGENTS.md`: remove the existing prohibition against the four standard tools.
- Modify `test/bin/archivist.test.ts`: prove the CLI captures and forwards the launch directory once.
- Modify `test/pi/runtime.test.ts`: prove working-directory and tool behavior for initial and replacement sessions.
- Modify `test/pi/resources.test.ts`: prove the bundled policy permits the agreed tools.
- Modify `README.md`, `docs/layer-1.md`, and `test/release/layer-1-contract.test.ts`: document and enforce the agreed public behavior.

---

### Task 1: Capture and Use the Launch Directory

**Files:**

- Modify: `src/bin/archivist.ts`
- Modify: `src/pi/runtime.ts`
- Test: `test/bin/archivist.test.ts`
- Test: `test/pi/runtime.test.ts`

**Interfaces:**

- Produce: `CliDependencies.getWorkingDirectory(): string`.
- Produce: `CliDependencies.createRuntime(container, launchCwd)`.
- Produce: `createArchivistRuntime(container, launchCwd, selection?)`.

- [ ] **Step 1: Add a failing CLI test**

Add a controllable working-directory dependency to the test fixture:

```ts
getWorkingDirectory: vi.fn(() => "/test-launch-directory"),
createRuntime: vi.fn(async (_container, _launchCwd) => runtime),
```

Add this test:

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

- [ ] **Step 2: Run the CLI test and verify RED**

Run:

```bash
npm test -- test/bin/archivist.test.ts -t "captures the launch directory once"
```

Expected: FAIL because the CLI does not yet read or forward the launch directory.

- [ ] **Step 3: Add failing runtime tests**

Create a launch directory distinct from `ARCHIVIST_HOME`:

```ts
const launchCwd = resolve(app.layout.home, "launch-workspace");
await mkdir(launchCwd);
const runtime = await createArchivistRuntime(app, launchCwd, selection);
```

Assert the initial session uses it while session files remain private:

```ts
expect(runtime.cwd).toBe(launchCwd);
expect(runtime.session.sessionManager.getCwd()).toBe(launchCwd);
expect(runtime.session.sessionManager.getSessionDir()).toBe(app.layout.sessionsDir);
```

Use the existing `/new`, `/resume`, and `/fork` test flows to assert each resulting session has:

```ts
expect(runtime.session.sessionManager.getCwd()).toBe(launchCwd);
```

Assert their session files remain under `app.layout.sessionsDir`.

- [ ] **Step 4: Run the runtime tests and verify RED**

Run:

```bash
npm test -- test/pi/runtime.test.ts -t "launch directory|new|resume|fork"
```

Expected: FAIL because the runtime currently uses `app.layout.home` as its working directory.

- [ ] **Step 5: Capture the launch directory once in the CLI**

Change the dependency interface:

```ts
export interface CliDependencies<
 Container extends CliContainer = ArchivistContainer,
 Runtime extends CliRuntime = AgentSessionRuntime,
> {
 readonly nodeVersion: string;
 getWorkingDirectory(): string;
 createContainer(): Promise<Container>;
 createRuntime(container: Container, launchCwd: string): Promise<Runtime>;
 // Keep the existing remaining members.
}
```

Change production dependencies:

```ts
getWorkingDirectory: () => process.cwd(),
createRuntime: createArchivistRuntime,
```

Capture and forward the value in `main()`:

```ts
const launchCwd = dependencies.getWorkingDirectory();
const container = await dependencies.createContainer();
runtime = await dependencies.createRuntime(container, launchCwd);
```

- [ ] **Step 6: Use the launch directory in the runtime**

Change the runtime signature:

```ts
export async function createArchivistRuntime(
 container: ArchivistContainer,
 launchCwd: string,
 selection?: RuntimeSelection,
): Promise<AgentSessionRuntime> {
```

Use `launchCwd` as the Pi service cwd:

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

Create the session manager with launch-directory metadata and Archivist's private session directory:

```ts
const sessionManager = SessionManager.create(
 launchCwd,
 container.layout.sessionsDir,
);
```

Pass `launchCwd` to `createAgentSessionRuntime`. Update the runtime's existing cwd comparisons and session-resume handling to compare with the captured launch directory instead of `container.layout.home`.

Update every `createArchivistRuntime` test call to pass an explicit launch directory.

- [ ] **Step 7: Run focused tests and verify GREEN**

Run:

```bash
npm test -- test/bin/archivist.test.ts test/pi/runtime.test.ts
```

Expected: PASS. Initial, new, resumed, and forked sessions use the captured launch directory, while session files remain in `app.layout.sessionsDir`.

- [ ] **Step 8: Check diagnostics**

Run LSP diagnostics on:

```text
src/bin/archivist.ts
src/pi/runtime.ts
test/bin/archivist.test.ts
test/pi/runtime.test.ts
```

Expected: zero diagnostics.

- [ ] **Step 9: Commit**

```bash
git add src/bin/archivist.ts src/pi/runtime.ts test/bin/archivist.test.ts test/pi/runtime.test.ts
git commit -m "feat: use archivist launch directory"
```

---

### Task 2: Enable the Four Standard Pi Tools

**Files:**

- Modify: `src/pi/runtime.ts`
- Modify: `resources/main-agent/AGENTS.md`
- Test: `test/pi/runtime.test.ts`
- Test: `test/pi/resources.test.ts`

**Interfaces:**

- Consume: `createArchivistRuntime(container, launchCwd, selection?)` from Task 1.
- Produce: sessions containing `read`, `bash`, `edit`, `write`, and all seven existing Archivist tools.

- [ ] **Step 1: Add failing runtime tool tests**

Define the expected tools in the test:

```ts
const standardToolNames = ["read", "bash", "edit", "write"] as const;
const expectedToolNames = [...standardToolNames, ...toolNames];
```

For the initial session and existing `/new`, `/resume`, and `/fork` flows, assert:

```ts
expect(runtime.session.getActiveToolNames()).toEqual(
 expect.arrayContaining(expectedToolNames),
);
expect(runtime.session.getActiveToolNames()).toHaveLength(11);
```

- [ ] **Step 2: Run the runtime tool tests and verify RED**

Run:

```bash
npm test -- test/pi/runtime.test.ts -t "tools|new|resume|fork"
```

Expected: FAIL because the sessions currently contain only the seven Archivist tools.

- [ ] **Step 3: Add a failing bundled-policy test**

In `test/pi/resources.test.ts`, require the four standard names alongside the existing Archivist tool names:

```ts
for (const name of ["read", "bash", "edit", "write", ...toolNames]) {
 expect(policy).toContain(`\`${name}\``);
}
expect(policy).not.toContain(
 "Do not use filesystem, shell, coding, or general-purpose tools.",
);
```

- [ ] **Step 4: Run the policy test and verify RED**

Run:

```bash
npm test -- test/pi/resources.test.ts
```

Expected: FAIL because the bundled policy currently prohibits the standard tools.

- [ ] **Step 5: Enable the tools when each session is created**

In `src/pi/runtime.ts`, create the allowlist:

```ts
const standardToolNames = ["read", "bash", "edit", "write"] as const;
const enabledToolNames = [...standardToolNames, ...TOOL_NAMES];
```

Pass it through the existing session factory:

```ts
const created = await createAgentSessionFromServices({
 services,
 sessionManager,
 // Keep the existing model and session options.
 tools: enabledToolNames,
 customTools,
});
```

Because every initial and replacement session uses this factory, each receives the same tool set and the launch-directory cwd from Task 1.

- [ ] **Step 6: Update the bundled policy**

Change `resources/main-agent/AGENTS.md` only as needed to list `read`, `bash`, `edit`, and `write` alongside the seven existing Archivist tools and remove its prohibition against those standard tools.

- [ ] **Step 7: Run focused tests and verify GREEN**

Run:

```bash
npm test -- test/pi/runtime.test.ts test/pi/resources.test.ts
```

Expected: PASS with eleven tools in initial, new, resumed, and forked sessions.

- [ ] **Step 8: Check diagnostics**

Run LSP diagnostics on:

```text
src/pi/runtime.ts
test/pi/runtime.test.ts
test/pi/resources.test.ts
```

Expected: zero diagnostics.

- [ ] **Step 9: Commit**

```bash
git add src/pi/runtime.ts resources/main-agent/AGENTS.md test/pi/runtime.test.ts test/pi/resources.test.ts
git commit -m "feat: enable standard pi tools"
```

---

### Task 3: Document and Verify the Agreed Behavior

**Files:**

- Modify: `README.md`
- Modify: `docs/layer-1.md`
- Modify: `test/release/layer-1-contract.test.ts`

**Interfaces:**

- Consume: fixed launch-directory behavior from Task 1.
- Consume: eleven-tool sessions from Task 2.
- Produce: public documentation matching `docs/superpowers/specs/2026-08-05-standard-pi-tools-design.md`.

- [ ] **Step 1: Add failing release assertions**

Remove release assertions requiring the old statements:

```text
No general filesystem, shell, or coding tools
no general tools
```

Add assertions for the approved behavior:

```ts
for (const document of [readme, layerOne]) {
 for (const tool of ["read", "bash", "edit", "write"]) {
  expect(document).toContain(tool);
 }
 expect(document).toContain("directory where Archivist was launched");
 expect(document).toContain("ARCHIVIST_HOME");
}
```

Keep the existing assertions for the seven Archivist corpus tools.

- [ ] **Step 2: Run the release test and verify RED**

Run:

```bash
npm test -- test/release/layer-1-contract.test.ts -t "documents"
```

Expected: FAIL because the documents still describe the old tool behavior.

- [ ] **Step 3: Update the public documentation**

Update `README.md` and `docs/layer-1.md` to state only the approved behavior:

```md
Archivist uses the directory where it was launched as its working directory. The `read`, `bash`, `edit`, and `write` tools are available alongside Archivist's seven corpus tools. Private application state and sessions remain under `ARCHIVIST_HOME`.
```

Also state that the standard tools give the selected model broader local-file access and that this is currently accepted for natural-language control.

- [ ] **Step 4: Run the release test and verify GREEN**

Run:

```bash
npm test -- test/release/layer-1-contract.test.ts
```

Expected: PASS.

- [ ] **Step 5: Run whole-project verification**

Run:

```bash
npm run check
npm run e2e
```

Expected: typecheck, tests, build, and end-to-end verification pass.

- [ ] **Step 6: Check diagnostics on changed TypeScript files**

Run LSP diagnostics on:

```text
src/bin/archivist.ts
src/pi/runtime.ts
test/bin/archivist.test.ts
test/pi/runtime.test.ts
test/pi/resources.test.ts
test/release/layer-1-contract.test.ts
```

Expected: zero diagnostics.

- [ ] **Step 7: Check the final diff**

Run:

```bash
git diff --check
git status --short
git diff --stat
```

Expected: no whitespace errors and no unrelated files included in the feature diff.

- [ ] **Step 8: Commit**

```bash
git add README.md docs/layer-1.md test/release/layer-1-contract.test.ts
git commit -m "docs: describe standard archivist tools"
```

- [ ] **Step 9: Request final review**

Review the branch against:

```text
docs/superpowers/specs/2026-08-05-standard-pi-tools-design.md
docs/superpowers/plans/2026-08-05-standard-pi-tools.md
```

Confirm only the approved outcomes:

- The four standard Pi tools are available alongside the seven existing Archivist tools.
- The launch directory is used by initial, new, resumed, and forked sessions.
- Private state and sessions remain under `ARCHIVIST_HOME`.
- No new Archivist-specific filesystem tools were added.

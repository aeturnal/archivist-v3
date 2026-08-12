# Task 4 Report: In-memory normal-runtime seam

## RED

Added `creates a fresh in-memory normal runtime for evaluation` to `test/pi/runtime.test.ts` before production changes.

```text
$ npx vitest --run test/pi/runtime.test.ts
FAIL  test/pi/runtime.test.ts > creates a fresh in-memory normal runtime for evaluation
AssertionError: expected "create" to not be called at all, but actually been called 2 times
Tests  1 failed | 66 passed (67)
```

The failure showed the requested option still followed `SessionManager.create(launchCwd, sessionsDir)`.

## GREEN / verification

```text
$ npx vitest --run test/pi/runtime.test.ts test/pi/tools.test.ts
Test Files  2 passed (2)
Tests  100 passed (100)

$ npm run typecheck
> tsc -p tsconfig.json --noEmit
(exit 0)

$ git diff --check
(exit 0)
```

All tests use the local fake embedding provider; no provider call is made.

## Files

- `src/pi/runtime.ts`
  - Added the fourth optional `{ inMemory?: boolean }` runtime argument.
  - In memory mode uses `SessionManager.inMemory(launchCwd)` and transiently overrides retry and compaction to disabled.
  - Allows only an unpersisted session manager through the existing runtime session boundary in that mode.
- `test/pi/runtime.test.ts`
  - Covers no session file/persistence, disabled controls, preserved policy/tools/model/thinking, and independent fresh search/publication state.

## Self-review

- Traced the CLI caller: it still invokes the original three-argument form, so normal persistent behavior is unchanged.
- Reused Pi `SettingsManager.applyOverrides`; it changes effective settings only and does not persist evaluator overrides.
- No copied runtime, dependency, or one-implementation interface was added.
- The test would fail if session creation becomes persistent, either control is re-enabled, normal tools/policy/model/thinking are dropped, or evaluation sessions share turn state.

## Concerns

The option is intentionally narrow and internal-by-convention. Add a named exported options type only if another public runtime consumer needs to reference it explicitly.

## Fix round 1: block persisted transitions

### RED

Added `blocks persisted session transitions from an in-memory runtime` before changing the runtime boundary.

```text
$ npx vitest --run test/pi/runtime.test.ts
FAIL  test/pi/runtime.test.ts > blocks persisted session transitions from an in-memory runtime
AssertionError: promise resolved "{ cancelled: false }" instead of rejecting
Tests  1 failed | 67 passed (68)
```

The existing session boundary validated the private path and delegated both `switchSession()` and `importFromJsonl()` even for an in-memory runtime, allowing Pi to replace its manager with a persistent one.

### Fix

- Added one local shared guard in the existing session boundary before either transition can validate/open a session or delegate to Pi.
- Passed the existing in-memory mode flag into that boundary; normal mode retains the previous validation and delegation path.

### Verification

```text
$ npx vitest --run test/pi/runtime.test.ts test/pi/tools.test.ts
Test Files  2 passed (2)
Tests  101 passed (101)

$ npm run typecheck
> tsc -p tsconfig.json --noEmit
(exit 0)

$ git diff --check
(exit 0)
```

The regression uses only the local fake embedding provider. It proves an in-memory runtime retains its fileless manager, calls neither Pi's session opener nor either replacement method, and that the existing default-mode delegation test remains green.

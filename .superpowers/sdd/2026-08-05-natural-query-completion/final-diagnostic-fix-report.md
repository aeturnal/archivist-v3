# Final diagnostic fix report

## Changed file

- `test/pi/runtime.test.ts` — added `firstTextContent`, which requires the first tool content item to have `type === "text"` before returning its `text` field. Replaced the three unsafe reads at lines 1495, 1513, and 1519 with this helper.

## Diagnostic RED evidence

Before the fix, the targeted TypeScript check reported:

```text
test/pi/runtime.test.ts(1495,55): error TS2339: Property 'text' does not exist on type 'TextContent | ImageContent'.
  Property 'text' does not exist on type 'ImageContent'.
test/pi/runtime.test.ts(1513,34): error TS2339: Property 'text' does not exist on type 'TextContent | ImageContent'.
  Property 'text' does not exist on type 'ImageContent'.
test/pi/runtime.test.ts(1519,38): error TS2339: Property 'text' does not exist on type 'TextContent | ImageContent'.
  Property 'text' does not exist on type 'ImageContent'.
```

## Verification output

- `npm test -- test/pi/runtime.test.ts` — passed: 1 test file, 65 tests.
- `npm run typecheck` — passed with exit code 0.
- `npm exec tsc -- --noEmit --target ES2024 --module NodeNext --moduleResolution NodeNext --strict --noUncheckedIndexedAccess --exactOptionalPropertyTypes --verbatimModuleSyntax --skipLibCheck --types node,vitest/globals test/pi/runtime.test.ts` — passed with exit code 0; this directly verifies the formerly failing test-file diagnostics.
- `git diff --check` — passed with exit code 0.

## Commit SHA

`9f60bcb38d96239776a3c8271b8c98249e4c1f0f` (`test: narrow runtime tool content`)

## Self-review

- The helper narrows the discriminated union using `content?.type !== "text"`; it rejects missing and image content without a cast.
- All three reported `.text` accesses now use the helper.
- No production code or production behavior changed.

## Concerns

- `npm run typecheck` includes only `src/**/*.ts` under the repository `tsconfig.json`, so it does not itself typecheck this test file. The targeted compiler command above was run to verify the three LSP diagnostics.
- The test run emitted Node's existing experimental SQLite warning.

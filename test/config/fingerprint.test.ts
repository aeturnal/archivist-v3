import { expect, it } from "vitest";
import {
	assertSameFingerprint,
	createFingerprint,
} from "../../src/config/fingerprint.js";
import { temporaryLayout } from "../helpers.js";

const EXPECTED_FINGERPRINT = {
	value: "ce83bf9c99fdd02ebceb9cbee3f873c8599d480e92fed0849f066323375cbdff",
	provider: "openai",
	model: "text-embedding-3-small",
	dimensions: 1536,
	normalization: "l2-v1",
	metric: "cosine",
	embeddingImplementation: "openai-v1",
	chunkingVersion: "heading-v1",
	targetChunkCharacters: 1800,
	overlapCharacters: 0,
	schemaVersion: 1,
} as const;

it("creates the complete fingerprint from canonical bytes", () => {
	expect(createFingerprint()).toEqual(EXPECTED_FINGERPRINT);
});

const MISMATCH_ERROR = {
	code: "ARCHIVIST_FINGERPRINT_MISMATCH",
	message: "The index fingerprint does not match the required values.",
} as const;

const MISMATCHES = [
	{ field: "value", changedValue: "different" },
	{ field: "provider", changedValue: "fake" },
	{ field: "model", changedValue: "other-model" },
	{ field: "dimensions", changedValue: 3072 },
	{ field: "normalization", changedValue: "none" },
	{ field: "metric", changedValue: "dot" },
	{ field: "embeddingImplementation", changedValue: "openai-v2" },
	{ field: "chunkingVersion", changedValue: "heading-v2" },
	{ field: "targetChunkCharacters", changedValue: 2000 },
	{ field: "overlapCharacters", changedValue: 100 },
	{ field: "schemaVersion", changedValue: 2 },
] as const;

it.each(MISMATCHES)(
	"rejects a changed $field with the exact redacted error",
	({ field, changedValue }) => {
		const expected = createFingerprint();
		const actual = { ...expected };
		Reflect.set(actual, field, changedValue);

		let thrown: unknown;
		try {
			assertSameFingerprint(actual, expected);
		} catch (error) {
			thrown = error;
		}

		expect(thrown).toStrictEqual(MISMATCH_ERROR);
	},
);

it("exposes the canonical fingerprint through temporary layouts", async () => {
	const layout = await temporaryLayout();

	expect(layout.fingerprint).toEqual(EXPECTED_FINGERPRINT);
});

import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { DeterministicFakeEmbeddingProvider } from "../../src/embeddings/fake.js";
import { normalizeVector } from "../../src/embeddings/provider.js";

function digestFloat32LittleEndian(values: Float32Array): string {
	const bytes = new Uint8Array(values.length * Float32Array.BYTES_PER_ELEMENT);
	const view = new DataView(bytes.buffer);

	for (let index = 0; index < values.length; index += 1) {
		view.setFloat32(
			index * Float32Array.BYTES_PER_ELEMENT,
			values[index]!,
			true,
		);
	}

	return createHash("sha256").update(bytes).digest("hex");
}

it("returns repeatable normalized 1536-dimensional vectors", async () => {
	const provider = new DeterministicFakeEmbeddingProvider();
	const [first] = await provider.embed(["same text"]);
	const [second] = await provider.embed(["same text"]);

	expect(first).toHaveLength(1536);
	expect([...first!]).toEqual([...second!]);
	expect(Number.isFinite(Math.hypot(...first!))).toBe(true);
	expect(Math.hypot(...first!)).toBeCloseTo(1, 8);
});

it("preserves the fake-v1 full-vector compatibility output", async () => {
	const provider = new DeterministicFakeEmbeddingProvider();
	const [vector] = await provider.embed(["fake-v1 compatibility fixture"]);

	expect(vector).toHaveLength(1536);
	expect(digestFloat32LittleEndian(vector!)).toBe(
		"70988147bfdfe386ee3574ab6d9767f5da158d66f326f84df35a195b4a7ea666",
	);
});

it("exposes the exact fake provider metadata", () => {
	const provider = new DeterministicFakeEmbeddingProvider();

	expect(provider.provider).toBe("fake");
	expect(provider.model).toBe("archivist-fake-v1");
	expect(provider.dimensions).toBe(1536);
});

it("preserves order and gives distinct vectors to distinct texts", async () => {
	const provider = new DeterministicFakeEmbeddingProvider();
	const [first, second] = await provider.embed(["first", "second"]);
	const [singleFirst] = await provider.embed(["first"]);
	const [singleSecond] = await provider.embed(["second"]);

	expect([...first!]).toEqual([...singleFirst!]);
	expect([...second!]).toEqual([...singleSecond!]);
	expect([...first!]).not.toEqual([...second!]);
});

it("rejects an empty texts array with the stable embedding error", async () => {
	const provider = new DeterministicFakeEmbeddingProvider();

	await expect(provider.embed([])).rejects.toMatchObject({
		code: "ARCHIVIST_EMBEDDING_INVALID",
	});
});

it("allows an empty string as a text value", async () => {
	const provider = new DeterministicFakeEmbeddingProvider();

	await expect(provider.embed([""])).resolves.toHaveLength(1);
});

it.each([
	["wrong length", [1, 2]],
	["non-finite value", [1, Number.NaN, ...Array(1534).fill(1)]],
	["overflowing norm", Array(1536).fill(Number.MAX_VALUE)],
	["zero vector", Array(1536).fill(0)],
] as const)("rejects a %s at the normalization boundary", (_name, values) => {
	expect(() => normalizeVector(values)).toThrowError(
		expect.objectContaining({ code: "ARCHIVIST_EMBEDDING_INVALID" }),
	);
});

it.each([null, undefined])(
	"rejects a malformed runtime normalizer value with the stable embedding error",
	(value) => {
		expect(() =>
			normalizeVector(value as unknown as readonly number[]),
		).toThrowError({
			code: "ARCHIVIST_EMBEDDING_INVALID",
			message: "The embedding input or vector is invalid.",
		});
	},
);

it("does not include invalid input text in its public error", async () => {
	const provider = new DeterministicFakeEmbeddingProvider();
	const invalidInput = ["private text", 1] as unknown as readonly string[];

	try {
		await provider.embed(invalidInput);
		throw new Error("expected embed to reject");
	} catch (error) {
		expect(error).toMatchObject({ code: "ARCHIVIST_EMBEDDING_INVALID" });
		expect(JSON.stringify(error)).not.toContain("private text");
	}
});

import { expect, it } from "vitest";
import { resolveHome } from "../src/config/layout.js";
import { OpenAiEmbeddingProvider } from "../src/embeddings/openai.js";

const REAL_PROVIDER_FIXTURE = "Archivist real-provider connectivity fixture.";

it.skipIf(process.env.ARCHIVIST_REAL_PROVIDER_TEST !== "1")(
	"embeds the disclosed isolated-auth fixture only when opted in",
	async () => {
		const provider = await OpenAiEmbeddingProvider.fromIsolatedAuth(
			`${resolveHome(process.env)}/pi/auth.json`,
		);
		const vectors = await provider.embed([REAL_PROVIDER_FIXTURE]);
		expect(vectors).toHaveLength(1);
		const vector = vectors[0];
		if (vector === undefined) throw new Error("Expected one embedding vector.");
		expect(vector).toHaveLength(1536);
		expect(vector.every(Number.isFinite)).toBe(true);
		const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
		expect(norm).toBeCloseTo(1, 6);
	},
);

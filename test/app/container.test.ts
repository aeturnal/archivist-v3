import { afterEach, expect, it, vi } from "vitest";

const credentials = vi.hoisted(() => ({ readStoredCredential: vi.fn() }));

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => ({
	...(await importOriginal<typeof import("@earendil-works/pi-coding-agent")>()),
	readStoredCredential: credentials.readStoredCredential,
}));

import { createArchivistContainer } from "../../src/app/container.js";
import { createFingerprint } from "../../src/config/fingerprint.js";
import type { EmbeddingProvider } from "../../src/domain/contracts.js";
import { DeterministicFakeEmbeddingProvider } from "../../src/embeddings/fake.js";
import { DeferredOpenAiEmbeddingProvider } from "../../src/embeddings/openai.js";
import { LanceChunkIndex } from "../../src/storage/lance-index.js";
import { SqliteCorpusRegistry } from "../../src/storage/registry.js";
import {
	makeOfflineContainer,
	temporaryDirectory,
	temporaryLayout,
	writeFixture,
} from "../helpers.js";

afterEach(() => {
	vi.unstubAllEnvs();
	vi.resetAllMocks();
});

class CountingFakeEmbeddingProvider extends DeterministicFakeEmbeddingProvider {
	calls = 0;

	override async embed(texts: readonly string[]): Promise<Float32Array[]> {
		this.calls += 1;
		return super.embed(texts);
	}
}

it("uses injected fake embeddings and reports redacted isolated health", async () => {
	const layout = await temporaryLayout();
	const embeddings = new CountingFakeEmbeddingProvider();
	const app = await createArchivistContainer({
		home: layout.home,
		embeddingProvider: embeddings,
	});
	const registryQuery = vi.spyOn(SqliteCorpusRegistry.prototype, "listActive");
	const fingerprintCheck = vi.spyOn(
		LanceChunkIndex.prototype,
		"assertFingerprint",
	);
	const health = await app.check();

	expect(health).toMatchObject({
		home: "archivist-home",
		embeddingProvider: "fake",
		embeddingModel: "archivist-fake-v1",
		registry: "ready",
		index: "ready",
		fingerprint: createFingerprint().value,
		credential: "not_required",
	});
	expect(embeddings.calls).toBe(0);
	expect(registryQuery).toHaveBeenCalledTimes(1);
	expect(fingerprintCheck).toHaveBeenCalledTimes(1);
	expect(JSON.stringify(health)).not.toContain(layout.home);
	expect(JSON.stringify(health)).not.toContain("OPENAI_API_KEY");
	fingerprintCheck.mockRestore();
	registryQuery.mockRestore();
	await app.dispose();
});

it("redacts injected embedding model identifiers", async () => {
	const layout = await temporaryLayout();
	const embeddings: EmbeddingProvider = {
		provider: "fake",
		model: "private-model-name",
		dimensions: 1536,
		async embed() {
			return [];
		},
	};
	const app = await createArchivistContainer({
		home: layout.home,
		embeddingProvider: embeddings,
	});
	const health = await app.check();

	expect(health.embeddingModel).toBe("archivist-fake-v1");
	expect(JSON.stringify(health)).not.toContain("private-model-name");
	await app.dispose();
});

it("uses ARCHIVIST_HOME when home is omitted and gives explicit home precedence", async () => {
	const configuredHome = await temporaryDirectory("archivist-configured-home-");
	const explicitHome = await temporaryDirectory("archivist-explicit-home-");
	vi.stubEnv("ARCHIVIST_HOME", configuredHome);

	const fromEnvironment = await createArchivistContainer({
		embeddingProvider: new DeterministicFakeEmbeddingProvider(),
	});
	const explicit = await createArchivistContainer({
		home: explicitHome,
		embeddingProvider: new DeterministicFakeEmbeddingProvider(),
	});

	expect(fromEnvironment.layout.home).toBe(configuredHome);
	expect(explicit.layout.home).toBe(explicitHome);
	await fromEnvironment.dispose();
	await explicit.dispose();
});

it("defers isolated auth inspection for the default provider until check", async () => {
	const layout = await temporaryLayout();
	credentials.readStoredCredential.mockReturnValue(undefined);
	const app = await createArchivistContainer({ home: layout.home });

	expect(credentials.readStoredCredential).not.toHaveBeenCalled();
	expect((await app.check()).credential).toBe("missing");
	expect(credentials.readStoredCredential).toHaveBeenCalledWith(
		"openai",
		layout.piAuth,
	);
	await app.dispose();
});

it.each([
	["absent", undefined, "missing"],
	["malformed", null, "missing"],
	["missing key", { type: "api_key" }, "missing"],
	["non-string key", { type: "api_key", key: 1 }, "missing"],
	["empty key", { type: "api_key", key: "" }, "missing"],
	["blank key", { type: "api_key", key: " \t" }, "missing"],
	["valid API key", { type: "api_key", key: "isolated-secret" }, "ready"],
	["OAuth", { type: "oauth", access: "private-oauth-value" }, "unsupported"],
] as const)(
	"reports %s isolated credential metadata without exposing values or using ambient auth",
	async (_name, storedCredential, credential) => {
		const layout = await temporaryLayout();
		credentials.readStoredCredential.mockReturnValue(storedCredential);
		vi.stubEnv("OPENAI_API_KEY", "ambient-secret");
		const embed = vi.spyOn(DeferredOpenAiEmbeddingProvider.prototype, "embed");
		const app = await createArchivistContainer({ home: layout.home });
		const health = await app.check();

		expect(health.credential).toBe(credential);
		expect(embed).not.toHaveBeenCalled();
		expect(JSON.stringify(health)).not.toContain("isolated-secret");
		expect(JSON.stringify(health)).not.toContain("private-oauth-value");
		expect(JSON.stringify(health)).not.toContain("ambient-secret");
		await app.dispose();
	},
);

it("redacts health dependency failures", async () => {
	const app = await makeOfflineContainer();
	const failure = new Error("private index failure");
	const assertFingerprint = vi
		.spyOn(LanceChunkIndex.prototype, "assertFingerprint")
		.mockRejectedValueOnce(failure);
	const health = await app.check();

	expect(health.index).toBe("unavailable");
	expect(JSON.stringify(health)).not.toContain("private index failure");
	assertFingerprint.mockRestore();
});

it("closes both handles once and preserves the first close failure", async () => {
	const app = await makeOfflineContainer();
	const indexClose = vi
		.spyOn(LanceChunkIndex.prototype, "close")
		.mockImplementation(() => {
			throw new Error("first close failure");
		});
	const registryClose = vi.spyOn(SqliteCorpusRegistry.prototype, "close");

	await expect(app.dispose()).rejects.toThrow("first close failure");
	await expect(app.dispose()).resolves.toBeUndefined();
	expect(indexClose).toHaveBeenCalledTimes(1);
	expect(registryClose).toHaveBeenCalledTimes(1);
	indexClose.mockRestore();
	registryClose.mockRestore();
});

it("closes the registry when a later index startup step fails", async () => {
	const layout = await temporaryLayout();
	const close = vi.spyOn(SqliteCorpusRegistry.prototype, "close");
	const open = vi
		.spyOn(LanceChunkIndex, "open")
		.mockRejectedValueOnce(new Error("private index startup failure"));

	await expect(createArchivistContainer({ home: layout.home })).rejects.toThrow(
		"private index startup failure",
	);
	expect(close).toHaveBeenCalledTimes(1);
	open.mockRestore();
	close.mockRestore();
});

it("wires offline import, search, and publication services", async () => {
	const app = await makeOfflineContainer({
		embeddings: new DeterministicFakeEmbeddingProvider(),
	});
	const source = await writeFixture(
		app.layout.home,
		"guide.md",
		"# Guide\n\nArchivist keeps evidence tied to imported documents.",
	);
	const imported = await app.imports.import({
		paths: [source],
		confirmReplacement: false,
	});
	const search = await app.search.search("Where is evidence kept?");

	expect(imported.items).toEqual([
		expect.objectContaining({ outcome: "imported", normalizedName: "guide.md" }),
	]);
	expect(search.kind).toBe("success");
	if (search.kind !== "success") throw new Error("Expected search success.");
	const result = search.results[0];
	if (result === undefined) throw new Error("Expected imported evidence.");
	const answer = await app.answers.submit({
		queryRunId: search.queryRunId,
		answer: {
			status: "grounded",
			sections: [
				{
					heading: "Answer",
					claims: [
						{
							text: "Evidence is tied to imported documents.",
							citations: [{ evidenceId: result.evidenceId, quote: result.text }],
						},
					],
				},
			],
			limitations: [],
		},
	});

	expect(answer.status).toBe("grounded");
});

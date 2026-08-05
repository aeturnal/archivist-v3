import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
	DeferredOpenAiEmbeddingProvider,
	hasUsableIsolatedOpenAiApiKey,
	OpenAiEmbeddingProvider,
} from "../../src/embeddings/openai.js";
import { IsolatedCredentialStore } from "../../src/pi/credential-store.js";
import { temporaryLayout } from "../helpers.js";

const sdk = vi.hoisted(() => ({
	construct: vi.fn(),
	createEmbedding: vi.fn(),
}));

vi.mock("openai", () => ({
	default: class MockOpenAI {
		readonly embeddings = { create: sdk.createEmbedding };

		constructor(options: unknown) {
			sdk.construct(options);
		}
	},
}));

const temporaryDirectories: string[] = [];
const execFileAsync = promisify(execFile);

async function createAuthPath(): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "archivist-openai-"));
	temporaryDirectories.push(directory);
	return join(directory, "auth.json");
}

async function writeRawAuth(contents: string): Promise<string> {
	const authPath = await createAuthPath();
	await writeFile(authPath, contents, { mode: 0o600 });
	return authPath;
}

async function writeAuth(contents: unknown): Promise<string> {
	return writeRawAuth(JSON.stringify(contents));
}

function embeddingResponse(
	data: Array<{ embedding: number[]; index: number; object: "embedding" }>,
) {
	return {
		data,
		model: "text-embedding-3-small",
		object: "list" as const,
		usage: { prompt_tokens: 1, total_tokens: 1 },
	};
}

function embedding(index: number, values: number[]) {
	return { embedding: values, index, object: "embedding" as const };
}

afterEach(async () => {
	vi.unstubAllEnvs();
	vi.resetAllMocks();
	await Promise.all(
		temporaryDirectories
			.splice(0)
			.map((directory) => rm(directory, { recursive: true, force: true })),
	);
});

it("reports only a usable isolated literal API key without constructing a client", async () => {
	const authPath = await writeAuth({
		openai: { type: "api_key", key: "isolated-secret" },
	});
	vi.stubEnv("OPENAI_API_KEY", "ambient-secret");

	await expect(hasUsableIsolatedOpenAiApiKey(authPath)).resolves.toBe(true);
	expect(sdk.construct).not.toHaveBeenCalled();
});

it("reports missing and OAuth isolated auth as unusable", async () => {
	const oauthPath = await writeAuth({
		openai: { type: "oauth", access: "private-oauth" },
	});

	await expect(
		hasUsableIsolatedOpenAiApiKey("/tmp/absent-auth.json"),
	).resolves.toBe(false);
	await expect(hasUsableIsolatedOpenAiApiKey(oauthPath)).resolves.toBe(false);
	expect(sdk.construct).not.toHaveBeenCalled();
});

it("uses the isolated API key for the exact float embedding request", async () => {
	const authPath = await writeAuth({
		openai: { type: "api_key", key: "isolated-secret" },
	});
	sdk.createEmbedding.mockResolvedValue(
		embeddingResponse([embedding(0, Array(1536).fill(2))]),
	);
	const provider = await OpenAiEmbeddingProvider.fromIsolatedAuth(authPath);

	const vectors = await provider.embed(["private input"]);

	expect(sdk.construct).toHaveBeenCalledWith({ apiKey: "isolated-secret" });
	expect(sdk.createEmbedding).toHaveBeenCalledWith({
		model: "text-embedding-3-small",
		input: ["private input"],
		encoding_format: "float",
	});
	expect(vectors).toHaveLength(1);
	expect(vectors[0]).toHaveLength(1536);
	expect(Math.hypot(...vectors[0]!)).toBeCloseTo(1, 6);
});

it("reorders shuffled response entries by their input index", async () => {
	const authPath = await writeAuth({
		openai: { type: "api_key", key: "isolated-secret" },
	});
	const first = [3, ...Array(1535).fill(0)];
	const second = [0, 4, ...Array(1534).fill(0)];
	sdk.createEmbedding.mockResolvedValue(
		embeddingResponse([embedding(1, second), embedding(0, first)]),
	);
	const provider = await OpenAiEmbeddingProvider.fromIsolatedAuth(authPath);

	const vectors = await provider.embed(["first", "second"]);

	expect([...vectors[0]!]).toEqual([1, ...Array(1535).fill(0)]);
	expect([...vectors[1]!]).toEqual([0, 1, ...Array(1534).fill(0)]);
});

it.each([
	["missing", [embedding(0, Array(1536).fill(1))]],
	[
		"duplicate",
		[embedding(0, Array(1536).fill(1)), embedding(0, Array(1536).fill(2))],
	],
	[
		"out-of-range",
		[embedding(0, Array(1536).fill(1)), embedding(2, Array(1536).fill(2))],
	],
] as const)("rejects %s response indices", async (_name, entries) => {
	const authPath = await writeAuth({
		openai: { type: "api_key", key: "isolated-secret" },
	});
	sdk.createEmbedding.mockResolvedValue(embeddingResponse([...entries]));
	const provider = await OpenAiEmbeddingProvider.fromIsolatedAuth(authPath);

	await expect(provider.embed(["first", "second"])).rejects.toMatchObject({
		code: "ARCHIVIST_EMBEDDING_INVALID",
	});
});

it.each([
	["OAuth", { openai: { type: "oauth", access: "private-oauth-value" } }],
	["an empty API key", { openai: { type: "api_key", key: "" } }],
	["a blank API key", { openai: { type: "api_key", key: "   " } }],
	["a non-string API key", { openai: { type: "api_key", key: 42 } }],
] as const)("rejects %s isolated auth", async (_name, auth) => {
	const authPath = await writeAuth(auth);

	await expect(
		OpenAiEmbeddingProvider.fromIsolatedAuth(authPath),
	).rejects.toMatchObject({ code: "ARCHIVIST_EMBEDDING_AUTH_REQUIRED" });
	expect(sdk.construct).not.toHaveBeenCalled();
});

it("rejects untrusted auth files without exposing their path or key", async () => {
	const directory = await mkdtemp(join(tmpdir(), "archivist-openai-untrusted-"));
	temporaryDirectories.push(directory);
	const secret = "external-private-api-key";
	const externalPath = join(directory, "external.json");
	const symlinkPath = join(directory, "auth-link.json");
	const wrongModePath = join(directory, "wrong-mode.json");
	const directoryPath = join(directory, "auth-directory");
	await writeFile(externalPath, JSON.stringify({
		openai: { type: "api_key", key: secret },
	}), { mode: 0o600 });
	await symlink(externalPath, symlinkPath);
	await writeFile(wrongModePath, "{not-json", { mode: 0o600 });
	await chmod(wrongModePath, 0o644);
	await mkdir(directoryPath, { mode: 0o700 });

	for (const authPath of [symlinkPath, wrongModePath, directoryPath]) {
		await expect(hasUsableIsolatedOpenAiApiKey(authPath)).resolves.toBe(false);
		let error: unknown;
		try {
			await OpenAiEmbeddingProvider.fromIsolatedAuth(authPath);
		} catch (caught) {
			error = caught;
		}
		expect(error).toMatchObject({ code: "ARCHIVIST_EMBEDDING_AUTH_REQUIRED" });
		const serialized = JSON.stringify(error);
		expect(serialized).not.toContain(authPath);
		expect(serialized).not.toContain(secret);
	}
	expect(sdk.construct).not.toHaveBeenCalled();
});

it("rejects a FIFO auth path without blocking", async () => {
	if (process.platform === "win32") return;
	const directory = await mkdtemp(join(tmpdir(), "archivist-openai-fifo-"));
	temporaryDirectories.push(directory);
	const authPath = join(directory, "auth.json");
	await execFileAsync("mkfifo", [authPath]);

	await expect(
		OpenAiEmbeddingProvider.fromIsolatedAuth(authPath),
	).rejects.toMatchObject({ code: "ARCHIVIST_EMBEDDING_AUTH_REQUIRED" });
	expect(sdk.construct).not.toHaveBeenCalled();
});

it("rejects malformed, oversized, and interpolated isolated auth", async () => {
	const paths = await Promise.all([
		writeRawAuth("{not-json"),
		writeRawAuth(JSON.stringify({ openai: { type: "api_key", key: "$OPENAI_API_KEY" } })),
		writeRawAuth("x".repeat(64 * 1024 + 1)),
	]);

	for (const authPath of paths) {
		await expect(
			OpenAiEmbeddingProvider.fromIsolatedAuth(authPath),
		).rejects.toMatchObject({ code: "ARCHIVIST_EMBEDDING_AUTH_REQUIRED" });
	}
	expect(sdk.construct).not.toHaveBeenCalled();
});

it("defers no-follow auth loading until embed", async () => {
	const directory = await mkdtemp(join(tmpdir(), "archivist-openai-deferred-"));
	temporaryDirectories.push(directory);
	const externalPath = join(directory, "external.json");
	const authPath = join(directory, "auth.json");
	await writeFile(externalPath, JSON.stringify({
		openai: { type: "api_key", key: "external-private-api-key" },
	}), { mode: 0o600 });
	await symlink(externalPath, authPath);
	const provider = new DeferredOpenAiEmbeddingProvider(authPath);

	expect(sdk.construct).not.toHaveBeenCalled();
	await expect(provider.embed(["private input"])).rejects.toMatchObject({
		code: "ARCHIVIST_EMBEDDING_AUTH_REQUIRED",
	});
	expect(sdk.construct).not.toHaveBeenCalled();
	expect(sdk.createEmbedding).not.toHaveBeenCalled();
});

it("does no auth, client, or network work in the deferred constructor", async () => {
	const authPath = await writeAuth({
		openai: { type: "api_key", key: "isolated-secret" },
	});
	const provider = new DeferredOpenAiEmbeddingProvider(authPath);

	expect(provider).toMatchObject({
		provider: "openai",
		model: "text-embedding-3-small",
		dimensions: 1536,
	});
	expect(sdk.construct).not.toHaveBeenCalled();
	expect(sdk.createEmbedding).not.toHaveBeenCalled();
});

it("caches the successfully initialized provider after the first embed", async () => {
	const authPath = await writeAuth({
		openai: { type: "api_key", key: "isolated-secret" },
	});
	sdk.createEmbedding.mockResolvedValue(
		embeddingResponse([embedding(0, Array(1536).fill(1))]),
	);
	const provider = new DeferredOpenAiEmbeddingProvider(authPath);

	await provider.embed(["first"]);
	await provider.embed(["second"]);

	expect(sdk.construct).toHaveBeenCalledTimes(1);
	expect(sdk.createEmbedding).toHaveBeenCalledTimes(2);
});

it("shares one provider initialization across concurrent first embeds", async () => {
	const authPath = await writeAuth({
		openai: { type: "api_key", key: "isolated-secret" },
	});
	sdk.createEmbedding.mockResolvedValue(
		embeddingResponse([embedding(0, Array(1536).fill(1))]),
	);
	const provider = new DeferredOpenAiEmbeddingProvider(authPath);

	await Promise.all([provider.embed(["first"]), provider.embed(["second"])]);

	expect(sdk.construct).toHaveBeenCalledTimes(1);
	expect(sdk.createEmbedding).toHaveBeenCalledTimes(2);
});

it("loads a post-start login while preserving Codex coexistence", async () => {
	const layout = await temporaryLayout();
	const store = IsolatedCredentialStore.load(layout);
	await store.modify("openai-codex", async () => ({
		type: "oauth",
		access: "codex-access",
		refresh: "codex-refresh",
		expires: 1_800_000_000_000,
	}));
	const provider = new DeferredOpenAiEmbeddingProvider(layout.piAuth);

	await store.modify("openai", async () => ({
		type: "api_key",
		key: "sk-post-start-login",
	}));
	sdk.createEmbedding.mockResolvedValue(
		embeddingResponse([embedding(0, Array(1536).fill(1))]),
	);

	const vectors = await provider.embed(["private input"]);

	expect(sdk.construct).toHaveBeenCalledWith({ apiKey: "sk-post-start-login" });
	expect(vectors[0]).toHaveLength(1536);
	expect(await store.read("openai-codex")).toEqual({
		type: "oauth",
		access: "codex-access",
		refresh: "codex-refresh",
		expires: 1_800_000_000_000,
	});
});

it("retries provider initialization after missing auth is corrected", async () => {
	const authPath = await createAuthPath();
	const provider = new DeferredOpenAiEmbeddingProvider(authPath);

	await expect(provider.embed(["first"])).rejects.toMatchObject({
		code: "ARCHIVIST_EMBEDDING_AUTH_REQUIRED",
	});

	await writeFile(
		authPath,
		JSON.stringify({
			openai: { type: "api_key", key: "isolated-secret" },
		}),
		{ mode: 0o600 },
	);
	sdk.createEmbedding.mockResolvedValue(
		embeddingResponse([embedding(0, Array(1536).fill(1))]),
	);

	await expect(provider.embed(["second"])).resolves.toHaveLength(1);
	expect(sdk.construct).toHaveBeenCalledTimes(1);
	expect(sdk.createEmbedding).toHaveBeenCalledTimes(1);
});

it.each([
	["empty", []],
	["malformed", ["private-input", 42] as unknown as readonly string[]],
] as const)(
	"rejects %s adapter input with a private stable error",
	async (_name, texts) => {
		const authPath = await writeAuth({
			openai: { type: "api_key", key: "isolated-secret" },
		});
		const provider = await OpenAiEmbeddingProvider.fromIsolatedAuth(authPath);
		let error: unknown;

		try {
			await provider.embed(texts);
		} catch (caught) {
			error = caught;
		}

		expect(error).toMatchObject({ code: "ARCHIVIST_EMBEDDING_INVALID" });
		expect(JSON.stringify(error)).not.toContain("private-input");
		expect(sdk.createEmbedding).not.toHaveBeenCalled();
	},
);

it("returns a redacted stable error for a malformed response entry", async () => {
	const apiKey = "private-api-key";
	const input = "private-input-text";
	const authPath = await writeAuth({
		openai: { type: "api_key", key: apiKey },
	});
	sdk.createEmbedding.mockResolvedValue({
		...embeddingResponse([]),
		data: [null],
	});
	const provider = await OpenAiEmbeddingProvider.fromIsolatedAuth(authPath);
	let error: unknown;

	try {
		await provider.embed([input]);
	} catch (caught) {
		error = caught;
	}

	expect(error).toMatchObject({ code: "ARCHIVIST_EMBEDDING_INVALID" });
	const serialized = JSON.stringify(error);
	for (const privateValue of [apiKey, input, authPath]) {
		expect(serialized).not.toContain(privateValue);
	}
});

it.each([
	["wrong-dimensional", Array(1535).fill(1)],
	["non-finite", [Number.POSITIVE_INFINITY, ...Array(1535).fill(1)]],
] as const)("rejects a %s response vector", async (_name, values) => {
	const authPath = await writeAuth({
		openai: { type: "api_key", key: "isolated-secret" },
	});
	sdk.createEmbedding.mockResolvedValue(
		embeddingResponse([embedding(0, [...values])]),
	);
	const provider = await OpenAiEmbeddingProvider.fromIsolatedAuth(authPath);

	await expect(provider.embed(["private-input"])).rejects.toMatchObject({
		code: "ARCHIVIST_EMBEDDING_INVALID",
	});
});

it("does not expose a missing isolated auth path in its stable error", async () => {
	const authPath = "/tmp/private-archivist-auth-path/absent.json";
	let error: unknown;

	try {
		await OpenAiEmbeddingProvider.fromIsolatedAuth(authPath);
	} catch (caught) {
		error = caught;
	}

	expect(error).toMatchObject({ code: "ARCHIVIST_EMBEDDING_AUTH_REQUIRED" });
	expect(JSON.stringify(error)).not.toContain(authPath);
});

it("never falls back to normal Pi credentials when the isolated path is absent", async () => {
	const normalAuthPath = await writeAuth({
		openai: { type: "api_key", key: "normal-pi-secret" },
	});
	vi.stubEnv("PI_CODING_AGENT_DIR", dirname(normalAuthPath));

	await expect(
		OpenAiEmbeddingProvider.fromIsolatedAuth(undefined as unknown as string),
	).rejects.toMatchObject({ code: "ARCHIVIST_EMBEDDING_AUTH_REQUIRED" });
	expect(sdk.construct).not.toHaveBeenCalled();
});

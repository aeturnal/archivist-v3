import {
	chmod,
	lstat,
	mkdir,
	readFile,
	readdir,
	symlink,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { createArchivistContainer } from "../../src/app/container.js";
import { createFingerprint } from "../../src/config/fingerprint.js";
import { ensureCorpusProfile } from "../../src/config/profile.js";
import type { EmbeddingProvider } from "../../src/domain/contracts.js";
import { DeterministicFakeEmbeddingProvider } from "../../src/embeddings/fake.js";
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

const FINGERPRINT_MISMATCH = {
	code: "ARCHIVIST_FINGERPRINT_MISMATCH",
	message: "The index fingerprint does not match the required values.",
} as const;

const EXPECTED_PROFILE = `{
  "value": "ce83bf9c99fdd02ebceb9cbee3f873c8599d480e92fed0849f066323375cbdff",
  "provider": "openai",
  "model": "text-embedding-3-small",
  "dimensions": 1536,
  "normalization": "l2-v1",
  "metric": "cosine",
  "embeddingImplementation": "openai-v1",
  "chunkingVersion": "heading-v1",
  "targetChunkCharacters": 1800,
  "overlapCharacters": 0,
  "schemaVersion": 1
}\n`;

async function startupFailure(home: string): Promise<unknown> {
	let app;
	try {
		app = await createArchivistContainer({
			home,
			embeddingProvider: new DeterministicFakeEmbeddingProvider(),
		});
		return undefined;
	} catch (error) {
		return error;
	} finally {
		await app?.dispose();
	}
}

class CountingFakeEmbeddingProvider extends DeterministicFakeEmbeddingProvider {
	calls = 0;

	override async embed(texts: readonly string[]): Promise<Float32Array[]> {
		this.calls += 1;
		return super.embed(texts);
	}
}

it("creates and revalidates the complete canonical corpus profile", async () => {
	const layout = await temporaryLayout();
	const first = await createArchivistContainer({
		home: layout.home,
		embeddingProvider: new DeterministicFakeEmbeddingProvider(),
	});
	await first.dispose();

	expect(await readFile(layout.profilePath, "utf8")).toBe(EXPECTED_PROFILE);
	if (process.platform !== "win32") {
		expect((await lstat(layout.profilePath)).mode & 0o777).toBe(0o600);
	}

	const restarted = await createArchivistContainer({
		home: layout.home,
		embeddingProvider: new DeterministicFakeEmbeddingProvider(),
	});
	await restarted.dispose();
});

it.each([
	["malformed JSON", "{"],
	["invalid UTF-8", Uint8Array.from([0xc3, 0x28])],
	["oversized JSON", " ".repeat(16 * 1024 + 1)],
	["missing fields", '{"value":"different"}\n'],
	[
		"unknown fields",
		EXPECTED_PROFILE.replace("\n}", ',\n  "unknown": true\n}'),
	],
	["changed value", EXPECTED_PROFILE.replace("ce83bf9c", "different")],
	[
		"changed structure",
		EXPECTED_PROFILE.replace('"dimensions": 1536', '"dimensions": 3072'),
	],
] as const)(
	"rejects a %s corpus profile with a redacted mismatch",
	async (_name, profile) => {
		const layout = await temporaryLayout();
		await writeFile(layout.profilePath, profile, { mode: 0o600 });

		expect(await startupFailure(layout.home)).toStrictEqual(
			FINGERPRINT_MISMATCH,
		);
	},
);

it("fails closed before opening stores when an existing corpus has no profile", async () => {
	const layout = await temporaryLayout();
	await writeFile(layout.registryPath, "existing corpus", { mode: 0o600 });
	const registryOpen = vi.spyOn(SqliteCorpusRegistry, "open");

	expect(await startupFailure(layout.home)).toStrictEqual(FINGERPRINT_MISMATCH);
	expect(registryOpen).not.toHaveBeenCalled();
	registryOpen.mockRestore();
});

it("fails closed when a Lance artifact exists without a profile", async () => {
	const layout = await temporaryLayout();
	await writeFile(join(layout.lanceDbDir, "existing-index"), "artifact", {
		mode: 0o600,
	});

	expect(await startupFailure(layout.home)).toStrictEqual(FINGERPRINT_MISMATCH);
});

it("fails closed when any managed source entry exists without a profile", async () => {
	const layout = await temporaryLayout();
	await writeFile(join(layout.sourcesDir, "existing-source"), "artifact", {
		mode: 0o600,
	});

	expect(await startupFailure(layout.home)).toStrictEqual(FINGERPRINT_MISMATCH);
});

it.each(["-wal", "-shm", "-journal"])(
	"fails closed when the registry%s SQLite artifact exists without a profile",
	async (suffix) => {
		const layout = await temporaryLayout();
		await writeFile(`${layout.registryPath}${suffix}`, "artifact", { mode: 0o600 });

		expect(await startupFailure(layout.home)).toStrictEqual(FINGERPRINT_MISMATCH);
	},
);

it("atomically converges concurrent fresh container starts on one verified profile", async () => {
	const layout = await temporaryLayout();
	const starts = await Promise.allSettled([
		createArchivistContainer({
			home: layout.home,
			embeddingProvider: new DeterministicFakeEmbeddingProvider(),
		}),
		createArchivistContainer({
			home: layout.home,
			embeddingProvider: new DeterministicFakeEmbeddingProvider(),
		}),
	]);
	const fulfilled = starts.filter(
		(result): result is PromiseFulfilledResult<Awaited<ReturnType<typeof createArchivistContainer>>> =>
			result.status === "fulfilled",
	);
	try {
		expect(fulfilled).toHaveLength(2);
		expect(await readFile(layout.profilePath, "utf8")).toBe(EXPECTED_PROFILE);
	} finally {
		await Promise.all(fulfilled.map(({ value }) => value.dispose()));
	}
});

it("keeps one profile and redacts the losing concurrent fingerprint", async () => {
	const layout = await temporaryLayout();
	const conflictingFingerprint = {
		...layout.fingerprint,
		value: `0${layout.fingerprint.value.slice(1)}`,
	};
	const starts = await Promise.allSettled([
		ensureCorpusProfile(layout, layout.fingerprint),
		ensureCorpusProfile(layout, conflictingFingerprint),
	]);
	const fulfilled = starts.filter(
		(result): result is PromiseFulfilledResult<void> =>
			result.status === "fulfilled",
	);
	const rejected = starts.filter(
		(result): result is PromiseRejectedResult => result.status === "rejected",
	);

	expect(fulfilled).toHaveLength(1);
	expect(rejected).toHaveLength(1);
	expect(rejected[0]?.reason).toStrictEqual(FINGERPRINT_MISMATCH);
	expect(await readFile(layout.profilePath, "utf8")).toBeOneOf([
		EXPECTED_PROFILE,
		EXPECTED_PROFILE.replace(
			"ce83bf9c99fdd02ebceb9cbee3f873c8599d480e92fed0849f066323375cbdff",
			conflictingFingerprint.value,
		),
	]);
});

it.skipIf(process.platform === "win32")(
	"rejects a profile symlink without exposing either path",
	async () => {
		const layout = await temporaryLayout();
		const outside = join(
			await temporaryDirectory("archivist-profile-"),
			"outside.json",
		);
		await writeFile(outside, EXPECTED_PROFILE, { mode: 0o600 });
		await symlink(outside, layout.profilePath, "file");

		expect(await startupFailure(layout.home)).toStrictEqual(FINGERPRINT_MISMATCH);
	},
);

it("rejects a nonregular profile entry", async () => {
	const layout = await temporaryLayout();
	await mkdir(layout.profilePath);

	expect(await startupFailure(layout.home)).toStrictEqual(FINGERPRINT_MISMATCH);
});

it.skipIf(process.platform === "win32")(
	"rejects a nonprivate profile file",
	async () => {
		const layout = await temporaryLayout();
		await writeFile(layout.profilePath, EXPECTED_PROFILE, { mode: 0o600 });
		await chmod(layout.profilePath, 0o644);

		expect(await startupFailure(layout.home)).toStrictEqual(
			FINGERPRINT_MISMATCH,
		);
	},
);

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

it("reports a valid isolated API key as ready without probing the provider", async () => {
	const layout = await temporaryLayout();
	await writeFile(
		layout.piAuth,
		JSON.stringify({ openai: { type: "api_key", key: "isolated-secret" } }),
		{ mode: 0o600 },
	);
	vi.stubEnv("OPENAI_API_KEY", "ambient-secret");
	const app = await createArchivistContainer({ home: layout.home });

	const health = await app.check();

	expect(health.credential).toBe("ready");
	expect(JSON.stringify(health)).not.toContain("isolated-secret");
	expect(JSON.stringify(health)).not.toContain(layout.piAuth);
	expect(JSON.stringify(health)).not.toContain("ambient-secret");
	await app.dispose();
});

it.skipIf(process.platform === "win32")(
	"reports an externally substituted auth symlink as missing and leaves the external file untouched",
	async () => {
		const layout = await temporaryLayout();
		const externalPath = join(await temporaryDirectory("archivist-external-auth-"), "auth.json");
		const externalContents = JSON.stringify({
			openai: { type: "api_key", key: "external-secret" },
		});
		await writeFile(externalPath, externalContents, { mode: 0o600 });
		vi.stubEnv("OPENAI_API_KEY", "ambient-secret");
		const app = await createArchivistContainer({ home: layout.home });
		await symlink(externalPath, layout.piAuth);

		const health = await app.check();

		expect(health.credential).toBe("missing");
		expect(await readFile(externalPath, "utf8")).toBe(externalContents);
		expect(JSON.stringify(health)).not.toContain(externalPath);
		expect(JSON.stringify(health)).not.toContain("external-secret");
		expect(JSON.stringify(health)).not.toContain("ambient-secret");
		await app.dispose();
	},
);

it("reports OAuth and ambient environment credentials as missing", async () => {
	const layout = await temporaryLayout();
	await writeFile(
		layout.piAuth,
		JSON.stringify({ openai: { type: "oauth", access: "private-oauth-value" } }),
		{ mode: 0o600 },
	);
	vi.stubEnv("OPENAI_API_KEY", "ambient-secret");
	const app = await createArchivistContainer({ home: layout.home });

	const health = await app.check();

	expect(health.credential).toBe("missing");
	expect(JSON.stringify(health)).not.toContain("private-oauth-value");
	expect(JSON.stringify(health)).not.toContain("ambient-secret");
	await app.dispose();
});

it("reports missing redacted configuration health without reading ambient credentials", async () => {
	const layout = await temporaryLayout();
	vi.stubEnv("OPENAI_API_KEY", "ambient-secret");
	const app = await createArchivistContainer({ home: layout.home });

	const health = await app.check();

	expect(health).toMatchObject({
		embeddingCredential: "missing",
		conversationalSelection: "missing",
		conversationalCredential: "missing",
	});
	expect(JSON.stringify(health)).not.toContain("ambient-secret");
	await app.dispose();
});

it("probes ready configuration without creating a settings lock or other files", async () => {
	const layout = await temporaryLayout();
	await writeFile(
		layout.piAuth,
		JSON.stringify({
			openai: { type: "api_key", key: "isolated-secret" },
			"private-provider": { type: "api_key", key: "conversational-secret" },
		}),
		{ mode: 0o600 },
	);
	await writeFile(
		layout.piSettings,
		JSON.stringify({ defaultProvider: "private-provider", defaultModel: "private-model-id" }),
		{ mode: 0o600 },
	);
	const app = await createArchivistContainer({ home: layout.home });
	const before = await readdir(`${layout.home}/pi`);
	const health = await app.check();

	expect(health).toMatchObject({
		embeddingCredential: "ready",
		conversationalSelection: "ready",
		conversationalCredential: "ready",
	});
	expect(await readdir(`${layout.home}/pi`)).toEqual(before);
	await app.dispose();
});

it("reports ready redacted configuration health for matching isolated credentials", async () => {
	const layout = await temporaryLayout();
	await writeFile(
		layout.piAuth,
		JSON.stringify({
			openai: { type: "api_key", key: "isolated-secret" },
			"private-provider": { type: "api_key", key: "conversational-secret" },
		}),
		{ mode: 0o600 },
	);
	await writeFile(
		layout.piSettings,
		JSON.stringify({ defaultProvider: "private-provider", defaultModel: "private-model-id" }),
		{ mode: 0o600 },
	);
	const app = await createArchivistContainer({ home: layout.home });

	const health = await app.check();

	expect(health).toMatchObject({
		embeddingCredential: "ready",
		conversationalSelection: "ready",
		conversationalCredential: "ready",
	});
	const serialized = JSON.stringify(health);
	expect(serialized).not.toContain("isolated-secret");
	expect(serialized).not.toContain("conversational-secret");
	expect(serialized).not.toContain("private-provider");
	expect(serialized).not.toContain("private-model-id");
	expect(serialized).not.toContain(layout.piAuth);
	expect(serialized).not.toContain(layout.piSettings);
	await app.dispose();
});

it.each([
	["malformed auth", async (layout: Awaited<ReturnType<typeof temporaryLayout>>) => {
		await writeFile(layout.piAuth, "{", { mode: 0o600 });
	}, { embeddingCredential: "invalid", conversationalSelection: "missing", conversationalCredential: "invalid" }],
	["wrong-mode auth", async (layout: Awaited<ReturnType<typeof temporaryLayout>>) => {
		await writeFile(
			layout.piAuth,
			JSON.stringify({ openai: { type: "api_key", key: "isolated-secret" } }),
			{ mode: 0o600 },
		);
		await chmod(layout.piAuth, 0o644);
	}, { embeddingCredential: "invalid", conversationalSelection: "missing", conversationalCredential: "invalid" }],
	["malformed settings", async (layout: Awaited<ReturnType<typeof temporaryLayout>>) => {
		await writeFile(layout.piSettings, "{", { mode: 0o600 });
	}, { embeddingCredential: "missing", conversationalSelection: "invalid", conversationalCredential: "missing" }],
	["wrong-mode settings", async (layout: Awaited<ReturnType<typeof temporaryLayout>>) => {
		await writeFile(layout.piSettings, "{}", { mode: 0o600 });
		await chmod(layout.piSettings, 0o644);
	}, { embeddingCredential: "missing", conversationalSelection: "invalid", conversationalCredential: "missing" }],
] as const)("reports %s as invalid redacted configuration health", async (_label, prepare, expected) => {
	const layout = await temporaryLayout();
	await prepare(layout);
	const app = await createArchivistContainer({ home: layout.home });

	const health = await app.check();

	expect(health).toMatchObject(expected);
	const serialized = JSON.stringify(health);
	expect(serialized).not.toContain(layout.home);
	expect(serialized).not.toContain("isolated-secret");
	expect(serialized).not.toContain("private-model-id");
	expect(serialized).not.toContain("ARCHIVIST_PI_");
	await app.dispose();
});

it.skipIf(process.platform === "win32")(
	"reports auth and settings symlinks as invalid configuration without touching targets",
	async () => {
		const layout = await temporaryLayout();
		const external = await temporaryDirectory("archivist-external-configuration-");
		const authTarget = join(external, "auth.json");
		const settingsTarget = join(external, "settings.json");
		const authContents = JSON.stringify({ openai: { type: "api_key", key: "external-secret" } });
		const settingsContents = JSON.stringify({
			defaultProvider: "external-provider",
			defaultModel: "external-model",
		});
		await writeFile(authTarget, authContents, { mode: 0o600 });
		await writeFile(settingsTarget, settingsContents, { mode: 0o600 });
		const app = await createArchivistContainer({ home: layout.home });
		await symlink(authTarget, layout.piAuth);
		await symlink(settingsTarget, layout.piSettings);

		const health = await app.check();

		expect(health).toMatchObject({
			embeddingCredential: "invalid",
			conversationalSelection: "invalid",
			conversationalCredential: "invalid",
		});
		expect(await readFile(authTarget, "utf8")).toBe(authContents);
		expect(await readFile(settingsTarget, "utf8")).toBe(settingsContents);
		const serialized = JSON.stringify(health);
		expect(serialized).not.toContain(external);
		expect(serialized).not.toContain("external-secret");
		expect(serialized).not.toContain("external-provider");
		expect(serialized).not.toContain("external-model");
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

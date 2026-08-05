import { readFile, writeFile } from "node:fs/promises";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { IsolatedCredentialStore } from "../../src/pi/credential-store.js";
import { temporaryLayout } from "../helpers.js";

it("loads a missing auth file as an empty credential store", async () => {
	const layout = await temporaryLayout();
	const store = IsolatedCredentialStore.load(layout);

	await expect(store.read("openai")).resolves.toBeUndefined();
	await expect(store.list()).resolves.toEqual([]);
	await expect(store.hasUsableCredential("openai")).resolves.toBe(false);
});

it("loads canonical API-key and OAuth credentials", async () => {
	const layout = await temporaryLayout();
	await writeFile(
		layout.piAuth,
		JSON.stringify({
			openai: {
				type: "api_key",
				key: "sk-isolated",
				env: { OPENAI_BASE_URL: "https://gateway.example" },
			},
			"openai-codex": {
				type: "oauth",
				access: "access-token",
				refresh: "refresh-token",
				expires: 1_800_000_000_000,
				accountId: "acct_123",
			},
		}),
		{ mode: 0o600 },
	);
	const store = IsolatedCredentialStore.load(layout);

	await expect(store.read("openai")).resolves.toEqual({
		type: "api_key",
		key: "sk-isolated",
		env: { OPENAI_BASE_URL: "https://gateway.example" },
	});
	await expect(store.read("openai-codex")).resolves.toEqual({
		type: "oauth",
		access: "access-token",
		refresh: "refresh-token",
		expires: 1_800_000_000_000,
		accountId: "acct_123",
	});
	await expect(store.hasUsableCredential("openai")).resolves.toBe(true);
	await expect(store.hasUsableCredential("openai-codex")).resolves.toBe(true);
});

it("lists independent providers as sorted metadata without credential values", async () => {
	const layout = await temporaryLayout();
	await writeFile(
		layout.piAuth,
		JSON.stringify({
			"openai-codex": {
				type: "oauth",
				access: "access-token",
				refresh: "refresh-token",
				expires: 1_800_000_000_000,
			},
			openai: { type: "api_key", key: "sk-isolated" },
		}),
		{ mode: 0o600 },
	);
	const store = IsolatedCredentialStore.load(layout);

	const listed = await store.list();
	expect(listed).toEqual([
		{ providerId: "openai", type: "api_key" },
		{ providerId: "openai-codex", type: "oauth" },
	]);
	expect(Object.isFrozen(listed)).toBe(true);
	expect(Object.isFrozen(listed[0])).toBe(true);
	const serialized = JSON.stringify(listed);
	expect(serialized).not.toContain("sk-isolated");
	expect(serialized).not.toContain("access-token");
	expect(serialized).not.toContain("refresh-token");
	expect(serialized).not.toContain("1800000000000");
	expect(serialized).not.toContain(layout.piAuth);
});

it.each([
	["an empty provider ID", { "": { type: "api_key", key: "sk-isolated" } }],
	["a whitespace-padded provider ID", { " openai": { type: "api_key", key: "sk-isolated" } }],
	["a malformed API-key credential", { openai: { type: "api_key", key: 42 } }],
	["an API-key credential with non-string environment values", {
		openai: { type: "api_key", env: { OPENAI_BASE_URL: 42 } },
	}],
	["an API-key credential with unknown fields", {
		openai: { type: "api_key", key: "sk-isolated", access: "not-canonical" },
	}],
	["a malformed OAuth credential", {
		"openai-codex": { type: "oauth", access: "access", refresh: "", expires: 1 },
	}],
] as const)("rejects %s without accepting any provider from the file", async (_label, auth) => {
	const layout = await temporaryLayout();
	await writeFile(layout.piAuth, JSON.stringify({
		anthropic: { type: "api_key", key: "sk-valid" },
		...auth,
	}), { mode: 0o600 });

	expect(() => IsolatedCredentialStore.load(layout)).toThrow(
		expect.objectContaining({ code: "ARCHIVIST_PI_AUTH_INVALID" }),
	);
});

it("rejects invalid provider IDs supplied to read operations", async () => {
	const store = IsolatedCredentialStore.load(await temporaryLayout());

	await expect(store.read(" openai")).rejects.toMatchObject({
		code: "ARCHIVIST_PI_AUTH_INVALID",
	});
	await expect(store.hasUsableCredential("")).rejects.toMatchObject({
		code: "ARCHIVIST_PI_AUTH_INVALID",
	});
});

it("keeps command, interpolated, and empty API keys stored but unusable", async () => {
	const layout = await temporaryLayout();
	await writeFile(layout.piAuth, JSON.stringify({
		command: { type: "api_key", key: "!security find-generic-password" },
		interpolated: { type: "api_key", key: "$OPENAI_API_KEY" },
		empty: { type: "api_key", key: "" },
		configured: { type: "api_key", env: { OPENAI_BASE_URL: "https://gateway.example" } },
	}), { mode: 0o600 });
	const store = IsolatedCredentialStore.load(layout);

	await expect(store.read("command")).resolves.toEqual({
		type: "api_key",
		key: "!security find-generic-password",
	});
	await expect(store.hasUsableCredential("command")).resolves.toBe(false);
	await expect(store.hasUsableCredential("interpolated")).resolves.toBe(false);
	await expect(store.hasUsableCredential("empty")).resolves.toBe(false);
	await expect(store.hasUsableCredential("configured")).resolves.toBe(false);
});

it("modify creates and durably persists a first credential", async () => {
	const layout = await temporaryLayout();
	const store = IsolatedCredentialStore.load(layout);

	await expect(store.modify("openai", async () => ({
		type: "api_key",
		key: "sk-created",
	}))).resolves.toEqual({ type: "api_key", key: "sk-created" });
	await expect(store.read("openai")).resolves.toEqual({
		type: "api_key",
		key: "sk-created",
	});
	await expect(IsolatedCredentialStore.load(layout).read("openai")).resolves.toEqual({
		type: "api_key",
		key: "sk-created",
	});
});

it("modify replaces only the same provider", async () => {
	const layout = await temporaryLayout();
	await writeFile(layout.piAuth, JSON.stringify({
		openai: { type: "api_key", key: "sk-before" },
		anthropic: { type: "api_key", key: "sk-anthropic" },
	}), { mode: 0o600 });
	const store = IsolatedCredentialStore.load(layout);

	await store.modify("openai", async () => ({ type: "api_key", key: "sk-after" }));

	await expect(store.read("openai")).resolves.toEqual({ type: "api_key", key: "sk-after" });
	await expect(store.read("anthropic")).resolves.toEqual({
		type: "api_key",
		key: "sk-anthropic",
	});
	await expect(IsolatedCredentialStore.load(layout).read("openai")).resolves.toEqual({
		type: "api_key",
		key: "sk-after",
	});
});

it("modify reloads disk so stale store instances preserve other providers", async () => {
	const layout = await temporaryLayout();
	const firstStore = IsolatedCredentialStore.load(layout);
	const staleStore = IsolatedCredentialStore.load(layout);

	await firstStore.modify("openai", async () => ({
		type: "api_key",
		key: "sk-openai",
	}));
	await staleStore.modify("openai-codex", async () => ({
		type: "oauth",
		access: "access-codex",
		refresh: "refresh-codex",
		expires: 1_800_000_000_000,
	}));

	const reloaded = IsolatedCredentialStore.load(layout);
	await expect(reloaded.read("openai")).resolves.toEqual({
		type: "api_key",
		key: "sk-openai",
	});
	await expect(reloaded.read("openai-codex")).resolves.toEqual({
		type: "oauth",
		access: "access-codex",
		refresh: "refresh-codex",
		expires: 1_800_000_000_000,
	});
});

it("modify callback receives the current credential", async () => {
	const layout = await temporaryLayout();
	await writeFile(layout.piAuth, JSON.stringify({
		openai: { type: "api_key", key: "sk-current" },
	}), { mode: 0o600 });
	const store = IsolatedCredentialStore.load(layout);
	let observed: unknown;

	await store.modify("openai", async (current) => {
		observed = current;
		return { type: "api_key", key: "sk-next" };
	});

	expect(observed).toEqual({ type: "api_key", key: "sk-current" });
});

it("modify returning undefined preserves the current credential", async () => {
	const layout = await temporaryLayout();
	await writeFile(layout.piAuth, JSON.stringify({
		openai: { type: "api_key", key: "sk-current" },
	}), { mode: 0o600 });
	const store = IsolatedCredentialStore.load(layout);
	const before = await readFile(layout.piAuth, "utf8");

	await expect(store.modify("openai", async () => undefined)).resolves.toEqual({
		type: "api_key",
		key: "sk-current",
	});

	await expect(readFile(layout.piAuth, "utf8")).resolves.toBe(before);
	await expect(store.read("openai")).resolves.toEqual({
		type: "api_key",
		key: "sk-current",
	});
});

it("modify rejects an invalid returned credential without changing state", async () => {
	const layout = await temporaryLayout();
	await writeFile(layout.piAuth, JSON.stringify({
		openai: { type: "api_key", key: "sk-current" },
	}), { mode: 0o600 });
	const store = IsolatedCredentialStore.load(layout);
	const before = await readFile(layout.piAuth, "utf8");

	await expect(store.modify("openai", async () => ({
		type: "api_key",
		key: 42,
	} as never))).rejects.toMatchObject({ code: "ARCHIVIST_PI_AUTH_INVALID" });

	await expect(readFile(layout.piAuth, "utf8")).resolves.toBe(before);
	await expect(store.read("openai")).resolves.toEqual({
		type: "api_key",
		key: "sk-current",
	});
});

it("modify persistence failure preserves disk and memory", async () => {
	const layout = await temporaryLayout();
	await writeFile(layout.piAuth, JSON.stringify({
		openai: { type: "api_key", key: "sk-current" },
	}), { mode: 0o600 });
	const store = IsolatedCredentialStore.load(layout);
	const before = await readFile(layout.piAuth, "utf8");

	await expect(store.modify("openai", async () => ({
		type: "oauth",
		access: "access-next",
		refresh: "refresh-next",
		expires: 1_800_000_000_000,
		oversized: "x".repeat(64 * 1024),
	}))).rejects.toMatchObject({ code: "ARCHIVIST_PI_AUTH_INVALID" });

	await expect(readFile(layout.piAuth, "utf8")).resolves.toBe(before);
	await expect(store.read("openai")).resolves.toEqual({
		type: "api_key",
		key: "sk-current",
	});
});

it("delete removes openai-codex without changing openai", async () => {
	const layout = await temporaryLayout();
	await writeFile(layout.piAuth, JSON.stringify({
		openai: { type: "api_key", key: "sk-openai" },
		"openai-codex": {
			type: "oauth",
			access: "access-codex",
			refresh: "refresh-codex",
			expires: 1_800_000_000_000,
			accountId: "acct_codex",
		},
	}), { mode: 0o600 });
	const store = IsolatedCredentialStore.load(layout);

	await store.delete("openai-codex");

	await expect(store.read("openai-codex")).resolves.toBeUndefined();
	await expect(store.read("openai")).resolves.toEqual({
		type: "api_key",
		key: "sk-openai",
	});
	const reloaded = IsolatedCredentialStore.load(layout);
	await expect(reloaded.read("openai-codex")).resolves.toBeUndefined();
	await expect(reloaded.read("openai")).resolves.toEqual({
		type: "api_key",
		key: "sk-openai",
	});
});

it("delete of a missing provider is a no-op", async () => {
	const layout = await temporaryLayout();
	await writeFile(layout.piAuth, JSON.stringify({
		openai: { type: "api_key", key: "sk-openai" },
	}), { mode: 0o600 });
	const store = IsolatedCredentialStore.load(layout);
	const before = await readFile(layout.piAuth, "utf8");

	await expect(store.delete("openai-codex")).resolves.toBeUndefined();

	await expect(readFile(layout.piAuth, "utf8")).resolves.toBe(before);
	await expect(store.read("openai")).resolves.toEqual({
		type: "api_key",
		key: "sk-openai",
	});
});

it("supports Pi login and logout through the credential store without model network access", async () => {
	const layout = await temporaryLayout();
	const store = IsolatedCredentialStore.load(layout);
	const previousOffline = process.env.PI_OFFLINE;
	process.env.PI_OFFLINE = "1";
	let models: ModelRuntime;
	try {
		models = await ModelRuntime.create({ credentials: store, modelsPath: null });
	} finally {
		if (previousOffline === undefined) delete process.env.PI_OFFLINE;
		else process.env.PI_OFFLINE = previousOffline;
	}

	await models.login("openai", "api_key", {
		prompt: async () => "sk-from-pi-login",
		notify: () => {},
	});
	await expect(store.read("openai")).resolves.toEqual({
		type: "api_key",
		key: "sk-from-pi-login",
	});

	await models.logout("openai");
	await expect(store.read("openai")).resolves.toBeUndefined();
});

it("serializes same-provider OAuth refresh modifications", async () => {
	const layout = await temporaryLayout();
	await writeFile(layout.piAuth, JSON.stringify({
		openai: { type: "api_key", key: "sk-openai" },
		"openai-codex": {
			type: "oauth",
			access: "access-initial",
			refresh: "refresh-initial",
			expires: 1_700_000_000_000,
		},
	}), { mode: 0o600 });
	const store = IsolatedCredentialStore.load(layout);
	let releaseFirst!: () => void;
	const firstHeld = new Promise<void>((resolve) => { releaseFirst = resolve; });
	let announceFirst!: () => void;
	const firstEntered = new Promise<void>((resolve) => { announceFirst = resolve; });
	let secondObserved: unknown;

	const first = store.modify("openai-codex", async () => {
		announceFirst();
		await firstHeld;
		return {
			type: "oauth",
			access: "access-first",
			refresh: "refresh-first",
			expires: 1_800_000_000_000,
		};
	});
	await firstEntered;
	const second = store.modify("openai-codex", async (current) => {
		secondObserved = current;
		return {
			type: "oauth",
			access: "access-second",
			refresh: "refresh-second",
			expires: 1_900_000_000_000,
		};
	});
	let secondState: "pending" | "resolved" | "rejected" = "pending";
	void second.then(
		() => { secondState = "resolved"; },
		() => { secondState = "rejected"; },
	);
	await new Promise((resolve) => setTimeout(resolve, 150));
	expect(secondState).toBe("pending");
	expect(secondObserved).toBeUndefined();

	releaseFirst();
	await Promise.all([first, second]);

	expect(secondObserved).toEqual({
		type: "oauth",
		access: "access-first",
		refresh: "refresh-first",
		expires: 1_800_000_000_000,
	});
	await expect(store.read("openai-codex")).resolves.toEqual({
		type: "oauth",
		access: "access-second",
		refresh: "refresh-second",
		expires: 1_900_000_000_000,
	});
	await expect(store.read("openai")).resolves.toEqual({
		type: "api_key",
		key: "sk-openai",
	});
	await expect(IsolatedCredentialStore.load(layout).read("openai")).resolves.toEqual({
		type: "api_key",
		key: "sk-openai",
	});
});

it("preserves and freezes OAuth extensions and provider-scoped environment fields", async () => {
	const layout = await temporaryLayout();
	await writeFile(layout.piAuth, JSON.stringify({
		openai: {
			type: "api_key",
			key: "sk-isolated",
			env: { OPENAI_BASE_URL: "https://gateway.example" },
		},
		"openai-codex": {
			type: "oauth",
			access: "access-token",
			refresh: "refresh-token",
			expires: 1_800_000_000_000,
			metadata: { tenant: "example" },
		},
	}), { mode: 0o600 });
	const store = IsolatedCredentialStore.load(layout);
	const apiKey = await store.read("openai");
	const oauth = await store.read("openai-codex");

	expect(apiKey).toEqual({
		type: "api_key",
		key: "sk-isolated",
		env: { OPENAI_BASE_URL: "https://gateway.example" },
	});
	expect(oauth).toEqual({
		type: "oauth",
		access: "access-token",
		refresh: "refresh-token",
		expires: 1_800_000_000_000,
		metadata: { tenant: "example" },
	});
	expect(Object.isFrozen(apiKey)).toBe(true);
	expect(Object.isFrozen(apiKey?.env)).toBe(true);
	expect(Object.isFrozen(oauth)).toBe(true);
	if (oauth?.type !== "oauth" || typeof oauth.metadata !== "object" || oauth.metadata === null) {
		throw new Error("Expected an OAuth credential with object metadata.");
	}
	expect(Object.isFrozen(oauth.metadata)).toBe(true);
});

import { writeFile } from "node:fs/promises";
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
	expect(Object.isFrozen((oauth as { metadata: object }).metadata)).toBe(true);
});

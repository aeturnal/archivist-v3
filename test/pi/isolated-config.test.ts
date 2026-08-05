import { chmod, lstat, readFile, symlink, writeFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { createIsolatedPiSettingsManager } from "../../src/pi/isolated-config.js";
import { temporaryLayout } from "../helpers.js";

it("creates empty settings then persists global model selection privately", async () => {
	const layout = await temporaryLayout();
	const settings = await createIsolatedPiSettingsManager(layout);

	expect(settings.getGlobalSettings()).toEqual({});
	expect(settings.getProjectSettings()).toEqual({});
	expect(settings.isProjectTrusted()).toBe(false);

	settings.setDefaultModelAndProvider("openai", "gpt-5");
	settings.setDefaultThinkingLevel("medium");
	await settings.flush();

	expect(JSON.parse(await readFile(layout.piSettings, "utf8"))).toEqual({
		defaultProvider: "openai",
		defaultModel: "gpt-5",
		defaultThinkingLevel: "medium",
	});
	expect((await lstat(layout.piSettings)).mode & 0o777).toBe(0o600);

	const restored = await createIsolatedPiSettingsManager(layout);
	expect(restored.getDefaultProvider()).toBe("openai");
	expect(restored.getDefaultModel()).toBe("gpt-5");
	expect(restored.getDefaultThinkingLevel()).toBe("medium");
});

it.each([
	["a symlink", async (layout: Awaited<ReturnType<typeof temporaryLayout>>) => {
		await writeFile(`${layout.piSettings}.target`, "{}");
		await symlink(`${layout.piSettings}.target`, layout.piSettings);
	}],
	["wrong permissions", async (layout: Awaited<ReturnType<typeof temporaryLayout>>) => {
		await writeFile(layout.piSettings, "{}", { mode: 0o600 });
		await chmod(layout.piSettings, 0o644);
	}],
	["malformed JSON", async (layout: Awaited<ReturnType<typeof temporaryLayout>>) => {
		await writeFile(layout.piSettings, "{", { mode: 0o600 });
	}],
	["oversized JSON", async (layout: Awaited<ReturnType<typeof temporaryLayout>>) => {
		await writeFile(layout.piSettings, JSON.stringify({ value: "x".repeat(1024 * 1024) }), { mode: 0o600 });
	}],
] as const)("records a stable redacted error for %s", async (_label, prepare) => {
	const layout = await temporaryLayout();
	await prepare(layout);
	await expect(createIsolatedPiSettingsManager(layout)).rejects.toMatchObject({
		code: "ARCHIVIST_PI_SETTINGS_INVALID",
	});
});

it("preserves prior settings when an oversized write fails", async () => {
	const layout = await temporaryLayout();
	await writeFile(layout.piSettings, JSON.stringify({ defaultProvider: "openai" }), { mode: 0o600 });
	const before = await readFile(layout.piSettings, "utf8");
	const settings = await createIsolatedPiSettingsManager(layout);

	settings.setPackages(["x".repeat(1024 * 1024)]);
	await settings.flush();

	expect(settings.drainErrors()).toEqual([
		expect.objectContaining({
			scope: "global",
			error: expect.objectContaining({ code: "ARCHIVIST_PI_SETTINGS_INVALID" }),
		}),
	]);
	expect(await readFile(layout.piSettings, "utf8")).toBe(before);
});

import * as fs from "node:fs";
import { chmod, lstat, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import { expect, it, vi } from "vitest";

const fsOverrides = vi.hoisted(() => ({
	mkdirCalls: 0,
	rename: undefined as undefined | ((from: fs.PathLike, to: fs.PathLike) => void),
}));

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return {
		...actual,
		mkdirSync(...args: Parameters<typeof actual.mkdirSync>) {
			fsOverrides.mkdirCalls += 1;
			return actual.mkdirSync(...args);
		},
		renameSync(from: fs.PathLike, to: fs.PathLike) {
			fsOverrides.rename?.(from, to);
			return actual.renameSync(from, to);
		},
	};
});
import {
	createIsolatedPiSettingsManager,
	readIsolatedPiSettingsSelection,
} from "../../src/pi/isolated-config.js";
import { temporaryLayout } from "../helpers.js";

it("reads a selection without creating a settings lock or other files", async () => {
	const layout = await temporaryLayout();
	await writeFile(
		layout.piSettings,
		JSON.stringify({ defaultProvider: "openai", defaultModel: "gpt-5" }),
		{ mode: 0o600 },
	);
	const before = await readdir(`${layout.home}/pi`);
	fsOverrides.mkdirCalls = 0;

	expect(readIsolatedPiSettingsSelection(layout)).toEqual({
		provider: "openai",
		model: "gpt-5",
	});
	expect(fsOverrides.mkdirCalls).toBe(0);
	expect(await readdir(`${layout.home}/pi`)).toEqual(before);
});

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
	if (process.platform !== "win32") {
		expect((await lstat(layout.piSettings)).mode & 0o777).toBe(0o600);
		expect((await lstat(`${layout.home}/pi`)).mode & 0o777).toBe(0o700);
	}

	const restored = await createIsolatedPiSettingsManager(layout);
	expect(restored.getDefaultProvider()).toBe("openai");
	expect(restored.getDefaultModel()).toBe("gpt-5");
	expect(restored.getDefaultThinkingLevel()).toBe("medium");
});

it.skipIf(process.platform === "win32")(
	"records a stable redacted error for wrong permissions",
	async () => {
		const layout = await temporaryLayout();
		await writeFile(layout.piSettings, "{}", { mode: 0o600 });
		await chmod(layout.piSettings, 0o644);

		await expect(createIsolatedPiSettingsManager(layout)).rejects.toMatchObject({
			code: "ARCHIVIST_PI_SETTINGS_INVALID",
		});
	},
);

it.each([
	["a symlink", async (layout: Awaited<ReturnType<typeof temporaryLayout>>) => {
		await writeFile(`${layout.piSettings}.target`, "{}", { mode: 0o600 });
		await symlink(`${layout.piSettings}.target`, layout.piSettings);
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

it("preserves prior settings and reports a stable error when atomic replacement fails", async () => {
	const layout = await temporaryLayout();
	await writeFile(layout.piSettings, JSON.stringify({ defaultProvider: "openai" }), { mode: 0o600 });
	const before = await readFile(layout.piSettings, "utf8");
	const settings = await createIsolatedPiSettingsManager(layout);
	fsOverrides.rename = () => { throw new Error("rename failure"); };

	try {
		settings.setDefaultModel("gpt-5");
		await settings.flush();
	} finally {
		fsOverrides.rename = undefined;
	}

	expect(settings.drainErrors()).toEqual([
		expect.objectContaining({
			scope: "global",
			error: expect.objectContaining({ code: "ARCHIVIST_PI_SETTINGS_INVALID" }),
		}),
	]);
	expect(await readFile(layout.piSettings, "utf8")).toBe(before);
	expect((await readdir(`${layout.home}/pi`)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
});

it("preserves prior settings bytes when a real settings write exceeds the atomic file limit", async () => {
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

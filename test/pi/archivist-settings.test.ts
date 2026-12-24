import { rmSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import type { ExtensionAPI, ExtensionCommandContext, InlineExtension } from "@earendil-works/pi-coding-agent";
import { createArchivistSettings } from "../../src/pi/archivist-settings.js";
import { replacePrivateJsonObject } from "../../src/pi/private-json.js";
import { temporaryLayout } from "../helpers.js";

vi.mock("../../src/pi/private-json.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../src/pi/private-json.js")>();
	return { ...actual, replacePrivateJsonObject: vi.fn(actual.replacePrivateJsonObject) };
});

async function register(extension: InlineExtension) {
	let handler: ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;
	const api = {
		registerCommand(name, command) {
			expect(name).toBe("archivist-settings");
			handler = command.handler;
		},
	} satisfies Pick<ExtensionAPI, "registerCommand">;
	await (typeof extension === "function" ? extension : extension.factory)(api as ExtensionAPI);
	expect(handler).toBeDefined();
	return handler!;
}

function context(choice: string | undefined, hasUI = true) {
	const titles: string[] = [];
	const choices: string[][] = [];
	const notifications: string[] = [];
	const ctx = {
		hasUI,
		ui: {
			async select(title: string, options: string[]) {
				titles.push(title);
				choices.push(options);
				return choice;
			},
			notify(message: string) { notifications.push(message); },
		},
	} as unknown as ExtensionCommandContext;
	return { ctx, titles, choices, notifications };
}

it("defaults on, displays the current choice, and cancel leaves it unchanged", async () => {
	const layout = await temporaryLayout();
	const settings = createArchivistSettings(layout);
	const command = await register(settings.extension);
	const ui = context(undefined);
	await command("", ui.ctx);
	expect(settings.isDeduplicationEnabled()).toBe(true);
	expect(ui.titles[0]).toMatch(/Deduplicate retrieved passages.*On/i);
	expect(ui.choices[0]).toEqual(["On", "Off"]);
	await expect(readFile(join(dirname(layout.piSettings), "archivist-settings.json"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("persists off across instances and applies on immediately when selected", async () => {
	const layout = await temporaryLayout();
	const settings = createArchivistSettings(layout);
	const command = await register(settings.extension);
	await command("", context("Off").ctx);
	expect(settings.isDeduplicationEnabled()).toBe(false);
	expect(JSON.parse(await readFile(join(dirname(layout.piSettings), "archivist-settings.json"), "utf8"))).toEqual({ deduplicateRetrievedPassages: false });
	const reopened = createArchivistSettings(layout);
	expect(reopened.isDeduplicationEnabled()).toBe(false);
	const on = context("On");
	await (await register(reopened.extension))("", on.ctx);
	expect(on.titles[0]).toMatch(/Deduplicate retrieved passages.*Off/i);
	expect(reopened.isDeduplicationEnabled()).toBe(true);
});

it("waits for a held lock without blocking its release", async () => {
	const layout = await temporaryLayout();
	const settings = createArchivistSettings(layout);
	const lock = join(dirname(layout.piSettings), "archivist-settings.json.lock");
	await mkdir(lock, { mode: 0o700 });
	let now = Date.now();
	const clock = vi.spyOn(Date, "now").mockImplementation(() => (now += 1000));
	const timer = setTimeout(() => rmSync(lock, { recursive: true, force: true }), 20);
	try {
		const ui = context("Off");
		await (await register(settings.extension))("", ui.ctx);
		expect(ui.notifications).toEqual([]);
		expect(settings.isDeduplicationEnabled()).toBe(false);
	} finally {
		clearTimeout(timer);
		clock.mockRestore();
		rmSync(lock, { recursive: true, force: true });
	}
});

it("does not change settings without an interactive UI", async () => {
	const layout = await temporaryLayout();
	const settings = createArchivistSettings(layout);
	const ui = context("Off", false);
	await (await register(settings.extension))("", ui.ctx);
	expect(ui.titles).toEqual([]);
	expect(settings.isDeduplicationEnabled()).toBe(true);
});

it("retains the prior state and reports a failed write without revealing the path", async () => {
	const layout = await temporaryLayout();
	const settings = createArchivistSettings(layout);
	const command = await register(settings.extension);
	await command("", context("Off").ctx);
	const path = join(dirname(layout.piSettings), "archivist-settings.json");
	const replace = vi.mocked(replacePrivateJsonObject);
	replace.mockClear();
	replace.mockImplementationOnce(() => { throw new Error("write failed"); });
	const ui = context("On");
	await command("", ui.ctx);
	expect(replace).toHaveBeenCalledOnce();
	expect(settings.isDeduplicationEnabled()).toBe(false);
	expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ deduplicateRetrievedPassages: false });
	expect(ui.notifications.length).toBeGreaterThan(0);
	expect(ui.notifications.join(" ")).not.toContain(layout.home);
});

it.each(['{"deduplicateRetrievedPassages":', '{"deduplicateRetrievedPassages":"off"}', '[]'])(
	"does not overwrite invalid settings: %s", async (contents) => {
		const layout = await temporaryLayout();
		const path = join(dirname(layout.piSettings), "archivist-settings.json");
		await writeFile(path, contents, { mode: 0o600 });
		const settings = createArchivistSettings(layout);
		const ui = context("Off");
		await (await register(settings.extension))("", ui.ctx);
		expect(settings.isDeduplicationEnabled()).toBe(true);
		expect(ui.notifications.length).toBeGreaterThan(0);
		expect(ui.notifications.join(" ")).not.toContain(layout.home);
		expect(await readFile(path, "utf8")).toBe(contents);
	},
);

it("does not overwrite settings that become invalid after startup", async () => {
	const layout = await temporaryLayout();
	const settings = createArchivistSettings(layout);
	const path = join(dirname(layout.piSettings), "archivist-settings.json");
	await writeFile(path, "invalid", { mode: 0o600 });
	const ui = context("Off");
	await (await register(settings.extension))("", ui.ctx);
	expect(settings.isDeduplicationEnabled()).toBe(true);
	expect(ui.notifications.length).toBeGreaterThan(0);
	expect(await readFile(path, "utf8")).toBe("invalid");
});

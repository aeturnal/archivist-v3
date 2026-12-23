import { chmod, lstat, mkdir, realpath, symlink } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
	assertContained,
	createLayout,
	resolveHome,
} from "../../src/config/layout.js";
import { temporaryDirectory, temporaryLayout } from "../helpers.js";

it("keeps an absolute home lexical and rejects relative homes", () => {
	const home = process.platform === "win32" ? "C:\\tmp\\archivist-test" : "/tmp/archivist-test";
	expect(resolveHome({ ARCHIVIST_HOME: home })).toBe(home);
	expect(() => resolveHome({ ARCHIVIST_HOME: "relative/home" })).toThrow(
		"ARCHIVIST_HOME must be an absolute path.",
	);
});

it("assertContained accepts home children and rejects lexical escapes", async () => {
	const layout = await temporaryLayout();
	expect(assertContained(layout, join(layout.home, "child.txt"))).toBe(
		join(layout.home, "child.txt"),
	);
	expect(() =>
		assertContained(layout, join(layout.home, "..", "outside")),
	).toThrow("Path is outside the Archivist home");
});

it.skipIf(process.platform === "win32")(
	"assertContained rejects a physical escape through a child symlink",
	async () => {
		const layout = await temporaryLayout();
		const outside = await temporaryDirectory("archivist-outside-");
		const link = join(layout.home, "escape");
		await symlink(outside, link, "dir");

		expect(() => assertContained(layout, join(link, "secret.txt"))).toThrow(
			"symlink",
		);
	},
);

it.skipIf(process.platform === "win32")(
	"createLayout rejects a managed directory symlink without changing its target",
	async () => {
		const parent = await temporaryDirectory();
		const home = join(parent, "home");
		const outside = await temporaryDirectory("archivist-outside-");
		await mkdir(home, { mode: 0o700 });
		await chmod(outside, 0o755);
		await symlink(outside, join(home, "pi"), "dir");

		await expect(createLayout(home)).rejects.toThrow("symlink");
		expect((await lstat(outside)).mode & 0o777).toBe(0o755);
	},
);

it.skipIf(process.platform !== "darwin")(
	"accepts a home reached through macOS's symlinked /tmp parent",
	async () => {
		const home = await temporaryDirectory("archivist-", "/tmp");
		const layout = await createLayout(home);

		expect(layout.home).toBe(home);
		expect(await realpath(layout.home)).not.toBe(layout.home);
	},
);

it("exposes only the exact managed paths", async () => {
	const parent = await temporaryDirectory();
	const home = join(parent, "home");
	const layout = await createLayout(home);

	expect(layout).toEqual({
		home,
		registryPath: join(home, "data", "corpora", "default", "registry.sqlite3"),
		profilePath: join(home, "data", "corpora", "default", "profile.json"),
		sourcesDir: join(home, "data", "corpora", "default", "sources"),
		lanceDbDir: join(home, "data", "corpora", "default", "lancedb"),
		piAuth: join(home, "pi", "auth.json"),
		piModels: join(home, "pi", "models.json"),
		piSettings: join(home, "pi", "settings.json"),
		sessionsDir: join(home, "pi", "sessions"),
	});
	expect(Object.values(layout).join("\n")).not.toContain(".pi/agent");
});

it.skipIf(process.platform === "win32")(
	"creates every managed directory with mode 0700",
	async () => {
		const layout = await temporaryLayout();
		const directories = [
			layout.home,
			join(layout.home, "pi"),
			layout.sessionsDir,
			join(layout.home, "data", "corpora", "default"),
			layout.sourcesDir,
			layout.lanceDbDir,
		];

		for (const directory of directories) {
			expect((await lstat(directory)).mode & 0o777).toBe(0o700);
		}
	},
);

import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import vitestConfig from "../vitest.config.js";

it("caps Vitest workers at four for reliable parallel test runs", () => {
	expect(vitestConfig.test?.maxWorkers).toBe(4);
});

it("declares the strict ESM package contract", async () => {
	const pkg = JSON.parse(await readFile("package.json", "utf8")) as {
		type: string;
		engines: { node: string };
		bin: { archivist: string };
	};
	expect(pkg).toMatchObject({
		type: "module",
		engines: { node: ">=22.19.0" },
		bin: { archivist: "dist/bin/archivist.js" },
	});
});

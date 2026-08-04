import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";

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

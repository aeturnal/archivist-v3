import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";

type PackageJson = { readonly files?: readonly string[] };

it("includes only the Docling worker runtime files in the package allowlist", async () => {
	const packageJson = JSON.parse(await readFile("package.json", "utf8")) as PackageJson;
	const files = packageJson.files ?? [];
	const runtimeFiles = [
		"python/docling-worker/pyproject.toml",
		"python/docling-worker/uv.lock",
		"python/docling-worker/docling_pipeline.py",
		"python/docling-worker/worker.py",
	];

	expect(files).toEqual(expect.arrayContaining(runtimeFiles));
	expect(files).not.toEqual(expect.arrayContaining([
		"python/docling-worker/.venv/",
		"python/docling-worker/test_docling_pipeline.py",
		"python/docling-worker/test_environment.py",
		"python/docling-worker/test_worker.py",
	]));
});

import { execFile as execFileCallback } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const execFile = promisify(execFileCallback);
const commandTimeoutMs = 120_000;

function npmCommand(): { readonly file: "npm" | "npm.cmd"; readonly shell: boolean } {
	return process.platform === "win32" ? { file: "npm.cmd", shell: true } : { file: "npm", shell: false };
}

function packedPaths(output: string): readonly string[] {
	const parsed: unknown = JSON.parse(output);
	if (!Array.isArray(parsed) || parsed.length !== 1) throw new Error("npm pack did not return one package result.");
	const result = parsed[0];
	if (typeof result !== "object" || result === null || !("files" in result) || !Array.isArray(result.files)) {
		throw new Error("npm pack did not return package files.");
	}
	return result.files.map((file: unknown) => {
		if (typeof file !== "object" || file === null || !("path" in file) || typeof file.path !== "string") {
			throw new Error("npm pack returned a file without a path.");
		}
		return file.path;
	});
}

type PackageJson = { readonly files?: readonly string[] };

it("removes stale legacy dist modules before packing", async () => {
	const staleModule = join("dist", "documents", "chunker.js");
	await mkdir(join("dist", "documents"), { recursive: true });
	await writeFile(staleModule, "export const stale = true;\n");
	try {
		const npm = npmCommand();
		await execFile(npm.file, ["run", "build"], { shell: npm.shell, timeout: commandTimeoutMs });
		const { stdout } = await execFile(npm.file, ["pack", "--dry-run", "--json"], {
			shell: npm.shell,
			timeout: commandTimeoutMs,
		});

		expect(packedPaths(stdout)).not.toContain("dist/documents/chunker.js");
	} finally {
		await rm(staleModule, { force: true });
	}
});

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

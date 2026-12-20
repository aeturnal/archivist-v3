import { execFile as execFileCallback } from "node:child_process";
import { access, mkdtemp, readFile, readdir, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { x as extractTar } from "tar";

const execFile = promisify(execFileCallback);
const commandTimeoutMs = 120_000;

type NpmCommand = {
	readonly file: "npm" | "npm.cmd";
	readonly shell: boolean;
};

function npmCommand(platform: NodeJS.Platform): NpmCommand {
	return platform === "win32" ? { file: "npm.cmd", shell: true } : { file: "npm", shell: false };
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text) as unknown;
	} catch (cause) {
		throw new Error("Expected valid JSON output.", { cause });
	}
}

function packedPaths(output: string): readonly string[] {
	const parsed = parseJson(output);
	if (!Array.isArray(parsed) || parsed.length !== 1) throw new Error("npm pack did not return one package result.");
	const result = parsed[0];
	if (typeof result !== "object" || result === null || !("files" in result) || !Array.isArray(result.files)) {
		throw new Error("npm pack did not return package files.");
	}
	const files: readonly unknown[] = result.files;
	return files.map((file: unknown) => {
		if (typeof file !== "object" || file === null || !("path" in file) || typeof file.path !== "string") {
			throw new Error("npm pack returned a file without a path.");
		}
		return file.path;
	});
}

async function expectMissing(path: string): Promise<void> {
	await expect(access(path)).rejects.toThrow();
}

const omissions = [
	"replacement/activation recovery",
	"fenced-code/table atomicity",
	"query expansion",
	"reranking",
	"specialist synthesis",
	"grounding review",
	"document cards",
	"durable history",
	"corpus administration",
	"real-provider evaluations",
] as const;

async function releaseText(): Promise<{
	readonly readme: string;
	readonly layerOne: string;
	readonly layerTwo: string;
}> {
	const [readme, layerOne, layerTwo] = await Promise.all([
		readFile("README.md", "utf8"),
		readFile("docs/layer-1.md", "utf8"),
		readFile("docs/layer-2.md", "utf8"),
	]);
	return { readme, layerOne, layerTwo };
}

it("documents the Layer 1 install, isolated runtime, and retrieval boundary", async () => {
	const { readme, layerOne } = await releaseText();

	for (const command of ["npm install", "npm run build", "npm link", "archivist"]) {
		expect(readme).toContain(command);
	}
	expect(readme).toContain("Node >=22.19.0");
	expect(readme).toContain("npm config set prefix \"$HOME/.local\"");
	expect(readme).toContain("$HOME/.local/bin");
	expect(readme).toContain("avoids `sudo`");
	expect(readme).toContain("archivist --check");
	expect(readme).toContain("health");
	expect(readme).toContain("<ARCHIVIST_HOME>/pi/settings.json");
	expect(readme).toContain("<ARCHIVIST_HOME>/pi/auth.json");
	expect(readme).toContain("<ARCHIVIST_HOME>/pi/models.json");
	for (const command of ["archivist", "/login", "/model", "/login openai"]) {
		expect(readme).toContain(command);
	}
	for (const document of [readme, layerOne]) {
		for (const tool of ["read", "bash", "edit", "write"]) {
			expect(document).toContain(tool);
		}
		expect(document).toContain("directory where Archivist was launched");
		expect(document).toContain("ARCHIVIST_HOME");
		expect(document).toContain("auth.json");
		expect(document).toContain("settings.json");
		expect(document).toContain("openai");
		expect(document).toContain("openai-codex");
		expect(document).toContain("without restarting");
		expect(document).not.toContain("npm exec -- pi");
		expect(document).not.toContain("PI_CODING_AGENT_DIR=");
	}
	expect(readme).toContain("Shift+Tab");
	for (const setting of ["defaultProvider", "defaultModel", "defaultThinkingLevel"]) {
		expect(readme).toContain(setting);
	}
	expect(readme).toContain("No provider, model, or thinking CLI flags exist.");
	expect(readme).toContain("No normal Pi or project `.pi` settings are a fallback.");
	expect(readme).toContain("OpenAI API-key credential");
	expect(readme).toContain("OAuth does not authorize embeddings");
	expect(readme).toContain("no `OPENAI_API_KEY`");
	expect(readme).toContain("normal or project Pi fallback");
	expect(readme).toContain("UTF-8 Markdown/text only");
	expect(readme).toContain("private managed copies");
	expect(readme).toContain("bounded corpus evidence");
	expect(readme).toContain("No general-knowledge fallback");
	expect(readme).toContain("thirteen active tools total: four standard tools and nine corpus tools");
	expect(readme).toContain("three-word/four-digit mnemonic references");
	expect(readme).toContain("submit_grounded_answer");
	expect(readme).toContain("once as a normal assistant response");
	expect(readme).toContain("schema-4 registry");
	expect(readme).toContain("ARCHIVIST_REGISTRY_SCHEMA_INCOMPATIBLE");
	expect(readme).toContain("no migration, automatic reset, or corpus deletion");
	expect(readme).toContain("docs/layer-1.md");
	expect(readme).toContain("docs/layer-2.md");
	expect(readme).toContain("valid v1 index/profile fingerprint in a schema-4 registry opens blocked until a confirmed rebuild");
});

it("documents exact Layer 1 limits, operations, recovery, and omissions", async () => {
	const { layerOne } = await releaseText();

	for (const requirement of [
		"ARCHIVIST_HOME",
		"~/.archivist",
		"archivist --check",
		"redacted",
		"provider-free",
		"ARCHIVIST_EMBEDDING_AUTH_REQUIRED",
		"ARCHIVIST_FINGERPRINT_MISMATCH",
		"credentials, original paths, managed paths, raw hashes, or evidence text",
		"three `search_corpus` calls per user message",
		"one bounded service search per query run",
		"max 12 candidates",
		"max 8 complete exact search chunks",
		"max 8 explicit rereads",
		"120-second query deadline excluding user interaction",
		"no aggregate evidence-character limit",
		"~1,800-char chunks/~14,400 automatic exposure",
		"current user request",
		"query-run and evidence IDs",
		"normal assistant response",
		"nine corpus tools",
		"three-word/four-digit mnemonic references",
		"accept and display mnemonics instead of internal IDs",
		"Search results provide mnemonic citation labels",
		"submit_grounded_answer",
		"appears once as a normal assistant response",
		"retrieval_complete",
		"retrieval_error",
		"retrieval_cancelled",
		"managed copies",
		"process-local retrieval trace",
		"error/no-evidence distinction",
		"ingest_documents",
		"list_documents",
		"inspect_document",
		"search_corpus",
		"read_evidence",
		"corpus_status",
		"npm test",
		"npm run e2e",
		"npm run check",
		"ARCHIVIST_REAL_PROVIDER_TEST=1 npm test -- test/real-provider.test.ts",
		"Archivist real-provider connectivity fixture.",
		"API credit cost",
		"provider/network variability",
		"not a real-provider evaluation",
	]) {
		expect(layerOne).toContain(requirement);
	}
	for (const omission of omissions) expect(layerOne).toContain(omission);
	expect(layerOne).toMatch(/ARCHIVIST_EMBEDDING_AUTH_REQUIRED[\s\S]*Add or correct that credential[\s\S]*retry the import or search[\s\S]*Do not use `OPENAI_API_KEY`, normal Pi credentials, or conversational OAuth as a fallback\./);
	expect(layerOne).toMatch(/ARCHIVIST_FINGERPRINT_MISMATCH[\s\S]*Stop indexing and searching[\s\S]*preserve the existing corpus state[\s\S]*compatible corpus or supported future recovery procedure/);
});

it("documents Docling ingestion operations and citation semantics", async () => {
	const { readme, layerTwo } = await releaseText();
	for (const document of [readme, layerTwo]) {
		expect(document).toContain("npm run docling:sync");
		expect(document).toContain("once to perform the one-time Docling sync");
		expect(document).toContain("runtime is offline");
		expect(document).toContain("Stock Docling `chunk.text` is the canonical citable text/source for citations");
		expect(document).toContain("canonical citations may normalize Markdown whitespace, links, and tables");
		expect(document).toContain("Original files remain inspectable");
	}
	expect(readme).toContain("do not edit managed copies in place");
	expect(layerTwo).toContain("managed copies are for browsing or copying, not editing in place");
	for (const document of [readme, layerTwo]) {
		expect(document).toContain("Imports with different content create independent documents even when filenames match");
		expect(document).toContain("Verified duplicate content is skipped without changing existing labels or consuming a generated batch-label suffix");
		expect(document).toContain("the same `batchLabel` (or omit it in both requests)");
		expect(document).toContain("A matching `previewRef` is consumed by its first confirmation attempt, including rejected stale attempts");
	}
});

it("documents the offline Layer 2 lifecycle and bounded administration contract", async () => {
	const { layerTwo } = await releaseText();

	for (const requirement of [
		"npm test -- test/e2e/durable-ingestion.test.ts",
		"npm run check",
		"npm run e2e",
		"offline",
		"Layer 2 lifecycle demo",
		"Layer 1 secure vertical slice",
		"1,800",
		"overlap 0",
		"ready",
		"blocked",
		"recovering",
		"25-item",
		"no provider spending during recovery",
		"confirmed",
		"old pointer",
		"immediate cleanup",
		"durable cleanup",
		"interrupted rebuild",
		"thirteen tools",
		"SQLite registry uses schema 4",
		"rejects other schema versions",
		"ARCHIVIST_REGISTRY_SCHEMA_INCOMPATIBLE",
		"no migration, automatic reset, or corpus deletion",
		"valid v1 index/profile fingerprint in a schema-4 registry opens blocked",
		"confirmed rebuild approval from managed sources",
		"standard-tool host access",
		"redaction",
		"out of scope",
	]) expect(layerTwo).toContain(requirement);
});

it("keeps the package contract limited to the built application and both layer docs", async () => {
	const pkg = parseJson(await readFile("package.json", "utf8")) as {
		readonly bin?: Record<string, string>;
		readonly files?: readonly string[];
	};
	expect(pkg.bin?.archivist).toBe("dist/bin/archivist.js");
	expect(pkg.files).toEqual(expect.arrayContaining([
		"dist",
		"resources",
		"README.md",
		"docs/layer-1.md",
		"docs/layer-2.md",
	]));
});

it("selects the Windows npm command shim without changing Unix execution", () => {
	expect(npmCommand("win32")).toEqual({ file: "npm.cmd", shell: true });
	expect(npmCommand("darwin")).toEqual({ file: "npm", shell: false });
});

it.skipIf(process.platform === "win32")("builds an executable Unix command", async () => {
	const npm = npmCommand(process.platform);
	await execFile(npm.file, ["run", "build"], { shell: npm.shell, timeout: commandTimeoutMs });
	expect((await stat("dist/bin/archivist.js")).mode & 0o111).not.toBe(0);
});

it.skipIf(process.platform === "win32")("runs through an npm-style executable symlink", async () => {
	const directory = await mkdtemp(join(tmpdir(), "archivist-linked-bin-"));
	try {
		const command = join(directory, "archivist");
		await symlink(resolve("dist/bin/archivist.js"), command);
		const { stdout } = await execFile(command, ["--check"], {
			env: { ...process.env, ARCHIVIST_HOME: join(directory, "home"), NODE_NO_WARNINGS: "1" },
			timeout: commandTimeoutMs,
		});
		expect(parseJson(stdout)).toMatchObject({ registry: "ready", index: "ready" });
	} finally {
		await rm(directory, { force: true, recursive: true });
	}
});

it("rejects the end-to-end command from a real packed installation before resolving tsx", async () => {
	const directory = await mkdtemp(join(tmpdir(), "archivist-packed-e2e-"));
	const npm = npmCommand(process.platform);
	try {
		await execFile(npm.file, ["run", "build"], { shell: npm.shell, timeout: commandTimeoutMs });
		await execFile(npm.file, ["pack", "--pack-destination", directory], { shell: npm.shell, timeout: commandTimeoutMs });
		const tarball = (await readdir(directory)).find((name) => name.endsWith(".tgz"));
		if (tarball === undefined) throw new Error("npm pack did not create a tarball.");
		await extractTar({ file: join(directory, tarball), cwd: directory });
		await expect(execFile(npm.file, ["run", "eval:scifact:e2e"], { cwd: join(directory, "package"), shell: npm.shell, timeout: commandTimeoutMs })).rejects.toMatchObject({
			stderr: expect.stringContaining("SciFact end-to-end evaluation requires a source checkout."),
		});
	} finally {
		await rm(directory, { force: true, recursive: true });
	}
});

it("packs only the release runtime allowlist without creating a tarball", async () => {
	const tarball = "archivist-0.1.0.tgz";
	await expectMissing(tarball);
	const npm = npmCommand(process.platform);
	await execFile(npm.file, ["run", "build"], { shell: npm.shell, timeout: commandTimeoutMs });
	const { stdout } = await execFile(npm.file, ["pack", "--dry-run", "--json"], { shell: npm.shell, timeout: commandTimeoutMs });
	const paths = packedPaths(stdout);

	expect(paths).toEqual(expect.arrayContaining([
		"package.json",
		"README.md",
		"docs/layer-1.md",
		"docs/layer-2.md",
		"dist/bin/archivist.js",
		"resources/main-agent/AGENTS.md",
		"resources/random-words-v2.txt",
	]));
	for (const path of paths) {
		expect(
		path === "package.json" || path === "README.md" || path === "docs/layer-1.md" ||
			path === "docs/layer-2.md" || path.startsWith("dist/") || path.startsWith("resources/") ||
			path === "python/docling-worker/pyproject.toml" || path === "python/docling-worker/uv.lock" ||
			path === "python/docling-worker/docling_pipeline.py" || path === "python/docling-worker/worker.py",
		).toBe(true);
		expect(path).not.toMatch(/(^|\/)(src|test|\.pi|\.superpowers)(\/|$)/);
		expect(path).not.toMatch(/(^|\/)(auth|settings|session|data|secret)[^/]*/i);
		if (path !== "dist/pi/credential-store.js") expect(path).not.toMatch(/(^|\/)credential[^/]*/i);
	}
	for (const privatePiState of ["auth.json", "settings.json", "models.json"]) {
		expect(paths).not.toContain(`dist/pi/${privatePiState}`);
	}
	for (const path of paths) {
		expect(path).not.toMatch(/^dist\/evaluation\/scifact-(?:reasoning[^/]*|retrieval-run|e2e[^/]*)\.js$/);
		expect(path).not.toBe("dist/scripts/evaluate-scifact-e2e.js");
	}
	await expectMissing(tarball);
});

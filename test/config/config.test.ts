import { execFile } from "node:child_process";
import {
	lstat,
	readFile,
	readdir,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { loadArchivistConfig } from "../../src/config/config.js";
import { temporaryDirectory, temporaryLayout } from "../helpers.js";

const DEFAULT_TOML = `[embedding]
model = "text-embedding-3-small"
dimensions = 1536
distanceMetric = "cosine"

[budget]
searchCount = 1
candidates = 12
evidenceReads = 8
evidenceCharacters = 32000
claims = 24
citationsPerClaim = 4
corrections = 1
deadlineMs = 120000
`;

const EXPECTED_CONFIG = {
	embedding: {
		model: "text-embedding-3-small",
		dimensions: 1536,
		distanceMetric: "cosine",
	},
	budget: {
		searchCount: 1,
		candidates: 12,
		evidenceReads: 8,
		evidenceCharacters: 32_000,
		claims: 24,
		citationsPerClaim: 4,
		corrections: 1,
		deadlineMs: 120_000,
	},
} as const;

async function expectInvalid(source: string): Promise<void> {
	const layout = await temporaryLayout();
	await writeFile(join(layout.home, "config.toml"), source);
	await expect(loadArchivistConfig(layout)).rejects.toMatchObject({
		code: "ARCHIVIST_CONFIG_INVALID",
	});
}

it("creates and loads the exact default TOML and QUERY_LIMITS values", async () => {
	const layout = await temporaryLayout();
	const config = await loadArchivistConfig(layout);

	expect(config).toEqual(EXPECTED_CONFIG);
	expect(await readFile(join(layout.home, "config.toml"), "utf8")).toBe(
		DEFAULT_TOML,
	);
});

it("loads the complete default for concurrent first-time callers", async () => {
	const layout = await temporaryLayout();
	const startAt = Date.now() + 1_000;
	const script = `
		import { loadArchivistConfig } from "./src/config/config.ts";
		import { createLayout } from "./src/config/layout.ts";
		const layout = await createLayout(process.env.ARCHIVIST_TEST_HOME);
		await new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(process.env.ARCHIVIST_START_AT) - Date.now())));
		console.log(JSON.stringify(await loadArchivistConfig(layout)));
	`;
	const runCaller = () =>
		promisify(execFile)(
			process.execPath,
			["--import", "tsx", "--input-type=module", "--eval", script],
			{
				env: {
					...process.env,
					ARCHIVIST_TEST_HOME: layout.home,
					ARCHIVIST_START_AT: String(startAt),
				},
			},
		);

	const results = await Promise.all(Array.from({ length: 8 }, runCaller));

	expect(results.map(({ stdout }) => stdout.trim())).toEqual(
		Array.from({ length: 8 }, () => JSON.stringify(EXPECTED_CONFIG)),
	);
	expect(
		(await readdir(layout.home)).filter((name) => name.endsWith(".tmp")),
	).toEqual([]);
});

it.skipIf(process.platform === "win32")(
	"creates config.toml with mode 0600",
	async () => {
		const layout = await temporaryLayout();
		await loadArchivistConfig(layout);

		expect((await lstat(join(layout.home, "config.toml"))).mode & 0o777).toBe(
			0o600,
		);
	},
);

it.each([
	["root", `unknown = true\n${DEFAULT_TOML}`],
	[
		"embedding",
		DEFAULT_TOML.replace(
			'distanceMetric = "cosine"',
			'distanceMetric = "cosine"\nunknown = true',
		),
	],
	["budget", `${DEFAULT_TOML}unknown = true\n`],
])("rejects an unknown %s key", async (_location, source) => {
	await expectInvalid(source);
});

it.each([
	["embedding model", 'model = "text-embedding-3-small"', "model = 1"],
	["embedding dimensions", "dimensions = 1536", 'dimensions = "1536"'],
	[
		"embedding distance metric",
		'distanceMetric = "cosine"',
		"distanceMetric = true",
	],
	["searchCount", "searchCount = 1", 'searchCount = "1"'],
	["candidates", "candidates = 12", 'candidates = "12"'],
	["evidenceReads", "evidenceReads = 8", 'evidenceReads = "8"'],
	[
		"evidenceCharacters",
		"evidenceCharacters = 32000",
		'evidenceCharacters = "32000"',
	],
	["claims", "claims = 24", 'claims = "24"'],
	["citationsPerClaim", "citationsPerClaim = 4", 'citationsPerClaim = "4"'],
	["corrections", "corrections = 1", 'corrections = "1"'],
	["deadlineMs", "deadlineMs = 120000", 'deadlineMs = "120000"'],
])("rejects the wrong type for %s", async (_field, expected, replacement) => {
	await expectInvalid(DEFAULT_TOML.replace(expected, replacement));
});

it.each([
	[
		"embedding model",
		'model = "text-embedding-3-small"',
		'model = "text-embedding-3-large"',
	],
	["embedding dimensions", "dimensions = 1536", "dimensions = 3072"],
	[
		"embedding distance metric",
		'distanceMetric = "cosine"',
		'distanceMetric = "dot"',
	],
])(
	"rejects a changed exact %s value",
	async (_field, expected, replacement) => {
		await expectInvalid(DEFAULT_TOML.replace(expected, replacement));
	},
);

it.each([
	["searchCount", "searchCount = 1", "searchCount = 2"],
	["candidates", "candidates = 12", "candidates = 13"],
	["evidenceReads", "evidenceReads = 8", "evidenceReads = 9"],
	[
		"evidenceCharacters",
		"evidenceCharacters = 32000",
		"evidenceCharacters = 32001",
	],
	["claims", "claims = 24", "claims = 25"],
	["citationsPerClaim", "citationsPerClaim = 4", "citationsPerClaim = 5"],
	["corrections", "corrections = 1", "corrections = 2"],
	["deadlineMs", "deadlineMs = 120000", "deadlineMs = 120001"],
])(
	"rejects a changed exact %s limit",
	async (_field, expected, replacement) => {
		await expectInvalid(DEFAULT_TOML.replace(expected, replacement));
	},
);

it.skipIf(process.platform === "win32")(
	"rejects reading config.toml through a symlink outside the home",
	async () => {
		const layout = await temporaryLayout();
		const outside = await temporaryDirectory("archivist-outside-");
		const outsideConfig = join(outside, "config.toml");
		await writeFile(outsideConfig, DEFAULT_TOML);
		await symlink(outsideConfig, join(layout.home, "config.toml"), "file");

		await expect(loadArchivistConfig(layout)).rejects.toThrow("symlink");
	},
);

it.skipIf(process.platform === "win32")(
	"rejects creating config.toml through a symlink outside the home",
	async () => {
		const layout = await temporaryLayout();
		const outside = await temporaryDirectory("archivist-outside-");
		const outsideConfig = join(outside, "created.toml");
		await symlink(outsideConfig, join(layout.home, "config.toml"), "file");

		await expect(loadArchivistConfig(layout)).rejects.toThrow("symlink");
		await expect(stat(outsideConfig)).rejects.toMatchObject({ code: "ENOENT" });
	},
);

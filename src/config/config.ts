import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, link, lstat, open, unlink } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "@iarna/toml";
import { QUERY_LIMITS, type StableError } from "../domain/contracts.js";
import { assertContained, type ArchivistLayout } from "./layout.js";

export interface ArchivistConfig {
	readonly embedding: {
		readonly model: "text-embedding-3-small";
		readonly dimensions: 1536;
		readonly distanceMetric: "cosine";
	};
	readonly budget: typeof QUERY_LIMITS;
}

const DEFAULT_CONFIG = `[embedding]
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

const EXPECTED_ROOT_KEYS = ["embedding", "budget"];
const EXPECTED_EMBEDDING_KEYS = ["model", "dimensions", "distanceMetric"];
const EXPECTED_BUDGET_ENTRIES = Object.entries(QUERY_LIMITS);
const EXPECTED_BUDGET_KEYS = EXPECTED_BUDGET_ENTRIES.map(([key]) => key);
const NO_FOLLOW = process.platform === "win32" ? 0 : constants.O_NOFOLLOW;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasCode(error: unknown, code: string): boolean {
	return isRecord(error) && error.code === code;
}

function hasExactKeys(
	value: Record<string, unknown>,
	expectedKeys: readonly string[],
): boolean {
	const actualKeys = Object.keys(value);
	return (
		actualKeys.length === expectedKeys.length &&
		expectedKeys.every((key) => Object.hasOwn(value, key))
	);
}

function invalidConfig(): StableError {
	return {
		code: "ARCHIVIST_CONFIG_INVALID",
		message: "The Archivist configuration does not match the required values.",
	};
}

function validateConfig(value: unknown): ArchivistConfig {
	if (!isRecord(value) || !hasExactKeys(value, EXPECTED_ROOT_KEYS)) {
		throw invalidConfig();
	}

	const embedding = value.embedding;
	const budget = value.budget;
	if (
		!isRecord(embedding) ||
		!hasExactKeys(embedding, EXPECTED_EMBEDDING_KEYS) ||
		embedding.model !== "text-embedding-3-small" ||
		embedding.dimensions !== 1536 ||
		embedding.distanceMetric !== "cosine" ||
		!isRecord(budget) ||
		!hasExactKeys(budget, EXPECTED_BUDGET_KEYS) ||
		!EXPECTED_BUDGET_ENTRIES.every(
			([key, expected]) => budget[key] === expected,
		)
	) {
		throw invalidConfig();
	}

	return {
		embedding: {
			model: "text-embedding-3-small",
			dimensions: 1536,
			distanceMetric: "cosine",
		},
		budget: { ...QUERY_LIMITS },
	};
}

async function verifyOpenedConfig(
	layout: ArchivistLayout,
	configPath: string,
	handle: FileHandle,
): Promise<void> {
	const [openedDetails, pathDetails] = await Promise.all([
		handle.stat(),
		lstat(configPath),
	]);
	assertContained(layout, configPath);
	if (
		pathDetails.isSymbolicLink() ||
		openedDetails.dev !== pathDetails.dev ||
		openedDetails.ino !== pathDetails.ino
	) {
		throw new Error(`Archivist config changed while opening: ${configPath}`);
	}
}

async function readConfigFile(
	layout: ArchivistLayout,
	configPath: string,
): Promise<string> {
	assertContained(layout, configPath);
	const handle = await open(configPath, constants.O_RDONLY | NO_FOLLOW);
	try {
		await verifyOpenedConfig(layout, configPath, handle);
		return handle.readFile("utf8");
	} finally {
		await handle.close();
	}
}

async function createDefaultConfig(
	layout: ArchivistLayout,
	configPath: string,
): Promise<void> {
	assertContained(layout, configPath);
	const temporaryPath = assertContained(
		layout,
		join(layout.home, `.config.toml.${process.pid}.${randomUUID()}.tmp`),
	);
	let created = false;
	try {
		const handle = await open(
			temporaryPath,
			constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW,
			0o600,
		);
		created = true;
		try {
			await verifyOpenedConfig(layout, temporaryPath, handle);
			if (process.platform !== "win32") {
				await handle.chmod(0o600);
			}
			await handle.writeFile(DEFAULT_CONFIG, "utf8");
			await handle.sync();
		} finally {
			await handle.close();
		}

		try {
			await link(temporaryPath, configPath);
		} catch (error) {
			if (!hasCode(error, "EEXIST")) {
				throw error;
			}
		}
	} finally {
		if (created) {
			try {
				await unlink(temporaryPath);
			} catch (error) {
				if (!hasCode(error, "ENOENT")) {
					throw error;
				}
			}
		}
	}
}

export async function loadArchivistConfig(
	layout: ArchivistLayout,
): Promise<ArchivistConfig> {
	const configPath = assertContained(layout, join(layout.home, "config.toml"));
	let source: string;
	try {
		source = await readConfigFile(layout, configPath);
	} catch (error) {
		if (!hasCode(error, "ENOENT")) {
			throw error;
		}
		await createDefaultConfig(layout, configPath);
		source = await readConfigFile(layout, configPath);
	}

	try {
		return validateConfig(parse(source));
	} catch (error) {
		if (hasCode(error, "ARCHIVIST_CONFIG_INVALID")) {
			throw error;
		}
		throw invalidConfig();
	}
}

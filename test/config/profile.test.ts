import * as fs from "node:fs/promises";
import { type FileHandle, chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

const profileLstat = vi.hoisted(() => ({
	profilePath: "",
	calls: 0,
	mutation: undefined as undefined | (() => Promise<void>),
	failure: undefined as unknown,
}));
const profilePublication = vi.hoisted(() => ({
	destinationPath: "",
	mutation: undefined as undefined | (() => Promise<void>),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	const mutateBeforePublication = async (source: unknown, destination: unknown) => {
		if (
			destination === profilePublication.destinationPath &&
			typeof source === "string" &&
			source.includes(".profile.")
		) {
			const mutation = profilePublication.mutation;
			profilePublication.mutation = undefined;
			await mutation?.();
		}
	};
	return {
		...actual,
		link: async (...arguments_: Parameters<typeof actual.link>) => {
			await mutateBeforePublication(arguments_[0], arguments_[1]);
			return actual.link(...arguments_);
		},
		lstat: async (...arguments_: Parameters<typeof actual.lstat>) => {
			if (
				arguments_[0] === profileLstat.profilePath &&
				++profileLstat.calls === 2
			) {
				if (profileLstat.failure !== undefined) throw profileLstat.failure;
				await profileLstat.mutation?.();
			}
			return actual.lstat(...arguments_);
		},
	};
});

import {
	createLayer1Fingerprint,
	createLayer2Fingerprint,
} from "../../src/config/fingerprint.js";
import {
	ensureCorpusProfile,
	prepareCorpusProfileReplacementForConfirmedRebuild,
	readCorpusProfile,
	replaceCorpusProfileForConfirmedRebuild,
} from "../../src/config/profile.js";
import { temporaryDirectory, temporaryLayout } from "../helpers.js";

const EXPECTED_LAYER_1_PROFILE = {
	value: "ce83bf9c99fdd02ebceb9cbee3f873c8599d480e92fed0849f066323375cbdff",
	provider: "openai",
	model: "text-embedding-3-small",
	dimensions: 1536,
	normalization: "l2-v1",
	metric: "cosine",
	embeddingImplementation: "openai-v1",
	chunkingVersion: "heading-v1",
	targetChunkCharacters: 1800,
	overlapCharacters: 0,
	schemaVersion: 1,
} as const;

const EXPECTED_LAYER_2_PROFILE = {
	value: "606340c860d9b2f73a274d06eeeb911506bd2f60c448ff0eddaadfd9aed1c935",
	provider: "openai",
	model: "text-embedding-3-small",
	dimensions: 1536,
	normalization: "l2-v1",
	metric: "cosine",
	embeddingImplementation: "openai-v1",
	chunkingVersion: "docling-hybrid-v1",
	workerProtocolVersion: "archivist-docling-v1",
	conversionVersion: "docling-markdown-v1",
	doclingVersion: "2.118.1",
	doclingCoreVersion: "2.91.0",
	tiktokenVersion: "0.12.0",
	semchunkVersion: "3.2.5",
	tokenizerEncoding: "cl100k_base",
	maxChunkTokens: 1024,
	mergePeers: true,
	repeatTableHeader: true,
	omitHeaderOnOverflow: false,
	alwaysEmitHeadings: false,
	overlapTokens: 0,
	contextualizationVersion: "docling-stock-contextualize-v1",
	canonicalStreamSeparator: "\n\n",
	schemaVersion: 2,
} as const;

afterEach(() => {
	vi.restoreAllMocks();
	profileLstat.profilePath = "";
	profileLstat.calls = 0;
	profileLstat.mutation = undefined;
	profileLstat.failure = undefined;
	profilePublication.destinationPath = "";
	profilePublication.mutation = undefined;
});

async function expectRedactedFailure(
	operation: Promise<unknown>,
	code: string,
	privateValue: string,
): Promise<void> {
	let thrown: unknown;
	try {
		await operation;
	} catch (error) {
		thrown = error;
	}

	expect(thrown).toMatchObject({ code });
	expect(JSON.stringify(thrown)).not.toContain(privateValue);
}

async function monitorProfileReads(
	profilePath: string,
	afterFirstRead?: () => Promise<void>,
): Promise<{ readonly requestedLengths: number[] }> {
	const probe = await fs.open(profilePath, "r");
	const fileHandlePrototype = Object.getPrototypeOf(probe) as {
		read: FileHandle["read"];
	};
	await probe.close();
	const originalRead = fileHandlePrototype.read;
	const requestedLengths: number[] = [];
	let calls = 0;
	type ReadBufferInvocation = [
		NodeJS.ArrayBufferView,
		number | null | undefined,
		number | null | undefined,
		number | bigint | null | undefined,
	];
	const readLength = (
		arguments_: Parameters<FileHandle["read"]>,
	): number | null | undefined => {
		if (
			arguments_.length >= 3 &&
			arguments_[0] !== null &&
			ArrayBuffer.isView(arguments_[0])
		) {
			return (arguments_ as unknown as ReadBufferInvocation)[2];
		}
		return undefined;
	};
	vi.spyOn(fileHandlePrototype, "read").mockImplementation(
		(async function (this: FileHandle, ...arguments_: Parameters<FileHandle["read"]>) {
			const requestedLength = readLength(arguments_);
			if (typeof requestedLength === "number") requestedLengths.push(requestedLength);
			const result = await originalRead.apply(this, arguments_);
			if (++calls === 1) await afterFirstRead?.();
			return result;
		}) as FileHandle["read"],
	);
	return { requestedLengths };
}

it("initializes a fresh empty corpus with the Docling v2 profile and reads the stable v1 profile", async () => {
	const fresh = await temporaryLayout();
	const v2 = createLayer2Fingerprint();
	await expect(ensureCorpusProfile(fresh, v2)).resolves.toEqual(
		EXPECTED_LAYER_2_PROFILE,
	);
	await expect(readCorpusProfile(fresh)).resolves.toEqual(EXPECTED_LAYER_2_PROFILE);

	const legacy = await temporaryLayout();
	await writeFile(
		legacy.profilePath,
		`${JSON.stringify(EXPECTED_LAYER_1_PROFILE, null, 2)}\n`,
		{ mode: 0o600 },
	);
	await expect(readCorpusProfile(legacy)).resolves.toEqual(EXPECTED_LAYER_1_PROFILE);
});

// These publication paths require a directory flush; Windows rejection is tested at the rebuild boundary.
it.skipIf(process.platform === "win32")("allows only an exact confirmed compare-and-replace profile write", async () => {
	const layout = await temporaryLayout();
	const v1 = createLayer1Fingerprint();
	const v2 = createLayer2Fingerprint();
	await writeFile(layout.profilePath, `${JSON.stringify(v1, null, 2)}\n`, {
		mode: 0o600,
	});

	await replaceCorpusProfileForConfirmedRebuild(layout, v1, v2);
	await expect(readCorpusProfile(layout)).resolves.toEqual(v2);
	await expect(replaceCorpusProfileForConfirmedRebuild(layout, v1, v2))
		.rejects.toMatchObject({ code: "ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN" });
});

it("rejects confirmed replacement when the validated profile changes", async () => {
	const layout = await temporaryLayout();
	const v1 = createLayer1Fingerprint();
	await writeFile(layout.profilePath, `${JSON.stringify(v1, null, 2)}\n`, {
		mode: 0o600,
	});
	const token = await prepareCorpusProfileReplacementForConfirmedRebuild(layout);
	const racedContent = '{"private-raced-profile":"changed"}';
	await writeFile(layout.profilePath, racedContent, { mode: 0o600 });

	await expectRedactedFailure(
		replaceCorpusProfileForConfirmedRebuild(
			layout,
			token,
			createLayer2Fingerprint(),
		),
		"ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN",
		"private-raced-profile",
	);
	expect(await fs.readFile(layout.profilePath, "utf8")).toBe(racedContent);
});

it("rejects oversized malformed profiles without exceeding the profile read bound", async () => {
	const layout = await temporaryLayout();
	const privateValue = "private-oversized-profile";
	await writeFile(
		layout.profilePath,
		`{${privateValue}${" ".repeat(16 * 1024 + 1)}`,
		{ mode: 0o600 },
	);
	const reads = await monitorProfileReads(layout.profilePath);

	await expectRedactedFailure(
		prepareCorpusProfileReplacementForConfirmedRebuild(layout),
		"ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN",
		privateValue,
	);
	expect(reads.requestedLengths.every((length) => length <= 16 * 1024 + 1)).toBe(true);
});

it("rejects profile growth beyond the profile bound while reading", async () => {
	const layout = await temporaryLayout();
	const privateValue = "private-growing-profile";
	await writeFile(layout.profilePath, "{", { mode: 0o600 });
	const reads = await monitorProfileReads(layout.profilePath, async () => {
		await fs.appendFile(layout.profilePath, `${privateValue}${" ".repeat(16 * 1024)}`);
	});

	await expectRedactedFailure(
		prepareCorpusProfileReplacementForConfirmedRebuild(layout),
		"ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN",
		privateValue,
	);
	expect(reads.requestedLengths).toEqual([16 * 1024 + 1, 16 * 1024]);
});

it("fails closed on malformed existing bytes without publication artifacts", async () => {
	const layout = await temporaryLayout();
	const malformed = Buffer.from("{private malformed profile");
	await writeFile(layout.profilePath, malformed, { mode: 0o600 });

	await expectRedactedFailure(
		prepareCorpusProfileReplacementForConfirmedRebuild(layout),
		"ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN",
		"private malformed profile",
	);
	expect(await fs.readFile(layout.profilePath)).toEqual(malformed);
	expect(
		(await fs.readdir(dirname(layout.profilePath))).filter((name) =>
			name.startsWith(".profile."),
		),
	).toEqual([]);
});

it.skipIf(process.platform === "win32")("repairs a missing profile with exclusive publication", async () => {
	const layout = await temporaryLayout();
	const token = await prepareCorpusProfileReplacementForConfirmedRebuild(layout);

	await replaceCorpusProfileForConfirmedRebuild(
		layout,
		token,
		createLayer2Fingerprint(),
	);

	await expect(readCorpusProfile(layout)).resolves.toEqual(createLayer2Fingerprint());
	expect(
		(await fs.readdir(dirname(layout.profilePath))).filter((name) =>
			name.startsWith(".profile."),
		),
	).toEqual([]);
});

it.skipIf(process.platform === "win32")("preserves a concurrent file when missing-profile publication loses the race", async () => {
	const layout = await temporaryLayout();
	const token = await prepareCorpusProfileReplacementForConfirmedRebuild(layout);
	const racedContent = '{"private-raced-profile":"published-first"}';
	profilePublication.destinationPath = layout.profilePath;
	profilePublication.mutation = async () => {
		await writeFile(layout.profilePath, racedContent, { mode: 0o600 });
	};

	await expectRedactedFailure(
		replaceCorpusProfileForConfirmedRebuild(
			layout,
			token,
			createLayer2Fingerprint(),
		),
		"ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN",
		"private-raced-profile",
	);
	expect(await fs.readFile(layout.profilePath, "utf8")).toBe(racedContent);
	expect(
		(await fs.readdir(dirname(layout.profilePath))).filter((name) =>
			name.startsWith(".profile."),
		),
	).toEqual([]);
});

it.skipIf(process.platform === "win32")(
	"rejects a symlink before preparing confirmed profile replacement",
	async () => {
		const layout = await temporaryLayout();
		const outside = join(await temporaryDirectory("archivist-profile-"), "outside.json");
		await writeFile(outside, JSON.stringify(createLayer1Fingerprint()), { mode: 0o600 });
		await symlink(outside, layout.profilePath, "file");

		await expectRedactedFailure(
			prepareCorpusProfileReplacementForConfirmedRebuild(layout),
			"ARCHIVIST_PROFILE_SECURITY_ERROR",
			outside,
		);
	},
);

it.skipIf(process.platform === "win32")(
	"rejects a nonprivate profile before preparing confirmed profile replacement",
	async () => {
		const layout = await temporaryLayout();
		await writeFile(layout.profilePath, JSON.stringify(createLayer1Fingerprint()), {
			mode: 0o600,
		});
		await chmod(layout.profilePath, 0o644);

		await expectRedactedFailure(
			prepareCorpusProfileReplacementForConfirmedRebuild(layout),
			"ARCHIVIST_PROFILE_SECURITY_ERROR",
			layout.profilePath,
		);
	},
);

it("rejects an identity change before preparing confirmed profile replacement", async () => {
	const layout = await temporaryLayout();
	await writeFile(layout.profilePath, JSON.stringify(createLayer1Fingerprint()), {
		mode: 0o600,
	});
	const replacementPath = join(dirname(layout.profilePath), "replacement-profile.json");
	profileLstat.profilePath = layout.profilePath;
	profileLstat.mutation = async () => {
		await writeFile(replacementPath, JSON.stringify(createLayer2Fingerprint()), {
			mode: 0o600,
		});
		await fs.rename(replacementPath, layout.profilePath);
	};

	await expectRedactedFailure(
		prepareCorpusProfileReplacementForConfirmedRebuild(layout),
		"ARCHIVIST_PROFILE_SECURITY_ERROR",
		layout.profilePath,
	);
});

it.each([
	["malformed JSON", "{"],
	["invalid UTF-8", Uint8Array.from([0xc3, 0x28])],
	["oversized content", " ".repeat(16 * 1024 + 1)],
	["unknown fields", '{"unknown":true}'],
] as const)("reports %s profile content as redacted integrity uncertainty", async (_name, contents) => {
	const layout = await temporaryLayout();
	await writeFile(layout.profilePath, contents, { mode: 0o600 });

	await expectRedactedFailure(
		readCorpusProfile(layout),
		"ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN",
		layout.profilePath,
	);
});

it("redacts a malformed profile raw value", async () => {
	const layout = await temporaryLayout();
	const privateValue = "private-fingerprint-value";
	await writeFile(layout.profilePath, `{\"value\":\"${privateValue}\"}`, {
		mode: 0o600,
	});

	await expectRedactedFailure(
		readCorpusProfile(layout),
		"ARCHIVIST_CORPUS_INTEGRITY_UNCERTAIN",
		privateValue,
	);
});

it.skipIf(process.platform === "win32")(
	"reports a profile symlink as a redacted security failure",
	async () => {
		const layout = await temporaryLayout();
		const outside = join(await temporaryDirectory("archivist-profile-"), "outside.json");
		await writeFile(outside, JSON.stringify(createLayer1Fingerprint()), { mode: 0o600 });
		await symlink(outside, layout.profilePath, "file");

		await expectRedactedFailure(
			readCorpusProfile(layout),
			"ARCHIVIST_PROFILE_SECURITY_ERROR",
			outside,
		);
	},
);

it("reports a nonregular profile entry as a redacted security failure", async () => {
	const layout = await temporaryLayout();
	await mkdir(layout.profilePath);

	await expectRedactedFailure(
		readCorpusProfile(layout),
		"ARCHIVIST_PROFILE_SECURITY_ERROR",
		layout.profilePath,
	);
});

it.skipIf(process.platform === "win32")(
	"reports a nonprivate profile as a redacted security failure",
	async () => {
		const layout = await temporaryLayout();
		await writeFile(layout.profilePath, JSON.stringify(createLayer1Fingerprint()), {
			mode: 0o600,
		});
		await chmod(layout.profilePath, 0o644);

		await expectRedactedFailure(
			readCorpusProfile(layout),
			"ARCHIVIST_PROFILE_SECURITY_ERROR",
			layout.profilePath,
		);
	},
);

it("reports an outside profile path as a redacted security failure", async () => {
	const layout = await temporaryLayout();
	const outside = join(await temporaryDirectory("archivist-profile-"), "outside.json");
	const invalidLayout = { ...layout, profilePath: outside };

	await expectRedactedFailure(
		readCorpusProfile(invalidLayout),
		"ARCHIVIST_PROFILE_SECURITY_ERROR",
		outside,
	);
});

it("fails closed when the profile disappears after a successful open", async () => {
	const layout = await temporaryLayout();
	const v1 = createLayer1Fingerprint();
	await writeFile(layout.profilePath, JSON.stringify(v1), { mode: 0o600 });

	profileLstat.profilePath = layout.profilePath;
	profileLstat.mutation = async () => fs.unlink(layout.profilePath);

	await expectRedactedFailure(
		ensureCorpusProfile(layout, createLayer2Fingerprint()),
		"ARCHIVIST_PROFILE_SECURITY_ERROR",
		layout.profilePath,
	);
});

it("fails closed when the profile identity changes after a successful open", async () => {
	const layout = await temporaryLayout();
	const v1 = createLayer1Fingerprint();
	await writeFile(layout.profilePath, JSON.stringify(v1), { mode: 0o600 });

	const replacementPath = join(dirname(layout.profilePath), "replacement-profile.json");
	const replacement = createLayer2Fingerprint();
	profileLstat.profilePath = layout.profilePath;
	profileLstat.mutation = async () => {
		await writeFile(replacementPath, JSON.stringify(replacement), { mode: 0o600 });
		await fs.rename(replacementPath, layout.profilePath);
	};

	await expectRedactedFailure(
		readCorpusProfile(layout),
		"ARCHIVIST_PROFILE_SECURITY_ERROR",
		layout.profilePath,
	);
});

it("fails closed for unsafe I/O after a successful profile open", async () => {
	const layout = await temporaryLayout();
	await writeFile(layout.profilePath, JSON.stringify(createLayer1Fingerprint()), {
		mode: 0o600,
	});

	const privateFailure = "private profile I/O failure";
	profileLstat.profilePath = layout.profilePath;
	profileLstat.failure = Object.assign(new Error(privateFailure), { code: "EIO" });

	await expectRedactedFailure(
		readCorpusProfile(layout),
		"ARCHIVIST_PROFILE_SECURITY_ERROR",
		privateFailure,
	);
});

it("removes an exclusively created temporary profile after a write failure", async () => {
	const layout = await temporaryLayout();
	const parent = dirname(layout.profilePath);
	const probePath = join(parent, "profile-write-probe");
	const probe = await fs.open(probePath, "w", 0o600);
	const handlePrototype = Object.getPrototypeOf(probe) as {
		writeFile(data: string, options: string): Promise<void>;
	};
	await probe.close();
	await fs.unlink(probePath);

	const privateFailure = "private profile write failure";
	vi.spyOn(handlePrototype, "writeFile").mockRejectedValueOnce(
		Object.assign(new Error(privateFailure), { code: "EIO" }),
	);

	await expectRedactedFailure(
		ensureCorpusProfile(layout, createLayer2Fingerprint()),
		"ARCHIVIST_PROFILE_SECURITY_ERROR",
		privateFailure,
	);
	await expect(
		(await fs.readdir(parent)).filter((name) => name.startsWith(".profile.")),
	).toEqual([]);
});

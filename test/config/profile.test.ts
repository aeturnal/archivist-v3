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
const profileClaim = vi.hoisted(() => ({
	destinationPath: "",
	mutation: undefined as undefined | (() => Promise<void>),
}));
const profileRemoval = vi.hoisted(() => ({
	destinationPath: "",
	mutation: undefined as undefined | (() => Promise<void>),
}));
const profileRestoration = vi.hoisted(() => ({
	destinationPath: "",
	failure: undefined as unknown,
	mutation: undefined as undefined | (() => Promise<void>),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	const mutateBeforeClaim = async (source: unknown, destination: unknown) => {
		if (
			source === profileClaim.destinationPath &&
			typeof destination === "string" &&
			destination.includes(".profile.") &&
			destination.endsWith(".bak")
		) {
			const mutation = profileClaim.mutation;
			profileClaim.mutation = undefined;
			await mutation?.();
		}
	};
	const failRestoration = async (source: unknown, destination: unknown) => {
		if (
			destination === profileRestoration.destinationPath &&
			typeof source === "string" &&
			source.endsWith(".bak") &&
			profileRestoration.failure !== undefined
		) {
			const failure = profileRestoration.failure;
			profileRestoration.failure = undefined;
			await profileRestoration.mutation?.();
			throw failure;
		}
	};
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
			await mutateBeforeClaim(arguments_[0], arguments_[1]);
			await failRestoration(arguments_[0], arguments_[1]);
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
		unlink: async (...arguments_: Parameters<typeof actual.unlink>) => {
			if (arguments_[0] === profileRemoval.destinationPath) {
				const mutation = profileRemoval.mutation;
				profileRemoval.mutation = undefined;
				await mutation?.();
			}
			return actual.unlink(...arguments_);
		},
		rename: async (...arguments_: Parameters<typeof actual.rename>) => {
			await mutateBeforeClaim(arguments_[0], arguments_[1]);
			await mutateBeforePublication(arguments_[0], arguments_[1]);
			return actual.rename(...arguments_);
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

afterEach(() => {
	vi.restoreAllMocks();
	profileLstat.profilePath = "";
	profileLstat.calls = 0;
	profileLstat.mutation = undefined;
	profileLstat.failure = undefined;
	profilePublication.destinationPath = "";
	profilePublication.mutation = undefined;
	profileClaim.destinationPath = "";
	profileClaim.mutation = undefined;
	profileRemoval.destinationPath = "";
	profileRemoval.mutation = undefined;
	profileRestoration.destinationPath = "";
	profileRestoration.failure = undefined;
	profileRestoration.mutation = undefined;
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
	vi.spyOn(fileHandlePrototype, "read").mockImplementation(
		(async function (this: FileHandle, ...arguments_: Parameters<FileHandle["read"]>) {
			const requestedLength = arguments_[2];
			if (typeof requestedLength === "number") requestedLengths.push(requestedLength);
			const result = await originalRead.apply(this, arguments_);
			if (++calls === 1) await afterFirstRead?.();
			return result;
		}) as FileHandle["read"],
	);
	return { requestedLengths };
}

it("initializes a fresh empty corpus with v2 and reads a valid v1 profile", async () => {
	const fresh = await temporaryLayout();
	const v2 = createLayer2Fingerprint();
	await expect(ensureCorpusProfile(fresh, v2)).resolves.toEqual(v2);

	const legacy = await temporaryLayout();
	const v1 = createLayer1Fingerprint();
	await writeFile(legacy.profilePath, `${JSON.stringify(v1, null, 2)}\n`, {
		mode: 0o600,
	});
	await expect(readCorpusProfile(legacy)).resolves.toEqual(v1);
});

it("allows only an exact confirmed compare-and-replace profile write", async () => {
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

it("rejects confirmed replacement when the raw profile token changes", async () => {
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

it("rejects oversized malformed raw tokens without exceeding the profile read bound", async () => {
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

it("rejects raw token growth beyond the profile bound while hashing", async () => {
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

it("preserves a directory swapped immediately before confirmed claim", async () => {
	const layout = await temporaryLayout();
	await writeFile(layout.profilePath, JSON.stringify(createLayer1Fingerprint()), {
		mode: 0o600,
	});
	const token = await prepareCorpusProfileReplacementForConfirmedRebuild(layout);
	profileClaim.destinationPath = layout.profilePath;
	profileClaim.mutation = async () => {
		await fs.unlink(layout.profilePath);
		await mkdir(layout.profilePath);
	};

	await expectRedactedFailure(
		replaceCorpusProfileForConfirmedRebuild(
			layout,
			token,
			createLayer2Fingerprint(),
		),
		"ARCHIVIST_PROFILE_SECURITY_ERROR",
		layout.profilePath,
	);
	expect((await fs.lstat(layout.profilePath)).isDirectory()).toBe(true);
	expect(
		(await fs.readdir(dirname(layout.profilePath))).filter((name) =>
			name.startsWith(".profile."),
		),
	).toEqual([]);
});

it("preserves a destination swapped immediately before confirmed publication", async () => {
	const layout = await temporaryLayout();
	await writeFile(layout.profilePath, JSON.stringify(createLayer1Fingerprint()), {
		mode: 0o600,
	});
	const token = await prepareCorpusProfileReplacementForConfirmedRebuild(layout);
	const racedContent = '{"private-raced-profile":"published-first"}';
	const racedPath = join(dirname(layout.profilePath), "raced-profile.json");
	profilePublication.destinationPath = layout.profilePath;
	profilePublication.mutation = async () => {
		await writeFile(racedPath, racedContent, { mode: 0o600 });
		await fs.rename(racedPath, layout.profilePath);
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

it("restores a validated backup when the destination disappears before unlink", async () => {
	const layout = await temporaryLayout();
	const original = JSON.stringify(createLayer1Fingerprint());
	await writeFile(layout.profilePath, original, { mode: 0o600 });
	const token = await prepareCorpusProfileReplacementForConfirmedRebuild(layout);
	profileRemoval.destinationPath = layout.profilePath;
	profileRemoval.mutation = async () => fs.unlink(layout.profilePath);

	await expectRedactedFailure(
		replaceCorpusProfileForConfirmedRebuild(
			layout,
			token,
			createLayer2Fingerprint(),
		),
		"ARCHIVIST_PROFILE_SECURITY_ERROR",
		layout.profilePath,
	);
	expect(await fs.readFile(layout.profilePath, "utf8")).toBe(original);
	expect(
		(await fs.readdir(dirname(layout.profilePath))).filter((name) =>
			name.startsWith(".profile."),
		),
	).toEqual([]);
});

it("retains a validated backup when restoration after a pre-unlink race fails", async () => {
	const layout = await temporaryLayout();
	const original = JSON.stringify(createLayer1Fingerprint());
	await writeFile(layout.profilePath, original, { mode: 0o600 });
	const token = await prepareCorpusProfileReplacementForConfirmedRebuild(layout);
	profileRemoval.destinationPath = layout.profilePath;
	profileRemoval.mutation = async () => fs.unlink(layout.profilePath);
	const privateFailure = "private profile restoration failure";
	profileRestoration.destinationPath = layout.profilePath;
	profileRestoration.failure = Object.assign(new Error(privateFailure), {
		code: "EIO",
	});

	await expectRedactedFailure(
		replaceCorpusProfileForConfirmedRebuild(
			layout,
			token,
			createLayer2Fingerprint(),
		),
		"ARCHIVIST_PROFILE_SECURITY_ERROR",
		privateFailure,
	);
	await expect(fs.lstat(layout.profilePath)).rejects.toMatchObject({ code: "ENOENT" });
	const artifacts = (await fs.readdir(dirname(layout.profilePath))).filter((name) =>
		name.startsWith(".profile."),
	);
	expect(artifacts).toHaveLength(1);
	expect(artifacts[0]).toMatch(/\.bak$/);
	expect(
		await fs.readFile(join(dirname(layout.profilePath), artifacts[0] ?? ""), "utf8"),
	).toBe(original);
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

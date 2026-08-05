import { chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
	createLayer1Fingerprint,
	createLayer2Fingerprint,
} from "../../src/config/fingerprint.js";
import {
	ensureCorpusProfile,
	readCorpusProfile,
	replaceCorpusProfileForConfirmedRebuild,
} from "../../src/config/profile.js";
import { temporaryDirectory, temporaryLayout } from "../helpers.js";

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

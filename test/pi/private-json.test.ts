import * as fs from "node:fs";
import { chmod, chown, mkdir, symlink, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { expect, it, vi } from "vitest";

const fsOverrides = vi.hoisted(() => ({
	lstat: undefined as undefined | ((path: fs.PathLike) => fs.Stats),
	beforeOpen: undefined as undefined | ((path: fs.PathLike) => void),
}));

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return {
		...actual,
		lstatSync(path: fs.PathLike) {
			return fsOverrides.lstat?.(path) ?? actual.lstatSync(path);
		},
		openSync(path: fs.PathLike, flags: string | number, mode?: number) {
			fsOverrides.beforeOpen?.(path);
			return actual.openSync(path, flags, mode);
		},
	};
});

import {
	readPrivateJsonObject,
	type PrivateJsonFile,
} from "../../src/pi/private-json.js";
import type { ArchivistLayout } from "../../src/config/layout.js";
import { temporaryDirectory, temporaryLayout } from "../helpers.js";

function privateAuth(layout: ArchivistLayout): PrivateJsonFile {
	return {
		directory: dirname(layout.piAuth),
		path: layout.piAuth,
		maxBytes: 64 * 1024,
		invalidCode: "ARCHIVIST_PI_AUTH_INVALID",
	};
}

it("returns undefined for a missing private JSON file", async () => {
	const layout = await temporaryLayout();

	expect(readPrivateJsonObject(privateAuth(layout))).toBeUndefined();
});

it("reads a valid private JSON object", async () => {
	const layout = await temporaryLayout();
	await writeFile(
		layout.piAuth,
		'{"openai":{"type":"api_key","key":"secret"}}',
		{ mode: 0o600 },
	);

	expect(readPrivateJsonObject(privateAuth(layout))).toEqual({
		openai: { type: "api_key", key: "secret" },
	});
});

function expectInvalid(file: PrivateJsonFile): void {
	expect(() => readPrivateJsonObject(file)).toThrow(
		expect.objectContaining({ code: file.invalidCode }),
	);
}

it.skipIf(process.platform === "win32")(
	"rejects a symlink without changing its external target",
	async () => {
		const layout = await temporaryLayout();
		const outside = await temporaryDirectory("archivist-outside-");
		const target = `${outside}/auth.json`;
		const source = '{"external":"must-remain"}';
		await writeFile(target, source, { mode: 0o600 });
		await symlink(target, layout.piAuth);

		expectInvalid(privateAuth(layout));
		expect(await fs.promises.readFile(target, "utf8")).toBe(source);
	},
);

it("rejects a directory at the private JSON path", async () => {
	const layout = await temporaryLayout();
	await mkdir(layout.piAuth);

	expectInvalid(privateAuth(layout));
});

it("rejects a private JSON file with mode 0644", async () => {
	const layout = await temporaryLayout();
	await writeFile(layout.piAuth, "{}", { mode: 0o600 });
	await chmod(layout.piAuth, 0o644);

	expectInvalid(privateAuth(layout));
});

it.skipIf(process.platform === "win32" || process.getuid() !== 0)(
	"rejects a private JSON file owned by another user",
	async () => {
		const layout = await temporaryLayout();
		await writeFile(layout.piAuth, "{}", { mode: 0o600 });
		await chown(layout.piAuth, 1, 1);

		expectInvalid(privateAuth(layout));
	},
);

it.each([
	["malformed JSON", '{"secret":"unterminated"'],
	["array JSON", "[]"],
] as const)("rejects invalid %s", async (_label, contents) => {
	const layout = await temporaryLayout();
	await writeFile(layout.piAuth, contents, { mode: 0o600 });

	expectInvalid(privateAuth(layout));
});

it("rejects oversized private JSON", async () => {
	const layout = await temporaryLayout();
	await writeFile(layout.piAuth, "x".repeat(64 * 1024 + 1), { mode: 0o600 });

	expectInvalid(privateAuth(layout));
});

it("rejects an opened/path identity mismatch", async () => {
	const layout = await temporaryLayout();
	await writeFile(layout.piAuth, "{}", { mode: 0o600 });
	fsOverrides.lstat = (path) => {
		const details = fs.statSync(path);
		if (path !== layout.piAuth) return details;
		const mismatch = Object.create(details) as fs.Stats;
		Object.defineProperty(mismatch, "ino", { value: details.ino + 1 });
		return mismatch;
	};

	try {
		expectInvalid(privateAuth(layout));
	} finally {
		fsOverrides.lstat = undefined;
	}
});

it.skipIf(process.platform === "win32")(
	"rejects a private JSON file outside a mode-0700 directory",
	async () => {
		const layout = await temporaryLayout();
		await writeFile(layout.piAuth, "{}", { mode: 0o600 });
		await chmod(dirname(layout.piAuth), 0o755);

		expectInvalid(privateAuth(layout));
	},
);

it.skipIf(process.platform === "win32" || process.getuid() !== 0)(
	"rejects a private JSON file in a directory owned by another user",
	async () => {
		const layout = await temporaryLayout();
		await writeFile(layout.piAuth, "{}", { mode: 0o600 });
		await chown(dirname(layout.piAuth), 1, 1);

		expectInvalid(privateAuth(layout));
	},
);

it("rejects malformed UTF-8", async () => {
	const layout = await temporaryLayout();
	await writeFile(layout.piAuth, Buffer.from([0xc3, 0x28]), { mode: 0o600 });

	expectInvalid(privateAuth(layout));
});

it.skipIf(process.platform === "win32")(
	"rejects a file opened after its verified parent directory is replaced",
	async () => {
		const layout = await temporaryLayout();
		const privateDirectory = dirname(layout.piAuth);
		const replacement = `${privateDirectory}-replaced`;
		await writeFile(layout.piAuth, "{}", { mode: 0o600 });
		fsOverrides.beforeOpen = (path) => {
			if (path !== layout.piAuth) return;
			fsOverrides.beforeOpen = undefined;
			fs.renameSync(privateDirectory, replacement);
			fs.mkdirSync(privateDirectory, { mode: 0o700 });
			fs.writeFileSync(layout.piAuth, "{}", { mode: 0o600 });
		};

		try {
			expectInvalid(privateAuth(layout));
		} finally {
			fsOverrides.beforeOpen = undefined;
			fs.rmSync(privateDirectory, { recursive: true, force: true });
			fs.renameSync(replacement, privateDirectory);
		}
	},
);

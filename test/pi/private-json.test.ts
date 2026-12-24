import * as fs from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import {
	chmod,
	chown,
	mkdir,
	readdir,
	readFile,
	rm,
	symlink,
	unlink,
	writeFile,
} from "node:fs/promises";
import { dirname } from "node:path";
import { expect, it, vi } from "vitest";

const fsOverrides = vi.hoisted(() => ({
	lstat: undefined as undefined | ((path: fs.PathLike) => fs.Stats),
	beforeOpen: undefined as undefined | ((path: fs.PathLike) => void),
	write: undefined as undefined | ((descriptor: number) => void),
	fchmod: undefined as undefined | ((descriptor: number) => void),
	rename: undefined as undefined | ((from: fs.PathLike, to: fs.PathLike) => void),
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
		writeSync(
			descriptor: number,
			data: string | Uint8Array,
			offset?: number,
			length?: number,
			position?: number | null,
		) {
			fsOverrides.write?.(descriptor);
			return typeof data === "string"
				? actual.writeSync(descriptor, data, position)
				: actual.writeSync(descriptor, data, offset, length, position);
		},
		fchmodSync(descriptor: number, mode: fs.Mode) {
			fsOverrides.fchmod?.(descriptor);
			return actual.fchmodSync(descriptor, mode);
		},
		renameSync(from: fs.PathLike, to: fs.PathLike) {
			fsOverrides.rename?.(from, to);
			return actual.renameSync(from, to);
		},
	};
});

import {
	readPrivateJsonObject,
	replacePrivateJsonObject,
	withPrivateLock,
	withPrivateLockSync,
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

it.skipIf(process.platform === "win32")("rejects a FIFO without blocking", async () => {
	const layout = await temporaryLayout();
	const file = privateAuth(layout);
	execFileSync("mkfifo", [file.path]);
	const moduleUrl = new URL("../../src/pi/private-json.ts", import.meta.url).href;
	const script = `import { readPrivateJsonObject } from ${JSON.stringify(moduleUrl)};
		try { readPrivateJsonObject(${JSON.stringify(file)}); process.exit(1); }
		catch (error) { if (error.code !== ${JSON.stringify(file.invalidCode)}) process.exit(2); }`;
	const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { timeout: 5000 });
	expect(result.error).toBeUndefined();
	expect(result.status).toBe(0);
});

it("rejects a directory at the private JSON path", async () => {
	const layout = await temporaryLayout();
	await mkdir(layout.piAuth);

	expectInvalid(privateAuth(layout));
});

it.skipIf(process.platform === "win32")(
	"rejects a private JSON file with mode 0644",
	async () => {
		const layout = await temporaryLayout();
		await writeFile(layout.piAuth, "{}", { mode: 0o600 });
		await chmod(layout.piAuth, 0o644);

		expectInvalid(privateAuth(layout));
	},
);

it.skipIf(process.platform === "win32" || process.getuid?.() !== 0)(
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
		// NTFS inode numbers can exceed Number.MAX_SAFE_INTEGER, so adding 1 may not change them.
		Object.defineProperty(mismatch, "ino", { value: details.ino === 0 ? 1 : 0 });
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

it.skipIf(process.platform === "win32" || process.getuid?.() !== 0)(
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

it("replaces private JSON with a mode-0600 file and no temporary residue", async () => {
	const layout = await temporaryLayout();
	const file = privateAuth(layout);

	replacePrivateJsonObject(file, { first: true });
	expect(readPrivateJsonObject(file)).toEqual({ first: true });
	if (process.platform !== "win32") {
		expect((await fs.promises.stat(file.path)).mode & 0o777).toBe(0o600);
	}
	expect((await readdir(file.directory)).filter((name) => name.endsWith(".tmp"))).toEqual([]);

	replacePrivateJsonObject(file, { second: true });
	expect(readPrivateJsonObject(file)).toEqual({ second: true });
	expect((await readdir(file.directory)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
});

it("does not remove a pre-existing temporary path when exclusive creation fails", async () => {
	const layout = await temporaryLayout();
	const file = privateAuth(layout);
	let preExistingPath: string | undefined;
	fsOverrides.beforeOpen = (path) => {
		const candidate = String(path);
		if (!candidate.endsWith(".tmp")) return;
		preExistingPath = candidate;
		fs.writeFileSync(candidate, "must-remain", { mode: 0o600 });
	};

	try {
		expect(() => replacePrivateJsonObject(file, { next: true })).toThrow(
			expect.objectContaining({ code: file.invalidCode }),
		);
	} finally {
		fsOverrides.beforeOpen = undefined;
	}

	expect(preExistingPath).toBeDefined();
	expect(await readFile(preExistingPath!, "utf8")).toBe("must-remain");
	await unlink(preExistingPath!);
});

it.each(["write", "rename"] as const)(
	"preserves the previous private JSON object when %s fails",
	async (operation) => {
		const layout = await temporaryLayout();
		const file = privateAuth(layout);
		await writeFile(file.path, '{"previous":true}', { mode: 0o600 });
		const failure = new Error(`${operation} failure`);
		if (operation === "write") fsOverrides.write = () => { throw failure; };
		else fsOverrides.rename = () => { throw failure; };

		try {
			expect(() => replacePrivateJsonObject(file, { next: true })).toThrow(
				expect.objectContaining({ code: file.invalidCode }),
			);
		} finally {
			fsOverrides.write = undefined;
			fsOverrides.rename = undefined;
		}

		expect(await readFile(file.path, "utf8")).toBe('{"previous":true}');
		expect((await readdir(file.directory)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
	},
);

it("serializes async private locks and removes the lock directory", async () => {
	const layout = await temporaryLayout();
	const file = privateAuth(layout);
	const lockPath = `${file.path}.lock`;
	const events: string[] = [];
	let release!: () => void;
	let entered!: () => void;
	const held = new Promise<void>((resolve) => { release = resolve; });
	const firstEntered = new Promise<void>((resolve) => { entered = resolve; });
	const first = withPrivateLock(file, async () => {
		events.push("first");
		entered();
		await held;
		return "first";
	});
	await firstEntered;
	const second = withPrivateLock(file, async () => {
		events.push("second");
		return "second";
	});

	const lock = await fs.promises.stat(lockPath);
	expect(lock.isDirectory()).toBe(true);
	if (process.platform !== "win32") expect(lock.mode & 0o777).toBe(0o700);
	await new Promise((resolve) => setTimeout(resolve, 25));
	expect(events).toEqual(["first"]);
	release();
	expect(await first).toBe("first");
	expect(await second).toBe("second");
	expect(events).toEqual(["first", "second"]);
	await expect(fs.promises.stat(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
});

it("acquires and releases a synchronous private lock", async () => {
	const layout = await temporaryLayout();
	const file = privateAuth(layout);

	expect(withPrivateLockSync(file, () => "locked")).toBe("locked");
	await expect(fs.promises.stat(`${file.path}.lock`)).rejects.toMatchObject({
		code: "ENOENT",
	});
});

it.skipIf(process.platform === "win32")(
	"sets the private lock directory to mode 0700 under a restrictive umask",
	async () => {
		const layout = await temporaryLayout();
		const file = privateAuth(layout);
		const previousUmask = process.umask(0o777);

		try {
			expect(withPrivateLockSync(file, () => (
				fs.statSync(`${file.path}.lock`).mode & 0o777
			))).toBe(0o700);
		} finally {
			process.umask(previousUmask);
		}
	},
);

it.skipIf(process.platform === "win32")(
	"rejects a replaced lock without changing its symlink target during permission hardening",
	async () => {
		const layout = await temporaryLayout();
		const file = privateAuth(layout);
		const lockPath = `${file.path}.lock`;
		const outside = await temporaryDirectory("archivist-outside-");
		const target = `${outside}/target`;
		await writeFile(target, "must-remain", { mode: 0o600 });
		const originalMode = (await fs.promises.stat(target)).mode & 0o777;

		fsOverrides.fchmod = (descriptor) => {
			if (!fs.fstatSync(descriptor).isDirectory()) return;
			fsOverrides.fchmod = undefined;
			fs.rmdirSync(lockPath);
			fs.symlinkSync(target, lockPath);
		};

		try {
			expect(() => withPrivateLockSync(file, () => "unreachable")).toThrow(
				expect.objectContaining({ code: file.invalidCode }),
			);
		} finally {
			fsOverrides.fchmod = undefined;
			fs.rmSync(lockPath, { force: true });
		}

		expect((await fs.promises.stat(target)).mode & 0o777).toBe(originalMode);
	},
);

it("bounds private lock acquisition when another owner holds the lock", async () => {
	const layout = await temporaryLayout();
	const file = privateAuth(layout);
	const lockPath = `${file.path}.lock`;
	await mkdir(lockPath, { mode: 0o700 });
	vi.useFakeTimers();

	try {
		const attempt = withPrivateLock(file, async () => "unreachable");
		let state: "pending" | "resolved" | "rejected" = "pending";
		void attempt.then(
			() => { state = "resolved"; },
			() => { state = "rejected"; },
		);

		await vi.advanceTimersByTimeAsync(29_990);
		expect(state).toBe("pending");
		await vi.advanceTimersByTimeAsync(20);
		await expect(attempt).rejects.toThrow(
			expect.objectContaining({ code: file.invalidCode }),
		);
	} finally {
		vi.useRealTimers();
		await rm(lockPath, { recursive: true, force: true });
	}
});

it("releases a private lock after its callback rejects", async () => {
	const layout = await temporaryLayout();
	const file = privateAuth(layout);
	const failure = new Error("callback failure");

	await expect(withPrivateLock(file, async () => { throw failure; })).rejects.toThrow(failure);
	expect(withPrivateLockSync(file, () => "reacquired")).toBe("reacquired");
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

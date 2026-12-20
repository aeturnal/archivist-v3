import {
	chmod,
	link,
	lstat,
	mkdir,
	readdir,
	rename,
	readFile,
	stat,
	symlink,
	unlink,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

const openSwap = vi.hoisted(() => ({
	target: undefined as string | undefined,
	replacement: undefined as string | undefined,
}));

const finalizeFault = vi.hoisted(() => ({
	closePath: undefined as string | undefined,
	fileIds: new Map<string, bigint>(),
}));

const openModeChange = vi.hoisted(() => ({
	target: undefined as string | undefined,
	mode: undefined as number | undefined,
	skip: 0,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...real,
		open: async (...args: Parameters<typeof real.open>) => {
			if (args[0] === openSwap.target) {
				await real.rename(openSwap.replacement as string, openSwap.target);
				openSwap.target = undefined;
			}
			if (args[0] === openModeChange.target) {
				if (openModeChange.skip === 0) {
					await real.chmod(
						openModeChange.target as string,
						openModeChange.mode as number,
					);
					openModeChange.target = undefined;
				} else {
					openModeChange.skip -= 1;
				}
			}
			const handle = await real.open(...args);
			const path = String(args[0]);
			if (path === finalizeFault.closePath) {
				const close = handle.close.bind(handle);
				handle.close = async () => {
					await close();
					throw new Error("injected close failure");
				};
			}
			const fileId = finalizeFault.fileIds.get(path);
			if (fileId !== undefined) {
				const readStats = handle.stat.bind(handle);
				let first = true;
				handle.stat = (async (options?: { bigint?: boolean }) => {
					const stats = options?.bigint ? await readStats({ bigint: true }) : await readStats();
					if (!first) Object.defineProperty(stats, "ino", { value: options?.bigint ? fileId : Number(fileId) });
					first = false;
					return stats;
				}) as typeof handle.stat;
			}
			return handle;
		},
	};
});

import { ManagedSourceDestinationOccupiedError, ManagedSourceStore, newManagedVersionId } from "../../src/documents/managed-source.js";
import { temporaryLayout, writeFixture } from "../helpers.js";

it("creates recognizable portable version IDs", async () => {
	const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
	for (const [name, stem] of [["Notes.md", "Notes"], ["CON.md", "CON"], ["bad<>:name .md", "bad_name"], ["💾.md", "document"], [`${"a".repeat(70)}.md`, "a".repeat(48)]] as const) {
		expect(newManagedVersionId(name)).toMatch(new RegExp(`^${stem}--${uuid}$`));
	}
	const first = newManagedVersionId("Notes.md");
	const sibling = newManagedVersionId("notes.md");
	expect(first.toLowerCase()).not.toBe(sibling.toLowerCase());
	const layout = await temporaryLayout();
	const original = await writeFixture(layout.home, "notes.md", "notes");
	const store = new ManagedSourceStore(layout.sourcesDir);
	const stage = (versionId: string) => store.stageFromOriginal({ originalPath: original, documentId: "doc_names", versionId, mediaType: "text/markdown" });
	await stage(first);
	await stage(sibling);
	await store.finalize("doc_names", sibling);
	expect(Buffer.from(await store.readFinal("doc_names", sibling)).toString()).toBe("notes");
	const occupied = join(layout.sourcesDir, "doc_names", `${first}.md`);
	await writeFile(occupied, "occupied", { mode: 0o600 });
	await expect(store.finalize("doc_names", first)).rejects.toBeInstanceOf(ManagedSourceDestinationOccupiedError);
	await expect(store.discard("doc_names", first)).rejects.toThrow();
	expect(await readFile(occupied, "utf8")).toBe("occupied");
	expect(Buffer.from(await store.readStaged("doc_names", first)).toString()).toBe("notes");
	await store.discardStaged("doc_names", first);
	expect(Buffer.from(await store.readFinal("doc_names", sibling)).toString()).toBe("notes");
	await store.discard("doc_names", sibling);
	expect(await readFile(occupied, "utf8")).toBe("occupied");
});

type ExactReadState = "staged" | "final";

interface ManagedReadFixture {
	readonly store: ManagedSourceStore;
	readonly documentId: string;
	readonly versionId: string;
	readonly documentDir: string;
	readonly entryPath: string;
}

async function managedReadFixture(
	state: ExactReadState,
): Promise<ManagedReadFixture> {
	const layout = await temporaryLayout();
	const documentId = `doc_read_${state}`;
	const versionId = `ver_read_${state}`;
	const original = await writeFixture(layout.home, "notes.md", "managed");
	const store = new ManagedSourceStore(layout.sourcesDir);
	await store.stageFromOriginal({
		originalPath: original,
		documentId,
		versionId,
		mediaType: "text/markdown",
	});
	if (state === "final") await store.finalize(documentId, versionId);

	const documentDir = join(layout.sourcesDir, documentId);
	return {
		store,
		documentId,
		versionId,
		documentDir,
		entryPath: join(
			documentDir,
			`${versionId}.md${state === "staged" ? ".staged" : ""}`,
		),
	};
}

function readExact(
	fixture: ManagedReadFixture,
	state: ExactReadState,
): Promise<Uint8Array> {
	return state === "staged"
		? fixture.store.readStaged(fixture.documentId, fixture.versionId)
		: fixture.store.readFinal(fixture.documentId, fixture.versionId);
}

it("rejects an identical-byte replacement with a different selected identity before staging", async () => {
	const layout = await temporaryLayout();
	const original = await writeFixture(layout.home, "selected.md", "same bytes");
	const replacement = await writeFixture(layout.home, "replacement.md", "same bytes");
	const { dev, ino } = await stat(original, { bigint: true });
	await rename(original, join(layout.home, "old.md"));
	await rename(replacement, original);
	const store = new ManagedSourceStore(layout.sourcesDir);
	await expect(store.stageFromOriginal({
		originalPath: original, documentId: "doc_swap", versionId: "ver_swap",
		mediaType: "text/markdown", expectedSourceIdentity: { dev, ino },
	})).rejects.toThrow();
	await expect(store.readStaged("doc_swap", "ver_swap")).rejects.toThrow();
});

it("stages an opaque copy without returning the original or managed path", async () => {
	const layout = await temporaryLayout();
	const original = await writeFixture(
		layout.home,
		"private/notes.md",
		"# Notes\ntext",
	);
	const store = new ManagedSourceStore(layout.sourcesDir);
	const copy = await store.stageFromOriginal({
		originalPath: original,
		documentId: "doc_a",
		versionId: "ver_a",
		mediaType: "text/markdown",
	});

	expect(copy).toEqual({
		documentId: "doc_a",
		versionId: "ver_a",
		mediaType: "text/markdown",
		byteLength: 12,
		contentHash:
			"6b0445c5b9eeba4b01a468824a3be7a13ddcb6c646bc95e2526252f2da34cbe0",
	});
	expect(JSON.stringify(copy)).not.toContain(original);
	expect(JSON.stringify(copy)).not.toContain(layout.sourcesDir);
	expect(await store.exists("doc_a", "ver_a")).toBe(false);
	await store.finalize("doc_a", "ver_a");
	expect(await store.exists("doc_a", "ver_a")).toBe(true);
});

it.each([
	["notes.md", "text/markdown"],
	["notes.markdown", "text/markdown"],
	["notes.txt", "text/plain"],
	["notes.MD", "text/markdown"],
	["notes.TXT", "text/plain"],
] as const)("supports %s as %s", async (name, mediaType) => {
	const layout = await temporaryLayout();
	const original = await writeFixture(layout.home, name, "contents");
	const store = new ManagedSourceStore(layout.sourcesDir);

	const copy = await store.stageFromOriginal({
		originalPath: original,
		documentId: `doc_${name.replaceAll(".", "_")}`,
		versionId: "ver_1",
		mediaType,
	});
	await store.finalize(copy.documentId, copy.versionId);

	expect(copy.mediaType).toBe(mediaType);
	expect(await store.exists(copy.documentId, copy.versionId)).toBe(true);
	expect(Array.from(await store.readFinal(copy.documentId, copy.versionId))).toEqual(
		Array.from(Buffer.from("contents")),
	);
});

it("reads the exact staged bytes and reports their literal length and SHA-256", async () => {
	const layout = await temporaryLayout();
	const bytes = new Uint8Array([0x00, 0xff, 0x41, 0x0a]);
	const original = await writeFixture(layout.home, "binary.txt", bytes);
	const store = new ManagedSourceStore(layout.sourcesDir);

	const copy = await store.stageFromOriginal({
		originalPath: original,
		documentId: "doc_binary",
		versionId: "ver_binary",
		mediaType: "text/plain",
	});
	await store.finalize(copy.documentId, copy.versionId);

	expect(copy.byteLength).toBe(4);
	expect(copy.contentHash).toBe(
		"46a1fda4b60882b250ae85357e3b3e51fa7fe529c67f246b36eb16a702c7dfd6",
	);
	expect(Array.from(await store.read(copy.documentId, copy.versionId))).toEqual(
		[0x00, 0xff, 0x41, 0x0a],
	);
});

it("distinguishes staged and final reads and cleans an absent version repeatedly", async () => {
	const layout = await temporaryLayout();
	const original = await writeFixture(layout.home, "guide.md", "# Guide\ntext");
	const store = new ManagedSourceStore(layout.sourcesDir);
	await store.stageFromOriginal({
		originalPath: original,
		documentId: "doc_a",
		versionId: "ver_a",
		mediaType: "text/markdown",
	});

	expect(Array.from(await store.readStaged("doc_a", "ver_a"))).toEqual(
		Array.from(Buffer.from("# Guide\ntext")),
	);
	await expect(store.readFinal("doc_a", "ver_a")).rejects.toThrow(
		"Managed source does not exist.",
	);
	await store.finalize("doc_a", "ver_a");
	await expect(store.readStaged("doc_a", "ver_a")).rejects.toThrow(
		"Managed source does not exist.",
	);
	expect(Array.from(await store.readFinal("doc_a", "ver_a"))).toEqual(
		Array.from(Buffer.from("# Guide\ntext")),
	);
	await store.discard("doc_a", "ver_a");
	await expect(store.discard("doc_a", "ver_a")).resolves.toBeUndefined();
	await expect(readdir(join(layout.sourcesDir, "doc_a"))).rejects.toMatchObject({
		code: "ENOENT",
	});
});

it("rejects unsupported extensions and mismatched media types with path-free errors", async () => {
	const layout = await temporaryLayout();
	const unsupported = await writeFixture(layout.home, "secrets.pdf", "secret");
	const mismatched = await writeFixture(layout.home, "secrets.txt", "secret");
	const store = new ManagedSourceStore(layout.sourcesDir);

	for (const input of [
		{
			originalPath: unsupported,
			documentId: "doc_pdf",
			versionId: "ver_pdf",
			mediaType: "text/plain" as const,
		},
		{
			originalPath: mismatched,
			documentId: "doc_txt",
			versionId: "ver_txt",
			mediaType: "text/markdown" as const,
		},
	]) {
		let failure: unknown;
		try {
			await store.stageFromOriginal(input);
		} catch (error) {
			failure = error;
		}
		expect(failure).toBeInstanceOf(Error);
		expect((failure as Error).message).toBe(
			"Original source must be a supported regular file.",
		);
		expect((failure as Error).message).not.toContain(input.originalPath);
		expect((failure as Error).message).not.toContain(layout.sourcesDir);
	}
});

it("wraps missing source and managed entries in stable path-free errors", async () => {
	const layout = await temporaryLayout();
	const missingOriginal = join(layout.home, "private/missing.md");
	const store = new ManagedSourceStore(layout.sourcesDir);

	const operations = [
		{
			run: () =>
				store.stageFromOriginal({
					originalPath: missingOriginal,
					documentId: "doc_missing",
					versionId: "ver_missing",
					mediaType: "text/markdown",
				}),
			message: "Managed source could not be staged.",
		},
		{
			run: () => store.read("doc_missing", "ver_missing"),
			message: "Managed source does not exist.",
		},
	];

	for (const operation of operations) {
		let failure: unknown;
		try {
			await operation.run();
		} catch (error) {
			failure = error;
		}
		expect(failure).toBeInstanceOf(Error);
		expect((failure as Error).message).toBe(operation.message);
		expect((failure as Error).message).not.toContain(missingOriginal);
		expect((failure as Error).message).not.toContain(layout.sourcesDir);
	}
});

it("rejects directories as non-regular original sources", async () => {
	const layout = await temporaryLayout();
	const directory = join(layout.home, "directory.md");
	await mkdir(directory);
	const store = new ManagedSourceStore(layout.sourcesDir);

	await expect(
		store.stageFromOriginal({
			originalPath: directory,
			documentId: "doc_directory",
			versionId: "ver_directory",
			mediaType: "text/markdown",
		}),
	).rejects.toThrow("Original source must be a supported regular file.");
});

it.skipIf(process.platform === "win32")(
	"rejects an original symlink without following or naming it",
	async () => {
		const layout = await temporaryLayout();
		const target = await writeFixture(
			layout.home,
			"private/target.md",
			"secret",
		);
		const original = join(layout.home, "private/original.md");
		await symlink(target, original);
		const store = new ManagedSourceStore(layout.sourcesDir);

		let failure: unknown;
		try {
			await store.stageFromOriginal({
				originalPath: original,
				documentId: "doc_link",
				versionId: "ver_link",
				mediaType: "text/markdown",
			});
		} catch (error) {
			failure = error;
		}

		expect(failure).toBeInstanceOf(Error);
		expect((failure as Error).message).toBe(
			"Original source must be a supported regular file.",
		);
		expect((failure as Error).message).not.toContain(original);
		expect(await readFile(target, "utf8")).toBe("secret");
	},
);

it("rejects traversal and separator characters in runtime IDs on every operation", async () => {
	const layout = await temporaryLayout();
	const original = await writeFixture(layout.home, "notes.md", "notes");
	const store = new ManagedSourceStore(layout.sourcesDir);
	const invalidDocumentId = "../escape";
	const invalidVersionId = "ver/escape";

	const operations = [
		() =>
			store.stageFromOriginal({
				originalPath: original,
				documentId: invalidDocumentId,
				versionId: "ver_safe",
				mediaType: "text/markdown",
			}),
		() => store.finalize("doc_safe", invalidVersionId),
		() => store.read(invalidDocumentId, "ver_safe"),
		() => store.readStaged(invalidDocumentId, "ver_safe"),
		() => store.readFinal(invalidDocumentId, "ver_safe"),
		() => store.discard("doc_safe", invalidVersionId),
		() => store.discardStaged("doc_safe", invalidVersionId),
		() => store.exists(invalidDocumentId, "ver_safe"),
	];

	for (const operation of operations) {
		await expect(operation()).rejects.toThrow("Managed source ID is invalid.");
	}
});

it.skipIf(process.platform === "win32")(
	"keeps staged and finalized storage private on the source filesystem",
	async () => {
		const layout = await temporaryLayout();
		const original = await writeFixture(layout.home, "notes.md", "private");
		const store = new ManagedSourceStore(layout.sourcesDir);
		await store.stageFromOriginal({
			originalPath: original,
			documentId: "doc_modes",
			versionId: "ver_modes",
			mediaType: "text/markdown",
		});

		const documentDir = join(layout.sourcesDir, "doc_modes");
		const [stagedName] = await readdir(documentDir);
		expect(stagedName).toBeDefined();
		const stagedPath = join(documentDir, stagedName as string);
		expect((await stat(documentDir)).mode & 0o777).toBe(0o700);
		expect((await stat(stagedPath)).mode & 0o777).toBe(0o600);
		expect((await stat(stagedPath)).dev).toBe(
			(await stat(layout.sourcesDir)).dev,
		);

		await store.finalize("doc_modes", "ver_modes");
		const [finalName] = await readdir(documentDir);
		expect(finalName).not.toContain("staged");
		expect(
			(await stat(join(documentDir, finalName as string))).mode & 0o777,
		).toBe(0o600);
	},
);

it.each(["staged", "final"] as const)(
	"keeps %s entries private while allowing exact reads",
	async (state) => {
		const fixture = await managedReadFixture(state);

		if (process.platform !== "win32") {
			expect((await stat(fixture.documentDir)).mode & 0o777).toBe(0o700);
			expect((await stat(fixture.entryPath)).mode & 0o777).toBe(0o600);
		}
		expect(Array.from(await readExact(fixture, state))).toEqual(
			Array.from(Buffer.from("managed")),
		);
	},
);

it.each(["staged", "final"] as const)(
	"rejects a non-regular %s entry during an exact read",
	async (state) => {
		const fixture = await managedReadFixture(state);
		await unlink(fixture.entryPath);
		await mkdir(fixture.entryPath);

		await expect(readExact(fixture, state)).rejects.toThrow(
			"Managed source entry is unsafe.",
		);
	},
);

it.each(["staged", "final"] as const)(
	"rejects cross-extension collisions during a %s exact read",
	async (state) => {
		const fixture = await managedReadFixture(state);
		await writeFile(
			join(
				fixture.documentDir,
				`${fixture.versionId}.txt${state === "staged" ? ".staged" : ""}`,
			),
			"collision",
			{ mode: 0o600 },
		);

		await expect(readExact(fixture, state)).rejects.toThrow(
			"Managed source entry is unsafe.",
		);
	},
);

it.each(["staged", "final"] as const)(
	"rejects an inode swap during a %s exact read",
	async (state) => {
		const fixture = await managedReadFixture(state);
		const replacement = join(fixture.documentDir, "replacement");
		await writeFile(replacement, "replacement", { mode: 0o600 });
		openSwap.target = fixture.entryPath;
		openSwap.replacement = replacement;

		try {
			await expect(readExact(fixture, state)).rejects.toThrow(
				"Managed source entry is unsafe.",
			);
		} finally {
			openSwap.target = undefined;
			openSwap.replacement = undefined;
		}
	},
);

it.skipIf(process.platform === "win32")(
	"fails closed when a staged entry mode changes after lstat but before read open",
	async () => {
		const fixture = await managedReadFixture("staged");
		openModeChange.target = fixture.entryPath;
		openModeChange.mode = 0o644;

		try {
			await expect(readExact(fixture, "staged")).rejects.toThrow(
				"Managed source entry is unsafe.",
			);
			expect((await stat(fixture.entryPath)).mode & 0o777).toBe(0o644);
		} finally {
			openModeChange.target = undefined;
			openModeChange.mode = undefined;
			openModeChange.skip = 0;
		}
	},
);

it.skipIf(process.platform === "win32")(
	"fails closed when a final entry mode changes after lstat but before finalization open",
	async () => {
		const fixture = await managedReadFixture("staged");
		const finalPath = fixture.entryPath.replace(/\.staged$/, "");
		await link(fixture.entryPath, finalPath);
		openModeChange.target = finalPath;
		openModeChange.mode = 0o644;

		try {
			await expect(fixture.store.finalize(fixture.documentId, fixture.versionId)).rejects.toThrow(
				"Managed source entry is unsafe.",
			);
			expect((await stat(finalPath)).mode & 0o777).toBe(0o644);
		} finally {
			openModeChange.target = undefined;
			openModeChange.mode = undefined;
			openModeChange.skip = 0;
		}
	},
);

it.skipIf(process.platform === "win32")(
	"fails closed when a sync directory mode changes after lstat but before open",
	async () => {
		const layout = await temporaryLayout();
		const original = await writeFixture(layout.home, "sync-mode.md", "managed");
		const documentId = "doc_sync_mode";
		const documentDir = join(layout.sourcesDir, documentId);
		const store = new ManagedSourceStore(layout.sourcesDir);
		openModeChange.target = documentDir;
		openModeChange.mode = 0o755;
		openModeChange.skip = 1;

		try {
			await expect(store.stageFromOriginal({
				originalPath: original,
				documentId,
				versionId: "ver_sync_mode",
				mediaType: "text/markdown",
			})).rejects.toThrow("Managed source entry is unsafe.");
			expect((await stat(documentDir)).mode & 0o777).toBe(0o755);
		} finally {
			openModeChange.target = undefined;
			openModeChange.mode = undefined;
			openModeChange.skip = 0;
		}
	},
);

it("discards only the staged entry without deleting a colliding final", async () => {
	const layout = await temporaryLayout();
	const original = await writeFixture(layout.home, "notes.md", "staged");
	const store = new ManagedSourceStore(layout.sourcesDir);
	await store.stageFromOriginal({
		originalPath: original,
		documentId: "doc_stage_only",
		versionId: "ver_stage_only",
		mediaType: "text/markdown",
	});
	const documentDir = join(layout.sourcesDir, "doc_stage_only");
	const stagedPath = join(documentDir, "ver_stage_only.md.staged");
	const finalPath = join(documentDir, "ver_stage_only.md");
	await writeFile(finalPath, "existing final", { mode: 0o600 });

	await store.discardStaged("doc_stage_only", "ver_stage_only");

	await expect(lstat(stagedPath)).rejects.toMatchObject({ code: "ENOENT" });
	expect(await readFile(finalPath, "utf8")).toBe("existing final");
});

it("discards either a staged or finalized managed source", async () => {
	const layout = await temporaryLayout();
	const original = await writeFixture(layout.home, "notes.md", "notes");
	const store = new ManagedSourceStore(layout.sourcesDir);

	await store.stageFromOriginal({
		originalPath: original,
		documentId: "doc_staged",
		versionId: "ver_staged",
		mediaType: "text/markdown",
	});
	await store.discard("doc_staged", "ver_staged");
	await expect(readdir(join(layout.sourcesDir, "doc_staged"))).rejects.toMatchObject({
		code: "ENOENT",
	});

	await store.stageFromOriginal({
		originalPath: original,
		documentId: "doc_final",
		versionId: "ver_final",
		mediaType: "text/markdown",
	});
	await store.finalize("doc_final", "ver_final");
	await store.discard("doc_final", "ver_final");
	expect(await store.exists("doc_final", "ver_final")).toBe(false);
});

it("converges a staged and final dual-name crash only when both names are the same secure entry", async () => {
	const layout = await temporaryLayout();
	const original = await writeFixture(layout.home, "dual.md", "managed");
	const store = new ManagedSourceStore(layout.sourcesDir);
	await store.stageFromOriginal({
		originalPath: original,
		documentId: "doc_dual",
		versionId: "ver_dual",
		mediaType: "text/markdown",
	});
	const documentDir = join(layout.sourcesDir, "doc_dual");
	await link(join(documentDir, "ver_dual.md.staged"), join(documentDir, "ver_dual.md"));

	await store.finalize("doc_dual", "ver_dual");

	expect(await readdir(documentDir)).toEqual(["ver_dual.md"]);
	expect(Buffer.from(await store.readFinal("doc_dual", "ver_dual")).toString()).toBe("managed");
});

it.skipIf(process.platform === "win32")(
	"fails closed when a private-mode-invalid staged name coexists with a valid final",
	async () => {
		const layout = await temporaryLayout();
		const original = await writeFixture(layout.home, "unsafe-dual.md", "managed");
		const store = new ManagedSourceStore(layout.sourcesDir);
		await store.stageFromOriginal({
			originalPath: original,
			documentId: "doc_unsafe_dual",
			versionId: "ver_unsafe_dual",
			mediaType: "text/markdown",
		});
		const documentDir = join(layout.sourcesDir, "doc_unsafe_dual");
		const staged = join(documentDir, "ver_unsafe_dual.md.staged");
		const final = join(documentDir, "ver_unsafe_dual.md");
		await link(staged, final);
		await unlink(staged);
		await writeFile(staged, "replacement", { mode: 0o600 });
		await chmod(staged, 0o644);

		await expect(store.finalize("doc_unsafe_dual", "ver_unsafe_dual")).rejects.toThrow(
			"Managed source entry is unsafe.",
		);
		expect((await stat(final)).mode & 0o777).toBe(0o600);
		expect(await readFile(final, "utf8")).toBe("managed");
	},
);

it("re-syncs sources directory when retrying after its initial document creation sync fails", async () => {
	const layout = await temporaryLayout();
	const original = await writeFixture(layout.home, "retry-sync.md", "managed");
	const documentDir = join(layout.sourcesDir, "doc_retry_sync");
	const synced: string[] = [];
	let failInitialSourcesSync = true;
	const store = new ManagedSourceStore(layout.sourcesDir, {
		syncDirectory: async (path) => {
			synced.push(path);
			if (path === layout.sourcesDir && failInitialSourcesSync) {
				failInitialSourcesSync = false;
				throw new Error("injected initial sources sync failure");
			}
		},
	});

	await expect(store.stageFromOriginal({
		originalPath: original,
		documentId: "doc_retry_sync",
		versionId: "ver_retry_sync",
		mediaType: "text/markdown",
	})).rejects.toThrow("Managed source could not be staged.");
	expect((await lstat(documentDir)).isDirectory()).toBe(true);

	await store.stageFromOriginal({
		originalPath: original,
		documentId: "doc_retry_sync",
		versionId: "ver_retry_sync",
		mediaType: "text/markdown",
	});

	expect(synced).toEqual([
		layout.sourcesDir,
		layout.sourcesDir,
		documentDir,
	]);
});

it("syncs directory boundaries in durable stage, finalize, and removal order", async () => {
	const layout = await temporaryLayout();
	const original = await writeFixture(layout.home, "durable.md", "managed");
	const synced: string[] = [];
	const store = new ManagedSourceStore(layout.sourcesDir, {
		syncDirectory: async (path) => { synced.push(path); },
	});
	await store.stageFromOriginal({
		originalPath: original,
		documentId: "doc_durable",
		versionId: "ver_durable",
		mediaType: "text/markdown",
	});
	await store.finalize("doc_durable", "ver_durable");
	await store.discard("doc_durable", "ver_durable");

	const documentDir = join(layout.sourcesDir, "doc_durable");
	expect(synced).toEqual([
		layout.sourcesDir,
		documentDir,
		documentDir,
		documentDir,
		documentDir,
		layout.sourcesDir,
	]);
});

it("retains both names when the final-link directory sync fails", async () => {
	const layout = await temporaryLayout();
	const original = await writeFixture(layout.home, "finalize-sync.md", "managed");
	const documentDir = join(layout.sourcesDir, "doc_finalize_sync");
	let fail = false;
	const store = new ManagedSourceStore(layout.sourcesDir, {
		syncDirectory: async (path) => {
			if (fail && path === documentDir) throw new Error("injected directory sync failure");
		},
	});
	await store.stageFromOriginal({
		originalPath: original,
		documentId: "doc_finalize_sync",
		versionId: "ver_finalize_sync",
		mediaType: "text/markdown",
	});
	fail = true;

	await expect(store.finalize("doc_finalize_sync", "ver_finalize_sync")).rejects.toThrow(
		"Managed source could not be finalized.",
	);
	expect((await readdir(documentDir)).sort()).toEqual([
		"ver_finalize_sync.md",
		"ver_finalize_sync.md.staged",
	]);

	fail = false;
	await store.finalize("doc_finalize_sync", "ver_finalize_sync");
	expect(await readdir(documentDir)).toEqual(["ver_finalize_sync.md"]);
});

it("does not remove the document directory when removal directory sync fails", async () => {
	const layout = await temporaryLayout();
	const original = await writeFixture(layout.home, "discard-sync.md", "managed");
	const documentDir = join(layout.sourcesDir, "doc_discard_sync");
	let fail = false;
	const store = new ManagedSourceStore(layout.sourcesDir, {
		syncDirectory: async (path) => {
			if (fail && path === documentDir) throw new Error("injected directory sync failure");
		},
	});
	await store.stageFromOriginal({
		originalPath: original,
		documentId: "doc_discard_sync",
		versionId: "ver_discard_sync",
		mediaType: "text/markdown",
	});
	await store.finalize("doc_discard_sync", "ver_discard_sync");
	fail = true;

	await expect(store.discard("doc_discard_sync", "ver_discard_sync")).rejects.toThrow(
		"Managed source could not be discarded.",
	);
	await expect(lstat(join(documentDir, "ver_discard_sync.md"))).rejects.toMatchObject({
		code: "ENOENT",
	});
	expect((await lstat(documentDir)).isDirectory()).toBe(true);
},
);

it.each(["staged", "final", "file ID precision"])("detects an occupied destination despite %s", async (fault) => {
	const fixture = await managedReadFixture("staged");
	const final = join(fixture.documentDir, `${fixture.versionId}.md`);
	await writeFile(final, "existing destination", { flag: "wx", mode: 0o600 });
	if (fault === "file ID precision") {
		finalizeFault.fileIds.set(fixture.entryPath, 2n ** 54n);
		finalizeFault.fileIds.set(final, 2n ** 54n + 1n);
	} else {
		finalizeFault.closePath = fault === "staged" ? fixture.entryPath : final;
	}
	try {
		await expect(fixture.store.finalize(fixture.documentId, fixture.versionId))
			.rejects.toBeInstanceOf(ManagedSourceDestinationOccupiedError);
		expect(await readFile(final, "utf8")).toBe("existing destination");
		expect(await readFile(fixture.entryPath, "utf8")).toBe("managed");
	} finally {
		finalizeFault.closePath = undefined;
		finalizeFault.fileIds.clear();
	}
});

it("preserves an existing regular final instead of replacing it", async () => {
	const layout = await temporaryLayout();
	const original = await writeFixture(
		layout.home,
		"replacement.md",
		"replacement",
	);
	const store = new ManagedSourceStore(layout.sourcesDir);
	await store.stageFromOriginal({
		originalPath: original,
		documentId: "doc_collision",
		versionId: "ver_collision",
		mediaType: "text/markdown",
	});

	const documentDir = join(layout.sourcesDir, "doc_collision");
	const finalPath = join(documentDir, "ver_collision.md");
	const stagedPath = join(documentDir, "ver_collision.md.staged");
	await writeFile(finalPath, "existing", { mode: 0o600 });

	await expect(
		store.finalize("doc_collision", "ver_collision"),
	).rejects.toThrow("Managed source already exists.");
	expect(await readFile(finalPath, "utf8")).toBe("existing");
	expect(await readFile(stagedPath, "utf8")).toBe("replacement");
});

it("rejects a final with another supported extension without changing it", async () => {
	const layout = await temporaryLayout();
	const original = await writeFixture(
		layout.home,
		"replacement.md",
		"replacement",
	);
	const store = new ManagedSourceStore(layout.sourcesDir);
	await store.stageFromOriginal({
		originalPath: original,
		documentId: "doc_extension_collision",
		versionId: "ver_extension_collision",
		mediaType: "text/markdown",
	});

	const documentDir = join(layout.sourcesDir, "doc_extension_collision");
	const existingFinal = join(documentDir, "ver_extension_collision.txt");
	await writeFile(existingFinal, "existing", { mode: 0o600 });

	await expect(
		store.finalize("doc_extension_collision", "ver_extension_collision"),
	).rejects.toThrow("Managed source already exists.");
	expect(await readFile(existingFinal, "utf8")).toBe("existing");
	expect((await readdir(documentDir)).sort()).toEqual([
		"ver_extension_collision.md.staged",
		"ver_extension_collision.txt",
	]);
});

it("allows concurrent finalize calls to converge on the same secure final", async () => {
	const layout = await temporaryLayout();
	const original = await writeFixture(layout.home, "concurrent.md", "managed");
	const store = new ManagedSourceStore(layout.sourcesDir);
	await store.stageFromOriginal({
		originalPath: original,
		documentId: "doc_concurrent",
		versionId: "ver_concurrent",
		mediaType: "text/markdown",
	});

	const results = await Promise.allSettled([
		store.finalize("doc_concurrent", "ver_concurrent"),
		store.finalize("doc_concurrent", "ver_concurrent"),
	]);
	expect(results.map((result) => result.status)).toEqual([
		"fulfilled",
		"fulfilled",
	]);
	expect(
		Array.from(await store.readFinal("doc_concurrent", "ver_concurrent")),
	).toEqual([109, 97, 110, 97, 103, 101, 100]);
	expect(await readdir(join(layout.sourcesDir, "doc_concurrent"))).toEqual([
		"ver_concurrent.md",
	]);
});

it.skipIf(process.platform === "win32")(
	"refuses staged and final symlinks during finalization",
	async () => {
		const layout = await temporaryLayout();
		const original = await writeFixture(layout.home, "notes.md", "notes");
		const target = await writeFixture(layout.home, "outside.txt", "outside");
		const store = new ManagedSourceStore(layout.sourcesDir);

		await store.stageFromOriginal({
			originalPath: original,
			documentId: "doc_staged_link",
			versionId: "ver_staged_link",
			mediaType: "text/markdown",
		});
		const stagedDir = join(layout.sourcesDir, "doc_staged_link");
		const [stagedName] = await readdir(stagedDir);
		const stagedPath = join(stagedDir, stagedName as string);
		await unlink(stagedPath);
		await symlink(target, stagedPath);
		await expect(
			store.readStaged("doc_staged_link", "ver_staged_link"),
		).rejects.toThrow("Managed source entry is unsafe.");
		await expect(
			store.finalize("doc_staged_link", "ver_staged_link"),
		).rejects.toThrow("Managed source entry is unsafe.");

		await store.stageFromOriginal({
			originalPath: original,
			documentId: "doc_final_link",
			versionId: "ver_final_link",
			mediaType: "text/markdown",
		});
		const finalDir = join(layout.sourcesDir, "doc_final_link");
		const [secondStagedName] = await readdir(finalDir);
		const finalPath = join(
			finalDir,
			(secondStagedName as string).replace(/\.staged$/, ""),
		);
		await symlink(target, finalPath);
		await expect(
			store.readFinal("doc_final_link", "ver_final_link"),
		).rejects.toThrow("Managed source entry is unsafe.");
		await expect(
			store.finalize("doc_final_link", "ver_final_link"),
		).rejects.toThrow("Managed source entry is unsafe.");
		expect((await lstat(finalPath)).isSymbolicLink()).toBe(true);
		expect(await readFile(target, "utf8")).toBe("outside");
	},
);

it.skipIf(process.platform === "win32")(
	"never follows a final symlink while reading or discarding",
	async () => {
		const layout = await temporaryLayout();
		const original = await writeFixture(layout.home, "notes.md", "managed");
		const target = await writeFixture(layout.home, "outside.txt", "outside");
		const store = new ManagedSourceStore(layout.sourcesDir);
		await store.stageFromOriginal({
			originalPath: original,
			documentId: "doc_read_link",
			versionId: "ver_read_link",
			mediaType: "text/markdown",
		});
		await store.finalize("doc_read_link", "ver_read_link");
		const finalDir = join(layout.sourcesDir, "doc_read_link");
		const [finalName] = await readdir(finalDir);
		const finalPath = join(finalDir, finalName as string);
		await unlink(finalPath);
		await symlink(target, finalPath);

		await expect(store.read("doc_read_link", "ver_read_link")).rejects.toThrow(
			"Managed source entry is unsafe.",
		);
		await expect(
			store.readFinal("doc_read_link", "ver_read_link"),
		).rejects.toThrow("Managed source entry is unsafe.");
		await store.discard("doc_read_link", "ver_read_link");

		expect(await readFile(target, "utf8")).toBe("outside");
		await expect(lstat(finalPath)).rejects.toMatchObject({ code: "ENOENT" });
	},
);

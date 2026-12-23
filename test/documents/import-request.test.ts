import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	appendFile,
	mkdir,
	stat,
	readdir,
	symlink,
	truncate,
} from "node:fs/promises";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import {
	normalizeReplacementName,
	selectImportFiles,
	type SelectedImportFile,
} from "../../src/documents/import-request.js";
import { makeLayer2Container, previewReplacement, temporaryDirectory, writeFixture } from "../helpers.js";

const fileSystemProbe = vi.hoisted(() => ({ lstatCalls: 0, deniedPath: undefined as string | undefined }));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		lstat: async (...arguments_: Parameters<typeof actual.lstat>) => {
			fileSystemProbe.lstatCalls += 1;
			if (arguments_[0] === fileSystemProbe.deniedPath) throw Object.assign(new Error("injected inaccessible source"), { code: "EACCES" });
			return actual.lstat(...arguments_);
		},
	};
});

const execFileAsync = promisify(execFile);
const oneHundredMiB = 100 * 1024 * 1024;

function request(
	paths: readonly string[],
	confirmBatch?: boolean,
): {
	paths: string[];
	confirmBatch?: boolean;
} {
	return confirmBatch === undefined
		? { paths: [...paths] }
		: { paths: [...paths], confirmBatch };
}

function selectedPaths(
	files: readonly SelectedImportFile[],
): readonly string[] {
	return files.map((file) => file.originalPath);
}

async function captureFailure(operation: Promise<unknown>): Promise<Error> {
	try {
		await operation;
	} catch (error) {
		expect(error).toBeInstanceOf(Error);
		return error as Error;
	}
	throw new Error("Expected operation to fail.");
}

function expectPathFreeError(
	error: Error,
	code: string,
	privatePaths: readonly string[],
): void {
	expect(error).toMatchObject({ code });
	const exposed = JSON.stringify({
		code: (error as Error & { code?: string }).code,
		message: error.message,
	});
	for (const privatePath of privatePaths)
		expect(exposed).not.toContain(privatePath);
}

it("case-folds NFC basenames and caps the number of supplied paths", async () => {
	expect(normalizeReplacementName("/a/RÉSUMÉ.MD")).toBe("résumé.md");
	await expect(
		selectImportFiles({
			paths: Array.from({ length: 251 }, (_, index) => `/tmp/${index}.md`),
		}),
	).rejects.toMatchObject({ code: "ARCHIVIST_IMPORT_PATH_LIMIT" });
});

it("validates the strict TypeBox request before any filesystem access", async () => {
	fileSystemProbe.lstatCalls = 0;
	const invalidRequests: readonly unknown[] = [
		{},
		{ paths: [] },
		{ paths: ["/missing.md"], confirmReplacement: "false" },
		{
			paths: ["/missing.md"],
			unexpected: true,
		},
	];

	for (const invalidRequest of invalidRequests) {
		await expect(selectImportFiles(invalidRequest)).rejects.toMatchObject({
			code: "ARCHIVIST_IMPORT_REQUEST_INVALID",
		});
	}
	expect(fileSystemProbe.lstatCalls).toBe(0);
});

it("rejects empty and malformed batch labels before file selection, import or replacement preview", async () => {
	const app = await makeLayer2Container();
	const paths = [join(app.layout.home, "missing.md")];
	const replacement = { mnemonic: "senso-udell-coarb-3389" };
	const before = fileSystemProbe.lstatCalls;
	const error = { code: "ARCHIVIST_IMPORT_REQUEST_INVALID" };
	for (const batchLabel of ["", "\ud800", "\udc00", "x\ud800y"]) {
		const input = { paths, batchLabel };
		await expect(selectImportFiles(input)).rejects.toMatchObject(error);
		await expect(app.imports.import(input)).rejects.toMatchObject(error);
		await expect(app.imports.import({ ...input, replacement })).rejects.toMatchObject(error);
	}
	expect(fileSystemProbe.lstatCalls).toBe(before);
});

it("rejects unknown refs without probing the filesystem and preserves operational selection errors", async () => {
	const app = await makeLayer2Container();
	await app.seedActive("guide.md", "target evidence");
	const [target] = await app.registry.listActive();
	if (!target) throw new Error("Expected an active target.");
	const path = await writeFixture(app.layout.home, "candidate.md", "candidate evidence");
	const confirmation = await previewReplacement(app.imports, path, target.mnemonic);
	const invalidSource = {
		code: "ARCHIVIST_IMPORT_SOURCE_INVALID",
		message: "An import source must be a supported regular file or directory.",
	};
	fileSystemProbe.deniedPath = path;
	try {
		const before = fileSystemProbe.lstatCalls;
		expect((await app.imports.import({ paths: [path], replacement: { mnemonic: target.mnemonic, previewRef: randomUUID() } })).items[0])
			.toMatchObject({ outcome: "failed", error: { code: "ARCHIVIST_REPLACEMENT_STALE" } });
		expect(fileSystemProbe.lstatCalls).toBe(before);
		await expect(app.imports.import(confirmation)).rejects.toMatchObject(invalidSource);
		await expect(app.imports.import({ paths: [path] })).rejects.toMatchObject(invalidSource);
		await expect(app.imports.import({ paths: [path], replacement: { mnemonic: target.mnemonic } })).rejects.toMatchObject(invalidSource);
	} finally {
		fileSystemProbe.deniedPath = undefined;
	}
});

it("rejects directory expansion and multiple paths for replacement", async () => {
	const root = await temporaryDirectory();
	const path = await writeFixture(root, "only.md", "candidate");
	const replacement = { mnemonic: "senso-udell-coarb-3389" };
	await expect(selectImportFiles({ paths: [path], replacement })).resolves.toMatchObject([{ originalPath: path }]);
	await expect(selectImportFiles({ paths: [root], replacement })).rejects.toMatchObject({ code: "ARCHIVIST_IMPORT_SOURCE_INVALID" });
	await expect(selectImportFiles({ paths: [path, path], replacement })).rejects.toMatchObject({ code: "ARCHIVIST_IMPORT_REQUEST_INVALID" });
	const unsupported = await writeFixture(root, "other.pdf", "candidate");
	await expect(selectImportFiles({ paths: [unsupported], replacement })).rejects.toMatchObject({ code: "ARCHIVIST_IMPORT_SOURCE_INVALID" });
	await expect(selectImportFiles({ paths: ["only.md"], replacement })).rejects.toMatchObject({ code: "ARCHIVIST_IMPORT_PATH_INVALID" });
	await expect(selectImportFiles({ paths: [path], confirmReplacement: true })).rejects.toMatchObject({ code: "ARCHIVIST_IMPORT_REQUEST_INVALID" });
	const link = join(root, "link.md");
	try {
		await symlink(path, link, "file");
	} catch (error) {
		if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") return;
		throw error;
	}
	await expect(selectImportFiles({ paths: [link], replacement })).rejects.toMatchObject({ code: "ARCHIVIST_IMPORT_SOURCE_INVALID" });
});

it("accepts exactly one and exactly two hundred fifty selected files", async () => {
	const root = await temporaryDirectory();
	const paths = await Promise.all(
		Array.from({ length: 250 }, (_, index) =>
			writeFixture(root, `notes-${String(index).padStart(3, "0")}.md`, "x"),
		),
	);

	expect(await selectImportFiles(request([paths[0] as string]))).toHaveLength(
		1,
	);
	expect(await selectImportFiles(request(paths, true))).toHaveLength(250);
});

it("accepts exactly two hundred fifty supported files produced by directory expansion", async () => {
	const root = await temporaryDirectory();
	await Promise.all(
		Array.from({ length: 250 }, (_, index) =>
			writeFixture(root, `expanded-${index}.md`, "x"),
		),
	);

	expect(await selectImportFiles(request([root], true))).toHaveLength(250);
});

it("rejects more than two hundred fifty files produced by directory expansion", async () => {
	const root = await temporaryDirectory();
	await Promise.all(
		Array.from({ length: 251 }, (_, index) =>
			writeFixture(root, `expanded-${index}.txt`, "x"),
		),
	);

	const failure = await captureFailure(
		selectImportFiles(request([root], true)),
	);
	expectPathFreeError(failure, "ARCHIVIST_IMPORT_PATH_LIMIT", [root]);
});

it("requires every supplied path to be absolute", async () => {
	const relativePath = "private/notes.md";
	const failure = await captureFailure(
		selectImportFiles(request([relativePath])),
	);

	expectPathFreeError(failure, "ARCHIVIST_IMPORT_PATH_INVALID", [relativePath]);
});

it.skipIf(process.platform === "win32")(
	"recursively selects only supported regular files without following links",
	async () => {
		const home = await temporaryDirectory();
		const root = join(home, "root");
		await mkdir(root);
		const markdown = await writeFixture(root, "top.md", "top");
		const longMarkdown = await writeFixture(
			root,
			"nested/guide.markdown",
			"guide",
		);
		const text = await writeFixture(root, "nested/notes.txt", "notes");
		await writeFixture(root, "nested/ignored.pdf", "ignored");
		const outsideFile = await writeFixture(home, "outside.md", "outside");
		const outsideDirectory = join(home, "outside-directory");
		await writeFixture(outsideDirectory, "hidden.md", "hidden");
		await symlink(outsideFile, join(root, "linked.md"));
		await symlink(outsideDirectory, join(root, "linked-directory"));

		const selected = await selectImportFiles(request([root]));

		expect(selectedPaths(selected)).toEqual([longMarkdown, text, markdown]);
		expect(selectedPaths(selected)).not.toContain(outsideFile);
	},
);

it.skipIf(process.platform === "win32")(
	"rejects explicitly supplied links, unsupported files, and non-regular files",
	async () => {
		const root = await temporaryDirectory();
		const target = await writeFixture(root, "target.md", "target");
		const linkedFile = join(root, "linked.md");
		await symlink(target, linkedFile);
		const directory = join(root, "directory");
		await mkdir(directory);
		const linkedDirectory = join(root, "linked-directory");
		await symlink(directory, linkedDirectory);
		const unsupported = await writeFixture(root, "private.pdf", "private");
		const fifo = join(root, "pipe.md");
		await execFileAsync("mkfifo", [fifo]);

		for (const suppliedPath of [
			linkedFile,
			linkedDirectory,
			unsupported,
			fifo,
		]) {
			const failure = await captureFailure(
				selectImportFiles(request([suppliedPath])),
			);
			expectPathFreeError(failure, "ARCHIVIST_IMPORT_SOURCE_INVALID", [
				root,
				suppliedPath,
			]);
		}
	},
);

it("deduplicates overlapping and lexically equivalent absolute selections", async () => {
	const root = await temporaryDirectory();
	const notes = await writeFixture(root, "nested/notes.md", "notes");
	const equivalent = join(root, "nested", "..", "nested", "notes.md");

	const selected = await selectImportFiles(request([notes, root, equivalent]));

	expect(selectedPaths(selected)).toEqual([notes]);
});

it("sorts by NFC case-folded basename, then absolute path", async () => {
	const root = await temporaryDirectory();
	const alpha = await writeFixture(root, "alpha.txt", "alpha");
	const reportA = await writeFixture(root, "a/Report.md", "a");
	const reportB = await writeFixture(root, "b/report.MD", "b");
	const resume = await writeFixture(root, "Re\u0301sume\u0301.MD", "resume");
	const zulu = await writeFixture(root, "Zulu.markdown", "zulu");

	const selected = await selectImportFiles(request([root]));

	expect(selectedPaths(selected)).toEqual([
		alpha,
		reportA,
		reportB,
		resume,
		zulu,
	]);
	expect(selected[3]?.normalizedName).toBe("résumé.md");
});

it("derives replacement identity from the basename only", () => {
	expect(normalizeReplacementName("/private/One/Report.MD")).toBe("report.md");
	expect(normalizeReplacementName("/other/Two/report.md")).toBe("report.md");
});

it.each([
	["notes.md", "text/markdown"],
	["notes.markdown", "text/markdown"],
	["notes.txt", "text/plain"],
] as const)(
	"selects exact bytes, hash, and media type for %s",
	async (name, mediaType) => {
		const root = await temporaryDirectory();
		const originalPath = await writeFixture(
			root,
			name,
			new Uint8Array([0x00, 0xff, 0x41, 0x0a]),
		);

		const selected = await selectImportFiles(request([originalPath]));

		expect(selected).toEqual([
			{
				originalPath,
				displayName: name,
				normalizedName: name.toLowerCase(),
				mediaType,
				sourceIdentity: (({ dev, ino }) => ({ dev, ino }))(await stat(originalPath, { bigint: true })),
				byteLength: 4,
				contentHash:
					"46a1fda4b60882b250ae85357e3b3e51fa7fe529c67f246b36eb16a702c7dfd6",
			},
		]);
	},
);

it("accepts exactly 100 MiB and rejects the next byte without exposing its path", async () => {
	const root = await temporaryDirectory();
	const originalPath = await writeFixture(root, "large.txt", "");
	await truncate(originalPath, oneHundredMiB);

	const [selected] = await selectImportFiles(request([originalPath]));
	expect(selected).toMatchObject({
		byteLength: oneHundredMiB,
		contentHash:
			"20492a4d0d84f8beb1767f6616229f85d44c2827b64bdbfb260ee12fa1109e0e",
	});

	await appendFile(originalPath, new Uint8Array([0]));
	const failure = await captureFailure(
		selectImportFiles(request([originalPath])),
	);
	expectPathFreeError(failure, "ARCHIVIST_IMPORT_SIZE_LIMIT", [
		root,
		originalPath,
	]);
});

it("requires batch confirmation above ten selected files", async () => {
	const root = await temporaryDirectory();
	const paths = await Promise.all(
		Array.from({ length: 11 }, (_, index) =>
			writeFixture(root, `batch-${index}.md`, "batch"),
		),
	);

	for (const confirmation of [undefined, false] as const) {
		const failure = await captureFailure(
			selectImportFiles(request(paths, confirmation)),
		);
		expectPathFreeError(failure, "ARCHIVIST_BATCH_CONFIRMATION_REQUIRED", [
			root,
			...paths,
		]);
	}
	expect(await selectImportFiles(request(paths, true))).toHaveLength(11);
	expect((await readdir(root)).sort()).toEqual(
		paths.map((path) => basename(path)).sort(),
	);
});

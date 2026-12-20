import { createHash } from "node:crypto";
import { readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { createArchivistContainer } from "../../src/app/container.js";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { CleanupService } from "../../src/documents/cleanup-service.js";
import type { DocumentChunker } from "../../src/documents/docling-worker-client.js";
import { nonVectorChunkPayloadDigest } from "../../src/storage/chunk-payload.js";
import type {
	CorpusRegistry,
	DocumentId,
	DocumentMnemonic,
	VersionId,
} from "../../src/domain/contracts.js";
import type { MnemonicIdentity } from "../../src/identity/mnemonic.js";
import { LanceChunkIndex } from "../../src/storage/lance-index.js";
import { fixedDoclingDraft, makeLayer2Container, replaceLanceChunk, writeFixture } from "../helpers.js";

function failOnce<Target extends object>(target: Target, method: PropertyKey): Target {
	let failed = false;
	return new Proxy(target, {
		get(source, property, receiver) {
			const value = Reflect.get(source, property, receiver);
			if (typeof value !== "function") return value;
			return (...arguments_: unknown[]) => {
				if (!failed && property === method) {
					failed = true;
					return Promise.reject(new Error("injected boundary failure"));
				}
				return Reflect.apply(value, source, arguments_);
			};
		},
	});
}

function hideFirstActiveHashLookup<Target extends CorpusRegistry>(target: Target): Target {
	let first = true;
	return new Proxy(target, {
		get(source, property, receiver) {
			if (property === "findActiveByContentHash") return (...args: Parameters<Target["findActiveByContentHash"]>) => {
				if (first) { first = false; return Promise.resolve(undefined); }
				return source.findActiveByContentHash(...args);
			};
			return Reflect.get(source, property, receiver);
		},
	});
}

function expectedChunkIdentities(
	app: Awaited<ReturnType<typeof makeLayer2Container>>,
	documentId: DocumentId,
	activeVersionId: VersionId,
	oldContents: string,
): readonly { chunkId: string; rowId: string; payloadDigest: string }[] {
	const contentHash = createHash("sha256").update(oldContents).digest("hex");
	const chunk = fixedDoclingDraft({
		text: oldContents,
		mediaType: "text/markdown",
		versionId: activeVersionId,
		maxTokens: 1024,
	});
	return [{
		chunkId: chunk.chunkId,
		rowId: `${activeVersionId}_${chunk.chunkId}`,
		payloadDigest: nonVectorChunkPayloadDigest({
			rowId: `${activeVersionId}_${chunk.chunkId}`,
			documentId,
			versionId: activeVersionId,
			chunkId: chunk.chunkId,
			text: chunk.text,
			headingPath: chunk.headingPath,
			characterStart: chunk.characterStart,
			characterEnd: chunk.characterEnd,
			lineStart: chunk.lineStart,
			lineEnd: chunk.lineEnd,
			contentHash,
			chunkingVersion: app.layout.fingerprint.chunkingVersion,
			indexFingerprint: app.layout.fingerprint.value,
		}),
	}];
}

async function expectOldEvidenceToRemain(
	app: Awaited<ReturnType<typeof makeLayer2Container>>,
	old: { readonly documentId: DocumentId; readonly activeVersionId: VersionId },
	oldContents = "# Guide\nold evidence",
): Promise<void> {
	const active = await app.registry.getActive(old.documentId);
	expect(active?.versionId).toBe(old.activeVersionId);
	expect(Buffer.from(await app.sources.read(old.documentId, old.activeVersionId)).toString()).toBe(oldContents);
	const expected = expectedChunkIdentities(
		app,
		old.documentId,
		old.activeVersionId,
		oldContents,
	);
	await expect(app.index.verify(old.activeVersionId, expected, app.layout.fingerprint))
		.resolves.toMatchObject({ expectedChunkCount: expected.length });
	expect(await app.search.search("old evidence")).toMatchObject({
		kind: "success",
		results: expect.arrayContaining([expect.objectContaining({ text: oldContents })]),
	});
}

function failStateOnce<Target extends object>(target: Target, state: string): {
	readonly target: Target;
	readonly reached: () => boolean;
} {
	let reached = false;
	return {
		target: new Proxy(target, {
			get(source, property, receiver) {
				const value = Reflect.get(source, property, receiver);
				if (typeof value !== "function") return value;
				return (...arguments_: unknown[]) => {
					if (property === "markState" && arguments_[1] === state) {
						reached = true;
						return Promise.reject(new Error("injected state boundary failure"));
					}
					return Reflect.apply(value, source, arguments_);
				};
			},
		}),
		reached: () => reached,
	};
}

it("shares a generated label across adds without relabeling skips or allocating for a skip-only call", async () => {
	const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-20T12:00:00.000Z"));
	try {
		const app = await makeLayer2Container();
		const source = (name: string) => writeFixture(app.layout.home, `${name}.md`, `# ${name}\nUnique ${name} evidence`);
		const existing = await source("existing");
		const first = await source("first");
		const second = await source("second");
		const third = await source("third");
		const importFiles = (paths: string[], batchLabel?: string) => app.imports.import({
			paths, confirmReplacement: false, ...(batchLabel === undefined ? {} : { batchLabel }),
		});
		const supplied = "  Q4 Notes  ";
		expect((await importFiles([existing], supplied)).items.map((item) => item.outcome)).toEqual(["imported"]);
		const [before] = await app.registry.listManagedActiveVersions();
		expect(before?.batchLabel).toBe(supplied);
		expect((await importFiles([existing, first, second])).items.map((item) => item.outcome))
			.toEqual(["skipped", "imported", "imported"]);
		expect((await importFiles([second, first])).items.map((item) => item.outcome)).toEqual(["skipped", "skipped"]);
		expect((await importFiles([third])).items.map((item) => item.outcome)).toEqual(["imported"]);
		const active = await app.registry.listManagedActiveVersions();
		expect(active.find((row) => row.normalizedName === "existing.md")).toEqual(before);
		const base = "Import 2026-12-20T12:00:00.000Z";
		expect(active.map((row) => [row.normalizedName, row.batchLabel])).toEqual([
			["existing.md", supplied], ["first.md", base], ["second.md", base], ["third.md", `${base} (2)`],
		]);
	} finally {
		now.mockRestore();
	}
});

it("allocates distinct labels for simultaneous imports and after reopening the corpus", async () => {
	const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-20T12:00:00.000Z"));
	try {
		const app = await makeLayer2Container();
		const source = (name: string) => writeFixture(app.layout.home, `${name}.md`, `# ${name}\nUnique ${name} evidence`);
		const [first, second, third] = await Promise.all([source("first"), source("second"), source("third")]);
		const reports = await Promise.all([first, second].map((path) => app.imports.import({
			paths: [path], confirmReplacement: false,
		})));
		expect(reports.map((report) => report.items[0]?.outcome)).toEqual(["imported", "imported"]);
		const base = "Import 2026-12-20T12:00:00.000Z";
		const retained = await app.registry.listManagedActiveVersions();
		expect(new Set(retained.map((row) => row.batchLabel))).toEqual(new Set([base, `${base} (2)`]));
		app.index.close();
		app.registry.close();

		const reopened = await createArchivistContainer({
			home: app.layout.home, embeddingProvider: app.embeddings, documentChunker: app.chunker,
		});
		try {
			expect(await reopened.registry.listManagedActiveVersions()).toEqual(retained);
			expect((await reopened.imports.import({ paths: [third], confirmReplacement: false })).items[0]?.outcome).toBe("imported");
			expect((await reopened.registry.listManagedActiveVersions()).find((row) => row.normalizedName === "third.md")?.batchLabel)
				.toBe(`${base} (3)`);
		} finally {
			await reopened.dispose();
		}
	} finally {
		now.mockRestore();
	}
});

it("retains a recognizable basename in a durable managed import", async () => {
	const app = await makeLayer2Container();
	const source = await writeFixture(app.layout.home, "Notes.md", "# Notes\nmanaged evidence");
	expect((await app.imports.import({ paths: [source], confirmReplacement: false })).items[0]).toMatchObject({ outcome: "imported" });
	const [active] = await app.registry.listActive();
	if (active === undefined) throw new Error("Expected an active document.");
	expect(await readdir(join(app.layout.sourcesDir, active.documentId))).toEqual([expect.stringMatching(/^Notes--.*\.md$/)]);
});

it("uses the target display name and incoming extension for a replacement", async () => {
	const app = await makeLayer2Container();
	const first = await writeFixture(app.layout.home, "one/Guide.MD", "# Guide\nold");
	const replacement = await writeFixture(app.layout.home, "two/gUiDe.Md", "# Guide\nnew");
	await app.imports.import({ paths: [first], confirmReplacement: false });
	const [before] = await app.registry.listManagedActiveVersions();
	const batchLabel = "  Replacement  ";
	expect((await app.imports.import({ paths: [replacement], confirmReplacement: false, batchLabel })).items[0])
		.toMatchObject({ outcome: "replacement_confirmation_required" });
	expect(await app.registry.listManagedActiveVersions()).toEqual([before]);
	expect((await app.imports.import({ paths: [replacement], confirmReplacement: true, batchLabel })).items[0])
		.toMatchObject({ outcome: "imported" });
	const [active] = await app.registry.listManagedActiveVersions();
	if (active === undefined) throw new Error("Expected an active document.");
	expect(active.batchLabel).toBe(batchLabel);
	expect(await readdir(join(app.layout.sourcesDir, active.documentId))).toEqual([expect.stringMatching(/^Guide--.*\.md$/)]);
});

it("durably retries staged-source deletion before failing an active duplicate import", async () => {
	const app = await makeLayer2Container();
	const contents = "# Shared\ntrusted active evidence";
	const first = await writeFixture(app.layout.home, "one/first.md", contents);
	const duplicate = await writeFixture(app.layout.home, "two/duplicate.md", contents);
	await app.imports.import({ paths: [first], confirmReplacement: false });
	const active = (await app.registry.listActive())[0];
	if (active === undefined) throw new Error("Expected an active document.");

	let stagedIdentity: { readonly documentId: DocumentId; readonly versionId: VersionId } | undefined;
	let deletionFailed = false;
	const sources = new Proxy(app.sources, {
		get(source, property, receiver) {
			const value = Reflect.get(source, property, receiver);
			if (typeof value !== "function") return value;
			return async (...arguments_: unknown[]) => {
				if (property === "stageFromOriginal") {
					const copy = await Reflect.apply(
						value,
						source,
						arguments_,
					) as Awaited<ReturnType<typeof source.stageFromOriginal>>;
					stagedIdentity = copy;
					return copy;
				}
				if (!deletionFailed && (property === "discardStaged" || property === "discard")) {
					deletionFailed = true;
					throw new Error("injected staged-source deletion failure");
				}
				return Reflect.apply(value, source, arguments_);
			};
		},
	});
	const registry = hideFirstActiveHashLookup(app.registry);
	const cleanup = new CleanupService({ registry, index: app.index, sources });
	const report = await app.makeImportService({ registry, sources, cleanup }).import({
		paths: [duplicate],
		confirmReplacement: false,
	});

	expect(report).toEqual({
		items: [{
			normalizedName: "duplicate.md",
			outcome: "failed",
			error: {
				code: "ARCHIVIST_IMPORT_FAILED",
				message: "The document import could not be completed.",
			},
		}],
	});
	if (stagedIdentity === undefined) throw new Error("Expected a staged duplicate identity.");
	const records = await app.registry.listPendingCleanup(25);
	expect(records).toMatchObject([{
		kind: "staged_source",
		documentId: stagedIdentity.documentId,
		versionId: stagedIdentity.versionId,
		step: "vectors_deleted",
	}]);
	expect((await app.registry.counts()).pendingCleanupCount).toBe(1);
	expect(records[0]?.versionId).not.toBe(active.activeVersionId);
	expect(await app.registry.getActiveByVersionIds([records[0]!.versionId])).toEqual([]);
	expect(Buffer.from(await app.sources.readStaged(
		stagedIdentity.documentId,
		stagedIdentity.versionId,
	)).toString()).toBe(contents);
	await expectOldEvidenceToRemain(app, active, contents);

	await app.recovery.recover();
	expect(await app.registry.listPendingCleanup(25)).toEqual([]);
	expect((await app.registry.counts()).pendingCleanupCount).toBe(0);
	await expect(app.sources.readStaged(
		stagedIdentity.documentId,
		stagedIdentity.versionId,
	)).rejects.toThrow("Managed source does not exist.");
	await expect(app.cleanup.run(records[0]!.cleanupId)).resolves.toBeUndefined();
	await expectOldEvidenceToRemain(app, active, contents);
});

it("fails a known duplicate with a missing managed source without staging", async () => {
	const app = await makeLayer2Container();
	const first = await writeFixture(app.layout.home, "first.md", "missing source evidence");
	const alias = await writeFixture(app.layout.home, "alias.md", "missing source evidence");
	await app.imports.import({ paths: [first], confirmReplacement: false });
	const [active] = await app.registry.listActive();
	if (active === undefined) throw new Error("Expected an active document.");
	const dir = join(app.layout.sourcesDir, active.documentId);
	const [name] = await readdir(dir);
	if (name === undefined) throw new Error("Expected managed source.");
	await unlink(join(dir, name));
	expect((await app.imports.import({ paths: [alias], confirmReplacement: false })).items[0]).toMatchObject({ outcome: "failed", error: { code: "ARCHIVIST_IMPORT_FAILED" } });
	expect(await app.registry.listPendingCleanup(25)).toEqual([]);
	expect(await app.registry.listActiveVersionIds()).toEqual([active.activeVersionId]);
});

it("fails a cross-name duplicate when the winning managed source is corrupted and retains cleanup ownership", async () => {
	const app = await makeLayer2Container();
	const contents = "# Shared\ncorrupted winning source";
	const first = await writeFixture(app.layout.home, "one/first.md", contents);
	const duplicate = await writeFixture(app.layout.home, "two/duplicate.md", contents);
	await app.imports.import({ paths: [first], confirmReplacement: false });
	const active = (await app.registry.listActive())[0];
	if (active === undefined) throw new Error("Expected an active document.");
	const documentDir = join(app.layout.sourcesDir, active.documentId);
	const [winningSourceName] = await readdir(documentDir);
	if (winningSourceName === undefined) throw new Error("Expected a winning managed source.");
	const corrupted = "corrupted winning managed source";
	await writeFile(join(documentDir, winningSourceName), corrupted);

	const registry = hideFirstActiveHashLookup(app.registry);
	const report = await app.makeImportService({ registry }).import({
		paths: [duplicate],
		confirmReplacement: false,
	});

	expect(report).toEqual({
		items: [{
			normalizedName: "duplicate.md",
			outcome: "failed",
			error: {
				code: "ARCHIVIST_IMPORT_FAILED",
				message: "The document import could not be completed.",
			},
		}],
	});
	const [cleanupRecord] = await app.registry.listPendingCleanup(25);
	if (cleanupRecord === undefined) throw new Error("Expected durable staged cleanup.");
	expect(cleanupRecord).toMatchObject({ kind: "staged_source", step: "pending" });
	expect(cleanupRecord.versionId).not.toBe(active.activeVersionId);
	expect(await app.registry.getActiveByVersionIds([cleanupRecord.versionId])).toEqual([]);
	expect(Buffer.from(await app.sources.readStaged(
		cleanupRecord.documentId,
		cleanupRecord.versionId,
	)).toString()).toBe(contents);
	expect(await app.registry.listActive()).toMatchObject([{
		documentId: active.documentId,
		activeVersionId: active.activeVersionId,
	}]);
	expect(Buffer.from(await app.sources.readFinal(
		active.documentId,
		active.activeVersionId,
	)).toString()).toBe(corrupted);
	await expect(app.index.verify(
		active.activeVersionId,
		expectedChunkIdentities(app, active.documentId, active.activeVersionId, contents),
		app.layout.fingerprint,
	)).resolves.toBeDefined();

	await app.recovery.recover();

	expect(await app.registry.listPendingCleanup(25)).toEqual([]);
	await expect(app.sources.readStaged(
		cleanupRecord.documentId,
		cleanupRecord.versionId,
	)).rejects.toThrow("Managed source does not exist.");
	expect(await app.registry.listActive()).toMatchObject([{
		documentId: active.documentId,
		activeVersionId: active.activeVersionId,
	}]);
	expect(Buffer.from(await app.sources.readFinal(
		active.documentId,
		active.activeVersionId,
	)).toString()).toBe(corrupted);
	await expect(app.index.verify(
		active.activeVersionId,
		expectedChunkIdentities(app, active.documentId, active.activeVersionId, contents),
		app.layout.fingerprint,
	)).resolves.toBeDefined();
});

it.each(["missing", "corrupt"] as const)(
	"fails a cross-name duplicate when the winning active index is %s and cleans only the staged copy",
	async (damage) => {
		const app = await makeLayer2Container();
		const contents = `# Shared\n${damage} winning index`;
		const first = await writeFixture(app.layout.home, "one/first.md", contents);
		const duplicate = await writeFixture(app.layout.home, "two/duplicate.md", contents);
		await app.imports.import({ paths: [first], confirmReplacement: false });
		const active = (await app.registry.listActive())[0];
		if (active === undefined) throw new Error("Expected an active document.");

		if (damage === "missing") {
			await app.index.deleteVersion(active.activeVersionId);
		} else {
			const [queryVector] = await app.embeddings.embed([contents]);
			if (queryVector === undefined) throw new Error("Expected a deterministic vector.");
			const [hit] = await app.index.search(queryVector, 12);
			if (hit === undefined) throw new Error("Expected a winning index row.");
			await replaceLanceChunk(
				app.layout.lanceDbDir,
				{ ...hit, vector: queryVector },
				{ text: "corrupted winning index text" },
			);
		}
		const index = damage === "corrupt"
			? new Proxy(app.index, {
					get(target, property, receiver) {
						const value = Reflect.get(target, property, receiver);
						if (property !== "verify" || typeof value !== "function") return value;
						return async (...argumentsList: Parameters<typeof target.verify>) => {
							const reopened = await LanceChunkIndex.open(app.layout.lanceDbDir);
							try {
								return await reopened.verify(...argumentsList);
							} finally {
								reopened.close();
							}
						};
					},
				})
			: app.index;
		const registry = hideFirstActiveHashLookup(app.registry);
		const cleanup = new CleanupService({ registry, index, sources: app.sources });
		const report = await app.makeImportService({ registry, index, cleanup }).import({
			paths: [duplicate],
			confirmReplacement: false,
		});

		expect(report).toEqual({
			items: [{
				normalizedName: "duplicate.md",
				outcome: "failed",
				error: {
					code: "ARCHIVIST_INDEX_VERIFY_MISMATCH",
					message: "The stored chunk IDs do not match the expected version.",
				},
			}],
		});
		const [cleanupRecord] = await app.registry.listPendingCleanup(25);
		if (cleanupRecord === undefined) throw new Error("Expected durable staged cleanup.");
		expect(cleanupRecord).toMatchObject({ kind: "staged_source", step: "pending" });
		expect(cleanupRecord.versionId).not.toBe(active.activeVersionId);
		expect(Buffer.from(await app.sources.readStaged(
			cleanupRecord.documentId,
			cleanupRecord.versionId,
		)).toString()).toBe(contents);
		expect(Buffer.from(await app.sources.readFinal(
			active.documentId,
			active.activeVersionId,
		)).toString()).toBe(contents);
		expect(await app.registry.listActive()).toMatchObject([{
			documentId: active.documentId,
			activeVersionId: active.activeVersionId,
		}]);

		await cleanup.run(cleanupRecord.cleanupId);

		expect(await app.registry.listPendingCleanup(25)).toEqual([]);
		await expect(app.sources.readStaged(
			cleanupRecord.documentId,
			cleanupRecord.versionId,
		)).rejects.toThrow("Managed source does not exist.");
		expect(Buffer.from(await app.sources.readFinal(
			active.documentId,
			active.activeVersionId,
		)).toString()).toBe(contents);
		expect(await app.registry.listActive()).toMatchObject([{
			documentId: active.documentId,
			activeVersionId: active.activeVersionId,
		}]);
		await expect(index.verify(
			active.activeVersionId,
			expectedChunkIdentities(app, active.documentId, active.activeVersionId, contents),
			app.layout.fingerprint,
		)).rejects.toMatchObject({ code: "ARCHIVIST_INDEX_VERIFY_MISMATCH" });
	},
);

it("fails closed with the stable public error when duplicate cleanup scheduling fails", async () => {
	const app = await makeLayer2Container();
	const contents = "# Shared\nduplicate scheduling";
	const first = await writeFixture(app.layout.home, "one/first.md", contents);
	const duplicate = await writeFixture(app.layout.home, "two/duplicate.md", contents);
	await app.imports.import({ paths: [first], confirmReplacement: false });
	const registry = hideFirstActiveHashLookup(failOnce(app.registry, "scheduleStagedSourceCleanup"));
	const cleanup = new CleanupService({ registry, index: app.index, sources: app.sources });

	expect(await app.makeImportService({ registry, cleanup }).import({
		paths: [duplicate],
		confirmReplacement: false,
	})).toEqual({
		items: [{
			normalizedName: "duplicate.md",
			outcome: "failed",
			error: {
				code: "ARCHIVIST_IMPORT_FAILED",
				message: "The document import could not be completed.",
			},
		}],
	});
	expect(await app.registry.listPendingCleanup(25)).toEqual([]);
	expect((await readdir(app.layout.sourcesDir, { recursive: true, withFileTypes: true }))
		.filter((entry) => entry.isFile())).toHaveLength(1);
	await expectOldEvidenceToRemain(app, (await app.registry.listActive())[0]!, contents);
});

it("cleans staged artifacts after a mnemonic collision", async () => {
	const collidingIdentity: MnemonicIdentity = {
		fromContentHash: () => "senso-udell-coarb-3389" as DocumentMnemonic,
		normalize: (value) => value.trim() as DocumentMnemonic,
	};
	const app = await makeLayer2Container({ mnemonics: collidingIdentity });
	const first = await writeFixture(app.layout.home, "one/first.md", "# First\nfirst evidence");
	const second = await writeFixture(app.layout.home, "two/second.md", "# Second\nsecond evidence");

	expect(
		await app.imports.import({ paths: [first], confirmReplacement: false }),
	).toMatchObject({ items: [{ outcome: "imported", mnemonic: "senso-udell-coarb-3389" }] });
	expect(
		await app.imports.import({ paths: [second], confirmReplacement: false }),
	).toEqual({
		items: [{
			normalizedName: "second.md",
			outcome: "failed",
			error: {
				code: "ARCHIVIST_MNEMONIC_COLLISION",
				message: "The document mnemonic collides with different content.",
			},
		}],
	});

	expect(await app.registry.listActive()).toMatchObject([{ normalizedName: "first.md" }]);
	expect((await app.registry.counts()).pendingCleanupCount).toBe(0);
	const [secondVector] = await app.embeddings.embed(["# Second\nsecond evidence"]);
	if (secondVector === undefined) throw new Error("Expected a deterministic embedding.");
	expect(
		(await app.index.search(secondVector, 12)).some(
			(hit) => hit.text === "# Second\nsecond evidence",
		),
	).toBe(false);
	const sourceEntries = await readdir(app.layout.sourcesDir, {
		recursive: true,
		withFileTypes: true,
	});
	expect(sourceEntries.filter((entry) => entry.isFile())).toHaveLength(1);
});

it("cleans finalized artifacts when persistence returns a mismatched mnemonic", async () => {
	const app = await makeLayer2Container();
	const original = await writeFixture(
		app.layout.home,
		"integrity.md",
		"# Integrity\nfinalized evidence",
	);
	const registry = new Proxy(app.registry, {
		get(source, property, receiver) {
			const value = Reflect.get(source, property, receiver);
			if (property !== "createPending" || typeof value !== "function") return value;
			return async (...arguments_: unknown[]) => {
				const created = await Reflect.apply(
					value,
					source,
					arguments_,
				) as Awaited<ReturnType<typeof source.createPending>>;
				return {
					...created,
					mnemonic: "corrupted-mnemonic" as DocumentMnemonic,
				};
			};
		},
	});

	expect(
		await app.makeImportService({ registry }).import({
			paths: [original],
			confirmReplacement: false,
		}),
	).toEqual({
		items: [{
			normalizedName: "integrity.md",
			outcome: "failed",
			error: {
				code: "ARCHIVIST_MNEMONIC_INTEGRITY_ERROR",
				message: "The document mnemonic could not be verified.",
			},
		}],
	});

	expect(await app.registry.listActive()).toEqual([]);
	const [vector] = await app.embeddings.embed(["# Integrity\nfinalized evidence"]);
	if (vector === undefined) throw new Error("Expected a deterministic embedding.");
	expect(
		(await app.index.search(vector, 12)).some(
			(hit) => hit.text === "# Integrity\nfinalized evidence",
		),
	).toBe(false);
	const sourceEntries = await readdir(app.layout.sourcesDir, {
		recursive: true,
		withFileTypes: true,
	});
	expect(sourceEntries.filter((entry) => entry.isFile())).toHaveLength(0);
});

it("keeps old evidence authoritative and cleans the pending replacement after worker failure", async () => {
	const app = await makeLayer2Container();
	const first = await writeFixture(app.layout.home, "old/guide.md", "# Guide\nold evidence");
	const changed = await writeFixture(app.layout.home, "new/guide.md", "# Guide\nnew evidence");
	await app.imports.import({ paths: [first], confirmReplacement: false });
	const old = (await app.registry.listActive())[0];
	if (old === undefined) throw new Error("Expected an active document.");
	let closeCalls = 0;
	const chunker: DocumentChunker = {
		openSession: () => ({
			chunk: async () => {
				throw new Error("private worker failure");
			},
			close: async () => {
				closeCalls += 1;
			},
		}),
	};

	const report = await app.makeImportService({ chunker }).import({
		paths: [changed],
		confirmReplacement: true,
	});

	expect(report.items[0]).toMatchObject({
		normalizedName: "guide.md",
		outcome: "failed",
		error: {
			code: "ARCHIVIST_IMPORT_FAILED",
			message: "The document import could not be completed.",
		},
	});
	expect(closeCalls).toBe(1);
	expect(await app.registry.listIncomplete(10)).toEqual([]);
	expect(await app.registry.listPendingCleanup(10)).toEqual([]);
	await expectOldEvidenceToRemain(app, old);
});

it("rejects an identical-byte inode swap between selection and staging without embedding", async () => {
	const app = await makeLayer2Container();
	const source = await writeFixture(app.layout.home, "selected.md", "# Selected\nevidence");
	const replacement = await writeFixture(app.layout.home, "replacement.md", "# Selected\nevidence");
	const embed = vi.spyOn(app.embeddings, "embed");
	const sources = new Proxy(app.sources, {
		get(target, key, receiver) {
			if (key === "stageFromOriginal") return async (input: Parameters<typeof target.stageFromOriginal>[0]) => {
				await rename(source, join(app.layout.home, "old.md"));
				await rename(replacement, source);
				return target.stageFromOriginal(input);
			};
			return Reflect.get(target, key, receiver);
		},
	});
	const report = await app.makeImportService({ sources }).import({ paths: [source], confirmReplacement: false });
	expect(report.items[0]).toMatchObject({ outcome: "failed" });
	expect(embed).not.toHaveBeenCalled();
	expect(await app.registry.listActive()).toEqual([]);
	expect(await app.registry.listIncomplete(25)).toEqual([]);
});

it("rejects mutated staged bytes before chunking or embedding", async () => {
	const app = await makeLayer2Container();
	const source = await writeFixture(app.layout.home, "guide.md", "# Guide\nselected");
	const chunk = vi.fn();
	const chunker: DocumentChunker = {
		openSession: () => ({ chunk, close: async () => undefined }),
	};
	const embed = vi.spyOn(app.embeddings, "embed");
	const sources = new Proxy(app.sources, {
		get(target, key, receiver) {
			if (key === "readStaged") {
				return async () => Buffer.from("# Guide\nmutated!");
			}
			return Reflect.get(target, key, receiver);
		},
	});

	const report = await app.makeImportService({ sources, chunker }).import({
		paths: [source],
		confirmReplacement: false,
	});
	expect(report.items[0]).toMatchObject({
		outcome: "failed",
		error: { code: "ARCHIVIST_IMPORT_FAILED" },
	});
	expect(chunk).not.toHaveBeenCalled();
	expect(embed).not.toHaveBeenCalled();
	expect(await app.registry.listActive()).toEqual([]);
	expect(await app.registry.listIncomplete(25)).toEqual([]);
});

it("rejects a same-length source edit after selecting the import", async () => {
	const app = await makeLayer2Container();
	const source = await writeFixture(app.layout.home, "guide.md", "# Guide\nselected");
	const embed = vi.spyOn(app.embeddings, "embed");
	const sources = new Proxy(app.sources, {
		get(target, key, receiver) {
			if (key === "stageFromOriginal") {
				return async (input: Parameters<typeof target.stageFromOriginal>[0]) => {
					await writeFile(source, "# Guide\nmodified");
					return target.stageFromOriginal(input);
				};
			}
			return Reflect.get(target, key, receiver);
		},
	});

	const report = await app.makeImportService({ sources }).import({ paths: [source], confirmReplacement: false });
	expect(report.items[0]).toMatchObject({ outcome: "failed", error: { code: "ARCHIVIST_IMPORT_FAILED" } });
	expect(embed).not.toHaveBeenCalled();
	expect(await app.registry.listActive()).toEqual([]);
	expect(await app.registry.listIncomplete(25)).toEqual([]);
});

it("preserves an occupied destination after staged loss and reopen", async () => {
	const app = await makeLayer2Container();
	await app.seedActive("guide.md", "# Guide\nold evidence");
	const [old] = await app.registry.listActive();
	if (!old) throw new Error("Expected an active document.");
	const source = await writeFixture(app.layout.home, "incoming/guide.md", "# Guide\nnew evidence");
	let occupied: string | undefined;
	const sources = new Proxy(app.sources, {
		get(target, key, receiver) {
			if (key === "finalize") {
				return async (documentId: DocumentId, versionId: VersionId) => {
					occupied = join(app.layout.sourcesDir, documentId, `${versionId}.md`);
					await writeFile(occupied, "existing destination", { flag: "wx", mode: 0o600 });
					return target.finalize(documentId, versionId);
				};
			}
			return Reflect.get(target, key, receiver);
		},
	});

	const report = await app.makeImportService({ sources, cleanup: failOnce(app.cleanup, "run") })
		.import({ paths: [source], confirmReplacement: true });
	expect(report.items[0]).toMatchObject({ outcome: "failed", error: { code: "ARCHIVIST_IMPORT_FAILED" } });
	if (!occupied) throw new Error("Expected a final destination collision.");
	expect(await readFile(occupied, "utf8")).toBe("existing destination");
	expect(await app.registry.listPendingCleanup(25)).toHaveLength(1);
	app.index.close();
	app.registry.close();
	await unlink(`${occupied}.staged`);

	const reopened = await createArchivistContainer({
		home: app.layout.home, embeddingProvider: app.embeddings, documentChunker: app.chunker,
	});
	try {
		expect(await readFile(occupied, "utf8")).toBe("existing destination");
		expect(await reopened.registry.listPendingCleanup(25)).toEqual([]);
		expect(await reopened.registry.listActiveVersionIds()).toEqual([old.activeVersionId]);
		expect(await reopened.search.search("What evidence remains?")).toMatchObject({
			kind: "success", results: [{ text: expect.stringContaining("old evidence") }],
		});
	} finally {
		await reopened.dispose();
	}
});

it("keeps old active evidence until the replacement verifies and activates", async () => {
	const app = await makeLayer2Container();
	const first = await writeFixture(app.layout.home, "one/guide.md", "# Guide\nold evidence");
	const changed = await writeFixture(app.layout.home, "two/guide.md", "# Guide\nnew evidence");
	await app.imports.import({ paths: [first], confirmReplacement: false });
	const old = (await app.registry.listActive())[0];
	if (old === undefined) throw new Error("Expected an active document.");
	const imports = app.makeImportService({
		registry: failOnce(app.registry, "activateReady"),
	});

	const report = await imports.import({ paths: [changed], confirmReplacement: true });

	expect(report.items[0]).toMatchObject({ outcome: "failed" });
	await expectOldEvidenceToRemain(app, old);
});

it("keeps active names and exact old data when a casing-only replacement fails before activation", async () => {
	const app = await makeLayer2Container();
	const first = await writeFixture(app.layout.home, "one/Guide.MD", "# Guide\nold evidence");
	const changed = await writeFixture(app.layout.home, "two/gUiDe.Md", "# Guide\nnew evidence");
	await app.imports.import({ paths: [first], confirmReplacement: false });
	const old = (await app.registry.listActive())[0];
	if (old === undefined) throw new Error("Expected an active document.");

	const report = await app.makeImportService({
		registry: failOnce(app.registry, "activateReady"),
	}).import({ paths: [changed], confirmReplacement: true });

	expect(report.items[0]).toMatchObject({ outcome: "failed" });
	expect(await app.registry.findByNormalizedName("guide.md")).toMatchObject({
		documentId: old.documentId,
		displayName: "Guide.MD",
		normalizedName: "guide.md",
		activeVersionId: old.activeVersionId,
	});
	await expectOldEvidenceToRemain(app, old);
});

it("fails a staged replacement when confirmed removal finishes cleanup first", async () => {
	const app = await makeLayer2Container();
	const first = await writeFixture(app.layout.home, "old/guide.md", "# Guide\nold evidence");
	const changed = await writeFixture(app.layout.home, "new/guide.md", "# Guide\nnew evidence");
	await app.imports.import({ paths: [first], confirmReplacement: false });
	const [active] = await app.registry.listActive();
	if (active === undefined) throw new Error("Expected an active document.");
	let enteredResolve: (() => void) | undefined;
	let releaseResolve: (() => void) | undefined;
	const entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
	const imports = app.makeImportService({
		sources: new Proxy(app.sources, {
			get(target, property, receiver) {
				const value = Reflect.get(target, property, receiver);
				if (property !== "stageFromOriginal" || typeof value !== "function") return value;
				return async (...arguments_: unknown[]) => {
					enteredResolve?.();
					await new Promise<void>((resolve) => { releaseResolve = resolve; });
					return Reflect.apply(value, target, arguments_);
				};
			},
		}),
	});

	const replacing = imports.import({ paths: [changed], confirmReplacement: true });
	await entered;
	expect(await app.corpus.remove({
		mnemonics: [active.mnemonic],
		confirmed: true,
	})).toEqual({
		outcome: "removed",
		documentCount: 1,
		mnemonics: [active.mnemonic],
		displayNames: ["guide.md"],
		errors: [],
	});
	if (releaseResolve === undefined) throw new Error("Expected staging to pause.");
	releaseResolve();

	await expect(replacing).resolves.toEqual({
		items: [{
			normalizedName: "guide.md",
			outcome: "failed",
			error: {
				code: "ARCHIVIST_IMPORT_FAILED",
				message: "The document import could not be completed.",
			},
		}],
	});
	expect(await app.registry.getActive(active.documentId)).toBeUndefined();
});

it("activates once then leaves durable cleanup when immediate cleanup fails", async () => {
	const app = await makeLayer2Container();
	await app.seedActive("guide.md", "# Guide\nold");
	const imports = app.makeImportService({
		cleanup: failOnce(app.cleanup, "run"),
	});
	const changed = await writeFixture(app.layout.home, "next/guide.md", "# Guide\nnew");

	const report = await imports.import({ paths: [changed], confirmReplacement: true });

	expect(report.items[0]).toMatchObject({
		outcome: "imported",
		cleanupPending: true,
	});
	expect((await app.registry.counts()).pendingCleanupCount).toBe(1);
	expect((await app.health.status()).health).toBe("recovering");
});

it.each([
	"stageFromOriginal",
	"createPending",
	"copied",
	"chunking",
	"recordExpectedChunks",
	"embedding",
	"embed",
	"index",
	"indexed",
	"verify",
	"finalize",
	"readFinal",
	"recordVerification",
	"activateReady",
] as const)("keeps old data authoritative across a %s failure", async (boundary) => {
	const app = await makeLayer2Container();
	const first = await writeFixture(app.layout.home, "old/guide.md", "# Guide\nold evidence");
	const changed = await writeFixture(app.layout.home, "new/guide.md", "# Guide\nnew evidence");
	await app.imports.import({ paths: [first], confirmReplacement: false });
	const old = (await app.registry.listActive())[0];
	if (old === undefined) throw new Error("Expected an active document.");

	const imports = app.makeImportService({
		registry: failOnce(
			app.registry,
			boundary === "copied" || boundary === "chunking" || boundary === "embedding" || boundary === "indexed"
				? "markState"
				: boundary,
		),
		sources: failOnce(app.sources, boundary),
		embeddings: failOnce(app.embeddings, boundary),
		index: failOnce(app.index, boundary),
	});

	const report = await imports.import({ paths: [changed], confirmReplacement: true });

	expect(report.items[0]).toMatchObject({ outcome: "failed" });
	await expectOldEvidenceToRemain(app, old);
});

it.each(["chunking", "embedding", "indexed"] as const)(
	"reaches the %s state before injecting its pre-activation failure",
	async (state) => {
		const app = await makeLayer2Container();
		const first = await writeFixture(app.layout.home, "old/guide.md", "# Guide\nold evidence");
		const changed = await writeFixture(app.layout.home, "new/guide.md", "# Guide\nnew evidence");
		await app.imports.import({ paths: [first], confirmReplacement: false });
		const old = (await app.registry.listActive())[0];
		if (old === undefined) throw new Error("Expected an active document.");
		const failure = failStateOnce(app.registry, state);

		const report = await app.makeImportService({ registry: failure.target }).import({
			paths: [changed],
			confirmReplacement: true,
		});

		expect(failure.reached()).toBe(true);
		expect(report.items[0]).toMatchObject({ outcome: "failed" });
		await expectOldEvidenceToRemain(app, old);
	},
);

it("rejects an actual finalized-source hash mismatch before activation", async () => {
	const app = await makeLayer2Container();
	const first = await writeFixture(app.layout.home, "old/guide.md", "# Guide\nold evidence");
	const changed = await writeFixture(app.layout.home, "new/guide.md", "# Guide\nnew evidence");
	await app.imports.import({ paths: [first], confirmReplacement: false });
	const old = (await app.registry.listActive())[0];
	if (old === undefined) throw new Error("Expected an active document.");
	const sources = new Proxy(app.sources, {
		get(source, property, receiver) {
			const value = Reflect.get(source, property, receiver);
			if (property !== "finalize" || typeof value !== "function") return value;
			return async (documentId: DocumentId, versionId: VersionId) => {
				await Reflect.apply(value, source, [documentId, versionId]);
				const documentDir = join(app.layout.sourcesDir, documentId);
				const final = (await readdir(documentDir)).find((entry) => entry.startsWith(versionId) && !entry.endsWith(".staged"));
				if (final === undefined) throw new Error("Expected a finalized managed source.");
				await writeFile(join(documentDir, final), "tampered managed source");
			};
		},
	});

	const report = await app.makeImportService({ sources }).import({
		paths: [changed],
		confirmReplacement: true,
	});

	expect(report.items[0]).toEqual({
		normalizedName: "guide.md",
		outcome: "failed",
		error: {
			code: "ARCHIVIST_IMPORT_FAILED",
			message: "The document import could not be completed.",
		},
	});
	await expectOldEvidenceToRemain(app, old);
});

it.each(["deleteVersion", "discard", "finishCleanup"] as const)(
	"keeps durable cleanup resumable after %s fails post-activation",
	async (boundary) => {
		const app = await makeLayer2Container();
		const oldContents = "# Guide\nold evidence";
		const newContents = "# Guide\nnew evidence";
		const first = await writeFixture(app.layout.home, "old/guide.md", oldContents);
		const changed = await writeFixture(app.layout.home, "new/guide.md", newContents);
		await app.imports.import({ paths: [first], confirmReplacement: false });
		const old = (await app.registry.listActive())[0];
		if (old === undefined) throw new Error("Expected an active document.");
		const cleanup = new CleanupService({
			registry: boundary === "finishCleanup" ? failOnce(app.registry, boundary) : app.registry,
			index: boundary === "deleteVersion" ? failOnce(app.index, boundary) : app.index,
			sources: boundary === "discard" ? failOnce(app.sources, boundary) : app.sources,
		});

		const report = await app.makeImportService({ cleanup }).import({
			paths: [changed],
			confirmReplacement: true,
		});
		const cleanupRecord = (await app.registry.listPendingCleanup(1))[0];
		if (cleanupRecord === undefined) throw new Error("Expected durable cleanup.");
		const expected = expectedChunkIdentities(
			app,
			old.documentId,
			old.activeVersionId,
			oldContents,
		);

		expect(report.items[0]).toMatchObject({ outcome: "imported", cleanupPending: true });
		expect((await app.registry.listActive())[0]?.activeVersionId).not.toBe(old.activeVersionId);
		if (boundary === "deleteVersion") {
			expect(Buffer.from(await app.sources.read(old.documentId, old.activeVersionId)).toString()).toBe(oldContents);
			await expect(app.index.verify(old.activeVersionId, expected, app.layout.fingerprint)).resolves.toBeDefined();
		} else if (boundary === "discard") {
			expect(Buffer.from(await app.sources.read(old.documentId, old.activeVersionId)).toString()).toBe(oldContents);
			await expect(app.index.verify(old.activeVersionId, expected, app.layout.fingerprint)).rejects.toMatchObject({ code: "ARCHIVIST_INDEX_VERIFY_MISMATCH" });
		} else {
			expect(await app.sources.exists(old.documentId, old.activeVersionId)).toBe(false);
			expect(cleanupRecord.step).toBe("source_deleted");
		}

		await app.cleanup.run(cleanupRecord.cleanupId);
		expect((await app.registry.counts()).pendingCleanupCount).toBe(0);
		expect(await app.sources.exists(old.documentId, old.activeVersionId)).toBe(false);
		await expect(app.index.verify(old.activeVersionId, expected, app.layout.fingerprint)).rejects.toMatchObject({ code: "ARCHIVIST_INDEX_VERIFY_MISMATCH" });
		const active = (await app.registry.listActive())[0];
		if (active === undefined) throw new Error("Expected the new active version.");
		expect(Buffer.from(await app.sources.read(active.documentId, active.activeVersionId)).toString()).toBe(newContents);
		expect(await app.search.search("new evidence")).toMatchObject({
			kind: "success",
			results: expect.arrayContaining([expect.objectContaining({ text: newContents })]),
		});
	},
);

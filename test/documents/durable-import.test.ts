import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, readFile, readdir, rename, rmdir, unlink, writeFile } from "node:fs/promises";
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
import { fixedDoclingDraft, makeLayer2Container, previewReplacement, replaceDocument, replaceLanceChunk, writeFixture } from "../helpers.js";

function failOnce<Target extends object>(target: Target, method: PropertyKey, armed = () => true): Target {
	let failed = false;
	return new Proxy(target, {
		get(source, property, receiver) {
			const value = Reflect.get(source, property, receiver);
			if (typeof value !== "function") return value;
			return (...arguments_: unknown[]) => {
				if (!failed && property === method && armed()) {
					failed = true;
					return Promise.reject(new Error("injected boundary failure"));
				}
				return Reflect.apply(value, source, arguments_);
			};
		},
	});
}

function hideInitialActiveHashLookups<Target extends CorpusRegistry>(target: Target, remaining = 1): Target {
	return new Proxy(target, {
		get(source, property, receiver) {
			if (property === "findActiveByContentHash") return (...args: Parameters<Target["findActiveByContentHash"]>) => {
				if (remaining-- > 0) return Promise.resolve(undefined);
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
			paths, ...(batchLabel === undefined ? {} : { batchLabel }),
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
			paths: [path],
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
			expect((await reopened.imports.import({ paths: [third] })).items[0]?.outcome).toBe("imported");
			expect((await reopened.registry.listManagedActiveVersions()).find((row) => row.normalizedName === "third.md")?.batchLabel)
				.toBe(`${base} (3)`);
		} finally {
			await reopened.dispose();
		}
	} finally {
		now.mockRestore();
	}
});

it("imports distinct content with the same filename", async () => {
	const app = await makeLayer2Container();
	const priorPath = await writeFixture(app.layout.home, "prior/Notes.md", "# Prior\nprior active evidence");
	const sameBatchPaths = await Promise.all([
		writeFixture(app.layout.home, "batch-a/Notes.md", "# First\nfirst independent evidence"),
		writeFixture(app.layout.home, "batch-b/Notes.md", "# Second\nsecond independent evidence"),
	]);
	const acrossBatchPath = await writeFixture(app.layout.home, "later/Notes.md", "# Third\nthird independent evidence");
	const [priorReport] = (await app.imports.import({ paths: [priorPath] })).items;
	expect(priorReport?.outcome).toBe("imported");
	const prior = (await app.registry.listManagedActiveVersions()).find((row) => row.contentHash === createHash("sha256").update("# Prior\nprior active evidence").digest("hex"));
	if (!prior) throw new Error("Expected the prior active version.");
	const priorContents = Buffer.from(await app.sources.read(prior.documentId, prior.versionId)).toString();

	const sameBatch = await app.imports.import({ paths: sameBatchPaths });
	expect(await app.registry.getActive(prior.documentId)).toEqual(prior);
	expect(Buffer.from(await app.sources.read(prior.documentId, prior.versionId)).toString()).toBe(priorContents);
	expect(sameBatch.items.map((item) => item.outcome)).toEqual(["imported", "imported"]);
	const acrossBatch = await app.imports.import({ paths: [acrossBatchPath] });
	expect(acrossBatch.items[0]?.outcome).toBe("imported");

	const active = await app.registry.listManagedActiveVersions();
	const notes = active.filter((row) => row.normalizedName === "notes.md");
	expect(notes).toHaveLength(4);
	expect(new Set(notes.map((row) => row.documentId)).size).toBe(4);
	expect(new Set(notes.map((row) => row.versionId)).size).toBe(4);
	expect(new Set(notes.map((row) => row.mnemonic)).size).toBe(4);
	expect(notes.find((row) => row.documentId === prior.documentId)).toEqual(prior);
	expect(Buffer.from(await app.sources.read(prior.documentId, prior.versionId)).toString()).toBe(priorContents);
	expect(notes.map((row) => row.contentHash).sort()).toEqual([
		"# Prior\nprior active evidence", "# First\nfirst independent evidence",
		"# Second\nsecond independent evidence", "# Third\nthird independent evidence",
	].map((contents) => createHash("sha256").update(contents).digest("hex")).sort());
});

it("retains a recognizable basename in a durable managed import", async () => {
	const app = await makeLayer2Container();
	const source = await writeFixture(app.layout.home, "Notes.md", "# Notes\nmanaged evidence");
	expect((await app.imports.import({ paths: [source] })).items[0]).toMatchObject({ outcome: "imported" });
	const [active] = await app.registry.listActive();
	if (active === undefined) throw new Error("Expected an active document.");
	expect(await readdir(join(app.layout.sourcesDir, active.documentId))).toEqual([expect.stringMatching(/^Notes--.*\.md$/)]);
});

it("consumes a preview bound to the target version and selected input", async () => {
	const app = await makeLayer2Container();
	const first = await writeFixture(app.layout.home, "Guide.md", "original evidence A");
	const second = await writeFixture(app.layout.home, "Other.md", "independent evidence");
	const changed = await writeFixture(app.layout.home, "candidate.md", "candidate evidence B");
	const alias = join(app.layout.home, "alias.md");
	await link(changed, alias);
	await app.imports.import({ paths: [first, second] });
	const [old, other] = await app.registry.listActive();
	expect(old).toBeDefined();
	expect(other).toBeDefined();
	if (!old || !other) throw new Error("Expected two active documents.");
	const stage = vi.spyOn(app.sources, "stageFromOriginal");
	const create = vi.spyOn(app.registry, "createPending");
	const index = vi.spyOn(app.index, "index");
	const embed = vi.spyOn(app.embeddings, "embed");
	const chunk = vi.spyOn(app.chunker, "openSession");
	const { mnemonic } = old;
	const request = { paths: [changed], batchLabel: "Chosen", replacement: { mnemonic: ` ${mnemonic} ` } };
	const expectNoWrites = () => {
		for (const spy of [stage, create, index, embed, chunk]) expect(spy).not.toHaveBeenCalled();
	};
	async function preview() {
		const [item] = (await app.imports.import(request)).items;
		expect(item).toEqual({
			outcome: "replacement_confirmation_required", normalizedName: "guide.md", displayName: "Guide.md",
			mnemonic, previewRef: expect.stringMatching(/^[0-9a-f-]{36}$/),
		});
		if (item?.outcome !== "replacement_confirmation_required") throw new Error("Expected preview.");
		return item.previewRef;
	}
	const confirm = (previewRef: string) => ({ ...request, replacement: { mnemonic, previewRef } });
	async function stale(attempt: ReturnType<typeof confirm>) {
		expect((await app.imports.import(attempt)).items[0]).toMatchObject({
			outcome: "failed", error: { code: "ARCHIVIST_REPLACEMENT_STALE" },
		});
	}
	const superseded = await preview();
	const latest = await preview();
	expect(latest).not.toBe(superseded);
	await stale(confirm(superseded));
	await stale(confirm(randomUUID()));
	await stale({ ...confirm(latest), paths: [alias] });
	await stale(confirm(latest));
	const changedBytes = await preview();
	await writeFile(changed, "candidate evidence C");
	await stale(confirm(changedBytes));
	await writeFile(changed, "candidate evidence B");
	const changedIdentity = await preview();
	await rename(changed, join(app.layout.home, "displaced.md"));
	await writeFile(changed, "candidate evidence B");
	await stale(confirm(changedIdentity));
	const wrongTarget = await preview();
	await stale({ ...confirm(wrongTarget), replacement: { mnemonic: other.mnemonic, previewRef: wrongTarget } });
	const wrongLabel = await preview();
	await stale({ ...confirm(wrongLabel), batchLabel: "Different" });
	const recycledCitation = await preview();
	expectNoWrites();
	expect(await app.registry.listActive()).toEqual([old, other]);

	const independent = app.makeImportService();
	const replace = async (path: string, mnemonic: DocumentMnemonic) => {
		const [item] = (await independent.import({ paths: [path], replacement: { mnemonic } })).items;
		if (item?.outcome !== "replacement_confirmation_required") throw new Error("Expected independent preview.");
		const [result] = (await independent.import({ paths: [path], replacement: { mnemonic, previewRef: item.previewRef } })).items;
		if (result?.outcome !== "imported") throw new Error(`Expected replacement: ${JSON.stringify(result)}`);
		return result.mnemonic;
	};
	const next = await replace(changed, old.mnemonic);
	expect(await replace(first, next)).toBe(old.mnemonic);
	const recycled = await app.registry.getActive(old.documentId);
	expect(recycled?.versionId).not.toBe(old.activeVersionId);
	for (const spy of [stage, create, index, embed, chunk]) spy.mockClear();
	await stale(confirm(recycledCitation));
	expectNoWrites();

	const concurrent = confirm(await preview());
	const attempts = await Promise.all([app.imports.import(concurrent), app.imports.import(concurrent)]);
	expect(attempts.map((report) => report.items[0])).toMatchObject([
		{ outcome: "imported", mnemonic: next },
		{ outcome: "failed", error: { code: "ARCHIVIST_REPLACEMENT_STALE" } },
	]);
	expect(stage).toHaveBeenCalledTimes(1);
	const [beforeClose] = (await app.imports.import({ paths: [first], replacement: { mnemonic: next } })).items;
	if (beforeClose?.outcome !== "replacement_confirmation_required") throw new Error("Expected preview before close.");
	const active = await app.registry.listActive();
	app.index.close();
	app.registry.close();
	const reopened = await createArchivistContainer({ home: app.layout.home, embeddingProvider: app.embeddings, documentChunker: app.chunker });
	try {
		expect((await reopened.imports.import({ paths: [first], replacement: { mnemonic: next, previewRef: beforeClose.previewRef } })).items[0])
			.toMatchObject({ outcome: "failed", error: { code: "ARCHIVIST_REPLACEMENT_STALE" } });
		expect(await reopened.registry.listActive()).toEqual(active);
	} finally {
		await reopened.dispose();
	}
});

it("normalizes a failed early replacement lookup and consumes the reference", async () => {
	const app = await makeLayer2Container();
	await app.seedActive("guide.md", "target evidence");
	const [target] = await app.registry.listActive();
	if (!target) throw new Error("Expected an active target.");
	const path = await writeFixture(app.layout.home, "candidate.md", "replacement evidence");
	const confirmation = await previewReplacement(app.imports, path, target.mnemonic);
	const lookup = vi.spyOn(app.registry, "getActive").mockRejectedValueOnce({
		code: "ARCHIVIST_REGISTRY_ERROR", message: `Registry lookup failed for ${path}`,
	});
	const stage = vi.spyOn(app.sources, "stageFromOriginal");

	await expect(app.imports.import(confirmation)).resolves.toEqual({ items: [{
		normalizedName: "candidate.md", outcome: "failed",
		error: { code: "ARCHIVIST_IMPORT_FAILED", message: "The document import could not be completed." },
	}] });
	await expect(app.imports.import(confirmation)).resolves.toMatchObject({ items: [{
		outcome: "failed", error: { code: "ARCHIVIST_REPLACEMENT_STALE" },
	}] });
	expect(lookup.mock.calls).toEqual([[target.documentId]]);
	expect(stage).not.toHaveBeenCalled();
	expect(await app.registry.listActive()).toEqual([target]);
});

it.each(["missing", "directory"] as const)("reports a %s previewed source as stale and consumes the reference", async (change) => {
	const app = await makeLayer2Container();
	await app.seedActive("guide.md", "target evidence");
	const [target] = await app.registry.listActive();
	if (!target) throw new Error("Expected an active target.");
	const path = await writeFixture(app.layout.home, "candidate.md", "replacement evidence");
	const confirmation = await previewReplacement(app.imports, path, target.mnemonic);
	const displaced = `${path}.original`;
	await rename(path, displaced);
	if (change === "directory") await mkdir(path);

	const stage = vi.spyOn(app.sources, "stageFromOriginal");
	const stale = { items: [{ outcome: "failed", error: { code: "ARCHIVIST_REPLACEMENT_STALE" } }] };
	await expect(app.imports.import(confirmation)).resolves.toMatchObject(stale);
	if (change === "directory") await rmdir(path);
	await rename(displaced, path);
	await expect(app.imports.import(confirmation)).resolves.toMatchObject(stale);
	expect(stage).not.toHaveBeenCalled();
	expect(await app.registry.listActive()).toEqual([target]);
});

it.each([false, true])("reports stale when the confirmed duplicate target changes during verification (rows already verified: %s)", async (verifiedFirst) => {
	const app = await makeLayer2Container();
	const path = await writeFixture(app.layout.home, "guide.md", "target evidence");
	await app.imports.import({ paths: [path] });
	const [target] = await app.registry.listActive();
	if (!target) throw new Error("Expected an active target.");
	const confirmation = await previewReplacement(app.imports, path, target.mnemonic);
	const originalVerify = app.index.verify.bind(app.index);
	vi.spyOn(app.index, "verify").mockImplementationOnce(async (...args) => {
		const verified = verifiedFirst ? await originalVerify(...args) : undefined;
		expect(await app.corpus.remove({ mnemonics: [target.mnemonic], confirmed: true })).toMatchObject({ outcome: "removed" });
		return verified ?? originalVerify(...args);
	});
	const stage = vi.spyOn(app.sources, "stageFromOriginal");
	expect((await app.imports.import(confirmation)).items[0]).toMatchObject({
		outcome: "failed", error: { code: "ARCHIVIST_REPLACEMENT_STALE" },
	});
	expect(stage).not.toHaveBeenCalled();
	expect(await app.registry.listActive()).toEqual([]);
});

it("verifies a different active duplicate before skipping a confirmed replacement", async () => {
	const app = await makeLayer2Container();
	const original = await writeFixture(app.layout.home, "guide.md", "target evidence");
	const duplicate = await writeFixture(app.layout.home, "other.md", "candidate evidence");
	const candidate = await writeFixture(app.layout.home, "changed.md", "candidate evidence");
	await app.imports.import({ paths: [original, duplicate] });
	const active = await app.registry.listActive();
	const [target, winner] = active;
	if (!target || !winner) throw new Error("Expected both documents.");
	const absent = app.mnemonics.fromContentHash(createHash("sha256").update("absent").digest("hex"));
	expect((await app.imports.import({ paths: [candidate], replacement: { mnemonic: absent } })).items[0])
		.toMatchObject({ outcome: "failed", error: { code: "ARCHIVIST_DOCUMENT_UNKNOWN" } });
	const stage = vi.spyOn(app.sources, "stageFromOriginal");
	const verify = vi.spyOn(app.index, "verify");
	expect((await replaceDocument(app.imports, candidate, target.mnemonic)).items[0])
		.toMatchObject({ outcome: "skipped", mnemonic: winner.mnemonic });
	expect(verify).toHaveBeenCalledWith(winner.activeVersionId, expect.any(Array), app.layout.fingerprint);
	await app.index.deleteVersion(winner.activeVersionId);
	expect((await replaceDocument(app.imports, candidate, target.mnemonic)).items[0])
		.toMatchObject({ outcome: "failed", error: { code: "ARCHIVIST_INDEX_VERIFY_MISMATCH" } });
	expect(stage).not.toHaveBeenCalled();
	expect(await app.registry.listActive()).toEqual(active);
});

it.each([
	{ hidden: 1, removed: "target", code: "ARCHIVIST_REPLACEMENT_STALE" },
	{ hidden: 1, removed: "winner", code: "ARCHIVIST_IMPORT_FAILED" },
	{ hidden: 2, removed: "target", code: "ARCHIVIST_REPLACEMENT_STALE" },
	{ hidden: 2, removed: "winner", code: "ARCHIVIST_IMPORT_FAILED" },
] as const)("rechecks the $removed after staged duplicate cleanup (hidden lookups: $hidden)", async ({ hidden, removed, code }) => {
	const app = await makeLayer2Container();
	const original = await writeFixture(app.layout.home, "guide.md", "target evidence");
	const candidate = await writeFixture(app.layout.home, "winner.md", "winning evidence");
	await app.imports.import({ paths: [original, candidate] });
	const [target, winner] = await app.registry.listActive();
	if (!target || !winner) throw new Error("Expected both documents.");
	const lost = removed === "target" ? target : winner;
	const retained = removed === "target" ? winner : target;
	const cleanup = {
		runPending: app.cleanup.runPending.bind(app.cleanup),
		async run(id: string) {
			expect(await app.registry.getCleanup(id)).toMatchObject({ kind: "staged_source", documentId: target!.documentId });
			await app.cleanup.run(id);
			expect(await app.corpus.remove({ mnemonics: [lost.mnemonic], confirmed: true })).toMatchObject({ outcome: "removed" });
		},
	};
	const imports = app.makeImportService({ registry: hideInitialActiveHashLookups(app.registry, hidden), cleanup });
	expect((await replaceDocument(imports, candidate, target.mnemonic)).items[0])
		.toMatchObject({ outcome: "failed", error: { code } });
	expect(await app.registry.listPendingCleanup(25)).toEqual([]);
	expect(await app.registry.listActive()).toEqual([retained]);
});

it("uses the target display name and incoming extension for a replacement", async () => {
	const app = await makeLayer2Container();
	const first = await writeFixture(app.layout.home, "one/Guide.MD", "# Guide\nold");
	const replacement = await writeFixture(app.layout.home, "two/incoming.txt", "Guide with new text evidence");
	await app.imports.import({ paths: [first] });
	const [before] = await app.registry.listManagedActiveVersions();
	if (!before) throw new Error("Expected an active document.");
	const batchLabel = "  Replacement  ";
	const confirmation = await previewReplacement(app.imports, replacement, before.mnemonic, batchLabel);
	expect(await app.registry.listManagedActiveVersions()).toEqual([before]);
	const report = await app.imports.import(confirmation);
	const [active] = await app.registry.listManagedActiveVersions();
	if (active === undefined) throw new Error("Expected an active document.");
	expect(report.items).toEqual([{ normalizedName: "guide.md", mnemonic: active.mnemonic, outcome: "imported" }]);
	expect(active).toMatchObject({ batchLabel, displayName: "Guide.MD", normalizedName: "guide.md", mediaType: "text/plain" });
	expect(await readdir(join(app.layout.sourcesDir, active.documentId))).toEqual([expect.stringMatching(/^Guide--.*\.txt$/)]);
});

it("durably retries staged-source deletion before failing an active duplicate import", async () => {
	const app = await makeLayer2Container();
	const contents = "# Shared\ntrusted active evidence";
	const first = await writeFixture(app.layout.home, "one/first.md", contents);
	const duplicate = await writeFixture(app.layout.home, "two/duplicate.md", contents);
	await app.imports.import({ paths: [first] });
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
	const registry = hideInitialActiveHashLookups(app.registry);
	const cleanup = new CleanupService({ registry, index: app.index, sources });
	const report = await app.makeImportService({ registry, sources, cleanup }).import({
		paths: [duplicate],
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
	await app.imports.import({ paths: [first] });
	const [active] = await app.registry.listActive();
	if (active === undefined) throw new Error("Expected an active document.");
	const dir = join(app.layout.sourcesDir, active.documentId);
	const [name] = await readdir(dir);
	if (name === undefined) throw new Error("Expected managed source.");
	await unlink(join(dir, name));
	const stage = vi.spyOn(app.sources, "stageFromOriginal");
	expect((await app.imports.import({ paths: [alias] })).items[0]).toMatchObject({ outcome: "failed", error: { code: "ARCHIVIST_IMPORT_FAILED" } });
	expect(stage).not.toHaveBeenCalled();
	expect(await app.registry.listPendingCleanup(25)).toEqual([]);
	expect(await app.registry.listActiveVersionIds()).toEqual([active.activeVersionId]);
});

it("fails a cross-name duplicate when the winning managed source is corrupted and retains cleanup ownership", async () => {
	const app = await makeLayer2Container();
	const contents = "# Shared\ncorrupted winning source";
	const first = await writeFixture(app.layout.home, "one/first.md", contents);
	const duplicate = await writeFixture(app.layout.home, "two/duplicate.md", contents);
	await app.imports.import({ paths: [first] });
	const active = (await app.registry.listActive())[0];
	if (active === undefined) throw new Error("Expected an active document.");
	const documentDir = join(app.layout.sourcesDir, active.documentId);
	const [winningSourceName] = await readdir(documentDir);
	if (winningSourceName === undefined) throw new Error("Expected a winning managed source.");
	const corrupted = "corrupted winning managed source";
	await writeFile(join(documentDir, winningSourceName), corrupted);

	const registry = hideInitialActiveHashLookups(app.registry);
	const report = await app.makeImportService({ registry }).import({
		paths: [duplicate],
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
		await app.imports.import({ paths: [first] });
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
		const registry = hideInitialActiveHashLookups(app.registry);
		const cleanup = new CleanupService({ registry, index, sources: app.sources });
		const report = await app.makeImportService({ registry, index, cleanup }).import({
			paths: [duplicate],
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
	await app.imports.import({ paths: [first] });
	const registry = hideInitialActiveHashLookups(failOnce(app.registry, "scheduleStagedSourceCleanup"));
	const cleanup = new CleanupService({ registry, index: app.index, sources: app.sources });

	expect(await app.makeImportService({ registry, cleanup }).import({
		paths: [duplicate],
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
		await app.imports.import({ paths: [first] }),
	).toMatchObject({ items: [{ outcome: "imported", mnemonic: "senso-udell-coarb-3389" }] });
	expect(
		await app.imports.import({ paths: [second] }),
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
	await app.imports.import({ paths: [first] });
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

	const report = await replaceDocument(app.makeImportService({ chunker }), changed, old.mnemonic);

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
	const report = await app.makeImportService({ sources }).import({ paths: [source] });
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

	const report = await app.makeImportService({ sources }).import({ paths: [source] });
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

	const report = await replaceDocument(app.makeImportService({ sources, cleanup: failOnce(app.cleanup, "run") }), source, old.mnemonic);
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
	await app.imports.import({ paths: [first] });
	const old = (await app.registry.listActive())[0];
	if (old === undefined) throw new Error("Expected an active document.");
	const imports = app.makeImportService({
		registry: failOnce(app.registry, "activateReady"),
	});

	const report = await replaceDocument(imports, changed, old.mnemonic);

	expect(report.items[0]).toMatchObject({ outcome: "failed" });
	await expectOldEvidenceToRemain(app, old);
});

it("keeps active names and exact old data when a casing-only replacement fails before activation", async () => {
	const app = await makeLayer2Container();
	const first = await writeFixture(app.layout.home, "one/Guide.MD", "# Guide\nold evidence");
	const changed = await writeFixture(app.layout.home, "two/gUiDe.Md", "# Guide\nnew evidence");
	await app.imports.import({ paths: [first] });
	const old = (await app.registry.listActive())[0];
	if (old === undefined) throw new Error("Expected an active document.");

	const report = await replaceDocument(app.makeImportService({
		registry: failOnce(app.registry, "activateReady"),
	}), changed, old.mnemonic);

	expect(report.items[0]).toMatchObject({ outcome: "failed" });
	expect(await app.registry.getActive(old.documentId)).toMatchObject({
		displayName: "Guide.MD", normalizedName: "guide.md", versionId: old.activeVersionId,
	});
	await expectOldEvidenceToRemain(app, old);
});

it("fails a staged replacement when confirmed removal finishes cleanup first", async () => {
	const app = await makeLayer2Container();
	const first = await writeFixture(app.layout.home, "old/guide.md", "# Guide\nold evidence");
	const changed = await writeFixture(app.layout.home, "new/guide.md", "# Guide\nnew evidence");
	await app.imports.import({ paths: [first] });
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

	const replacing = imports.import(await previewReplacement(imports, changed, active.mnemonic));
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

	await expect(replacing).resolves.toMatchObject({
		items: [{ normalizedName: "guide.md", outcome: "failed", error: { code: "ARCHIVIST_REPLACEMENT_STALE" } }],
	});
	expect(await app.registry.getActive(active.documentId)).toBeUndefined();
});

it("activates once then leaves durable cleanup when immediate cleanup fails", async () => {
	const app = await makeLayer2Container();
	await app.seedActive("guide.md", "# Guide\nold");
	const [old] = await app.registry.listActive();
	if (!old) throw new Error("Expected an active target.");
	const imports = app.makeImportService({
		cleanup: failOnce(app.cleanup, "run"),
	});
	const changed = await writeFixture(app.layout.home, "next/Other.txt", "Guide with new evidence");

	const report = await replaceDocument(imports, changed, old.mnemonic);

	const active = await app.registry.getActive(old.documentId);
	expect(active?.versionId).not.toBe(old.activeVersionId);
	expect(report.items).toEqual([{
		normalizedName: "guide.md",
		mnemonic: active?.mnemonic,
		outcome: "imported",
		cleanupPending: true,
	}]);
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
	await app.imports.import({ paths: [first] });
	const old = (await app.registry.listActive())[0];
	if (old === undefined) throw new Error("Expected an active document.");

	let confirming = false;
	const imports = app.makeImportService({
		registry: failOnce(
			app.registry,
			boundary === "copied" || boundary === "chunking" || boundary === "embedding" || boundary === "indexed"
				? "markState"
				: boundary,
		),
		sources: failOnce(app.sources, boundary, () => confirming),
		embeddings: failOnce(app.embeddings, boundary),
		index: failOnce(app.index, boundary, () => confirming),
	});

	const confirmation = await previewReplacement(imports, changed, old.mnemonic);
	confirming = true;
	const report = await imports.import(confirmation);

	expect(report.items[0]).toMatchObject({ outcome: "failed" });
	await expectOldEvidenceToRemain(app, old);
});

it.each(["chunking", "embedding", "indexed"] as const)(
	"reaches the %s state before injecting its pre-activation failure",
	async (state) => {
		const app = await makeLayer2Container();
		const first = await writeFixture(app.layout.home, "old/guide.md", "# Guide\nold evidence");
		const changed = await writeFixture(app.layout.home, "new/guide.md", "# Guide\nnew evidence");
		await app.imports.import({ paths: [first] });
		const old = (await app.registry.listActive())[0];
		if (old === undefined) throw new Error("Expected an active document.");
		const failure = failStateOnce(app.registry, state);

		const report = await replaceDocument(app.makeImportService({ registry: failure.target }), changed, old.mnemonic);

		expect(failure.reached()).toBe(true);
		expect(report.items[0]).toMatchObject({ outcome: "failed" });
		await expectOldEvidenceToRemain(app, old);
	},
);

it("rejects an actual finalized-source hash mismatch before activation", async () => {
	const app = await makeLayer2Container();
	const first = await writeFixture(app.layout.home, "old/guide.md", "# Guide\nold evidence");
	const changed = await writeFixture(app.layout.home, "new/guide.md", "# Guide\nnew evidence");
	await app.imports.import({ paths: [first] });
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

	const report = await replaceDocument(app.makeImportService({ sources }), changed, old.mnemonic);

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
		await app.imports.import({ paths: [first] });
		const old = (await app.registry.listActive())[0];
		if (old === undefined) throw new Error("Expected an active document.");
		const cleanup = new CleanupService({
			registry: boundary === "finishCleanup" ? failOnce(app.registry, boundary) : app.registry,
			index: boundary === "deleteVersion" ? failOnce(app.index, boundary) : app.index,
			sources: boundary === "discard" ? failOnce(app.sources, boundary) : app.sources,
		});

		const report = await replaceDocument(app.makeImportService({ cleanup }), changed, old.mnemonic);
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

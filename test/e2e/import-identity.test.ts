import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createArchivistContainer, type ArchivistContainer } from "../../src/app/container.js";
import { FixedDocumentChunker } from "../fixtures/fixed-document-chunker.js";
import { CountingFakeEmbeddingProvider, indexedVersionRowCount, makeOfflineContainer, previewReplacement, temporaryDirectory, writeFixture } from "../helpers.js";

async function exerciseIdentity(app: ArchivistContainer, realDocling: boolean) {
	const home = app.layout.home;
	try {
		const firstPath = await writeFixture(home, "one/Notes.md", "# First\nretired evidence apples");
		const secondPath = await writeFixture(home, "two/Notes.md", "# Second\nuntouched evidence bananas");
		const changed = await writeFixture(home, "changed/Other.txt", "replacement evidence cherries");
		expect((await app.imports.import({ paths: [firstPath], batchLabel: "First" })).items[0]?.outcome).toBe("imported");
		expect((await app.imports.import({ paths: [secondPath], batchLabel: "Second" })).items[0]?.outcome).toBe("imported");
		const rows = await app.registry.listActive();
		const first = rows.find((row) => row.batchLabel === "First");
		const second = rows.find((row) => row.batchLabel === "Second");
		if (!first || !second) throw new Error("Expected both independent documents.");
		expect(first.displayName).toBe("Notes.md");
		expect(second.displayName).toBe("Notes.md");
		expect(first.documentId).not.toBe(second.documentId);
		expect(first.mnemonic).not.toBe(second.mnemonic);
		expect(await readFile(join(app.layout.sourcesDir, first.documentId, `${first.activeVersionId}.md`), "utf8")).toContain("retired evidence");
		expect(await readFile(join(app.layout.sourcesDir, second.documentId, `${second.activeVersionId}.md`), "utf8")).toContain("untouched evidence");
		expect(await indexedVersionRowCount(app.layout.lanceDbDir, first.activeVersionId)).toBeGreaterThan(0);
		expect((await app.imports.import(await previewReplacement(app.imports, changed, first.mnemonic, "Revision"))).items[0]?.outcome).toBe("imported");
		const after = await app.registry.listActive();
		const revised = after.find((row) => row.documentId === first.documentId);
		if (!revised) throw new Error("Expected revised document.");
		expect(revised).toMatchObject({ displayName: "Notes.md", batchLabel: "Revision", mediaType: "text/plain" });
		expect(revised.mnemonic).not.toBe(first.mnemonic);
		expect(revised.activeVersionId).not.toBe(first.activeVersionId);
		expect(after.find((row) => row.documentId === second.documentId)).toEqual(second);
		expect(await readdir(join(app.layout.sourcesDir, first.documentId))).toEqual([`${revised.activeVersionId}.txt`]);
		expect(await readFile(join(app.layout.sourcesDir, first.documentId, `${revised.activeVersionId}.txt`), "utf8")).toContain("replacement evidence");
		expect(await readFile(join(app.layout.sourcesDir, second.documentId, `${second.activeVersionId}.md`), "utf8")).toContain("untouched evidence");
		await app.dispose();
		const embeddings = new CountingFakeEmbeddingProvider();
		const reopened = await createArchivistContainer({ home, embeddingProvider: embeddings, ...(realDocling ? {} : { documentChunker: new FixedDocumentChunker() }) });
		try {
			expect(embeddings.calls).toBe(0);
			expect(await reopened.registry.listActive()).toEqual(after);
			expect(await reopened.registry.findActiveByMnemonic(first.mnemonic)).toBeUndefined();
			expect(await reopened.registry.counts()).toEqual({ incompleteVersionCount: 0, pendingCleanupCount: 0 });
			expect(await indexedVersionRowCount(app.layout.lanceDbDir, first.activeVersionId)).toBe(0);
			expect(await indexedVersionRowCount(app.layout.lanceDbDir, revised.activeVersionId)).toBeGreaterThan(0);
			expect(await indexedVersionRowCount(app.layout.lanceDbDir, second.activeVersionId)).toBeGreaterThan(0);
			const result = await reopened.search.search("evidence");
			expect(result.kind).toBe("success");
			expect(result.results).toEqual(expect.arrayContaining([
				expect.objectContaining({ mnemonic: revised.mnemonic, text: expect.stringContaining("replacement evidence") }),
				expect.objectContaining({ mnemonic: second.mnemonic, text: expect.stringContaining("untouched evidence") }),
			]));
			expect(JSON.stringify(result.results)).not.toContain("retired evidence");
			expect(result.results.some((row) => row.mnemonic === first.mnemonic)).toBe(false);
		} finally {
			await reopened.dispose();
		}
	} finally {
		await app.dispose();
	}
}

it("keeps two Notes.md entries independent across import, explicit replacement and reopen", async () => {
	await exerciseIdentity(await makeOfflineContainer(), false);
});

it.skipIf(process.env.ARCHIVIST_TEST_OFFLINE_DOCLING !== "1")("real offline Docling preserves import identity across reopen", async () => {
	const home = await temporaryDirectory();
	const app = await createArchivistContainer({ home, embeddingProvider: new CountingFakeEmbeddingProvider() });
	await exerciseIdentity(app, true);
}, 120_000);

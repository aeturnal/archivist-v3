import { fork } from "node:child_process";
import { once } from "node:events";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import {
	CountingFakeEmbeddingProvider,
	indexedVersionRowCount,
	makeLegacyLayer1Container,
	makeOfflineContainer,
	replaceDocument,
	writeFixture,
} from "../helpers.js";
import { createArchivistContainer } from "../../src/app/container.js";
import { DeterministicFakeEmbeddingProvider } from "../../src/embeddings/fake.js";
import { FixedDocumentChunker } from "../fixtures/fixed-document-chunker.js";

it.each([
	{ state: "embedding", damage: false, activates: false },
	{ state: "indexed", damage: false, activates: true },
	{ state: "indexed", damage: true, activates: false },
])("recovers a killed replacement at $state (damaged: $damage)", async ({ state, damage, activates }) => {
	const app = await makeOfflineContainer();
	const first = await writeFixture(app.layout.home, "one/guide.md", "# Guide\nold evidence");
	const replacement = await writeFixture(app.layout.home, "two/guide.md", "# Guide\nnew evidence");
	expect((await app.imports.import({ paths: [first], batchLabel: "Original" })).items[0]?.outcome).toBe("imported");
	const [old] = await app.registry.listActive();
	if (!old) throw new Error("Expected an active document.");

	const child = fork(fileURLToPath(new URL("../fixtures/interrupted-replacement.ts", import.meta.url)),
		[app.layout.home, replacement, old.mnemonic, state], { execArgv: ["--import", "tsx"] });
	const closed = once(child, "close");
	const checkpoint = AbortSignal.timeout(8_000);
	let versionId: string;
	try {
		const [message] = await Promise.race([
			once(child, "message", { signal: checkpoint }),
			closed.then(([code]) => { throw new Error(`Writer exited before ${state}: ${code}`); }),
		]);
		expect(message).toMatchObject({ state, versionId: expect.any(String) });
		versionId = message.versionId;
		expect(await app.registry.listActive()).toEqual([old]);
		expect(await readFile(join(app.layout.sourcesDir, old.documentId, `${old.activeVersionId}.md`), "utf8"))
			.toContain("old evidence");
		expect(await app.search.search("guide")).toMatchObject({
			kind: "success", results: [{ text: expect.stringContaining("old evidence") }],
		});
	} finally {
		child.kill("SIGKILL");
		await closed;
		await app.dispose();
	}

	const directory = join(app.layout.sourcesDir, old.documentId);
	const staged = `${versionId}.md.staged`;
	expect(await readdir(directory)).toContain(staged);
	expect(await indexedVersionRowCount(app.layout.lanceDbDir, old.activeVersionId)).toBeGreaterThan(0);
	if (state === "indexed") expect(await indexedVersionRowCount(app.layout.lanceDbDir, versionId)).toBeGreaterThan(0);
	else expect(await indexedVersionRowCount(app.layout.lanceDbDir, versionId)).toBe(0);
	if (damage) await writeFile(join(directory, staged), "damaged pending source");

	const embeddingProvider = new CountingFakeEmbeddingProvider();
	const reopened = await createArchivistContainer({
		home: app.layout.home, embeddingProvider, documentChunker: new FixedDocumentChunker(),
	});
	try {
		expect(embeddingProvider.calls).toBe(0);
		const activeVersionId = activates ? versionId : old.activeVersionId;
		expect(await reopened.registry.listActiveVersionIds()).toEqual([activeVersionId]);
		expect(await reopened.registry.listActive()).toMatchObject([{
			documentId: old.documentId, activeVersionId, batchLabel: activates ? "Revision" : "Original",
		}]);
		expect(await reopened.registry.counts()).toEqual({ incompleteVersionCount: 0, pendingCleanupCount: 0 });
		expect(await indexedVersionRowCount(app.layout.lanceDbDir, activates ? old.activeVersionId : versionId)).toBe(0);
		expect(await indexedVersionRowCount(app.layout.lanceDbDir, activeVersionId)).toBeGreaterThan(0);
		expect(await readdir(directory)).toEqual([`${activeVersionId}.md`]);
		const result = await reopened.search.search("What is in the guide?");
		expect(result).toMatchObject({
			kind: "success",
			results: [{ text: expect.stringContaining(activates ? "new evidence" : "old evidence") }],
		});
		expect(JSON.stringify(result.results)).not.toContain(activates ? "old evidence" : "new evidence");
		if (activates) expect(await reopened.registry.findActiveByMnemonic(old.mnemonic)).toBeUndefined();
	} finally {
		await reopened.dispose();
	}
}, 15_000);

it("demonstrates durable Layer 2 lifecycle offline", async () => {
	const embeddings = new DeterministicFakeEmbeddingProvider();
	const app = await makeOfflineContainer({ embeddings });
	const first = await writeFixture(app.layout.home, "one/guide.md", "# Guide\nold evidence");
	await app.imports.import({ paths: [first] });
	const replacement = await writeFixture(app.layout.home, "two/guide.md", "# Guide\nnew evidence");
	const [target] = await app.registry.listActive();
	if (!target) throw new Error("Expected an active target.");
	expect((await replaceDocument(app.imports, replacement, target.mnemonic)).items[0]?.outcome).toBe("imported");
	await app.dispose();
	const restarted = await createArchivistContainer({
		home: app.layout.home,
		embeddingProvider: embeddings,
	});
	try {
		expect((await restarted.health.status()).health).toBe("ready");
		expect(await restarted.search.search("new evidence")).toMatchObject({
			kind: "success", results: [{ text: expect.stringContaining("new evidence") }],
		});

		const legacy = await makeLegacyLayer1Container();
		await legacy.seedLegacyActive("legacy.md", "# Legacy\nlegacy");
		expect((await legacy.search.search("legacy")).kind).toBe("retrieval_error");
		const legacyFingerprint = await legacy.index.readFingerprint();
		const rebuild = await legacy.corpus.rebuild({ confirmed: true });
		if (process.platform === "win32") {
			expect(rebuild.outcome).toBe("failed");
			expect(await legacy.index.readFingerprint()).toEqual(legacyFingerprint);
		} else {
			expect(rebuild.outcome).toBe("rebuilt");
			expect((await legacy.health.status()).health).toBe("ready");
		}

		const active = (await restarted.registry.listActive())[0];
		if (active === undefined) throw new Error("Expected an active document.");
		await restarted.corpus.remove({ mnemonics: [active.mnemonic], confirmed: true });
		expect(await restarted.registry.listActive()).toEqual([]);
	} finally {
		await restarted.dispose();
	}
});

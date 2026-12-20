import { expect, it } from "vitest";
import {
	makeLegacyLayer1Container,
	makeOfflineContainer,
	writeFixture,
} from "../helpers.js";
import { createArchivistContainer } from "../../src/app/container.js";
import { DeterministicFakeEmbeddingProvider } from "../../src/embeddings/fake.js";

async function seedLegacyNeverActive(
	app: Awaited<ReturnType<typeof makeLegacyLayer1Container>>,
): Promise<{ readonly documentId: string; readonly versionId: string }> {
	const original = await writeFixture(app.layout.home, "interrupted.md", "# Interrupted\nlegacy residue");
	const copy = await app.sources.stageFromOriginal({
		originalPath: original,
		documentId: "doc_legacy_incomplete",
		versionId: "ver_legacy_incomplete",
		mediaType: "text/markdown",
	});
	await app.registry.createPending({
		documentId: copy.documentId,
		versionId: copy.versionId,
		mnemonic: `mnemonic_${copy.versionId}`,
		normalizedName: "interrupted.md",
		displayName: "interrupted.md",
		contentHash: copy.contentHash,
		mediaType: copy.mediaType,
		expectedChunkCount: 0,
		indexFingerprint: (await app.registry.readFingerprint()).value,
	});
	await app.registry.markState(copy.versionId, "copied");
	return copy;
}


it("demonstrates durable Layer 2 lifecycle offline", async () => {
	const embeddings = new DeterministicFakeEmbeddingProvider();
	const app = await makeOfflineContainer({ embeddings });
	const first = await writeFixture(app.layout.home, "one/guide.md", "# Guide\nold evidence");
	await app.imports.import({ paths: [first], confirmReplacement: false });
	const replacement = await writeFixture(app.layout.home, "two/guide.md", "# Guide\nnew evidence");
	await app.imports.import({ paths: [replacement], confirmReplacement: true });
	const restarted = await createArchivistContainer({
		home: app.layout.home,
		embeddingProvider: embeddings,
	});
	try {
		expect((await restarted.health.status()).health).toBe("ready");
		expect((await restarted.search.search("new evidence")).kind).toBe("success");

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

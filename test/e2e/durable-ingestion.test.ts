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

it("rebuilds a blocked v1 corpus after previewing and cleaning a never-active legacy attempt", async () => {
	const legacy = await makeLegacyLayer1Container();
	expect(await legacy.health.status()).toEqual({
		health: "blocked",
		incompleteVersionCount: 0,
		pendingCleanupCount: 0,
		codes: ["ARCHIVIST_REBUILD_REQUIRED"],
	});
	await legacy.seedLegacyActive("legacy.md", "# Legacy\nsearchable rebuilt evidence");
	const interrupted = await seedLegacyNeverActive(legacy);

	expect(await legacy.health.status()).toMatchObject({
		health: "blocked",
		incompleteVersionCount: 1,
		codes: ["ARCHIVIST_REBUILD_REQUIRED"],
	});
	expect((await legacy.search.search("searchable rebuilt evidence")).kind).toBe("retrieval_error");
	expect(await legacy.corpus.rebuild({ confirmed: false })).toEqual({
		outcome: "confirmation_required",
		documentCount: 1,
		errors: [],
		legacyIncompleteCount: 1,
		legacyIncompleteWarning: true,
	});

	expect(await legacy.corpus.rebuild({ confirmed: true })).toEqual({
		outcome: "rebuilt",
		documentCount: 1,
		errors: [],
		legacyIncompleteCount: 1,
	});
	expect(await legacy.sources.exists(interrupted.documentId, interrupted.versionId)).toBe(false);
	expect(await legacy.registry.counts()).toEqual({
		incompleteVersionCount: 0,
		pendingCleanupCount: 0,
	});
	expect(await legacy.registry.readFingerprint()).toMatchObject({ schemaVersion: 2 });
	expect(await legacy.search.search("searchable rebuilt evidence")).toMatchObject({
		kind: "success",
		results: [expect.objectContaining({ text: "# Legacy\nsearchable rebuilt evidence" })],
	});
});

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
		await legacy.corpus.rebuild({ confirmed: true });
		expect((await legacy.health.status()).health).toBe("ready");

		const active = (await restarted.registry.listActive())[0];
		if (active === undefined) throw new Error("Expected an active document.");
		await restarted.corpus.remove({ documentIds: [active.documentId], confirmed: true });
		expect(await restarted.registry.listActive()).toEqual([]);
	} finally {
		await restarted.dispose();
	}
});

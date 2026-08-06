import { expect, it } from "vitest";
import { createLayer2Fingerprint } from "../../src/config/fingerprint.js";
import { CorpusAdminService } from "../../src/documents/corpus-admin-service.js";
import { DeterministicFakeEmbeddingProvider } from "../../src/embeddings/fake.js";
import type { LanceChunkIndex } from "../../src/storage/lance-index.js";
import type { CorpusAdminServiceLike } from "../../src/domain/contracts.js";
import {
	CountingFakeEmbeddingProvider,
	makeLayer2Container,
	makeLegacyLayer1Container,
} from "../helpers.js";

type CorpusContainer = {
	readonly corpus: CorpusAdminServiceLike;
};

it("does nothing before removal confirmation", async () => {
	const app = await makeLayer2Container();
	await app.seedActive("guide.md", "# Guide\ntext");
	const active = (await app.registry.listActive())[0];
	if (active === undefined) throw new Error("Expected an active document.");
	const beforeRows = await app.index.verify(
		active.activeVersionId,
		await app.registry.expectedChunks(active.activeVersionId),
		app.layout.fingerprint,
	);

	const report = await (app as unknown as CorpusContainer).corpus.remove({
		documentIds: [active.documentId],
		confirmed: false,
	});

	expect(report).toMatchObject({ outcome: "confirmation_required", documentCount: 1 });
	expect((await app.registry.getActive(active.documentId))?.versionId).toBe(active.activeVersionId);
	expect(await app.index.verify(
		active.activeVersionId,
		await app.registry.expectedChunks(active.activeVersionId),
		app.layout.fingerprint,
	)).toEqual(beforeRows);
});

it("does not spend on an unconfirmed rebuild", async () => {
	const embeddings = new CountingFakeEmbeddingProvider();
	const app = await makeLegacyLayer1Container({ embeddings });
	const beforeFingerprint = await app.registry.readFingerprint();

	const report = await (app as unknown as CorpusContainer).corpus.rebuild({ confirmed: false });

	expect(report).toMatchObject({ outcome: "confirmation_required", documentCount: 0 });
	expect(embeddings.calls).toBe(0);
	expect(await app.registry.readFingerprint()).toEqual(beforeFingerprint);
});

it("uses only the active document count for an unconfirmed rebuild", async () => {
	const app = await makeLegacyLayer1Container();
	const corpus = new CorpusAdminService({
		layout: app.layout,
		registry: new Proxy(app.registry, {
			get(target, property, receiver) {
				if (property === "listActive") {
					return async () => { throw new Error("preview must not read document details"); };
				}
				return Reflect.get(target, property, receiver);
			},
		}),
		index: (app as unknown as { readonly index: LanceChunkIndex }).index,
		sources: app.sources,
		embeddings: new DeterministicFakeEmbeddingProvider(),
		health: app.health,
		cleanup: app.cleanup,
	});

	expect(await corpus.rebuild({ confirmed: false })).toEqual({
		outcome: "confirmation_required",
		documentCount: 0,
		errors: [],
	});
});

it("inactivates removal before idempotent source and vector cleanup", async () => {
	const app = await makeLayer2Container();
	await app.seedActive("guide.md", "# Guide\ntext");
	const active = (await app.registry.listActive())[0];
	if (active === undefined) throw new Error("Expected an active document.");

	const report = await app.corpus.remove({
		documentIds: [active.documentId],
		confirmed: true,
	});

	expect(report).toMatchObject({ outcome: "removed", documentCount: 1 });
	expect(await app.registry.getActive(active.documentId)).toBeUndefined();
	expect((await app.registry.counts()).pendingCleanupCount).toBe(0);
	expect(await app.sources.exists(active.documentId, active.activeVersionId)).toBe(false);
});

it("rebuilds an empty legacy corpus in place", async () => {
	const app = await makeLegacyLayer1Container();

	const report = await app.corpus.rebuild({ confirmed: true });

	expect(report).toMatchObject({ outcome: "rebuilt", documentCount: 0 });
	expect(await app.registry.readFingerprint()).toEqual(createLayer2Fingerprint());
	expect(await app.health.status()).toMatchObject({ health: "ready" });
});

it("reports the rebuild fence while target metadata differs", async () => {
	const app = await makeLegacyLayer1Container();
	await app.registry.beginRebuild(createLayer2Fingerprint());
	await (app as unknown as { readonly index: { resetForConfirmedRebuild: (fingerprint: ReturnType<typeof createLayer2Fingerprint>) => Promise<void> } }).index
		.resetForConfirmedRebuild(createLayer2Fingerprint());

	expect(await app.health.status()).toEqual({
		health: "blocked",
		incompleteVersionCount: 0,
		pendingCleanupCount: 0,
		codes: ["ARCHIVIST_REBUILD_IN_PROGRESS"],
	});
});

it("rebuilds the one target from managed sources and becomes exact v2", async () => {
	const app = await makeLegacyLayer1Container();
	const active = await app.seedLegacyActive(
		"guide.md",
		"# Guide\n| A | B |\n| --- | --- |\n| one | two |",
	);

	const report = await app.corpus.rebuild({ confirmed: true });

	expect(report).toMatchObject({ outcome: "rebuilt", documentCount: 1 });
	expect((await app.registry.getActive(active.documentId))?.versionId).toBe(active.versionId);
	expect(await app.registry.readFingerprint()).toEqual(createLayer2Fingerprint());
	expect(await app.health.status()).toEqual({
		health: "ready",
		incompleteVersionCount: 0,
		pendingCleanupCount: 0,
		codes: [],
	});
});

it("keeps a failed rebuild blocked until a fresh confirmation restarts from managed sources", async () => {
	const app = await makeLegacyLayer1Container();
	const active = await app.seedLegacyActive("guide.md", "# Guide\ntext");
	let fail = true;
	const corpus = new CorpusAdminService({
		layout: app.layout,
		registry: app.registry,
		index: (app as unknown as { readonly index: LanceChunkIndex }).index,
		sources: {
			async readFinal(documentId, versionId) {
				if (fail) {
					fail = false;
					throw new Error("injected managed-source read failure");
				}
				return app.sources.readFinal(documentId, versionId);
			},
		},
		embeddings: new DeterministicFakeEmbeddingProvider(),
		health: app.health,
		cleanup: app.cleanup,
	});

	expect(await corpus.rebuild({ confirmed: true })).toMatchObject({ outcome: "failed" });
	expect(await app.registry.readRebuildOperation()).toMatchObject({
		state: "failed",
		stableErrorCode: "ARCHIVIST_REBUILD_FAILED",
	});
	expect(await app.sources.exists(active.documentId, active.versionId)).toBe(true);
	expect(await app.health.status()).toMatchObject({ health: "blocked" });
	expect(await app.corpus.rebuild({ confirmed: true })).toMatchObject({
		outcome: "rebuilt",
		documentCount: 1,
	});
});

it.each([
	{ documentIds: [], confirmed: true },
	{ documentIds: ["doc_duplicate", "doc_duplicate"], confirmed: true },
	{ documentIds: ["doc_unknown"], confirmed: true },
	{ documentIds: Array.from({ length: 51 }, (_, index) => `doc_${index}`), confirmed: true },
])("rejects invalid removal input before mutation", async (request) => {
	const app = await makeLayer2Container();
	await app.seedActive("guide.md", "# Guide\ntext");
	const active = (await app.registry.listActive())[0];
	if (active === undefined) throw new Error("Expected an active document.");

	const report = await app.corpus.remove(request as never);

	expect(report).toMatchObject({ outcome: "failed", documentCount: 0 });
	expect((await app.registry.getActive(active.documentId))?.versionId).toBe(active.activeVersionId);
});

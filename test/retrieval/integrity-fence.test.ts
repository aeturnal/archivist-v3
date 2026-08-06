import { expect, it, vi } from "vitest";
import { QUERY_LIMITS, type VectorHit } from "../../src/domain/contracts.js";
import { RunEvidenceStore } from "../../src/evidence/run-store.js";
import { SearchService } from "../../src/retrieval/search-service.js";
import { LanceChunkIndex } from "../../src/storage/lance-index.js";
import { ProcessTraceStore } from "../../src/trace/trace.js";
import {
	CountingFakeEmbeddingProvider,
	makeLayer2Container,
	makeLegacyLayer1Container,
} from "../helpers.js";

it("starts a run and trace before blocked preflight without provider or index work", async () => {
	const embeddings = new CountingFakeEmbeddingProvider();
	const app = await makeLegacyLayer1Container({ embeddings });
	const vectorSearch = vi.spyOn(LanceChunkIndex.prototype, "search");
	try {
		const response = await app.search.search("private question");

		expect(response).toMatchObject({
			kind: "retrieval_error",
			queryRunId: expect.any(String),
			results: [],
			error: { code: "ARCHIVIST_REBUILD_REQUIRED" },
		});
		expect(app.traces.get(response.queryRunId)?.events.at(-1)).toMatchObject({
			type: "search_failed",
		});
		expect(embeddings.calls).toBe(0);
		expect(vectorSearch).not.toHaveBeenCalled();
	} finally {
		vectorSearch.mockRestore();
	}
});

it("issues no partial evidence when one bounded active candidate fails verification", async () => {
	const app = await makeLayer2Container();
	await app.seedActive("good.md", "# Good\nshared search text");
	await app.seedActive("bad.md", "# Bad\nshared search text");
	const [vector] = await app.embeddings.embed(["shared search text"]);
	if (vector === undefined) throw new Error("Expected a query vector.");
	const staleHits = await app.index.search(vector, QUERY_LIMITS.candidates);
	const bad = (await app.registry.listActive()).find(
		(version) => version.displayName === "bad.md",
	);
	if (bad === undefined) throw new Error("Expected the bad active version.");
	if (!staleHits.some((hit) => hit.versionId === bad.activeVersionId)) {
		throw new Error("Expected a bad candidate hit.");
	}
	await app.index.deleteVersion(bad.activeVersionId);

	const evidence = new RunEvidenceStore();
	const traces = new ProcessTraceStore();
	let issued = 0;
	const search = new SearchService({
		registry: app.registry,
		embeddings: app.embeddings,
		index: {
			assertFingerprint: app.index.assertFingerprint.bind(app.index),
			verify: app.index.verify.bind(app.index),
			search: async () => staleHits as readonly VectorHit[],
		},
		health: app.health,
		evidence: {
			begin: evidence.begin.bind(evidence),
			issue(queryRunId, hit, displayName) {
				issued += 1;
				return evidence.issue(queryRunId, hit, displayName);
			},
		},
		traces,
		fingerprint: app.layout.fingerprint,
	});

	const response = await search.search("shared search text");

	expect(response).toMatchObject({ kind: "retrieval_error", results: [] });
	expect(issued).toBe(0);
});

it("looks up and verifies no more than 12 candidate versions", async () => {
	const app = await makeLayer2Container();
	await app.seedActive("source.md", "# Source\ncandidate limit search text");
	const [vector] = await app.embeddings.embed(["candidate limit search text"]);
	if (vector === undefined) throw new Error("Expected a query vector.");
	const [baseHit] = await app.index.search(vector, QUERY_LIMITS.candidates);
	const [baseSummary] = await app.registry.listActive();
	if (baseHit === undefined || baseSummary === undefined) {
		throw new Error("Expected an indexed active source.");
	}
	const hits = Array.from({ length: QUERY_LIMITS.candidates + 1 }, (_, index) => ({
		...baseHit,
		rowId: `row_candidate_${index}`,
		versionId: `ver_candidate_${index}`,
		chunkId: `chunk_candidate_${index}`,
		text: `candidate evidence ${index}`,
	})) as readonly VectorHit[];
	const lookedUp: string[][] = [];
	const verified: string[] = [];
	const search = new SearchService({
		registry: {
			getActiveByVersionIds: async (versionIds) => {
				lookedUp.push([...versionIds]);
				return versionIds.map((activeVersionId, index) => ({
					...baseSummary,
					activeVersionId,
					displayName: `candidate-${index}.md`,
				}));
			},
			expectedChunks: async (versionId) => [{
				chunkId: `chunk_${versionId}`,
				rowId: `row_${versionId}`,
			}],
		},
		embeddings: app.embeddings,
		index: {
			search: async () => hits,
			verify: async (versionId, expected) => {
				verified.push(versionId);
				return {
					versionId,
					expectedChunkCount: expected.length,
					actualChunkCount: expected.length,
				};
			},
		},
		health: app.health,
		evidence: new RunEvidenceStore(),
		traces: new ProcessTraceStore(),
		fingerprint: app.layout.fingerprint,
	});

	const response = await search.search("candidate limit search text");

	expect(response).toMatchObject({ kind: "success" });
	expect(lookedUp).toEqual([hits.slice(0, QUERY_LIMITS.candidates).map((hit) => hit.versionId)]);
	expect(verified).toEqual(hits.slice(0, QUERY_LIMITS.candidates).map((hit) => hit.versionId));
});

it("permits verified active-ready search while health is recovering", async () => {
	const app = await makeLayer2Container();
	await app.seedActive("ready.md", "# Ready\nrecovering corpus search text");
	const preflightSearch = vi.fn(async () => ({
		health: "recovering" as const,
		incompleteVersionCount: 1,
		pendingCleanupCount: 0,
		codes: ["ARCHIVIST_RECOVERY_PENDING"] as const,
	}));
	const evidence = new RunEvidenceStore();
	const search = new SearchService({
		registry: app.registry,
		embeddings: app.embeddings,
		index: app.index,
		health: { preflightSearch },
		evidence,
		traces: new ProcessTraceStore(),
		fingerprint: app.layout.fingerprint,
	});

	const response = await search.search("recovering corpus search text");

	expect(response).toMatchObject({ kind: "success", results: [expect.any(Object)] });
	expect(preflightSearch).toHaveBeenCalledTimes(1);
});

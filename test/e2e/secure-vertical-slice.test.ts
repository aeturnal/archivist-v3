import { expect, it } from "vitest";
import { makeOfflineContainer, writeFixture } from "../helpers.js";

it("imports, searches, rereads, and publishes a grounded answer offline", async () => {
	const app = await makeOfflineContainer();
	const source = await writeFixture(
		app.layout.home,
		"input/handbook.md",
		"# Handbook\nArchivist requires exact evidence.",
	);

	const imported = await app.imports.import({
		paths: [source],
		confirmReplacement: false,
	});
	expect(imported.items).toHaveLength(1);
	expect(imported.items[0]?.outcome).toBe("imported");
	expect(await app.registry.listActive()).toMatchObject([
		{ displayName: "handbook.md", chunkCount: 1 },
	]);

	const search = await app.search.search("What does Archivist require?");
	expect(search.kind).toBe("success");
	if (search.kind !== "success") throw new Error("Expected successful offline search.");
	expect(search.results).toHaveLength(1);
	const result = search.results[0];
	if (result === undefined) throw new Error("Expected issued evidence.");
	const evidence = await app.evidence.read(search.queryRunId, result.evidenceId);
	expect(evidence.text).toContain("Archivist requires exact evidence.");

	const published = await app.answers.submit({
		searches: [search],
		answer: {
			status: "grounded",
			limitations: [],
			sections: [{
				heading: "Answer",
				claims: [{
					text: "Archivist requires exact evidence.",
					citations: [{
						evidenceId: evidence.evidenceId,
						quote: "# Handbook\nArchivist requires exact evidence.",
					}],
				}],
			}],
		},
	});

	expect(published.status).toBe("grounded");
	expect(published.rendered).toContain(`[${result.mnemonic}]`);
	expect(published.rendered).not.toContain("Source:");
	const trace = app.traces.get(search.queryRunId);
	expect(trace?.status).toBeUndefined();
	expect(trace?.events.map((event) => event.type)).toEqual(["search_completed"]);
});

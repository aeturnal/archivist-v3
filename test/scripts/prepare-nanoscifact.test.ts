import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { temporaryDirectory } from "../helpers.js";
import { prepareNanoSciFact } from "../../scripts/prepare-nanoscifact.mjs";

it("writes source-only Markdown, mappings, qrels, and bounded batches", async () => {
	const root = join(await temporaryDirectory(), "nanoscifact");
	await prepareNanoSciFact({
		destination: root,
		corpusRows: [
			{ _id: "10", text: "First abstract." },
			{ _id: "2", text: "Second abstract.\n\n" },
			{ _id: "30", text: "Third abstract." },
		],
		queryRows: [{ _id: "q1", text: "A scientific claim" }],
		qrelRows: [{ "query-id": "q1", "corpus-id": "10" }],
		expectedCounts: { corpus: 3, queries: 1, qrels: 1 },
		batchSize: 2,
	});

	expect(await readdir(join(root, "corpus"))).toHaveLength(3);
	expect(await readFile(join(root, "corpus", "10.md"), "utf8")).toBe("First abstract.\n");
	expect(await readFile(join(root, "corpus", "2.md"), "utf8")).toBe("Second abstract.\n");
	const generatedReadme = await readFile(join(root, "README.md"), "utf8");
	expect(generatedReadme).toContain(
		"Run this command from the repository root:\n\n```sh\nnode scripts/prepare-nanoscifact.mjs\n```",
	);
	expect(generatedReadme).not.toContain(process.cwd());

	const manifest = (await readFile(join(root, "manifest.jsonl"), "utf8"))
		.trim().split("\n").map((line) => JSON.parse(line));
	expect(manifest).toContainEqual({ source_id: "10", path: "corpus/10.md" });

	const plan = JSON.parse(await readFile(join(root, "import-batches.json"), "utf8"));
	expect(plan.batches.map((batch: { paths: string[] }) => batch.paths.length)).toEqual([2, 1]);
});

it("rejects dangling qrels without publishing a destination", async () => {
	const root = join(await temporaryDirectory(), "nanoscifact");
	await expect(prepareNanoSciFact({
		destination: root,
		corpusRows: [{ _id: "10", text: "Abstract." }],
		queryRows: [{ _id: "q1", text: "Claim" }],
		qrelRows: [{ "query-id": "q1", "corpus-id": "missing" }],
		expectedCounts: { corpus: 1, queries: 1, qrels: 1 },
		batchSize: 250,
	})).rejects.toThrow("Unknown qrel corpus ID: missing");
	await expect(readdir(root)).rejects.toMatchObject({ code: "ENOENT" });
});

it("leaves a pre-existing temporary-looking sibling untouched", async () => {
	const root = join(await temporaryDirectory(), "nanoscifact");
	const sibling = `${root}.tmp-${process.pid}`;
	await writeFile(sibling, "pre-existing sibling", "utf8");

	await prepareNanoSciFact({
		destination: root,
		corpusRows: [{ _id: "10", text: "Abstract." }],
		queryRows: [{ _id: "q1", text: "Claim" }],
		qrelRows: [{ "query-id": "q1", "corpus-id": "10" }],
		expectedCounts: { corpus: 1, queries: 1, qrels: 1 },
		batchSize: 250,
	});

	expect(await readFile(sibling, "utf8")).toBe("pre-existing sibling");
	expect(await readFile(join(root, "corpus", "10.md"), "utf8")).toBe("Abstract.\n");
});

it("leaves an existing completed destination untouched", async () => {
	const root = join(await temporaryDirectory(), "nanoscifact");
	await writeFile(root, "completed destination", "utf8");

	await expect(prepareNanoSciFact({
		destination: root,
		corpusRows: [{ _id: "10", text: "Abstract." }],
		queryRows: [{ _id: "q1", text: "Claim" }],
		qrelRows: [{ "query-id": "q1", "corpus-id": "10" }],
		expectedCounts: { corpus: 1, queries: 1, qrels: 1 },
		batchSize: 250,
	})).rejects.toThrow(`Destination already exists: ${root}`);

	expect(await readFile(root, "utf8")).toBe("completed destination");
});

it("rejects case-insensitive filename collisions", async () => {
	const root = join(await temporaryDirectory(), "nanoscifact");
	await expect(prepareNanoSciFact({
		destination: root,
		corpusRows: [
			{ _id: "A", text: "First." },
			{ _id: "a", text: "Second." },
		],
		queryRows: [{ _id: "q1", text: "Claim" }],
		qrelRows: [{ "query-id": "q1", "corpus-id": "A" }],
		expectedCounts: { corpus: 2, queries: 1, qrels: 1 },
		batchSize: 250,
	})).rejects.toThrow("Filename collision");
});

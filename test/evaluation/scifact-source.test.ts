import { mkdir, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { temporaryDirectory } from "../helpers.js";
import {
	loadSciFactCorpus,
	loadSciFactSplit,
	parseSciFactSplit,
} from "../../src/evaluation/scifact-source.js";

const manifestText = [
	'{"source_id":"10","path":"corpus/10.md"}',
	'{"source_id":"2","path":"corpus/2.md"}',
	'{"source_id":"30","path":"corpus/30.md"}',
].join("\n") + "\n";

const queriesText = [
	'{"query_id":"1","text":"Supported claim"}',
	'{"query_id":"2","text":"No evidence claim"}',
].join("\n") + "\n";

const qrelsText = [
	'{"query_id":"1","corpus_id":"10"}',
	'{"query_id":"1","corpus_id":"30"}',
	'{"query_id":"1","corpus_id":"2"}',
].join("\n") + "\n";

async function writeFixture(root: string, {
	manifest = manifestText,
	queries = queriesText,
	qrels = qrelsText,
	batches,
	batchNumbers,
	batchSize = 2,
}: {
	manifest?: string;
	queries?: string;
	qrels?: string;
	batches?: readonly (readonly string[])[];
	batchNumbers?: readonly number[];
	batchSize?: number;
} = {}) {
	const corpusDirectory = join(root, "corpus");
	const splitDirectory = join(root, "eval", "smoke");
	await mkdir(corpusDirectory, { recursive: true });
	await mkdir(splitDirectory, { recursive: true });
	await Promise.all([
		writeFile(join(corpusDirectory, "2.md"), "Second document.\n", "utf8"),
		writeFile(join(corpusDirectory, "10.md"), "Tenth document.\n", "utf8"),
		writeFile(join(corpusDirectory, "30.md"), "Thirtieth document.\n", "utf8"),
		writeFile(join(root, "manifest.jsonl"), manifest, "utf8"),
		writeFile(join(splitDirectory, "queries.jsonl"), queries, "utf8"),
		writeFile(join(splitDirectory, "qrels.jsonl"), qrels, "utf8"),
	]);
	const paths = batches ?? [[
		join(root, "corpus", "10.md"),
		join(root, "corpus", "2.md"),
	], [join(root, "corpus", "30.md")]];
	await writeFile(join(root, "import-batches.json"), `${JSON.stringify({
		batch_size: batchSize,
		batches: paths.map((batch, index) => ({ number: batchNumbers?.[index] ?? index + 1, paths: batch })),
	}, null, 2)}\n`, "utf8");
}

it("loads a validated corpus and smoke split with canonical IDs and hashes", async () => {
	const root = join(await temporaryDirectory(), "scifact");
	await writeFixture(root);

	const corpus = await loadSciFactCorpus(root);
	const split = await loadSciFactSplit(corpus, "smoke");

	expect(corpus.root).toBe(root);
	expect(corpus.documents).toEqual([
		{
			sourceId: "2",
			normalizedName: "2.md",
			absolutePath: join(root, "corpus", "2.md"),
			contentHash: "4a24297a67535a112bbda5d81bd2ba126423b5d2ed9e8b3470ee8cb3f2ae83c1",
		},
		{
			sourceId: "10",
			normalizedName: "10.md",
			absolutePath: join(root, "corpus", "10.md"),
			contentHash: "5239c0fcf2850638362647af76735e52e641af313afb011f92c4a0ba72bb9c8b",
		},
		{
			sourceId: "30",
			normalizedName: "30.md",
			absolutePath: join(root, "corpus", "30.md"),
			contentHash: "18cb30cfdd6849da76bf30d674c4fd1c6370462b40dc135152f0ee8e3433b255",
		},
	]);
	expect(corpus.batches).toEqual([
		[join(root, "corpus", "10.md"), join(root, "corpus", "2.md")],
		[join(root, "corpus", "30.md")],
	]);
	expect(corpus.manifestSha256).toBe("76596fbbc80f337f8bb2f3ec8dc29a1409d38243e69beda71302a4a11fbecefa");
	expect(split).toEqual({
		split: "smoke",
		queries: [
			{ queryId: "1", text: "Supported claim", relevantDocumentIds: ["2", "10", "30"] },
			{ queryId: "2", text: "No evidence claim", relevantDocumentIds: [] },
		],
		queriesSha256: "f607b685b2c5ddfc0d6fc4bd74419f453e3f7f78fbb90c2e2754042330a8fe1c",
		qrelsSha256: "1feb76a62d242240c213fe6194b74e862112d0fb2cb4018731f6ff325956d8b2",
	});
});

it("rejects unsupported split names", () => {
	expect(() => parseSciFactSplit("development")).toThrow();
});

it("rejects duplicate manifest IDs", async () => {
	const root = join(await temporaryDirectory(), "scifact");
	await writeFixture(root, {
		manifest: `${manifestText}{"source_id":"2","path":"corpus/2.md"}\n`,
	});

	await expect(loadSciFactCorpus(root)).rejects.toThrow();
});

it("rejects malformed manifest paths", async () => {
	const root = join(await temporaryDirectory(), "scifact");
	await writeFixture(root, {
		manifest: manifestText.replace("corpus/10.md", "corpus/other.md"),
	});

	await expect(loadSciFactCorpus(root)).rejects.toThrow();
});

it.each(["02", "9007199254740993"])("rejects invalid manifest source ID %s", async (sourceId) => {
	const root = join(await temporaryDirectory(), "scifact");
	await writeFixture(root, {
		manifest: manifestText
			.replace('"source_id":"10"', `"source_id":"${sourceId}"`)
			.replace("corpus/10.md", `corpus/${sourceId}.md`),
		batches: [[join(root, "corpus", `${sourceId}.md`), join(root, "corpus", "2.md")], [
			join(root, "corpus", "30.md"),
		]],
	});
	await writeFile(join(root, "corpus", `${sourceId}.md`), "Invalid ID fixture.\n", "utf8");

	await expect(loadSciFactCorpus(root)).rejects.toThrow(`Invalid manifest source ID: ${sourceId}.`);
});

it.each([
	{ batchNumbers: [1.5, 2], label: "malformed" },
	{ batchNumbers: [1, 3], label: "non-contiguous" },
])("rejects $label batch numbering", async ({ batchNumbers }) => {
	const root = join(await temporaryDirectory(), "scifact");
	await writeFixture(root, { batchNumbers });

	await expect(loadSciFactCorpus(root)).rejects.toThrow("Invalid batch number.");
});

it("rejects an empty batch list", async () => {
	const root = join(await temporaryDirectory(), "scifact");
	await writeFixture(root, { batches: [] });

	await expect(loadSciFactCorpus(root)).rejects.toThrow("Batches cannot be empty.");
});

it("rejects empty batches", async () => {
	const root = join(await temporaryDirectory(), "scifact");
	await writeFixture(root, {
		batches: [
			[join(root, "corpus", "10.md"), join(root, "corpus", "2.md")],
			[],
			[join(root, "corpus", "30.md")],
		],
	});

	await expect(loadSciFactCorpus(root)).rejects.toThrow("Batch paths cannot be empty.");
});

it.each([0, 1.5, 251, Number.MAX_SAFE_INTEGER + 1])(
	"rejects invalid declared batch size %s",
	async (batchSize) => {
		const root = join(await temporaryDirectory(), "scifact");
		await writeFixture(root, { batchSize });

		await expect(loadSciFactCorpus(root)).rejects.toThrow("Invalid batch size.");
	},
);

it("rejects a group larger than its declared batch size", async () => {
	const root = join(await temporaryDirectory(), "scifact");
	await writeFixture(root, { batchSize: 1 });

	await expect(loadSciFactCorpus(root)).rejects.toThrow("Batch exceeds declared batch size.");
});

it("rejects a group larger than Archivist's 250-file maximum", async () => {
	const root = join(await temporaryDirectory(), "scifact");
	const sourceIds = Array.from({ length: 251 }, (_, index) => String(index + 1));
	await writeFixture(root, {
		manifest: `${sourceIds.map((sourceId) => `{"source_id":"${sourceId}","path":"corpus/${sourceId}.md"}`).join("\n")}\n`,
		batchSize: 250,
		batches: [sourceIds.map((sourceId) => join(root, "corpus", `${sourceId}.md`))],
	});
	await Promise.all(sourceIds.map((sourceId) => writeFile(join(root, "corpus", `${sourceId}.md`), "x", "utf8")));

	await expect(loadSciFactCorpus(root)).rejects.toThrow("Batch exceeds 250-file maximum.");
});

it("rejects a group above 100 MiB before setup or import", async () => {
	const root = join(await temporaryDirectory(), "scifact");
	await writeFixture(root);
	await truncate(join(root, "corpus", "10.md"), 100 * 1024 * 1024);

	await expect(loadSciFactCorpus(root)).rejects.toThrow("Batch exceeds 100 MiB import maximum.");
});

it("rejects batches that omit a manifest document", async () => {
	const root = join(await temporaryDirectory(), "scifact");
	await writeFixture(root, {
		batches: [[join(root, "corpus", "10.md"), join(root, "corpus", "2.md")]],
	});

	await expect(loadSciFactCorpus(root)).rejects.toThrow();
});

it("rejects non-absolute batch paths", async () => {
	const root = join(await temporaryDirectory(), "scifact");
	await writeFixture(root, {
		batches: [["corpus/10.md", join(root, "corpus", "2.md")], [join(root, "corpus", "30.md")]],
	});

	await expect(loadSciFactCorpus(root)).rejects.toThrow();
});

it("rejects unknown absolute batch paths", async () => {
	const root = join(await temporaryDirectory(), "scifact");
	await writeFixture(root, {
		batches: [[join(root, "corpus", "99.md"), join(root, "corpus", "2.md")], [
			join(root, "corpus", "30.md"),
		]],
	});

	await expect(loadSciFactCorpus(root)).rejects.toThrow();
});

it("rejects duplicate batch paths", async () => {
	const root = join(await temporaryDirectory(), "scifact");
	await writeFixture(root, {
		batches: [[join(root, "corpus", "10.md"), join(root, "corpus", "2.md")], [
			join(root, "corpus", "30.md"),
			join(root, "corpus", "10.md"),
		]],
	});

	await expect(loadSciFactCorpus(root)).rejects.toThrow();
});

it("rejects unknown qrel document references", async () => {
	const root = join(await temporaryDirectory(), "scifact");
	await writeFixture(root, {
		qrels: '{"query_id":"1","corpus_id":"99"}\n',
	});

	const corpus = await loadSciFactCorpus(root);
	await expect(loadSciFactSplit(corpus, "smoke")).rejects.toThrow();
});

it("rejects unknown qrel query references", async () => {
	const root = join(await temporaryDirectory(), "scifact");
	await writeFixture(root, {
		qrels: '{"query_id":"99","corpus_id":"10"}\n',
	});

	const corpus = await loadSciFactCorpus(root);
	await expect(loadSciFactSplit(corpus, "smoke")).rejects.toThrow();
});

it("rejects duplicate query IDs and qrel pairs", async () => {
	const root = join(await temporaryDirectory(), "scifact");
	await writeFixture(root, {
		queries: `${queriesText}{"query_id":"1","text":"Repeated claim"}\n`,
	});
	const corpus = await loadSciFactCorpus(root);
	await expect(loadSciFactSplit(corpus, "smoke")).rejects.toThrow();

	const qrelRoot = join(await temporaryDirectory(), "scifact");
	await writeFixture(qrelRoot, { qrels: `${qrelsText}${qrelsText}` });
	const qrelCorpus = await loadSciFactCorpus(qrelRoot);
	await expect(loadSciFactSplit(qrelCorpus, "smoke")).rejects.toThrow();
});

it("rejects prepared rows with unexpected object keys", async () => {
	const root = join(await temporaryDirectory(), "scifact");
	await writeFixture(root, {
		queries: '{"query_id":"1","text":"Supported claim","extra":true}\n',
	});
	const corpus = await loadSciFactCorpus(root);
	await expect(loadSciFactSplit(corpus, "smoke")).rejects.toThrow();
});

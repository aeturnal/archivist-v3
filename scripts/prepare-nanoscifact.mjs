import { access, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { asyncBufferFromUrl, parquetReadObjects } from "hyparquet";
import { compressors } from "hyparquet-compressors";

const repository = "zeta-alpha-ai/NanoSciFact";
const revision = "309f1d1ae3ae2e092444a8a0c25bed59b82318bc";
const split = "train";
const productionCounts = { corpus: 2919, queries: 50, qrels: 56 };
const defaultDestination = join(homedir(), "Documents", "Archivist", "nanoscifact");
const maximumBatchBytes = 100 * 1024 * 1024;

function sourceUrl(config) {
	return `https://huggingface.co/datasets/${repository}/resolve/${revision}/${config}/${split}-00000-of-00001.parquet`;
}

function requiredString(row, key, label) {
	const value = row && typeof row === "object" ? row[key] : undefined;
	if (typeof value !== "string" || value.length === 0) {
		throw new Error(`Invalid ${label} field: ${key}`);
	}
	return value;
}

function compareCodeUnits(left, right) {
	return left < right ? -1 : left > right ? 1 : 0;
}

function jsonLines(rows) {
	return `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
}

function readme(destination, counts) {
	const command = `node ${resolve(fileURLToPath(import.meta.url))}`;
	return `# NanoSciFact for Archivist

Prepared from https://huggingface.co/datasets/${repository} at revision \`${revision}\`.

- Corpus configuration/split: \`corpus/${split}\` (${counts.corpus} documents)
- Query configuration/split: \`queries/${split}\` (${counts.queries} queries)
- Qrel configuration/split: \`qrels/${split}\` (${counts.qrels} pairs)

Regenerate with:

\`\`\`sh
${command}
\`\`\`

Import each group in \`import-batches.json\` separately with batch confirmation. Do not pass the whole \`corpus/\` directory in one operation.

The [NanoSciFact dataset card](https://huggingface.co/datasets/${repository}) declares CC BY 4.0. Review it and [upstream SciFact licensing](https://github.com/allenai/scifact/blob/master/LICENSE.md) before sharing or reusing the data. This conversion grants no new rights.

Prepared directory: \`${destination}\`.
`;
}

export async function prepareNanoSciFact({
	destination,
	corpusRows,
	queryRows,
	qrelRows,
	expectedCounts,
	batchSize = 250,
}) {
	if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 250) {
		throw new Error("Batch size must be an integer from 1 through 250.");
	}
	const actualCounts = {
		corpus: corpusRows.length,
		queries: queryRows.length,
		qrels: qrelRows.length,
	};
	for (const key of ["corpus", "queries", "qrels"]) {
		if (actualCounts[key] !== expectedCounts[key]) {
			throw new Error(`Expected ${expectedCounts[key]} ${key} rows, received ${actualCounts[key]}.`);
		}
	}

	const documents = corpusRows.map((row) => {
		const id = requiredString(row, "_id", "corpus");
		const text = requiredString(row, "text", "corpus").replace(/[\r\n]+$/u, "") + "\n";
		const filename = `${encodeURIComponent(id)}.md`;
		return { id, text, filename, relativePath: `corpus/${filename}` };
	}).sort((left, right) => compareCodeUnits(left.id, right.id));

	const corpusIds = new Set();
	const filenames = new Set();
	for (const document of documents) {
		if (corpusIds.has(document.id)) throw new Error(`Duplicate corpus ID: ${document.id}`);
		corpusIds.add(document.id);
		const identity = document.filename.normalize("NFC").toLowerCase();
		if (filenames.has(identity)) throw new Error(`Filename collision: ${document.filename}`);
		filenames.add(identity);
	}

	const queries = queryRows.map((row) => ({
		query_id: requiredString(row, "_id", "query"),
		text: requiredString(row, "text", "query"),
	}));
	const queryIds = new Set();
	for (const query of queries) {
		if (queryIds.has(query.query_id)) throw new Error(`Duplicate query ID: ${query.query_id}`);
		queryIds.add(query.query_id);
	}

	const qrels = qrelRows.map((row) => {
		const queryId = requiredString(row, "query-id", "qrel");
		const corpusId = requiredString(row, "corpus-id", "qrel");
		if (!queryIds.has(queryId)) throw new Error(`Unknown qrel query ID: ${queryId}`);
		if (!corpusIds.has(corpusId)) throw new Error(`Unknown qrel corpus ID: ${corpusId}`);
		return { query_id: queryId, corpus_id: corpusId };
	});

	const batches = [];
	for (let start = 0; start < documents.length; start += batchSize) {
		const group = documents.slice(start, start + batchSize);
		const byteLength = group.reduce((total, document) => total + Buffer.byteLength(document.text), 0);
		if (byteLength > maximumBatchBytes) throw new Error(`Import batch exceeds 100 MiB: ${batches.length + 1}`);
		batches.push({
			number: batches.length + 1,
			paths: group.map((document) => join(destination, "corpus", document.filename)),
		});
	}

	try {
		await access(destination);
		throw new Error(`Destination already exists: ${destination}`);
	} catch (error) {
		if (!(error && typeof error === "object" && error.code === "ENOENT")) throw error;
	}

	const temporary = `${destination}.tmp-${process.pid}`;
	await mkdir(dirname(destination), { recursive: true });
	await mkdir(join(temporary, "corpus"), { recursive: true });
	await mkdir(join(temporary, "eval"), { recursive: true });
	try {
		await Promise.all(documents.map((document) =>
			writeFile(join(temporary, "corpus", document.filename), document.text, "utf8")
		));
		await Promise.all([
			writeFile(join(temporary, "manifest.jsonl"), jsonLines(documents.map((document) => ({
				source_id: document.id,
				path: document.relativePath,
			}))), "utf8"),
			writeFile(join(temporary, "eval", "queries.jsonl"), jsonLines(queries), "utf8"),
			writeFile(join(temporary, "eval", "qrels.jsonl"), jsonLines(qrels), "utf8"),
			writeFile(join(temporary, "import-batches.json"), `${JSON.stringify({ batch_size: batchSize, batches }, null, 2)}\n`, "utf8"),
			writeFile(join(temporary, "README.md"), readme(destination, actualCounts), "utf8"),
		]);
		await rename(temporary, destination);
	} catch (error) {
		await rm(temporary, { recursive: true, force: true });
		throw error;
	}

	return actualCounts;
}

async function downloadRows(config) {
	const file = await asyncBufferFromUrl({ url: sourceUrl(config) });
	return parquetReadObjects({ file, compressors });
}

async function main() {
	const [corpusRows, queryRows, qrelRows] = await Promise.all([
		downloadRows("corpus"),
		downloadRows("queries"),
		downloadRows("qrels"),
	]);
	const counts = await prepareNanoSciFact({
		destination: defaultDestination,
		corpusRows,
		queryRows,
		qrelRows,
		expectedCounts: productionCounts,
		batchSize: 250,
	});
	console.log(`Prepared ${counts.corpus} documents, ${counts.queries} queries, and ${counts.qrels} qrels at ${defaultDestination}.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main().catch((error) => {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	});
}

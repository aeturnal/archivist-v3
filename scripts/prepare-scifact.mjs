import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { x as extract } from "tar";

const maximumBatchBytes = 100 * 1024 * 1024;
const smokeSeed = "archivist-scifact-smoke-v1";
const sourceUrl = "https://scifact.s3-us-west-2.amazonaws.com/release/latest/data.tar.gz";
const sourceDigest = "11c621288d41ac144d29b13b0f8503b3820b7d6e8b1f6ff24dff335c196d76be";
const sourceRevision = "68b98a56d93e0f9da0d2aab4e6c3294699a0f72e";
const productionCounts = { corpus: 5183, train: 809, dev: 300 };
const archiveMembers = new Set([
	"data/corpus.jsonl",
	"data/claims_train.jsonl",
	"data/claims_dev.jsonl",
]);

function decimalId(value, label) {
	if (!Number.isSafeInteger(value) || value < 0) {
		throw new Error(`Invalid ${label} ID: ${value}`);
	}
	return String(value);
}

function evidenceDocumentId(value) {
	if (!/^(?:0|[1-9]\d*)$/u.test(value)) {
		throw new Error(`Invalid evidence document ID: ${value}`);
	}
	const numericDocumentId = Number(value);
	if (!Number.isSafeInteger(numericDocumentId) || String(numericDocumentId) !== value) {
		throw new Error(`Invalid evidence document ID: ${value}`);
	}
	return value;
}

function requiredString(row, key, label) {
	const value = row && typeof row === "object" ? row[key] : undefined;
	if (typeof value !== "string" || value.length === 0) {
		throw new Error(`Invalid ${label} field: ${key}`);
	}
	return value;
}

function requiredAbstract(row) {
	if (!Array.isArray(row?.abstract) || !row.abstract.every((sentence) => typeof sentence === "string")) {
		throw new Error("Invalid corpus field: abstract");
	}
	return row.abstract;
}

function smokeHash(claimId) {
	return createHash("sha256").update(`${smokeSeed}:${claimId}`).digest("hex");
}

export function sha256Hex(bytes) {
	return createHash("sha256").update(bytes).digest("hex");
}

export function assertSourceDigest(bytes, expectedDigest) {
	if (sha256Hex(bytes) !== expectedDigest) {
		throw new Error("SciFact archive digest mismatch.");
	}
}

export function parseJsonLines(text, label) {
	const rows = [];
	for (const line of text.split("\n")) {
		if (line.trim().length === 0) continue;
		try {
			rows.push(JSON.parse(line));
		} catch {
			throw new Error(`Invalid ${label} JSONL row ${rows.length + 1}`);
		}
	}
	return rows;
}

export function normalizeOfficialArchiveClaims(claimRows, split) {
	if (split !== "development") return claimRows;
	return claimRows.map((claim) => (
		claim?.id === 1245
			&& Array.isArray(claim.cited_doc_ids)
			&& claim.cited_doc_ids.length === 2
			&& claim.cited_doc_ids[0] === 7662395
			&& claim.cited_doc_ids[1] === 7662395
			? { ...claim, cited_doc_ids: [claim.cited_doc_ids[0]] }
			: claim
	));
}

function jsonLines(rows) {
	return `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
}

function readme(counts) {
	return `# AllenAI SciFact for Archivist

Prepared from the original AllenAI SciFact corpus and claim records.

- Source archive: ${sourceUrl}
- Source SHA-256: ${sourceDigest}
- Official repository revision: ${sourceRevision}
- Archive-adapter normalization: official development claim 1245 has repeated \`cited_doc_ids: [7662395, 7662395]\`; before strict conversion, the adapter reduces only this known conflict to \`[7662395]\`, preserving first occurrence order. Other duplicate cited IDs remain invalid and are rejected.
- Corpus: ${counts.corpus} documents
- Training claims: ${counts.train} claims
- Development claims: ${counts.dev} claims

Run this command from the repository root:

\`\`\`sh
node scripts/prepare-scifact.mjs
\`\`\`

Import each group in \`import-batches.json\` separately with batch confirmation. Do not pass the whole \`corpus/\` directory in one operation.

Claims and annotations are licensed under CC BY 4.0. Corpus abstracts from S2ORC are licensed under ODC-By 1.0. The SciFact repository code is licensed under Apache 2.0. The Hugging Face card's single CC BY-NC 2.0 summary conflicts with the official component-specific licensing. This conversion grants no new rights.

`;
}

function labelsForClaim(claim) {
	if (!claim?.evidence || typeof claim.evidence !== "object" || Array.isArray(claim.evidence)) {
		throw new Error("Invalid claim field: evidence");
	}
	const labels = new Set();
	for (const rationales of Object.values(claim.evidence)) {
		if (!Array.isArray(rationales)) throw new Error("Invalid evidence rationales");
		for (const rationale of rationales) {
			if (!rationale || (rationale.label !== "SUPPORT" && rationale.label !== "CONTRADICT")) {
				throw new Error(`Invalid evidence label: ${rationale?.label}`);
			}
			labels.add(rationale.label);
		}
	}
	if (labels.size > 1) throw new Error(`Claim ${claim.id} has mixed evidence labels`);
	return labels;
}

export function selectSmokeClaims(trainClaims) {
	const categories = { SUPPORT: [], CONTRADICT: [], NOINFO: [] };
	for (const claim of trainClaims) {
		const labels = labelsForClaim(claim);
		const category = labels.size === 0 ? "NOINFO" : [...labels][0];
		categories[category].push(claim);
	}
	const selected = [];
	for (const [category, required] of [["SUPPORT", 20], ["CONTRADICT", 15], ["NOINFO", 15]]) {
		if (categories[category].length < required) {
			throw new Error(`Insufficient ${category} claims for smoke suite`);
		}
		selected.push(...categories[category]
			.sort((left, right) => {
				const leftHash = smokeHash(left.id);
				const rightHash = smokeHash(right.id);
				if (leftHash < rightHash) return -1;
				if (leftHash > rightHash) return 1;
				return 0;
			})
			.slice(0, required));
	}
	return selected;
}

function convertDocuments(corpusRows) {
	const documentIds = new Set();
	const documents = corpusRows.map((row) => {
		const id = decimalId(row?.doc_id, "corpus document");
		if (documentIds.has(id)) throw new Error(`Duplicate corpus document ID: ${id}`);
		documentIds.add(id);
		const title = requiredString(row, "title", "corpus");
		const abstract = requiredAbstract(row);
		return {
			id,
			abstract,
			text: `# ${title}\n\n${abstract.join("\n")}\n`,
			filename: `${id}.md`,
			relativePath: `corpus/${id}.md`,
		};
	});
	return documents.sort((left, right) => Number(left.id) - Number(right.id));
}

function convertClaims(claimRows, documents, claimIds) {
	const documentsById = new Map(documents.map((document) => [document.id, document]));
	return claimRows.map((row) => {
		const id = decimalId(row?.id, "claim");
		if (claimIds.has(id)) throw new Error(`Duplicate claim ID: ${id}`);
		claimIds.add(id);
		const claim = requiredString(row, "claim", "claim");
		if (!Array.isArray(row.cited_doc_ids)) throw new Error("Invalid claim field: cited_doc_ids");
		const citedDocumentIds = row.cited_doc_ids.map((documentId) => decimalId(documentId, "cited document"));
		const citedDocumentIdSet = new Set();
		for (const documentId of citedDocumentIds) {
			if (citedDocumentIdSet.has(documentId)) throw new Error(`Duplicate cited document ID: ${documentId}`);
			citedDocumentIdSet.add(documentId);
			if (!documentsById.has(documentId)) throw new Error(`Unknown cited document ID: ${documentId}`);
		}

		const evidence = [];
		const evidenceIds = new Set();
		for (const [sourceDocumentId, rationales] of Object.entries(row.evidence ?? {})) {
			const documentId = evidenceDocumentId(sourceDocumentId);
			if (evidenceIds.has(documentId)) throw new Error(`Duplicate evidence document ID: ${documentId}`);
			evidenceIds.add(documentId);
			const document = documentsById.get(documentId);
			if (!document) throw new Error(`Unknown evidence document ID: ${documentId}`);
			if (!Array.isArray(rationales) || rationales.length === 0) {
				throw new Error(`Invalid evidence rationales for document ID: ${documentId}`);
			}
			let label;
			const convertedRationales = rationales.map((rationale) => {
				if (!rationale || (rationale.label !== "SUPPORT" && rationale.label !== "CONTRADICT")) {
					throw new Error(`Invalid evidence label: ${rationale?.label}`);
				}
				if (label && label !== rationale.label) {
					throw new Error(`Mixed evidence labels for document ID: ${documentId}`);
				}
				label = rationale.label;
				if (!Array.isArray(rationale.sentences)) throw new Error("Invalid evidence field: sentences");
				const sentenceIndices = rationale.sentences.map((index) => {
					if (!Number.isInteger(index) || index < 0 || index >= document.abstract.length) {
						throw new Error(`Invalid rationale sentence index: ${index}`);
					}
					return index;
				});
				return {
					sentence_indices: sentenceIndices,
					sentences: sentenceIndices.map((index) => document.abstract[index]),
				};
			});
			evidence.push({ document_id: documentId, label, rationales: convertedRationales });
		}
		evidence.sort((left, right) => Number(left.document_id) - Number(right.document_id));
		return {
			id,
			query: { query_id: id, text: claim },
			qrels: evidence.map(({ document_id }) => ({ query_id: id, corpus_id: document_id })),
			verification: {
				claim_id: id,
				claim,
				cited_document_ids: citedDocumentIds,
				evidence,
			},
		};
	}).sort((left, right) => Number(left.id) - Number(right.id));
}

function evaluationRows(claims) {
	return {
		queries: claims.map((claim) => claim.query),
		qrels: claims.flatMap((claim) => claim.qrels),
		verification: claims.map((claim) => claim.verification),
	};
}

async function writeEvaluation(temporary, name, claims) {
	const rows = evaluationRows(claims);
	const directory = join(temporary, "eval", name);
	await mkdir(directory);
	await Promise.all([
		writeFile(join(directory, "queries.jsonl"), jsonLines(rows.queries), "utf8"),
		writeFile(join(directory, "qrels.jsonl"), jsonLines(rows.qrels), "utf8"),
		writeFile(join(directory, "verification.jsonl"), jsonLines(rows.verification), "utf8"),
	]);
}

export async function publishStagedDirectory(
	stagedDirectory,
	destination,
	{ copyEntry = cp } = {},
) {
	try {
		await mkdir(destination);
	} catch (error) {
		if (error && typeof error === "object" && error.code === "EEXIST") {
			throw new Error(`Destination already exists: ${destination}`);
		}
		throw error;
	}

	try {
		for (const entry of await readdir(stagedDirectory)) {
			await copyEntry(join(stagedDirectory, entry), join(destination, entry), {
				recursive: true,
				force: false,
				errorOnExist: true,
			});
		}
	} catch (error) {
		await rm(destination, { recursive: true, force: true });
		throw error;
	}
}

export async function prepareSciFact({
	destination,
	corpusRows,
	trainClaims,
	devClaims,
	expectedCounts,
	batchSize = 250,
}) {
	if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 250) {
		throw new Error("Batch size must be an integer from 1 through 250.");
	}
	const actualCounts = { corpus: corpusRows.length, train: trainClaims.length, dev: devClaims.length };
	for (const key of ["corpus", "train", "dev"]) {
		if (actualCounts[key] !== expectedCounts[key]) {
			throw new Error(`Expected ${expectedCounts[key]} ${key} rows, received ${actualCounts[key]}.`);
		}
	}

	const documents = convertDocuments(corpusRows);
	const claimIds = new Set();
	const train = convertClaims(trainClaims, documents, claimIds);
	const dev = convertClaims(devClaims, documents, claimIds);
	const smoke = convertClaims(selectSmokeClaims(trainClaims), documents, new Set());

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

	await mkdir(dirname(destination), { recursive: true });
	const temporary = await mkdtemp(`${destination}.tmp-`);
	try {
		await mkdir(join(temporary, "corpus"));
		await mkdir(join(temporary, "eval"));
		await Promise.all(documents.map((document) =>
			writeFile(join(temporary, "corpus", document.filename), document.text, "utf8")
		));
		await Promise.all([
			writeFile(join(temporary, "manifest.jsonl"), jsonLines(documents.map((document) => ({
				source_id: document.id,
				path: document.relativePath,
			}))), "utf8"),
			writeFile(join(temporary, "import-batches.json"), `${JSON.stringify({ batch_size: batchSize, batches }, null, 2)}\n`, "utf8"),
			writeFile(join(temporary, "README.md"), readme(actualCounts), "utf8"),
			writeEvaluation(temporary, "train", train),
			writeEvaluation(temporary, "dev", dev),
			writeEvaluation(temporary, "smoke", smoke),
		]);
		await publishStagedDirectory(temporary, destination);
	} finally {
		await rm(temporary, { recursive: true, force: true });
	}

	return actualCounts;
}

async function preparePinnedSciFact() {
	const response = await fetch(sourceUrl);
	if (!response.ok) {
		throw new Error(`SciFact archive request failed: ${response.status} ${response.statusText}`);
	}
	const archive = Buffer.from(await response.arrayBuffer());
	assertSourceDigest(archive, sourceDigest);

	const temporarySource = await mkdtemp(join(tmpdir(), "archivist-scifact-source-"));
	try {
		const archivePath = join(temporarySource, "data.tar.gz");
		await writeFile(archivePath, archive);
		await extract({
			cwd: temporarySource,
			file: archivePath,
			strict: true,
			filter: (path, entry) => archiveMembers.has(path) && entry.type === "File",
		});

		const rows = await Promise.all([...archiveMembers].map(async (member) => {
			try {
				return parseJsonLines(await readFile(join(temporarySource, member), "utf8"), member);
			} catch (error) {
				if (error && typeof error === "object" && error.code === "ENOENT") {
					throw new Error(`Missing SciFact archive member: ${member}`);
				}
				throw error;
			}
		}));
		return prepareSciFact({
			destination: join(homedir(), "Documents", "Archivist", "scifact"),
			corpusRows: rows[0],
			trainClaims: rows[1],
			devClaims: normalizeOfficialArchiveClaims(rows[2], "development"),
			expectedCounts: productionCounts,
		});
	} finally {
		await rm(temporarySource, { recursive: true, force: true });
	}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	preparePinnedSciFact()
		.then((counts) => {
			console.log(`Prepared SciFact: ${counts.corpus} documents, ${counts.train} train claims, ${counts.dev} development claims, 50 smoke claims, 21 import groups.`);
		})
		.catch((error) => {
			console.error(`SciFact preparation failed: ${error instanceof Error ? error.message : String(error)}`);
			process.exitCode = 1;
		});
}

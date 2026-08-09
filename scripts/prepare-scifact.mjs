import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const maximumBatchBytes = 100 * 1024 * 1024;
const smokeSeed = "archivist-scifact-smoke-v1";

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

function jsonLines(rows) {
	return `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
}

function readme(counts) {
	return `# AllenAI SciFact for Archivist

Prepared from the original AllenAI SciFact corpus and claim records.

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
		try {
			await cp(temporary, destination, { recursive: true, force: false, errorOnExist: true });
		} catch (error) {
			if (error && typeof error === "object" && (
				error.code === "EEXIST" || error.code === "EISDIR"
				|| error.code === "ERR_FS_CP_EEXIST" || error.code === "ERR_FS_CP_EISDIR"
				|| error.code === "ERR_FS_CP_DIR_TO_NON_DIR"
			)) {
				throw new Error(`Destination already exists: ${destination}`);
			}
			throw error;
		}
	} finally {
		await rm(temporary, { recursive: true, force: true });
	}

	return actualCounts;
}

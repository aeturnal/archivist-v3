import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { temporaryDirectory } from "../helpers.js";
import { loadSciFactCorpus, loadSciFactSplit } from "../../src/evaluation/scifact-source.js";
import { loadSciFactReasoningSource } from "../../src/evaluation/scifact-reasoning-source.js";

const verificationText = [
	'{"claim_id":"1","claim":"Claim one.","cited_document_ids":["10","20"],"evidence":[{"document_id":"10","label":"SUPPORT","rationales":[{"sentence_indices":[0],"sentences":["Supporting sentence."]}]}]}',
	'{"claim_id":"2","claim":"Claim two.","cited_document_ids":[],"evidence":[]}',
].join("\n") + "\n";

async function fixture(verification = verificationText) {
	const root = join(await temporaryDirectory(), "scifact");
	const corpusDirectory = join(root, "corpus");
	const splitDirectory = join(root, "eval", "smoke");
	await mkdir(corpusDirectory, { recursive: true });
	await mkdir(splitDirectory, { recursive: true });
	await Promise.all([
		writeFile(join(corpusDirectory, "10.md"), "Document ten.\n"),
		writeFile(join(corpusDirectory, "20.md"), "Document twenty.\n"),
		writeFile(join(root, "manifest.jsonl"), [
			'{"source_id":"10","path":"corpus/10.md"}',
			'{"source_id":"20","path":"corpus/20.md"}',
		].join("\n") + "\n"),
		writeFile(join(root, "import-batches.json"), `${JSON.stringify({
			batch_size: 2,
			batches: [{ number: 1, paths: [join(corpusDirectory, "10.md"), join(corpusDirectory, "20.md")] }],
		})}\n`),
		writeFile(join(splitDirectory, "queries.jsonl"), [
			'{"query_id":"1","text":"Claim one."}',
			'{"query_id":"2","text":"Claim two."}',
		].join("\n") + "\n"),
		writeFile(join(splitDirectory, "qrels.jsonl"), '{"query_id":"1","corpus_id":"10"}\n'),
		writeFile(join(splitDirectory, "verification.jsonl"), verification),
	]);
	const corpus = await loadSciFactCorpus(root);
	return { corpus, split: await loadSciFactSplit(corpus, "smoke") };
}

it("loads official judgments and rationale sentences in split and evidence order", async () => {
	const { corpus, split } = await fixture();

	const result = await loadSciFactReasoningSource(corpus, split);

	expect(result.claims).toEqual([
		{
			claimId: "1",
			text: "Claim one.",
			expectedJudgment: "SUPPORT",
			evidence: [{
				documentId: "10",
				label: "SUPPORT",
				rationaleSets: [["Supporting sentence."]],
			}],
		},
		{
			claimId: "2",
			text: "Claim two.",
			expectedJudgment: "NOT_ENOUGH_EVIDENCE",
			evidence: [],
		},
	]);
	expect(result.verificationSha256).toMatch(/^[0-9a-f]{64}$/u);
});

it.each([
	["duplicate claim IDs", `${verificationText}{"claim_id":"1","claim":"Claim one.","cited_document_ids":[],"evidence":[]}\n`],
	["claim text mismatch", verificationText.replace("Claim one.", "Different claim.")],
	["missing qrel evidence", verificationText.replace('"document_id":"10"', '"document_id":"20"')],
	["empty rationale sets", verificationText.replace('"rationales":[{"sentence_indices":[0],"sentences":["Supporting sentence."]}]', '"rationales":[]')],
	["empty rationale sentences", verificationText.replace('"sentences":["Supporting sentence."]', '"sentences":[]')],
	["unsupported labels", verificationText.replace('"label":"SUPPORT"', '"label":"NEI"')],
	["extra object keys", verificationText.replace('"claim":"Claim one."', '"claim":"Claim one.","extra":true')],
	["conflicting evidence labels", verificationText.replace(']}]}', ']},{"document_id":"10","label":"CONTRADICT","rationales":[{"sentence_indices":[0],"sentences":["Contradicting sentence."]}]}]}')],
])("rejects %s", async (_label, verification) => {
	const { corpus, split } = await fixture(verification);

	await expect(loadSciFactReasoningSource(corpus, split)).rejects.toThrow();
});

it("rejects evidence documents outside the prepared corpus", async () => {
	const { corpus, split } = await fixture(verificationText.replace('"document_id":"10"', '"document_id":"99"'));
	const unvalidatedSplit = {
		...split,
		queries: [{ ...split.queries[0]!, relevantDocumentIds: ["99"] }, split.queries[1]!],
	};

	await expect(loadSciFactReasoningSource(corpus, unvalidatedSplit)).rejects.toThrow();
});

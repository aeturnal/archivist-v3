import { describe, expect, it } from "vitest";
import type { Citation, VectorHit } from "../../src/domain/contracts.js";
import { RunEvidenceStore } from "../../src/evidence/run-store.js";
import type { SearchResponse, SearchSuccess } from "../../src/retrieval/search-service.js";
import {
	validateCitations,
	type CitationValidationRun,
} from "../../src/evidence/citations.js";

function hit(text: string, lineStart = 4): VectorHit {
	return {
		rowId: "row_a",
		documentId: "doc_a",
		versionId: "ver_a",
		chunkId: "chunk_a",
		text,
		headingPath: ["Guide"],
		characterStart: 0,
		characterEnd: text.length,
		lineStart,
		lineEnd: lineStart + text.split("\n").length - 1,
		contentHash: "private-hash",
		chunkingVersion: "heading-v1",
		indexFingerprint: "private-fingerprint",
		score: 1,
	};
}

function issueRun(text: string, lineStart = 4): {
	readonly store: RunEvidenceStore;
	readonly success: SearchSuccess;
	readonly citation: Citation;
} {
	const store = new RunEvidenceStore();
	const started = store.begin("question", 0);
	const issued = store.issue(started.queryRunId, hit(text, lineStart), "Guide");
	return {
		store,
		success: {
			kind: "success",
			queryRunId: started.queryRunId,
			results: [
				{
					evidenceId: issued.evidenceId,
					text: issued.text,
					displayName: issued.displayName,
					heading: issued.headingPath.join(" > "),
				},
			],
		},
		citation: { evidenceId: issued.evidenceId, quote: text },
	};
}

function validationRun(
	search: SearchResponse,
	store: RunEvidenceStore,
): CitationValidationRun {
	const evidence = new Map();
	if (search.kind === "success") {
		for (const result of search.results) {
			const issued = store.getIssued(search.queryRunId, result.evidenceId);
			if (issued === undefined) throw new Error("Expected issued evidence.");
			evidence.set(result.evidenceId, {
				text: issued.text,
				displayName: issued.displayName,
				lineStart: issued.lineStart,
			});
		}
	}
	return { search, evidence };
}

function answer(citation: Citation, status = "grounded") {
	return {
		status,
		limitations: [],
		sections: [
			{
				heading: "Answer",
				claims: [{ text: "Fact", citations: [citation] }],
			},
		],
	};
}

describe("validateCitations", () => {
	it("requires an occurrence for repeated exact quotes", () => {
		const issued = issueRun("same same");
		const run = validationRun(issued.success, issued.store);

		expect(validateCitations(answer({ ...issued.citation, quote: "same" }), run)).toMatchObject({
			ok: false,
			error: { code: "ARCHIVIST_CITATION_QUOTE_INVALID" },
		});
		expect(
			validateCitations(
				answer({ ...issued.citation, quote: "same", occurrence: 2 }),
				run,
			),
		).toMatchObject({ ok: true });
	});

	it("runs canonical answer validation before citation checks", () => {
		const issued = issueRun("private evidence");
		const result = validateCitations(
			answer({
				...issued.citation,
				quote: "missing",
				offset: 99,
				lineStart: 999,
			} as Citation),
			validationRun(issued.success, issued.store),
		);

		expect(result).toMatchObject({
			ok: false,
			error: { code: "ARCHIVIST_ANSWER_INVALID" },
		});
	});

	it("rejects unknown and cross-run evidence IDs outside the successful run map", () => {
		const first = issueRun("first evidence");
		const second = issueRun("second evidence");
		const firstRun = validationRun(first.success, first.store);
		const crossRun = validationRun(second.success, second.store);

		expect(
			validateCitations(
				answer({ evidenceId: "ev_unknown", quote: "first" }),
				firstRun,
			),
		).toMatchObject({
			ok: false,
			error: { code: "ARCHIVIST_CITATION_EVIDENCE_INVALID" },
		});
		expect(validateCitations(answer(second.citation), { ...firstRun, evidence: crossRun.evidence })).toMatchObject({
			ok: false,
			error: { code: "ARCHIVIST_CITATION_EVIDENCE_INVALID" },
		});
	});

	it.each([
		["an empty quote", "", undefined],
		["a nonexact quote", "evidences", undefined],
		["an occurrence before the first match", "evidence", 0],
		["an occurrence beyond the matches", "evidence", 2],
	] as const)("rejects %s without exposing private evidence", (_name, quote, occurrence) => {
		const issued = issueRun("private evidence");
		const citation =
			occurrence === undefined
				? { ...issued.citation, quote }
				: ({ ...issued.citation, quote, occurrence } as Citation);
		const result = validateCitations(
			answer(citation),
			validationRun(issued.success, issued.store),
		);

		expect(result).toMatchObject({ ok: false });
		if (result.ok) throw new Error("Expected citation validation to fail.");
		expect(JSON.stringify(result.error)).not.toContain("private evidence");
		expect(JSON.stringify(result.error)).not.toContain("private-hash");
	});

	it("allows no_evidence only for a successful empty search", () => {
		const store = new RunEvidenceStore();
		const started = store.begin("question", 0);
		const emptySuccess: SearchSuccess = {
			kind: "success",
			queryRunId: started.queryRunId,
			results: [],
		};
		const noEvidence = { status: "no_evidence", limitations: ["None found"], sections: [] };
		const failure: SearchResponse = {
			kind: "retrieval_error",
			queryRunId: started.queryRunId,
			results: [],
			error: {
				code: "ARCHIVIST_RETRIEVAL_FAILED",
				message: "The corpus retrieval could not be completed.",
			},
		};

		expect(validateCitations(noEvidence, validationRun(emptySuccess, store))).toMatchObject({
			ok: true,
		});
		expect(validateCitations(noEvidence, validationRun(failure, store))).toMatchObject({
			ok: false,
			error: { code: "ARCHIVIST_CITATION_NO_EVIDENCE_SEARCH_REQUIRED" },
		});

		const issued = issueRun("evidence");
		expect(
			validateCitations(
				{ ...noEvidence, status: "no_evidence" },
				validationRun(issued.success, issued.store),
			),
		).toMatchObject({
			ok: false,
			error: { code: "ARCHIVIST_CITATION_NO_EVIDENCE_EMPTY_REQUIRED" },
		});
	});

	it("keeps retrieval_error claim-free through canonical validation", () => {
		const issued = issueRun("private evidence");
		const result = validateCitations(
			answer(issued.citation, "retrieval_error"),
			validationRun(issued.success, issued.store),
		);

		expect(result).toMatchObject({
			ok: false,
			error: { code: "ARCHIVIST_ANSWER_CLAIMS_FORBIDDEN" },
		});
	});

	it("returns detached citation and resolved-line records without run internals", () => {
		const issued = issueRun("first\nsecond", 8);
		const source = answer({ ...issued.citation, quote: "second" });
		const result = validateCitations(source, validationRun(issued.success, issued.store));

		expect(result).toEqual({
			ok: true,
			value: {
				status: "grounded",
				limitations: [],
				sections: [
					{
						heading: "Answer",
						claims: [
							{
								text: "Fact",
								citations: [
									{
										evidenceId: issued.citation.evidenceId,
										quote: "second",
										resolved: { displayName: "Guide", lineStart: 9, lineEnd: 9 },
									},
								],
							},
						],
					},
				],
			},
		});
		if (!result.ok) throw new Error("Expected citation validation to pass.");
		source.sections[0]!.claims[0]!.citations[0]!.quote = "mutated";
		expect(result.value.sections[0]!.claims[0]!.citations[0]!.quote).toBe("second");
		expect(JSON.stringify(result.value)).not.toContain("private-hash");
		expect(JSON.stringify(result.value)).not.toContain("private-fingerprint");
		expect(JSON.stringify(result.value)).not.toContain("chunk_a");
	});
});

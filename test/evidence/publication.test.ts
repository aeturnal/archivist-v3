import { expect, it } from "vitest";
import {
	QUERY_LIMITS,
	type DocumentMnemonic,
	type GroundedAnswer,
	type VectorHit,
} from "../../src/domain/contracts.js";
import { AnswerPublicationService } from "../../src/evidence/publication.js";
import { RunEvidenceStore } from "../../src/evidence/run-store.js";
import type {
	SearchFailure,
	SearchSuccess,
} from "../../src/retrieval/search-service.js";
import { makeOfflinePublicationServices, importGuide, writeFixture } from "../helpers.js";

function answer(
	status: GroundedAnswer["status"],
	limitations: readonly string[],
	sections: GroundedAnswer["sections"],
): GroundedAnswer {
	return { status, limitations, sections };
}

function hit(text: string): VectorHit {
	return {
		rowId: "row_a",
		documentId: "doc_a",
		versionId: "ver_a",
		chunkId: "chunk_a",
		text,
		headingPath: ["Guide"],
		characterStart: 0,
		characterEnd: text.length,
		lineStart: 1,
		lineEnd: text.split("\n").length,
		contentHash: "private-hash",
		chunkingVersion: "heading-v1",
		indexFingerprint: "private-fingerprint",
		score: 1,
	};
}

function issueSearch(
	store: RunEvidenceStore,
	text: string,
	startedAtMs: number,
	mnemonic = "alpha-bravo-charlie-0001" as DocumentMnemonic,
): { readonly search: SearchSuccess; readonly evidence: SearchSuccess["results"][number] } {
	const run = store.begin("question", startedAtMs);
	const issued = store.issue(run.queryRunId, hit(text), "Guide", mnemonic);
	const evidence = {
		evidenceId: issued.evidenceId,
		mnemonic: issued.mnemonic,
		text: issued.text,
		displayName: issued.displayName,
		heading: issued.headingPath.join(" > "),
	};
	return {
		search: { kind: "success", queryRunId: run.queryRunId, results: [evidence] },
		evidence,
	};
}

it("publishes evidence from two successful searches", async () => {
	const app = await makeOfflinePublicationServices();
	await importGuide(app, "# Guide\nExact source sentence.");
	const firstSearch = await app.search.search("source sentence");
	const secondSearch = await app.search.search("exact source");
	if (
		firstSearch.kind !== "success" ||
		secondSearch.kind !== "success" ||
		firstSearch.results[0] === undefined ||
		secondSearch.results[0] === undefined
	) {
		throw new Error("Expected issued evidence from both searches.");
	}
	const first = firstSearch.results[0];
	const second = secondSearch.results[0];
	const published = await app.answers.submit({
		searches: [firstSearch, secondSearch],
		answer: answer("grounded", [], [{
			heading: "Answer",
			claims: [{
				text: "Both searches support this claim.",
				citations: [
					{ evidenceId: first.evidenceId, quote: first.text },
					{ evidenceId: second.evidenceId, quote: second.text },
				],
			}],
		}]),
	});

	expect(published.status).toBe("grounded");
});

it("renders compact mnemonic labels for evidence from two documents", async () => {
	const app = await makeOfflinePublicationServices();
	const firstPath = await writeFixture(
		app.layout.home,
		"first.md",
		"# First\nFirst document unique evidence.",
	);
	const secondPath = await writeFixture(
		app.layout.home,
		"second.md",
		"# Second\nSecond document unique evidence.",
	);
	await app.imports.import({ paths: [firstPath, secondPath], confirmReplacement: false });
	const firstSearch = await app.search.search("first document unique evidence");
	const secondSearch = await app.search.search("second document unique evidence");
	if (firstSearch.kind !== "success" || secondSearch.kind !== "success") {
		throw new Error("Expected successful searches.");
	}
	const first = firstSearch.results.find((result) => result.displayName === "first.md");
	const second = secondSearch.results.find((result) => result.displayName === "second.md");
	if (first === undefined || second === undefined) {
		throw new Error("Expected evidence from both documents.");
	}

	const published = await app.answers.submit({
		searches: [firstSearch, secondSearch],
		answer: answer("grounded", [], [{
			heading: "Answer",
			claims: [{
				text: "Both documents support this claim.",
				citations: [
					{ evidenceId: first.evidenceId, quote: first.text },
					{ evidenceId: second.evidenceId, quote: second.text },
				],
			}],
		}]),
	});

	expect(published.rendered).toContain(`[${first.mnemonic}]`);
	expect(published.rendered).toContain(`[${second.mnemonic}]`);
	expect(published.rendered.indexOf(`[${first.mnemonic}]`)).toBeLessThan(
		published.rendered.indexOf(`[${second.mnemonic}]`),
	);
	expect(published.rendered).not.toContain("Source:");
});

it("rejects evidence whose owning run is omitted from the supplied searches", async () => {
	const app = await makeOfflinePublicationServices();
	await importGuide(app, "# Guide\nExact source sentence.");
	const allowedSearch = await app.search.search("source sentence");
	const omittedSearch = await app.search.search("exact source");
	if (
		allowedSearch.kind !== "success" ||
		omittedSearch.kind !== "success" ||
		omittedSearch.results[0] === undefined
	) {
		throw new Error("Expected issued evidence from both searches.");
	}
	const omitted = omittedSearch.results[0];

	await expect(app.answers.submit({
		searches: [allowedSearch],
		answer: answer("grounded", [], [{
			heading: "Answer",
			claims: [{
				text: "The omitted search supports this claim.",
				citations: [{ evidenceId: omitted.evidenceId, quote: omitted.text }],
			}],
		}]),
	})).rejects.toMatchObject({ code: "ARCHIVIST_CITATION_EVIDENCE_INVALID" });
});

it("returns application-rendered citations without model-controlled framing", async () => {
	const app = await makeOfflinePublicationServices();
	await importGuide(app, "# Guide\nExact source sentence.");
	const search = await app.search.search("source sentence");
	if (search.kind !== "success" || search.results[0] === undefined) {
		throw new Error("Expected issued evidence.");
	}
	const evidence = search.results[0];
	const published = await app.answers.submit({
		searches: [search],
		answer: answer("grounded", ["SMUGGLED_GROUNDED_LIMITATION says Mars is inhabited."], [
			{
				heading: "SMUGGLED_GROUNDED_HEADING says Mars is inhabited.",
				claims: [{
					text: "Exact source sentence.",
					citations: [{ evidenceId: evidence.evidenceId, quote: "Exact source sentence." }],
				}],
			},
		]),
	});

	expect(published.rendered).toContain("Answer\nExact source sentence\\.");
	expect(published.rendered).toContain(`[${evidence.mnemonic}]`);
	expect(published.rendered).toContain(
		"This answer is limited to claims supported by the cited corpus evidence.",
	);
	expect(published.rendered).not.toContain("Source:");
	expect(published.rendered).not.toMatch(/SMUGGLED_GROUNDED|Mars is inhabited/);
});

it("allows a corrected answer after an invalid submission", async () => {
	const app = await makeOfflinePublicationServices();
	await importGuide(app, "# Guide\nExact source sentence.");
	const search = await app.search.search("source sentence");
	if (search.kind !== "success" || search.results[0] === undefined) {
		throw new Error("Expected issued evidence.");
	}
	const evidence = search.results[0];
	const invalid = answer("grounded", [], [{
		heading: "Answer",
		claims: [{
			text: "Exact source sentence.",
			citations: [{ evidenceId: evidence.evidenceId, quote: "not issued" }],
		}],
	}]);

	await expect(app.answers.submit({ searches: [search], answer: invalid })).rejects.toMatchObject({
		code: "ARCHIVIST_CITATION_QUOTE_INVALID",
	});
	await expect(app.answers.submit({
		searches: [search],
		answer: answer("partial", [], [{
			heading: "Answer",
			claims: [{
				text: "Exact source sentence.",
				citations: [{ evidenceId: evidence.evidenceId, quote: "Exact source sentence." }],
			}],
		}]),
	})).resolves.toMatchObject({ status: "partial" });
});

it("fails closed for unknown and cross-run citation evidence", async () => {
	const app = await makeOfflinePublicationServices();
	await importGuide(app, "# Guide\nExact source sentence.");
	const first = await app.search.search("source sentence");
	const second = await app.search.search("source sentence");
	if (
		first.kind !== "success" ||
		second.kind !== "success" ||
		first.results[0] === undefined
	) {
		throw new Error("Expected issued evidence.");
	}
	const firstEvidence = first.results[0];

	await expect(app.answers.submit({
		searches: [second],
		answer: answer("grounded", [], [{
			heading: "Answer",
			claims: [{
				text: "Exact source sentence.",
				citations: [{ evidenceId: "ev_unknown", quote: "Exact source sentence." }],
			}],
		}]),
	})).rejects.toMatchObject({ code: "ARCHIVIST_CITATION_EVIDENCE_INVALID" });
	await expect(app.answers.submit({
		searches: [second],
		answer: answer("grounded", [], [{
			heading: "Answer",
			claims: [{
				text: "Exact source sentence.",
				citations: [{ evidenceId: firstEvidence.evidenceId, quote: firstEvidence.text }],
			}],
		}]),
	})).rejects.toMatchObject({ code: "ARCHIVIST_CITATION_EVIDENCE_INVALID" });
});

it("applies no-evidence and retrieval-error status rules across all searches", async () => {
	const app = await makeOfflinePublicationServices();
	const firstEmpty = await app.search.search("unrelated words");
	const secondEmpty = await app.search.search("different unrelated words");
	if (firstEmpty.kind !== "success" || secondEmpty.kind !== "success") {
		throw new Error("Expected successful empty searches.");
	}
	await expect(app.answers.submit({
		searches: [firstEmpty, secondEmpty],
		answer: answer("no_evidence", ["No matching source was found."], []),
	})).resolves.toMatchObject({ rendered: "No evidence was found in the corpus." });

	const failedStore = new RunEvidenceStore();
	const failedRun = failedStore.begin("question", 0);
	const failure: SearchFailure = {
		kind: "retrieval_error",
		queryRunId: failedRun.queryRunId,
		results: [],
		error: {
			code: "ARCHIVIST_RETRIEVAL_FAILED",
			message: "The corpus retrieval could not be completed.",
		},
	};
	const failedAnswers = new AnswerPublicationService({ evidence: failedStore, now: () => 0 });
	await expect(failedAnswers.submit({
		searches: [failure],
		answer: answer("retrieval_error", ["Search failed."], []),
	})).resolves.toMatchObject({
		status: "retrieval_error",
		rendered: "The corpus retrieval could not be completed.",
	});
	await expect(app.answers.submit({
		searches: [firstEmpty, failure],
		answer: answer("retrieval_error", ["Search failed."], []),
	})).rejects.toMatchObject({ code: "ARCHIVIST_CITATION_RETRIEVAL_ERROR_REQUIRED" });

	await importGuide(app, "# Guide\nExact source sentence.");
	const populated = await app.search.search("source sentence");
	if (populated.kind !== "success" || populated.results.length === 0) {
		throw new Error("Expected populated successful search.");
	}
	await expect(app.answers.submit({
		searches: [firstEmpty, populated],
		answer: answer("no_evidence", [], []),
	})).rejects.toMatchObject({ code: "ARCHIVIST_CITATION_NO_EVIDENCE_EMPTY_REQUIRED" });
});

it("checks deadlines only for runs that own cited evidence", async () => {
	const store = new RunEvidenceStore();
	const expired = issueSearch(store, "expired evidence", 0);
	const current = issueSearch(store, "current evidence", QUERY_LIMITS.deadlineMs);
	const answers = new AnswerPublicationService({
		evidence: store,
		now: () => QUERY_LIMITS.deadlineMs + 1,
	});

	await expect(answers.submit({
		searches: [expired.search, current.search],
		answer: answer("grounded", [], [{
			heading: "Answer",
			claims: [{
				text: "Current fact.",
				citations: [{ evidenceId: current.evidence.evidenceId, quote: current.evidence.text }],
			}],
		}]),
	})).resolves.toMatchObject({ status: "grounded" });
	await expect(answers.submit({
		searches: [expired.search, current.search],
		answer: answer("grounded", [], [{
			heading: "Answer",
			claims: [{
				text: "Expired fact.",
				citations: [{ evidenceId: expired.evidence.evidenceId, quote: expired.evidence.text }],
			}],
		}]),
	})).rejects.toMatchObject({ code: "ARCHIVIST_QUERY_DEADLINE_EXCEEDED" });
});

it("rechecks each citation owner's deadline before acceptance", async () => {
	const store = new RunEvidenceStore();
	const issued = issueSearch(store, "exact evidence", 0);
	const times = [10, QUERY_LIMITS.deadlineMs + 1];
	const answers = new AnswerPublicationService({
		evidence: store,
		now: () => times.shift() ?? QUERY_LIMITS.deadlineMs + 1,
	});

	await expect(answers.submit({
		searches: [issued.search],
		answer: answer("grounded", [], [{
			heading: "Answer",
			claims: [{
				text: "Exact fact.",
				citations: [{ evidenceId: issued.evidence.evidenceId, quote: issued.evidence.text }],
			}],
		}]),
	})).rejects.toMatchObject({ code: "ARCHIVIST_QUERY_DEADLINE_EXCEEDED" });
	expect(times).toEqual([]);
});

it("renders every validated citation with application line coordinates", async () => {
	const app = await makeOfflinePublicationServices();
	await importGuide(app, "# Guide\nFirst source sentence.\nSecond source sentence.");
	const search = await app.search.search("source sentence");
	if (search.kind !== "success" || search.results[0] === undefined) {
		throw new Error("Expected issued evidence.");
	}
	const evidence = search.results[0];
	const published = await app.answers.submit({
		searches: [search],
		answer: answer("weak_evidence", [], [{
			heading: "Answer",
			claims: [{
				text: "Both source sentences are present.",
				citations: [
					{ evidenceId: evidence.evidenceId, quote: "First source sentence." },
					{ evidenceId: evidence.evidenceId, quote: "Second source sentence." },
				],
			}],
		}]),
	});

	expect(published.rendered).toBe([
		"Answer",
		`Both source sentences are present\\. [${evidence.mnemonic}]`,
		"",
		"Limitations:",
		"- The available corpus evidence is weak; treat this answer with caution.",
	].join("\n"));
	expect(published.rendered.match(new RegExp(`\\[${evidence.mnemonic}\\]`, "g"))).toHaveLength(1);
	expect(published.rendered).not.toContain("Source:");
	expect(published.rendered).not.toContain(evidence.text);
	expect(published.rendered).not.toContain("offset");
});

import { expect, it } from "vitest";
import { QUERY_LIMITS, type GroundedAnswer, type QueryRunId } from "../../src/domain/contracts.js";
import { AnswerPublicationService } from "../../src/evidence/publication.js";
import { makeOfflinePublicationServices, importGuide } from "../helpers.js";

function answer(
	status: GroundedAnswer["status"],
	limitations: readonly string[],
	sections: GroundedAnswer["sections"],
): GroundedAnswer {
	return { status, limitations, sections };
}

it("records accepted submission before returning application-rendered citations", async () => {
	const app = await makeOfflinePublicationServices();
	await importGuide(app, "# Guide\nExact source sentence.");
	const search = await app.search.search("source sentence");
	if (search.kind !== "success") throw new Error("Expected a successful search.");
	const evidence = search.results[0];
	if (evidence === undefined) throw new Error("Expected issued evidence.");
	const published = await app.answers.submit({
		queryRunId: search.queryRunId,
		answer: answer("grounded", ["SMUGGLED_GROUNDED_LIMITATION says Mars is inhabited."], [
			{
				heading: "SMUGGLED_GROUNDED_HEADING says Mars is inhabited.",
				claims: [
					{
						text: "Exact source sentence.",
						citations: [
							{ evidenceId: evidence.evidenceId, quote: "Exact source sentence." },
						],
					},
				],
			},
		]),
	});

	expect(published.rendered).toContain("Answer\nExact source sentence.");
	expect(published.rendered).toContain("Source: guide.md, lines 2-2");
	expect(published.rendered).toContain(
		"This answer is limited to claims supported by the cited corpus evidence.",
	);
	expect(published.rendered).not.toMatch(/SMUGGLED_GROUNDED|Mars is inhabited/);
	const events = app.traces.get(search.queryRunId)?.events;
	expect(events?.slice(-3).map((event) => event.type)).toEqual([
		"answer_submitted",
		"answer_validated",
		"final_status",
	]);
	expect(events?.every((event, index, values) =>
		index === 0 || event.elapsedMs >= values[index - 1]!.elapsedMs,
	)).toBe(true);
});

it("keeps one invalid submission open for a corrected answer", async () => {
	const app = await makeOfflinePublicationServices();
	await importGuide(app, "# Guide\nExact source sentence.");
	const search = await app.search.search("source sentence");
	if (search.kind !== "success" || search.results[0] === undefined) {
		throw new Error("Expected issued evidence.");
	}
	const evidence = search.results[0];
	const invalid = answer("grounded", [], [
		{
			heading: "Answer",
			claims: [{ text: "Exact source sentence.", citations: [{ evidenceId: evidence.evidenceId, quote: "not issued" }] }],
		},
	]);

	await expect(app.answers.submit({ queryRunId: search.queryRunId, answer: invalid })).rejects.toMatchObject({
		code: "ARCHIVIST_CITATION_QUOTE_INVALID",
	});
	const corrected = await app.answers.submit({
		queryRunId: search.queryRunId,
		answer: answer("partial", ["SMUGGLED_PARTIAL_LIMITATION says Venus is inhabited."], [
			{
				heading: "SMUGGLED_PARTIAL_HEADING says Venus is inhabited.",
				claims: [{ text: "Exact source sentence.", citations: [{ evidenceId: evidence.evidenceId, quote: "Exact source sentence." }] }],
			},
		]),
	});
	expect(corrected).toMatchObject({
		status: "partial",
		rendered: expect.stringContaining(
			"Some parts of the question were not supported by the available corpus evidence.",
		),
	});
	expect(corrected.rendered).not.toMatch(/SMUGGLED_PARTIAL|Venus is inhabited/);

	const trace = app.traces.get(search.queryRunId);
	const renderedTrace = app.traces.render(search.queryRunId);
	expect(renderedTrace).not.toMatch(/SMUGGLED_PARTIAL|Venus is inhabited/);
	expect(trace?.events.map((event) => event.type)).toEqual([
		"search_completed",
		"answer_submitted",
		"answer_validation_failed",
		"answer_submitted",
		"answer_validated",
		"final_status",
	]);
	expect(trace?.status).toBe("partial");
});

it("rejects duplicate submission after a terminal publication without another trace event", async () => {
	const app = await makeOfflinePublicationServices();
	const search = await app.search.search("unrelated words");
	if (search.kind !== "success") throw new Error("Expected successful empty search.");
	const input = { queryRunId: search.queryRunId, answer: answer("no_evidence", ["No matching source was found."], []) };
	await app.answers.submit(input);
	const eventCount = app.traces.get(search.queryRunId)?.events.length;

	await expect(app.answers.submit(input)).rejects.toMatchObject({ code: "ARCHIVIST_ANSWER_SUBMISSION_CLOSED" });
	expect(app.traces.get(search.queryRunId)?.events).toHaveLength(eventCount ?? 0);
});

it("fails closed for unknown-run and cross-run citation evidence", async () => {
	const app = await makeOfflinePublicationServices();
	await importGuide(app, "# Guide\nExact source sentence.");
	const first = await app.search.search("source sentence");
	const second = await app.search.search("source sentence");
	if (first.kind !== "success" || second.kind !== "success" || first.results[0] === undefined) {
		throw new Error("Expected issued evidence.");
	}
	const cited = answer("grounded", [], [
		{ heading: "Answer", claims: [{ text: "Exact source sentence.", citations: [{ evidenceId: first.results[0].evidenceId, quote: "Exact source sentence." }] }] },
	]);

	await expect(app.answers.submit({ queryRunId: "run_unknown" as QueryRunId, answer: cited })).rejects.toMatchObject({
		code: "ARCHIVIST_ANSWER_SEARCH_REQUIRED",
	});
	await expect(
		app.answers.submit({
			queryRunId: second.queryRunId,
			answer: answer("grounded", [], [
				{ heading: "Answer", claims: [{ text: "Exact source sentence.", citations: [{ evidenceId: "ev_unknown", quote: "Exact source sentence." }] }] },
			]),
		}),
	).rejects.toMatchObject({ code: "ARCHIVIST_CITATION_EVIDENCE_INVALID" });
	await expect(app.answers.submit({ queryRunId: second.queryRunId, answer: cited })).rejects.toMatchObject({
		code: "ARCHIVIST_CITATION_EVIDENCE_INVALID",
	});
});

it("allows only no_evidence for a successful search with zero issued evidence", async () => {
	for (const status of ["grounded", "partial", "weak_evidence"] as const) {
		const app = await makeOfflinePublicationServices();
		const search = await app.search.search("unrelated words");
		if (search.kind !== "success") throw new Error("Expected successful empty search.");

		await expect(
			app.answers.submit({
				queryRunId: search.queryRunId,
				answer: answer(status, [], []),
			}),
		).rejects.toMatchObject({ code: "ARCHIVIST_ANSWER_CITATION_REQUIRED" });
		expect(app.traces.get(search.queryRunId)?.events.map((event) => event.type)).toEqual([
			"search_completed",
			"answer_submitted",
			"answer_validation_failed",
		]);
		expect(app.traces.get(search.queryRunId)).not.toHaveProperty("status");
	}

	const emptyApp = await makeOfflinePublicationServices();
	const empty = await emptyApp.search.search("unrelated words");
	if (empty.kind !== "success") throw new Error("Expected successful empty search.");
	await expect(
		emptyApp.answers.submit({
			queryRunId: empty.queryRunId,
			answer: answer("grounded", [], []),
		}),
	).rejects.toMatchObject({ code: "ARCHIVIST_ANSWER_CITATION_REQUIRED" });
	await expect(
		emptyApp.answers.submit({
			queryRunId: empty.queryRunId,
			answer: answer("no_evidence", ["SMUGGLED_NO_EVIDENCE says Jupiter is inhabited."], []),
		}),
	).resolves.toMatchObject({
		rendered: "No evidence was found in the corpus.",
	});

	const populatedApp = await makeOfflinePublicationServices();
	await importGuide(populatedApp, "# Guide\nExact source sentence.");
	const populated = await populatedApp.search.search("Exact source sentence.");
	if (populated.kind !== "success" || populated.results.length === 0) {
		throw new Error("Expected a successful search with issued evidence.");
	}
	await expect(
		populatedApp.answers.submit({
			queryRunId: populated.queryRunId,
			answer: answer("no_evidence", [], []),
		}),
	).rejects.toMatchObject({ code: "ARCHIVIST_CITATION_NO_EVIDENCE_EMPTY_REQUIRED" });
});

it("publishes a claim-free deterministic retrieval failure from the failed-search trace", async () => {
	const app = await makeOfflinePublicationServices();
	const run = app.evidence.begin("question", Date.now());
	app.traces.start(run.queryRunId, "question");
	app.traces.append(run.queryRunId, {
		type: "search_failed",
		elapsedMs: 1,
		code: "ARCHIVIST_RETRIEVAL_FAILED",
		details: {},
	});

	await expect(
		app.answers.submit({
			queryRunId: run.queryRunId,
			answer: answer("retrieval_error", ["SMUGGLED_RETRIEVAL says Saturn is inhabited."], []),
		}),
	).resolves.toMatchObject({
		status: "retrieval_error",
		rendered: "The corpus retrieval could not be completed.",
	});
	expect(app.traces.get(run.queryRunId)?.events.map((event) => event.type)).toEqual([
		"search_failed",
		"answer_submitted",
		"answer_validated",
		"final_status",
	]);
});

it("records deadline-relative elapsed time for expiry at publication entry", async () => {
	const app = await makeOfflinePublicationServices();
	const startedAt = 50_000;
	const privateQuestion = "PRIVATE_ENTRY_QUESTION";
	const run = app.evidence.begin(privateQuestion, startedAt);
	app.traces.start(run.queryRunId, privateQuestion);
	app.traces.append(run.queryRunId, {
		type: "search_completed",
		elapsedMs: 50,
		details: { evidenceCount: 0 },
	});
	const answers = new AnswerPublicationService({
		evidence: app.evidence,
		traces: app.traces,
		now: () => startedAt + QUERY_LIMITS.deadlineMs + 1,
	});

	await expect(answers.submit({
		queryRunId: run.queryRunId,
		answer: answer("no_evidence", ["No evidence."], []),
	})).rejects.toMatchObject({ code: "ARCHIVIST_QUERY_DEADLINE_EXCEEDED" });

	const trace = app.traces.get(run.queryRunId);
	expect(trace?.status).toBe("weak_evidence");
	expect(trace?.events.map((event) => event.type)).toEqual([
		"search_completed",
		"query_failed",
	]);
	expect(trace?.events.map((event) => event.elapsedMs)).toEqual([
		50,
		QUERY_LIMITS.deadlineMs + 1,
	]);
	expect(trace?.events.at(-1)).toMatchObject({
		code: "ARCHIVIST_QUERY_DEADLINE_EXCEEDED",
		details: {},
	});
	expect(app.traces.render(run.queryRunId)).not.toContain(privateQuestion);
});

it("records deadline-relative elapsed time when expiry occurs before terminal acceptance", async () => {
	const app = await makeOfflinePublicationServices();
	const startedAt = 90_000;
	const privateQuestion = "PRIVATE_PRETERMINAL_QUESTION";
	const run = app.evidence.begin(privateQuestion, startedAt);
	app.traces.start(run.queryRunId, privateQuestion);
	app.traces.append(run.queryRunId, {
		type: "search_completed",
		elapsedMs: 1,
		details: { evidenceCount: 0 },
	});
	const times = [startedAt + 10, startedAt + 20, startedAt + QUERY_LIMITS.deadlineMs + 1];
	const answers = new AnswerPublicationService({
		evidence: app.evidence,
		traces: app.traces,
		now: () => times.shift() ?? startedAt + QUERY_LIMITS.deadlineMs + 1,
	});

	await expect(answers.submit({
		queryRunId: run.queryRunId,
		answer: answer("no_evidence", ["No evidence."], []),
	})).rejects.toMatchObject({ code: "ARCHIVIST_QUERY_DEADLINE_EXCEEDED" });

	const trace = app.traces.get(run.queryRunId);
	expect(times).toEqual([]);
	expect(trace?.status).toBe("weak_evidence");
	expect(trace?.events.map((event) => event.type)).toEqual([
		"search_completed",
		"answer_submitted",
		"query_failed",
	]);
	expect(trace?.events.map((event) => event.elapsedMs)).toEqual([
		1,
		20,
		QUERY_LIMITS.deadlineMs + 1,
	]);
	expect(trace?.events.at(-1)).toMatchObject({
		code: "ARCHIVIST_QUERY_DEADLINE_EXCEEDED",
		details: {},
	});
	expect(trace?.events.some((event) => event.type === "answer_validated")).toBe(false);
	expect(app.traces.render(run.queryRunId)).not.toContain(privateQuestion);
});

it("keeps validation elapsed nondecreasing when the injected clock moves backwards", async () => {
	const app = await makeOfflinePublicationServices();
	const startedAt = 10_000;
	const run = app.evidence.begin("PRIVATE_VALIDATION_QUESTION", startedAt);
	app.traces.start(run.queryRunId, "PRIVATE_VALIDATION_QUESTION");
	app.traces.append(run.queryRunId, {
		type: "search_completed",
		elapsedMs: 400,
		details: { evidenceCount: 0 },
	});
	const times = [startedAt + 300, startedAt + 200];
	const answers = new AnswerPublicationService({
		evidence: app.evidence,
		traces: app.traces,
		now: () => times.shift() ?? startedAt + 100,
	});

	await expect(answers.submit({
		queryRunId: run.queryRunId,
		answer: {},
	})).rejects.toMatchObject({ code: "ARCHIVIST_ANSWER_INVALID" });

	const trace = app.traces.get(run.queryRunId);
	expect(times).toEqual([]);
	expect(trace?.events.map((event) => event.elapsedMs)).toEqual([400, 400, 400]);
	expect(trace?.events.map((event) => event.type)).toEqual([
		"search_completed",
		"answer_submitted",
		"answer_validation_failed",
	]);
	expect(app.traces.render(run.queryRunId)).not.toContain("PRIVATE_VALIDATION_QUESTION");
});

it("uses one query-relative acceptance time for final events at the 120 second boundary", async () => {
	const app = await makeOfflinePublicationServices();
	const run = app.evidence.begin("private question", 0);
	app.traces.start(run.queryRunId, "private question");
	app.traces.append(run.queryRunId, {
		type: "search_completed",
		elapsedMs: 1,
		details: { evidenceCount: 0 },
	});
	const times = [10, 20, QUERY_LIMITS.deadlineMs];
	const answers = new AnswerPublicationService({
		evidence: app.evidence,
		traces: app.traces,
		now: () => times.shift() ?? QUERY_LIMITS.deadlineMs + 1,
	});

	await answers.submit({
		queryRunId: run.queryRunId,
		answer: answer("no_evidence", ["SMUGGLED_LIMITATION"], []),
	});

	expect(times).toEqual([]);
	expect(app.traces.get(run.queryRunId)?.events.map((event) => event.elapsedMs)).toEqual([
		1,
		20,
		QUERY_LIMITS.deadlineMs,
		QUERY_LIMITS.deadlineMs,
	]);
});

it("renders every validated citation with application line coordinates and visible limitations", async () => {
	const app = await makeOfflinePublicationServices();
	await importGuide(app, "# Guide\nFirst source sentence.\nSecond source sentence.");
	const search = await app.search.search("source sentence");
	if (search.kind !== "success" || search.results[0] === undefined) {
		throw new Error("Expected issued evidence.");
	}
	const evidence = search.results[0];
	const published = await app.answers.submit({
		queryRunId: search.queryRunId,
		answer: answer("weak_evidence", ["SMUGGLED_WEAK_LIMITATION says Mercury is inhabited."], [
			{
				heading: "SMUGGLED_WEAK_HEADING says Mercury is inhabited.",
				claims: [
					{
						text: "Both source sentences are present.",
						citations: [
							{ evidenceId: evidence.evidenceId, quote: "First source sentence." },
							{ evidenceId: evidence.evidenceId, quote: "Second source sentence." },
						],
					},
				],
			},
		]),
	});

	expect(published.rendered).toBe([
		"Answer",
		"Both source sentences are present.",
		"Source: guide.md, lines 2-2",
		"Source: guide.md, lines 3-3",
		"",
		"Limitations:",
		"- The available corpus evidence is weak; treat this answer with caution.",
	].join("\n"));
	expect(published.rendered).not.toMatch(/SMUGGLED_WEAK|Mercury is inhabited/);
	expect(published.rendered).not.toContain(evidence.text);
	expect(published.rendered).not.toContain("offset");
});

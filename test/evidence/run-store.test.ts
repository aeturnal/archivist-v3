import { expect, it } from "vitest";
import {
	Layer1QueryQualityPolicy,
	RunEvidenceStore,
} from "../../src/evidence/run-store.js";
import { QUERY_LIMITS, type RetrievalCandidate, type VectorHit } from "../../src/domain/contracts.js";

function hit(
	overrides: Partial<VectorHit> = {},
): VectorHit {
	return {
		rowId: "row_a",
		documentId: "doc_a",
		versionId: "ver_a",
		chunkId: "chunk_a",
		text: "private evidence",
		headingPath: ["Guide", "Private"],
		characterStart: 0,
		characterEnd: 16,
		lineStart: 1,
		lineEnd: 1,
		contentHash: "content-hash",
		chunkingVersion: "heading-v1",
		indexFingerprint: "index-fingerprint",
		score: 1,
		...overrides,
	};
}

function candidate(
	index: number,
	overrides: Partial<VectorHit> = {},
): RetrievalCandidate {
	return {
		hit: hit({ documentId: `doc_${index}`, rowId: `row_${index}`, ...overrides }),
		attributableScore: index,
	};
}

function expectCode(action: () => void, code: string): void {
	try {
		action();
	} catch (error) {
		expect(error).toMatchObject({ code });
		return;
	}
	throw new Error(`Expected ${code} to be thrown.`);
}

it("rejects another run's evidence before exposing its text", async () => {
	const store = new RunEvidenceStore();
	const first = store.begin("one", 0);
	const second = store.begin("two", 0);
	const evidence = store.issue(first.queryRunId, hit(), "Guide", "alpha beta gamma");

	await expect(store.read(second.queryRunId, evidence.evidenceId, 1)).rejects.toMatchObject({
		code: "ARCHIVIST_EVIDENCE_RUN_MISMATCH",
	});
	expect(store.getIssued(second.queryRunId, evidence.evidenceId)).toBeUndefined();
	expect(store.getIssued(first.queryRunId, evidence.evidenceId)?.text).toBe(
		"private evidence",
	);
});

it("restricts run-set lookup to the private owner and returns defensive copies", () => {
	const store = new RunEvidenceStore();
	const first = store.begin("one", 0);
	const second = store.begin("two", 0);
	const evidence = store.issue(second.queryRunId, hit(), "Second", "alpha beta gamma");

	expect(
		store.getIssuedFromRuns(new Set([first.queryRunId]), evidence.evidenceId),
	).toBeUndefined();

	const allowed = store.getIssuedFromRuns(
		new Set([first.queryRunId, second.queryRunId]),
		evidence.evidenceId,
	);
	expect(allowed).toMatchObject({
		queryRunId: second.queryRunId,
		evidence: { mnemonic: "alpha beta gamma" },
	});
	if (allowed === undefined) throw new Error("Expected the owning run evidence.");
	(allowed.evidence.headingPath as string[]).push("mutated");
	expect(
		store.getIssuedFromRuns(new Set([second.queryRunId]), evidence.evidenceId)?.evidence
			.headingPath,
	).toEqual(["Guide", "Private"]);
});

it("allows exactly one search and gives deadline errors precedence", () => {
	const policy = new Layer1QueryQualityPolicy();
	const initial = policy.begin("one", 0);
	const searched = policy.permitSearch(initial, QUERY_LIMITS.deadlineMs);

	expect(searched.searchCount).toBe(1);
	expectCode(
		() => policy.permitSearch(searched, QUERY_LIMITS.deadlineMs),
		"ARCHIVIST_SEARCH_LIMIT",
	);
	expectCode(
		() => policy.permitSearch(searched, QUERY_LIMITS.deadlineMs + 1),
		"ARCHIVIST_QUERY_DEADLINE_EXCEEDED",
	);
});

it("returns immutable budget snapshots and validates finite non-negative inputs", () => {
	const policy = new Layer1QueryQualityPolicy();
	const initial = policy.begin("one", 0);
	const searched = policy.permitSearch(initial, 0);
	const read = policy.permitEvidenceRead(initial, 40_000, 0);

	expect(searched).not.toBe(initial);
	expect(read).not.toBe(initial);
	expect(read).toMatchObject({ evidenceReadCount: 1, exposedCharacters: 40_000 });
	expect(initial).toEqual({
		searchCount: 0,
		evidenceReadCount: 0,
		exposedCharacters: 0,
		deadlineMs: QUERY_LIMITS.deadlineMs,
	});
	expectCode(
		() => policy.begin("one", Number.NaN),
		"ARCHIVIST_QUERY_BUDGET_INVALID",
	);
	expectCode(
		() => policy.permitSearch(initial, -1),
		"ARCHIVIST_QUERY_BUDGET_INVALID",
	);
	expectCode(
		() => policy.permitEvidenceRead(initial, -1, 0),
		"ARCHIVIST_QUERY_BUDGET_INVALID",
	);
	expectCode(
		() => policy.permitEvidenceRead(initial, 1, Number.POSITIVE_INFINITY),
		"ARCHIVIST_QUERY_BUDGET_INVALID",
	);
});

it("rejects non-finite or negative values in supplied budget snapshots", () => {
	const policy = new Layer1QueryQualityPolicy();
	const budget = policy.begin("one", 0);

	for (const invalidBudget of [
		{ ...budget, searchCount: Number.POSITIVE_INFINITY },
		{ ...budget, evidenceReadCount: Number.NaN },
		{ ...budget, exposedCharacters: -1 },
		{ ...budget, deadlineMs: Number.NEGATIVE_INFINITY },
	]) {
		expectCode(
			() => policy.permitSearch(invalidBudget, 0),
			"ARCHIVIST_QUERY_BUDGET_INVALID",
		);
	}
});

it("never rejects evidence reads because aggregate character telemetry is large", async () => {
	const store = new RunEvidenceStore();
	const run = store.begin("large", 0);
	const text = "x".repeat(10_000);
	const evidence = store.issue(run.queryRunId, hit({ text }), "Guide", "alpha beta gamma");

	for (let index = 0; index < QUERY_LIMITS.evidenceReads; index += 1) {
		await expect(store.read(run.queryRunId, evidence.evidenceId, index)).resolves.toMatchObject({
			text,
		});
	}
	await expect(store.read(run.queryRunId, evidence.evidenceId, 100)).rejects.toMatchObject({
		code: "ARCHIVIST_EVIDENCE_READ_LIMIT",
	});
});

it("rejects deadline before exhausted evidence budgets and leaves rejected reads unspent", async () => {
	const store = new RunEvidenceStore();
	const run = store.begin("one", 0);
	const evidence = store.issue(run.queryRunId, hit({ text: "x" }), "Guide", "alpha beta gamma");

	for (let index = 0; index < QUERY_LIMITS.evidenceReads; index += 1) {
		await store.read(run.queryRunId, evidence.evidenceId, index);
	}
	await expect(
		store.read(run.queryRunId, evidence.evidenceId, QUERY_LIMITS.deadlineMs + 1),
	).rejects.toMatchObject({ code: "ARCHIVIST_QUERY_DEADLINE_EXCEEDED" });
	await expect(store.read(run.queryRunId, evidence.evidenceId, 100)).rejects.toMatchObject({
		code: "ARCHIVIST_EVIDENCE_READ_LIMIT",
	});
});

it("authoritatively reports elapsed time and asserts a run deadline by query run ID", () => {
	const store = new RunEvidenceStore();
	const run = store.begin("private question", 10);

	expect(store.elapsedMs(run.queryRunId, 9)).toBe(0);
	expect(store.elapsedMs(run.queryRunId, 110)).toBe(100);
	expect(store.elapsedMs(run.queryRunId, 10 + QUERY_LIMITS.deadlineMs + 1)).toBe(
		QUERY_LIMITS.deadlineMs + 1,
	);
	expect(() => store.assertDeadline(run.queryRunId, 10 + QUERY_LIMITS.deadlineMs)).not.toThrow();
	expectCode(
		() => store.assertDeadline(run.queryRunId, 10 + QUERY_LIMITS.deadlineMs + 1),
		"ARCHIVIST_QUERY_DEADLINE_EXCEEDED",
	);
	expectCode(
		() => store.elapsedMs("run_unknown", 10),
		"ARCHIVIST_QUERY_RUN_UNKNOWN",
	);
	expect(JSON.stringify(store.elapsedMs(run.queryRunId, 110))).not.toContain("private question");
});

it("rejects unknown runs and evidence IDs without exposing text", async () => {
	const store = new RunEvidenceStore();
	const run = store.begin("one", 0);

	await expect(store.read(run.queryRunId, "ev_unknown", 1)).rejects.toMatchObject({
		code: "ARCHIVIST_EVIDENCE_UNKNOWN",
	});
	await expect(store.read("run_unknown", "ev_unknown", 1)).rejects.toMatchObject({
		code: "ARCHIVIST_QUERY_RUN_UNKNOWN",
	});
	expectCode(
		() => store.issue("run_unknown", hit(), "Guide", "alpha beta gamma"),
		"ARCHIVIST_QUERY_RUN_UNKNOWN",
	);
});

it("allows repeated reads while charging each accepted read", async () => {
	const store = new RunEvidenceStore();
	const run = store.begin("one", 0);
	const evidence = store.issue(
		run.queryRunId,
		hit({ text: "repeat" }),
		"Guide",
		"alpha beta gamma",
	);

	await expect(store.read(run.queryRunId, evidence.evidenceId, 1)).resolves.toMatchObject({
		text: "repeat",
	});
	await expect(store.read(run.queryRunId, evidence.evidenceId, 2)).resolves.toMatchObject({
		text: "repeat",
	});
});

it("issues opaque prefixed IDs with complete exact text and safe display metadata", () => {
	const store = new RunEvidenceStore();
	const run = store.begin("one", 0);
	const evidence = store.issue(
		run.queryRunId,
		hit({ text: "p".repeat(501) }),
		"Guide",
		"alpha beta gamma",
	);

	expect(run.queryRunId).toMatch(/^run_[0-9a-f-]{36}$/);
	expect(evidence.evidenceId).toMatch(/^ev_[0-9a-f-]{36}$/);
	expect(evidence).toEqual({
		evidenceId: evidence.evidenceId,
		mnemonic: "alpha beta gamma",
		text: "p".repeat(501),
		displayName: "Guide",
		headingPath: ["Guide", "Private"],
	});
	expect(JSON.stringify(evidence)).not.toContain("content-hash");
	expect(JSON.stringify(evidence)).not.toContain("index-fingerprint");
	expect(JSON.stringify(evidence)).not.toContain("row_a");
});

it("keeps only citation-safe fields in same-run trusted issued evidence", () => {
	const store = new RunEvidenceStore();
	const run = store.begin("one", 0);
	const evidence = store.issue(run.queryRunId, hit(), "Guide", "alpha beta gamma");
	const issued = store.getIssued(run.queryRunId, evidence.evidenceId);

	expect(issued).toEqual({
		evidenceId: evidence.evidenceId,
		mnemonic: "alpha beta gamma",
		chunkId: "chunk_a",
		documentId: "doc_a",
		versionId: "ver_a",
		text: "private evidence",
		displayName: "Guide",
		headingPath: ["Guide", "Private"],
		characterStart: 0,
		characterEnd: 16,
		lineStart: 1,
		lineEnd: 1,
	});
});

it("preserves raw candidate order, full identity deduplication, and the candidate cap", () => {
	const policy = new Layer1QueryQualityPolicy();
	const first = candidate(1, { documentId: "doc", versionId: "ver", chunkId: "chunk" });
	const duplicate = candidate(2, { documentId: "doc", versionId: "ver", chunkId: "chunk" });
	const sameChunkDifferentSpan = candidate(3, {
		documentId: "doc",
		versionId: "ver",
		chunkId: "chunk",
		characterStart: 17,
		characterEnd: 30,
		lineStart: 2,
		lineEnd: 3,
	});
	const merged = policy.mergeCandidates([
		first,
		duplicate,
		sameChunkDifferentSpan,
		...Array.from({ length: 12 }, (_, index) => candidate(index + 4)),
	]);

	expect(merged).toHaveLength(QUERY_LIMITS.candidates);
	expect(merged.map((item) => item.hit.rowId)).toEqual([
		"row_1",
		"row_3",
		...Array.from({ length: 10 }, (_, index) => `row_${index + 4}`),
	]);
	expect(policy.selectEvidence(merged)).toEqual(merged);
	expect(policy.selectEvidence(Array.from({ length: 13 }, (_, index) => candidate(index)))).toHaveLength(
		QUERY_LIMITS.candidates,
	);
	expect(policy.classify([])).toBe("absent");
	expect(policy.classify([hit()])).toBe("weak");
});

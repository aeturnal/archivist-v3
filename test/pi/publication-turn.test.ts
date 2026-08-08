import { expect, it } from "vitest";
import type { SearchResponse } from "../../src/retrieval/search-service.js";
import { PublicationTurn } from "../../src/pi/publication-turn.js";

function search(queryRunId: string, text: string) {
	return {
		kind: "success",
		queryRunId: queryRunId as SearchResponse["queryRunId"],
		results: [{
			evidenceId: `${queryRunId}-evidence` as SearchResponse["results"][number]["evidenceId"],
			mnemonic: "senso-udell-coarb-3389" as SearchResponse["results"][number]["mnemonic"],
			text,
			displayName: "Source document",
			heading: "Evidence",
		}],
	} satisfies SearchResponse;
}

it("records isolated search snapshots and resets them", () => {
	const turn = new PublicationTurn();
	const firstSearch = search("first-run", "Original first evidence.");
	const secondSearch = search("second-run", "Original second evidence.");

	turn.recordSearch(firstSearch);
	turn.recordSearch(secondSearch);
	firstSearch.results[0]!.text = "Mutated source evidence.";
	const returned = turn.searches();
	(returned[0]!.results[0] as { text: string }).text = "Mutated returned evidence.";

	expect(turn.hasSearches()).toBe(true);
	expect(turn.searches().map((recorded) => recorded.queryRunId)).toEqual([
		"first-run",
		"second-run",
	]);
	expect(turn.searches()[0]?.results[0]?.text).toBe("Original first evidence.");

	turn.reset();

	expect(turn.hasSearches()).toBe(false);
	expect(turn.searches()).toEqual([]);
});

it("tracks evidence read attempts and permits only pairs issued by current successful searches", () => {
	const turn = new PublicationTurn();
	const successful = search("current-run", "Current evidence.");
	const failed: SearchResponse = {
		kind: "retrieval_error",
		queryRunId: "failed-run" as SearchResponse["queryRunId"],
		results: [],
		error: { code: "ARCHIVIST_RETRIEVAL_FAILED", message: "Private failure." },
	};
	const evidence = successful.results[0]!;

	turn.recordSearch(successful);
	turn.recordSearch(failed);

	expect(turn.permitsEvidenceRead(successful.queryRunId, evidence.evidenceId)).toBe(true);
	expect(turn.permitsEvidenceRead("unknown-run", evidence.evidenceId)).toBe(false);
	expect(turn.permitsEvidenceRead(successful.queryRunId, "other-evidence")).toBe(false);
	expect(turn.permitsEvidenceRead(failed.queryRunId, evidence.evidenceId)).toBe(false);
	expect(turn.requiresEnforcement()).toBe(true);

	turn.reset();
	turn.recordEvidenceReadAttempt();
	expect(turn.requiresEnforcement()).toBe(true);
	turn.reset();
	expect(turn.requiresEnforcement()).toBe(false);
});

it("permits one finalized submission and keeps completion closed until reset", () => {
	const turn = new PublicationTurn();

	expect(turn.requiresEnforcement()).toBe(false);
	expect(turn.hasSubmissionAttempt()).toBe(false);
	expect(turn.finalizeSubmission()).toBe(true);
	expect(turn.hasSubmissionAttempt()).toBe(true);
	expect(turn.requiresEnforcement()).toBe(true);
	expect(turn.finalizeSubmission()).toBe(false);
	expect(turn.beginSubmission()).toBe(true);
	expect(turn.hasSubmissionAttempt()).toBe(true);
	expect(turn.beginSubmission()).toBe(false);

	turn.accept("Validated answer. [senso-udell-coarb-3389]");
	expect(turn.pendingRendering()).toBe("Validated answer. [senso-udell-coarb-3389]");
	expect(() => turn.accept("A second rendering.")).toThrow();

	turn.complete();
	expect(turn.pendingRendering()).toBeUndefined();
	expect(turn.isComplete()).toBe(true);
	expect(turn.finalizeSubmission()).toBe(false);
	expect(turn.beginSubmission()).toBe(false);
	expect(() => turn.accept("Replacement rendering.")).toThrow();

	turn.reset();
	turn.reset();
	expect(turn.pendingRendering()).toBeUndefined();
	expect(turn.hasSubmissionAttempt()).toBe(false);
	expect(turn.requiresEnforcement()).toBe(false);
	expect(turn.isComplete()).toBe(false);
	expect(turn.finalizeSubmission()).toBe(true);
});

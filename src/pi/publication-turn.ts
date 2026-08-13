import type { SearchResponse } from "../retrieval/search-service.js";

export class PublicationTurn {
	#searches: SearchResponse[] = [];
	#pendingRendering: string | undefined;
	#acceptedRendering: string | undefined;
	#submissionFinalized = false;
	#submissionStarted = false;
	#correctionPending = false;
	#correctionUsed = false;
	#reminderPending = false;
	#reminderUsed = false;
	#evidenceReadAttempt = false;
	#providerFailure = false;
	#completed = false;

	reset(): void {
		this.#searches = [];
		this.#pendingRendering = undefined;
		this.#acceptedRendering = undefined;
		this.#submissionFinalized = false;
		this.#submissionStarted = false;
		this.#correctionPending = false;
		this.#correctionUsed = false;
		this.#reminderPending = false;
		this.#reminderUsed = false;
		this.#evidenceReadAttempt = false;
		this.#providerFailure = false;
		this.#completed = false;
	}

	recordSearch(search: SearchResponse): void {
		this.#searches.push(structuredClone(search));
	}

	searches(): readonly SearchResponse[] {
		return structuredClone(this.#searches);
	}

	hasSearches(): boolean {
		return this.#searches.length > 0;
	}

	permitsEvidenceRead(queryRunId: string, evidenceId: string): boolean {
		return this.#searches.some((search) =>
			search.kind === "success" &&
			search.queryRunId === queryRunId &&
			search.results.some((evidence) => evidence.evidenceId === evidenceId)
		);
	}

	recordEvidenceReadAttempt(): void {
		this.#evidenceReadAttempt = true;
	}

	hasEvidenceReadAttempt(): boolean {
		return this.#evidenceReadAttempt;
	}

	requestReminder(): boolean {
		if (this.#reminderUsed || this.#completed) return false;
		this.#reminderPending = true;
		this.#reminderUsed = true;
		return true;
	}

	awaitingReminder(): boolean {
		return this.#reminderPending;
	}

	hasSubmissionAttempt(): boolean {
		return this.#submissionFinalized;
	}

	recordProviderFailure(): void {
		this.#providerFailure = true;
	}

	hasProviderFailure(): boolean {
		return this.#providerFailure;
	}

	finalizeSubmission(): boolean {
		if (this.#submissionFinalized || this.#completed) return false;
		this.#reminderPending = false;
		this.#submissionFinalized = true;
		return true;
	}

	beginSubmission(): boolean {
		if (this.#submissionStarted || this.#completed) return false;
		this.#submissionFinalized = true;
		this.#submissionStarted = true;
		this.#correctionPending = false;
		return true;
	}

	allowCorrection(): boolean {
		if (!this.#submissionFinalized || this.#correctionUsed || this.#completed) return false;
		this.#submissionFinalized = false;
		this.#submissionStarted = false;
		this.#correctionPending = true;
		this.#correctionUsed = true;
		return true;
	}

	awaitingCorrection(): boolean {
		return this.#correctionPending;
	}

	requiresEnforcement(): boolean {
		return this.hasSearches() || this.hasSubmissionAttempt() || this.#evidenceReadAttempt;
	}

	isComplete(): boolean {
		return this.#completed;
	}

	accept(rendered: string): void {
		if (this.#pendingRendering !== undefined || this.#completed) {
			throw new Error("This request cannot accept another validated rendering.");
		}
		this.#pendingRendering = rendered;
	}

	pendingRendering(): string | undefined {
		return this.#pendingRendering;
	}

	acceptedRendering(): string | undefined {
		return this.#acceptedRendering;
	}

	complete(): void {
		this.#acceptedRendering = this.#pendingRendering;
		this.#pendingRendering = undefined;
		this.#completed = true;
	}
}

import type { SearchResponse } from "../retrieval/search-service.js";

export class PublicationTurn {
	#searches: SearchResponse[] = [];
	#pendingRendering: string | undefined;
	#submissionFinalized = false;
	#submissionStarted = false;
	#completed = false;

	reset(): void {
		this.#searches = [];
		this.#pendingRendering = undefined;
		this.#submissionFinalized = false;
		this.#submissionStarted = false;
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

	hasSubmissionAttempt(): boolean {
		return this.#submissionFinalized;
	}

	finalizeSubmission(): boolean {
		if (this.#submissionFinalized || this.#completed) return false;
		this.#submissionFinalized = true;
		return true;
	}

	beginSubmission(): boolean {
		if (this.#submissionStarted || this.#completed) return false;
		this.#submissionFinalized = true;
		this.#submissionStarted = true;
		return true;
	}

	requiresEnforcement(): boolean {
		return this.hasSearches() || this.hasSubmissionAttempt();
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

	complete(): void {
		this.#pendingRendering = undefined;
		this.#completed = true;
	}
}

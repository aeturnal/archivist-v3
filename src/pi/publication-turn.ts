import type { SearchResponse } from "../retrieval/search-service.js";

export class PublicationTurn {
	#searches: SearchResponse[] = [];
	#pendingRendering: string | undefined;

	reset(): void {
		this.#searches = [];
		this.#pendingRendering = undefined;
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

	accept(rendered: string): void {
		if (this.#pendingRendering !== undefined) {
			throw new Error("A validated rendering is already pending.");
		}
		this.#pendingRendering = rendered;
	}

	pendingRendering(): string | undefined {
		return this.#pendingRendering;
	}

	complete(): void {
		this.#pendingRendering = undefined;
	}
}

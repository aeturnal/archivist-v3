export interface SearchTurnGateLike {
	consume(): boolean;
	reset(): void;
}

export class SearchTurnGate implements SearchTurnGateLike {
	#consumed = false;

	consume(): boolean {
		if (this.#consumed) return false;
		this.#consumed = true;
		return true;
	}

	reset(): void {
		this.#consumed = false;
	}
}

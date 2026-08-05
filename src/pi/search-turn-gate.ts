export const SEARCHES_PER_USER_MESSAGE = 3;

export interface SearchTurnDecision {
	readonly allowed: boolean;
	readonly used: number;
	readonly limit: number;
}

export interface SearchTurnGateLike {
	consume(): SearchTurnDecision;
	reset(): void;
}

export class SearchTurnGate implements SearchTurnGateLike {
	#used = 0;

	consume(): SearchTurnDecision {
		if (this.#used >= SEARCHES_PER_USER_MESSAGE) {
			return { allowed: false, used: this.#used, limit: SEARCHES_PER_USER_MESSAGE };
		}
		this.#used += 1;
		return { allowed: true, used: this.#used, limit: SEARCHES_PER_USER_MESSAGE };
	}

	reset(): void {
		this.#used = 0;
	}
}

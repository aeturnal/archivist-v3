import { expect, it } from "vitest";
import {
	SEARCHES_PER_USER_MESSAGE,
	SearchTurnGate,
} from "../../src/pi/search-turn-gate.js";

it("allows three searches, reports exhaustion, and resets", () => {
	const gate = new SearchTurnGate();

	expect(SEARCHES_PER_USER_MESSAGE).toBe(3);
	expect(gate.consume()).toEqual({ allowed: true, used: 1, limit: 3 });
	expect(gate.consume()).toEqual({ allowed: true, used: 2, limit: 3 });
	expect(gate.consume()).toEqual({ allowed: true, used: 3, limit: 3 });
	expect(gate.consume()).toEqual({ allowed: false, used: 3, limit: 3 });

	gate.reset();
	expect(gate.consume()).toEqual({ allowed: true, used: 1, limit: 3 });
});

import { expect, it } from "vitest";
import { SearchTurnGate } from "../../src/pi/search-turn-gate.js";

it("consumes once until reset", () => {
	const gate = new SearchTurnGate();

	expect(gate.consume()).toBe(true);
	expect(gate.consume()).toBe(false);
	gate.reset();
	expect(gate.consume()).toBe(true);
});

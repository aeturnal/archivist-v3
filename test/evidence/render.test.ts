import { expect, it } from "vitest";
import type { Citation } from "../../src/domain/contracts.js";
import { resolveCitation } from "../../src/evidence/render.js";

function citation(quote: string, occurrence?: number): Citation {
	return occurrence === undefined
		? { evidenceId: "ev_a", quote }
		: { evidenceId: "ev_a", quote, occurrence };
}

it("escapes regex metacharacters while resolving the selected occurrence", () => {
	const quote = ".+? [a-z] (test) $^|\\";
	const resolved = resolveCitation(citation(quote, 2), {
		text: `${quote}\nplain\n${quote}`,
		displayName: "Regex guide",
		lineStart: 20,
	});

	expect(resolved).toEqual({
		displayName: "Regex guide",
		lineStart: 22,
		lineEnd: 22,
	});
});

it("maps multiline selected characters from a chunk that starts mid-line", () => {
	const resolved = resolveCitation(citation("middle\nlast\n"), {
		text: "prefix middle\nlast\nnext",
		displayName: "Guide",
		lineStart: 7,
	});

	expect(resolved).toEqual({ displayName: "Guide", lineStart: 7, lineEnd: 8 });
});

it("keeps a quote-ending newline on the line containing that newline", () => {
	const resolved = resolveCitation(citation("prefix\n"), {
		text: "prefix\nnext",
		displayName: "Guide",
		lineStart: 4,
	});

	expect(resolved).toEqual({ displayName: "Guide", lineStart: 4, lineEnd: 4 });
});

it("maps a quote beginning at a newline across its line boundary", () => {
	const resolved = resolveCitation(citation("\nsecond"), {
		text: "first\nsecond",
		displayName: "Guide",
		lineStart: 4,
	});

	expect(resolved).toEqual({ displayName: "Guide", lineStart: 4, lineEnd: 5 });
});

it("resolves unicode text with application-managed line coordinates only", () => {
	const resolved = resolveCitation(citation("🙂\nnext"), {
		text: "é🙂\nnext",
		displayName: "Unicode guide",
		lineStart: 12,
	});

	expect(resolved).toEqual({
		displayName: "Unicode guide",
		lineStart: 12,
		lineEnd: 13,
	});
	expect(resolved).not.toHaveProperty("offset");
	expect(resolved).not.toHaveProperty("sourceLine");
});

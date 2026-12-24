import { expect, it } from "vitest";
import type { Citation, DocumentMnemonic } from "../../src/domain/contracts.js";
import type { ValidatedAnswer } from "../../src/evidence/citations.js";
import { renderAnswer, resolveCitation } from "../../src/evidence/render.js";

const mnemonic = "alpha-bravo-charlie-0001" as DocumentMnemonic;

function citation(quote: string, occurrence?: number): Citation {
	return occurrence === undefined
		? { evidenceId: "ev_a", quote }
		: { evidenceId: "ev_a", quote, occurrence };
}

it.each([
	["grounded", "Answer\n\nLimitations:\n- This answer is limited to claims supported by the cited corpus evidence."],
	["partial", "Answer\n\nLimitations:\n- Some parts of the question were not supported by the available corpus evidence."],
	["weak_evidence", "Answer\n\nLimitations:\n- The available corpus evidence is weak; treat this answer with caution."],
	["no_evidence", "No evidence was found in the corpus."],
	["retrieval_error", "The corpus retrieval could not be completed."],
] as const)("falls back for blank headings and never renders submitted limitations for %s", (status, expected) => {
	const answer: ValidatedAnswer = {
		status,
		sections: [{
			heading: " \n\t ",
			claims: [],
		}],
		limitations: [`SMUGGLED_${status}_LIMITATION says a planet is inhabited.`],
	};

	const rendered = renderAnswer(answer);
	expect(rendered).toBe(expected);
	expect(rendered).not.toMatch(/SMUGGLED|planet is inhabited/);
});

it("renders one compact label per mnemonic in first-occurrence order", () => {
	const firstMnemonic = "alpha-bravo-charlie-0001" as DocumentMnemonic;
	const secondMnemonic = "delta-echo-foxtrot-0002" as DocumentMnemonic;
	const answer: ValidatedAnswer = {
		status: "grounded",
		limitations: [],
		sections: [{
			heading: "  Start here: [model]\n# Next\u001b  ",
			claims: [{
				text: "Supported claim.",
				citations: [
					{
						evidenceId: "ev_a",
						quote: "first",
						resolved: {
							mnemonic: firstMnemonic,
							displayName: "First guide",
							lineStart: 10,
							lineEnd: 10,
						},
					},
					{
						evidenceId: "ev_b",
						quote: "second",
						resolved: {
							mnemonic: secondMnemonic,
							displayName: "Second guide",
							lineStart: 20,
							lineEnd: 20,
						},
					},
					{
						evidenceId: "ev_c",
						quote: "third",
						resolved: {
							mnemonic: firstMnemonic,
							displayName: "First guide",
							lineStart: 30,
							lineEnd: 30,
						},
					},
				],
			}, { text: "Another supported claim.", citations: [] }],
		}, { heading: "Another section", claims: [{ text: "Final claim.", citations: [] }] }],
	};
	const before = structuredClone(answer);

	const rendered = renderAnswer(answer);

	expect(rendered).toBe([
		"Start here: \\[model\\] \\# Next",
		"",
		`Supported claim\\. [${firstMnemonic}] [${secondMnemonic}]`,
		"",
		"Another supported claim\\.",
		"",
		"Another section",
		"",
		"Final claim\\.",
		"",
		"Limitations:",
		"- This answer is limited to claims supported by the cited corpus evidence.",
	].join("\n"));
	expect(rendered.match(new RegExp(`\\[${firstMnemonic}\\]`, "g"))).toHaveLength(1);
	expect(rendered).not.toContain("Source:");
	expect(answer).toEqual(before);
});

it.each([
	[
		"decimal entities",
		"&#91;senso-udell-coarb-3389&#93;",
		"&amp;\\#91;senso\\-udell\\-coarb\\-3389&amp;\\#93;",
	],
	[
		"hexadecimal entities",
		"&#x5b;senso-udell-coarb-3389&#x5d;",
		"&amp;\\#x5b;senso\\-udell\\-coarb\\-3389&amp;\\#x5d;",
	],
	[
		"a Markdown link",
		"[&#91;senso-udell-coarb-3389&#93;](https://example.test)",
		"\\[&amp;\\#91;senso\\-udell\\-coarb\\-3389&amp;\\#93;\\]\\(https://example\\.test\\)",
	],
	[
		"an HTML element",
		"<span>&#91;senso-udell-coarb-3389&#93;</span>",
		"&lt;span&gt;&amp;\\#91;senso\\-udell\\-coarb\\-3389&amp;\\#93;&lt;/span&gt;",
	],
] as const)("escapes %s in model claim text while retaining renderer-owned labels", (_name, text, escapedText) => {
	const answer: ValidatedAnswer = {
		status: "grounded",
		limitations: [],
		sections: [{
			heading: "Answer",
			claims: [{
				text,
				citations: [{
					evidenceId: "ev_a",
					quote: "fact",
					resolved: {
						mnemonic,
						displayName: "Guide",
						lineStart: 1,
						lineEnd: 1,
					},
				}],
			}],
		}],
	};

	expect(renderAnswer(answer)).toContain(`${escapedText} [${mnemonic}]`);
});

it("renders ordinary Markdown-like prose as literal claim text", () => {
	const answer: ValidatedAnswer = {
		status: "grounded",
		limitations: [],
		sections: [{
			heading: "Answer",
			claims: [{
				text: "Use *literal* punctuation: [guide](https://example.test), 1. then <tag> & more.",
				citations: [{
					evidenceId: "ev_a",
					quote: "fact",
					resolved: {
						mnemonic,
						displayName: "Guide",
						lineStart: 1,
						lineEnd: 1,
					},
				}],
			}],
		}],
	};

	expect(renderAnswer(answer)).toContain(
		"Use \\*literal\\* punctuation: \\[guide\\]\\(https://example\\.test\\), 1\\. then &lt;tag&gt; &amp; more\\. [alpha-bravo-charlie-0001]",
	);
});

it("escapes regex metacharacters while resolving the selected occurrence", () => {
	const quote = ".+? [a-z] (test) $^|\\";
	const resolved = resolveCitation(citation(quote, 2), {
		mnemonic,
		text: `${quote}\nplain\n${quote}`,
		displayName: "Regex guide",
		lineStart: 20,
	});

	expect(resolved).toEqual({
		mnemonic,
		displayName: "Regex guide",
		lineStart: 22,
		lineEnd: 22,
	});
});

it("maps multiline selected characters from a chunk that starts mid-line", () => {
	const resolved = resolveCitation(citation("middle\nlast\n"), {
		mnemonic,
		text: "prefix middle\nlast\nnext",
		displayName: "Guide",
		lineStart: 7,
	});

	expect(resolved).toEqual({ mnemonic, displayName: "Guide", lineStart: 7, lineEnd: 8 });
});

it("keeps a quote-ending newline on the line containing that newline", () => {
	const resolved = resolveCitation(citation("prefix\n"), {
		mnemonic,
		text: "prefix\nnext",
		displayName: "Guide",
		lineStart: 4,
	});

	expect(resolved).toEqual({ mnemonic, displayName: "Guide", lineStart: 4, lineEnd: 4 });
});

it("maps a quote beginning at a newline across its line boundary", () => {
	const resolved = resolveCitation(citation("\nsecond"), {
		mnemonic,
		text: "first\nsecond",
		displayName: "Guide",
		lineStart: 4,
	});

	expect(resolved).toEqual({ mnemonic, displayName: "Guide", lineStart: 4, lineEnd: 5 });
});

it("resolves unicode text with application-managed line coordinates only", () => {
	const resolved = resolveCitation(citation("🙂\nnext"), {
		mnemonic,
		text: "é🙂\nnext",
		displayName: "Unicode guide",
		lineStart: 12,
	});

	expect(resolved).toEqual({
		mnemonic,
		displayName: "Unicode guide",
		lineStart: 12,
		lineEnd: 13,
	});
	expect(resolved).not.toHaveProperty("offset");
	expect(resolved).not.toHaveProperty("sourceLine");
});

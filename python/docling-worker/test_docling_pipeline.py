import unittest

import tiktoken

from docling_pipeline import chunk_document


class TestChunkDocument(unittest.TestCase):
    def assert_chunk_shape(self, chunk):
        self.assertEqual(
            set(chunk),
            {"sourceText", "embeddingText", "headingPath", "docItemRefs", "tokenCount"},
        )

    def test_markdown_returns_stock_source_and_contextual_text(self):
        chunks = chunk_document(
            "# Guide\n\nStart here.\n\n## Setup\n\nUse **bold** and [docs](https://example.test).",
            "text/markdown",
            512,
        )

        self.assertEqual(
            chunks,
            [
                {
                    "sourceText": "Start here.",
                    "embeddingText": "Guide\nStart here.",
                    "headingPath": ["Guide"],
                    "docItemRefs": ["#/texts/1"],
                    "tokenCount": 5,
                },
                {
                    "sourceText": "Use\n**bold**\nand\n[docs](https://example.test/)\n.",
                    "embeddingText": "Guide\nSetup\nUse\n**bold**\nand\n[docs](https://example.test/)\n.",
                    "headingPath": ["Guide", "Setup"],
                    "docItemRefs": ["#/texts/3", "#/texts/4", "#/texts/5", "#/texts/6", "#/texts/7"],
                    "tokenCount": 20,
                },
            ],
        )

    def test_plain_text_routes_through_markdown_converter(self):
        chunks = chunk_document(
            "Plain text can have two paragraphs.\n\nSecond paragraph.",
            "text/plain",
            512,
        )

        self.assertEqual(
            chunks,
            [
                {
                    "sourceText": "Plain text can have two paragraphs.\nSecond paragraph.",
                    "embeddingText": "Plain text can have two paragraphs.\nSecond paragraph.",
                    "headingPath": [],
                    "docItemRefs": ["#/texts/0", "#/texts/1"],
                    "tokenCount": 10,
                }
            ],
        )

    def test_unicode_is_preserved(self):
        chunks = chunk_document("# Café ☕\n\nRésumé — 東京", "text/markdown", 512)

        self.assertEqual(chunks[0]["sourceText"], "Résumé — 東京")
        self.assertEqual(chunks[0]["embeddingText"], "Café ☕\nRésumé — 東京")
        self.assertEqual(chunks[0]["headingPath"], ["Café ☕"])
        self.assertEqual(chunks[0]["tokenCount"], 13)

    def test_repeated_conversion_is_deterministic(self):
        source = "# Stable\n\nThe same input returns the same candidates."

        self.assertEqual(
            chunk_document(source, "text/markdown", 512),
            chunk_document(source, "text/markdown", 512),
        )

    def test_nested_headings_are_ordered_in_heading_path(self):
        chunks = chunk_document(
            "# Parent\n\n## Child\n\n### Leaf\n\nNested content.",
            "text/markdown",
            512,
        )

        self.assertEqual(chunks[0]["headingPath"], ["Parent", "Child", "Leaf"])
        self.assertEqual(chunks[0]["embeddingText"], "Parent\nChild\nLeaf\nNested content.")

    def test_inline_markdown_uses_stock_normalized_text(self):
        chunks = chunk_document(
            "# Inline\n\nUse **bold** and [docs](https://example.test).",
            "text/markdown",
            512,
        )

        self.assertEqual(
            chunks[0]["sourceText"],
            "Use\n**bold**\nand\n[docs](https://example.test/)\n.",
        )

    def test_lists_use_stock_serialization(self):
        chunks = chunk_document(
            "# Lists\n\n- one\n- two\n\n1. first\n2. second",
            "text/markdown",
            512,
        )

        self.assertEqual(chunks[0]["sourceText"], "- one\n- two\n1. first\n2. second")

    def test_tables_use_stock_serialization(self):
        chunks = chunk_document(
            "# Table\n\n| Name | Value |\n| --- | --- |\n| Alpha | 1 |\n| Beta | 2 |",
            "text/markdown",
            512,
        )

        self.assertEqual(chunks[0]["sourceText"], "Alpha, Value = 1. Beta, Value = 2")
        self.assertEqual(chunks[0]["docItemRefs"], ["#/tables/0"])

    def test_fenced_code_uses_stock_serialization(self):
        chunks = chunk_document(
            '# Code\n\n```python\nprint("hello")\n```', "text/markdown", 512
        )

        self.assertEqual(chunks[0]["sourceText"], '```\nprint("hello")\n```')

    def test_long_text_is_semantically_split_within_token_budget(self):
        source = "# Long\n\n" + " ".join(["Sentence." for _ in range(800)])
        chunks = chunk_document(source, "text/markdown", 512)

        self.assertGreater(len(chunks), 1)
        self.assertEqual(" ".join(chunk["sourceText"] for chunk in chunks).count("Sentence."), 800)
        self.assertTrue(all(chunk["tokenCount"] <= 512 for chunk in chunks))

    def test_empty_input_produces_no_candidates(self):
        self.assertEqual(chunk_document("", "text/markdown", 512), [])

    def test_all_allowed_token_maxima_are_accepted(self):
        for max_tokens in (512, 768, 1024, 1536):
            with self.subTest(max_tokens=max_tokens):
                chunks = chunk_document("A short document.", "text/plain", max_tokens)
                self.assertEqual(len(chunks), 1)
                self.assert_chunk_shape(chunks[0])
                self.assertEqual(
                    chunks[0]["tokenCount"],
                    len(tiktoken.get_encoding("cl100k_base").encode(chunks[0]["embeddingText"])),
                )

    def test_unsupported_media_type_is_rejected(self):
        with self.assertRaises(ValueError):
            chunk_document("# Unsupported", "application/pdf", 512)

    def test_unsupported_token_maximum_is_rejected(self):
        with self.assertRaises(ValueError):
            chunk_document("# Unsupported", "text/markdown", 256)


if __name__ == "__main__":
    unittest.main()

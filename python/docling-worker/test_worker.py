import io
import json
import unittest
from unittest.mock import patch

from worker import serve


PROTOCOL_VERSION = "archivist-docling-v1"
ERROR_RESPONSE = {
    "protocolVersion": PROTOCOL_VERSION,
    "requestId": None,
    "ok": False,
    "code": "DOCLING_REQUEST_FAILED",
}


def request_line(**overrides):
    request = {
        "protocolVersion": PROTOCOL_VERSION,
        "requestId": "req-1",
        "mediaType": "text/markdown",
        "sourceText": "# Title\n\nBody.",
        "maxTokens": 1024,
    }
    request.update(overrides)
    return json.dumps(request).encode("utf-8") + b"\n"


def candidate(text="Body."):
    return {
        "sourceText": text,
        "embeddingText": f"Title\n{text}",
        "headingPath": ["Title"],
        "docItemRefs": ["#/texts/1"],
        "tokenCount": 4,
    }


class TestWorker(unittest.TestCase):
    def serve(self, request_bytes, *, max_request_bytes=1024, max_response_bytes=1024):
        output = io.BytesIO()
        serve(
            io.BytesIO(request_bytes),
            output,
            max_request_bytes=max_request_bytes,
            max_response_bytes=max_response_bytes,
        )
        return output.getvalue()

    def response_lines(self, request_bytes, **bounds):
        return [json.loads(line) for line in self.serve(request_bytes, **bounds).splitlines()]

    def test_returns_candidates_for_one_request(self):
        response = self.response_lines(request_line())[0]

        self.assertEqual(response["protocolVersion"], PROTOCOL_VERSION)
        self.assertEqual(response["requestId"], "req-1")
        self.assertTrue(response["ok"])
        self.assertEqual(response["candidates"], [candidate()])

    def test_returns_one_response_for_each_sequential_request(self):
        responses = self.response_lines(
            request_line(requestId="req-1") + request_line(requestId="req-2", sourceText="Plain text.", mediaType="text/plain")
        )

        self.assertEqual([response["requestId"] for response in responses], ["req-1", "req-2"])
        self.assertTrue(all(response["ok"] for response in responses))

    def test_rejects_malformed_json_with_a_stable_error(self):
        responses = self.response_lines(b'{"sourceText":"private source"\n')

        self.assertEqual(responses, [ERROR_RESPONSE])
        self.assertNotIn("private source", self.serve(b'{"sourceText":"private source"\n').decode("utf-8"))

    def test_rejects_requests_with_wrong_keys(self):
        responses = self.response_lines(request_line(extra="not allowed"))

        self.assertEqual(
            responses,
            [{**ERROR_RESPONSE, "requestId": "req-1"}],
        )

    def test_rejects_unsupported_media_type_at_the_protocol_boundary(self):
        with patch("worker.chunk_document", return_value=[candidate()]):
            responses = self.response_lines(request_line(mediaType="application/pdf"))

        self.assertEqual(responses, [{**ERROR_RESPONSE, "requestId": "req-1"}])

    def test_rejects_lone_surrogate_request_id_and_continues(self):
        try:
            responses = self.response_lines(
                request_line(requestId="\ud800") + request_line(requestId="req-2")
            )
        except UnicodeEncodeError as error:
            self.fail(f"worker failed to emit a protocol error: {error}")

        self.assertEqual(responses[0], ERROR_RESPONSE)
        self.assertTrue(responses[1]["ok"])
        self.assertEqual(responses[1]["requestId"], "req-2")

    def test_rejects_invalid_utf8_without_echoing_source_text(self):
        output = self.serve(b'{"sourceText":"private source \xff"}\n')

        self.assertEqual([json.loads(line) for line in output.splitlines()], [ERROR_RESPONSE])
        self.assertNotIn(b"private source", output)

    def test_rejects_request_overflow_without_echoing_source_text(self):
        source_text = "private source " + "x" * 200
        output = self.serve(request_line(sourceText=source_text), max_request_bytes=64)

        self.assertEqual([json.loads(line) for line in output.splitlines()], [ERROR_RESPONSE])
        self.assertNotIn(source_text.encode("utf-8"), output)

    def test_rejects_pipeline_failures_without_echoing_source_text(self):
        source_text = "private source"
        with patch("worker.chunk_document", side_effect=RuntimeError(source_text)):
            output = self.serve(request_line(sourceText=source_text))

        self.assertEqual([json.loads(line) for line in output.splitlines()], [{**ERROR_RESPONSE, "requestId": "req-1"}])
        self.assertNotIn(source_text.encode("utf-8"), output)

    def test_rejects_response_overflow(self):
        with patch("worker.chunk_document", return_value=[candidate("x" * 300)]):
            responses = self.response_lines(request_line(), max_response_bytes=128)

        self.assertEqual(responses, [{**ERROR_RESPONSE, "requestId": "req-1"}])

    def test_stdout_contains_only_one_protocol_json_line_per_request(self):
        output = self.serve(request_line())

        self.assertTrue(output.endswith(b"\n"))
        self.assertEqual(len(output.splitlines()), 1)
        self.assertEqual(json.loads(output), self.response_lines(request_line())[0])


if __name__ == "__main__":
    unittest.main()

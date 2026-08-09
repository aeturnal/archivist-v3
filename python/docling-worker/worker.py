import json
import sys
from typing import BinaryIO

from docling_pipeline import chunk_document


PROTOCOL_VERSION = "archivist-docling-v1"
MAX_REQUEST_BYTES = 100 * 1024 * 1024
MAX_RESPONSE_BYTES = 128 * 1024 * 1024
REQUEST_KEYS = {"protocolVersion", "requestId", "mediaType", "sourceText", "maxTokens"}
ALLOWED_MEDIA_TYPES = {"text/markdown", "text/plain"}


def valid_request_id(value: object) -> bool:
    if not isinstance(value, str):
        return False
    try:
        value.encode("utf-8")
    except UnicodeEncodeError:
        return False
    return True


def error_response(request_id: str | None) -> dict[str, object]:
    return {
        "protocolVersion": PROTOCOL_VERSION,
        "requestId": request_id,
        "ok": False,
        "code": "DOCLING_REQUEST_FAILED",
    }


def write_response(output_stream: BinaryIO, response: dict[str, object]) -> None:
    output_stream.write(
        json.dumps(response, ensure_ascii=False, separators=(",", ":")).encode("utf-8") + b"\n"
    )
    output_stream.flush()


def valid_request(request: object) -> bool:
    return (
        isinstance(request, dict)
        and set(request) == REQUEST_KEYS
        and request["protocolVersion"] == PROTOCOL_VERSION
        and valid_request_id(request["requestId"])
        and request["mediaType"] in ALLOWED_MEDIA_TYPES
        and isinstance(request["sourceText"], str)
        and isinstance(request["maxTokens"], int)
        and not isinstance(request["maxTokens"], bool)
    )


def serve(
    input_stream: BinaryIO,
    output_stream: BinaryIO,
    *,
    max_request_bytes: int,
    max_response_bytes: int,
) -> None:
    while line := input_stream.readline(max_request_bytes + 1):
        if len(line) > max_request_bytes:
            while line and not line.endswith(b"\n"):
                line = input_stream.readline(8192)
            write_response(output_stream, error_response(None))
            continue

        request_id = None
        try:
            request = json.loads(line.decode("utf-8"))
            if isinstance(request, dict) and valid_request_id(request.get("requestId")):
                request_id = request["requestId"]
            if not valid_request(request):
                raise ValueError
            candidates = chunk_document(
                request["sourceText"], request["mediaType"], request["maxTokens"]
            )
            response = {
                "protocolVersion": PROTOCOL_VERSION,
                "requestId": request_id,
                "ok": True,
                "candidates": candidates,
            }
            encoded_response = json.dumps(
                response, ensure_ascii=False, separators=(",", ":")
            ).encode("utf-8")
            if len(encoded_response) + 1 > max_response_bytes:
                raise ValueError
        except Exception:
            write_response(output_stream, error_response(request_id))
            continue

        output_stream.write(encoded_response + b"\n")
        output_stream.flush()


def main() -> None:
    serve(
        sys.stdin.buffer,
        sys.stdout.buffer,
        max_request_bytes=MAX_REQUEST_BYTES,
        max_response_bytes=MAX_RESPONSE_BYTES,
    )


if __name__ == "__main__":
    main()

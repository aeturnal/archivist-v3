import tiktoken
from docling.datamodel.base_models import InputFormat
from docling.document_converter import DocumentConverter
from docling_core.transforms.chunker.hybrid_chunker import HybridChunker
from docling_core.transforms.chunker.tokenizer.openai import OpenAITokenizer


ENCODING = tiktoken.get_encoding("cl100k_base")
ALLOWED_MEDIA_TYPES = {"text/markdown", "text/plain"}
ALLOWED_TOKEN_MAXIMA = {512, 768, 1024, 1536}
CONVERTER = DocumentConverter(allowed_formats=[InputFormat.MD])


def chunk_document(source_text: str, media_type: str, max_tokens: int) -> list[dict[str, object]]:
    if media_type not in ALLOWED_MEDIA_TYPES:
        raise ValueError(f"Unsupported media type: {media_type}")
    if max_tokens not in ALLOWED_TOKEN_MAXIMA:
        raise ValueError(f"Unsupported token maximum: {max_tokens}")

    document = CONVERTER.convert_string(
        content=source_text,
        format=InputFormat.MD,
        name="document.md",
    ).document
    chunker = HybridChunker(
        tokenizer=OpenAITokenizer(tokenizer=ENCODING, max_tokens=max_tokens),
        merge_peers=True,
        repeat_table_header=True,
        omit_header_on_overflow=False,
        always_emit_headings=False,
    )

    candidates = []
    for chunk in chunker.chunk(document):
        embedding_text = chunker.contextualize(chunk)
        candidates.append(
            {
                "sourceText": chunk.text,
                "embeddingText": embedding_text,
                "headingPath": chunk.meta.headings or [],
                "docItemRefs": [item.self_ref for item in chunk.meta.doc_items],
                "tokenCount": chunker.tokenizer.count_tokens(embedding_text),
            }
        )
    return candidates

"""Deterministic, in-memory identity and provenance for local document text."""

from __future__ import annotations

from dataclasses import dataclass
from hashlib import sha256


@dataclass(frozen=True, slots=True)
class DocumentChunk:
    chunk_id: str
    text: str
    source_id: str
    document_id: str
    source_ref: str
    content_sha256: str
    index: int
    start_char: int
    end_char: int


@dataclass(frozen=True, slots=True)
class IngestedDocument:
    source_id: str
    document_id: str
    source_ref: str
    content_sha256: str
    chunks: tuple[DocumentChunk, ...]


def ingest_text(
    source_ref: str,
    text: str,
    *,
    chunk_size: int = 1000,
    overlap: int = 0,
) -> IngestedDocument:
    """Split supplied text and retain deterministic, source-relative provenance.

    ``source_ref`` is an opaque caller-supplied local reference; this function
    does not open it or perform file, network, embedding, or persistence work.
    Chunk offsets are end-exclusive Python character positions in ``text``.
    """
    if not isinstance(source_ref, str):
        raise TypeError("source_ref must be a string")
    if not source_ref.strip():
        raise ValueError("source_ref must not be empty")
    if not isinstance(text, str):
        raise TypeError("text must be a string")
    if isinstance(chunk_size, bool) or not isinstance(chunk_size, int):
        raise TypeError("chunk_size must be an integer")
    if isinstance(overlap, bool) or not isinstance(overlap, int):
        raise TypeError("overlap must be an integer")
    if chunk_size <= 0:
        raise ValueError("chunk_size must be positive")
    if overlap < 0 or overlap >= chunk_size:
        raise ValueError("overlap must be between zero and chunk_size - 1")

    content_sha256 = sha256(text.encode("utf-8")).hexdigest()
    source_id = _identity("aip.document-source.v1", source_ref)
    document_id = _identity("aip.document.v1", source_id, content_sha256)
    chunks: list[DocumentChunk] = []
    step = chunk_size - overlap

    for index, start_char in enumerate(range(0, len(text), step)):
        end_char = min(start_char + chunk_size, len(text))
        chunk_text = text[start_char:end_char]
        chunk_id = _identity(
            "aip.document-chunk.v1",
            document_id,
            str(index),
            str(start_char),
            str(end_char),
            chunk_text,
        )
        chunks.append(
            DocumentChunk(
                chunk_id=chunk_id,
                text=chunk_text,
                source_id=source_id,
                document_id=document_id,
                source_ref=source_ref,
                content_sha256=content_sha256,
                index=index,
                start_char=start_char,
                end_char=end_char,
            )
        )

    return IngestedDocument(
        source_id=source_id,
        document_id=document_id,
        source_ref=source_ref,
        content_sha256=content_sha256,
        chunks=tuple(chunks),
    )


def _identity(domain: str, *parts: str) -> str:
    digest = sha256()
    for part in (domain, *parts):
        encoded = part.encode("utf-8")
        digest.update(len(encoded).to_bytes(8, "big"))
        digest.update(encoded)
    return digest.hexdigest()

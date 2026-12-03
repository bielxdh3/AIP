from __future__ import annotations

import unittest

from aip_runtime.document_ingestion import ingest_text


class DocumentIngestionTests(unittest.TestCase):
    def test_repeated_input_has_deterministic_source_and_chunk_identity(self) -> None:
        first = ingest_text("fixture://guide", "Alpha beta gamma", chunk_size=6, overlap=1)
        second = ingest_text("fixture://guide", "Alpha beta gamma", chunk_size=6, overlap=1)

        self.assertEqual(first, second)
        self.assertEqual(first.source_ref, "fixture://guide")
        self.assertRegex(first.source_id, r"^[0-9a-f]{64}$")
        self.assertRegex(first.document_id, r"^[0-9a-f]{64}$")
        self.assertRegex(first.content_sha256, r"^[0-9a-f]{64}$")
        first_ids = [chunk.chunk_id for chunk in first.chunks]
        second_ids = [chunk.chunk_id for chunk in second.chunks]
        self.assertEqual(first_ids, second_ids)

    def test_chunks_keep_exact_character_ranges_and_source_provenance(self) -> None:
        text = "Alpha beta gamma"

        document = ingest_text("fixture://guide", text, chunk_size=6, overlap=1)

        self.assertEqual(
            [(chunk.start_char, chunk.end_char, chunk.text) for chunk in document.chunks],
            [(0, 6, "Alpha "), (5, 11, " beta "), (10, 16, " gamma"), (15, 16, "a")],
        )
        for chunk in document.chunks:
            self.assertEqual(chunk.text, text[chunk.start_char : chunk.end_char])
            self.assertEqual(chunk.source_ref, document.source_ref)
            self.assertEqual(chunk.source_id, document.source_id)
            self.assertEqual(chunk.document_id, document.document_id)
            self.assertEqual(chunk.content_sha256, document.content_sha256)

    def test_updated_text_keeps_source_identity_but_changes_document_and_chunk_ids(self) -> None:
        original = ingest_text("fixture://guide", "Alpha beta", chunk_size=5)
        updated = ingest_text("fixture://guide", "Alpha changed", chunk_size=5)

        self.assertEqual(original.source_id, updated.source_id)
        self.assertNotEqual(original.document_id, updated.document_id)
        self.assertNotEqual(original.content_sha256, updated.content_sha256)
        self.assertNotEqual(original.chunks[0].chunk_id, updated.chunks[0].chunk_id)

    def test_different_source_references_do_not_share_source_identity(self) -> None:
        first = ingest_text("fixture://one", "same text")
        second = ingest_text("fixture://two", "same text")

        self.assertNotEqual(first.source_id, second.source_id)
        self.assertNotEqual(first.document_id, second.document_id)

    def test_empty_text_has_document_provenance_without_chunks(self) -> None:
        document = ingest_text("fixture://empty", "")

        self.assertEqual(document.source_ref, "fixture://empty")
        self.assertEqual(document.chunks, ())
        self.assertRegex(document.document_id, r"^[0-9a-f]{64}$")

    def test_invalid_source_or_chunk_geometry_is_rejected(self) -> None:
        with self.assertRaises(ValueError):
            ingest_text("  ", "text")
        for chunk_size, overlap in ((0, 0), (5, -1), (5, 5)):
            with (
                self.subTest(chunk_size=chunk_size, overlap=overlap),
                self.assertRaises(ValueError),
            ):
                ingest_text("fixture://guide", "text", chunk_size=chunk_size, overlap=overlap)


if __name__ == "__main__":
    unittest.main()

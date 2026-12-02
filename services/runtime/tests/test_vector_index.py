from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from typing import Any, cast
from unittest.mock import patch
from uuid import uuid4

from qdrant_client.http import models

from aip_runtime.vector_index import (
    AuthorityUnavailable,
    EligibilitySnapshot,
    EmbeddingConfig,
    IndexUnavailable,
    LocalQdrantIndex,
    MemoryScope,
    VectorRecord,
)

DEFAULT_EMBEDDING = EmbeddingConfig("synthetic", "v1", 2)


def make_record(
    memory_id: str,
    vector: tuple[float, ...],
    embedding: EmbeddingConfig = DEFAULT_EMBEDDING,
) -> VectorRecord:
    return VectorRecord(
        memory_id,
        vector,
        model_id=embedding.model_id,
        model_version=embedding.model_version,
    )


def make_index(
    path: Path,
    scope: MemoryScope,
    authority: StaticAuthority,
    embedding: EmbeddingConfig = DEFAULT_EMBEDDING,
) -> LocalQdrantIndex:
    return LocalQdrantIndex(path, scope, authority, embedding)


class StaticAuthority:
    def __init__(
        self,
        scope: MemoryScope,
        eligible_ids: frozenset[str] | None,
    ) -> None:
        self.scope = scope
        self.eligible_ids = eligible_ids

    def current_snapshot(self) -> EligibilitySnapshot | None:
        if self.eligible_ids is None:
            return None
        return EligibilitySnapshot(self.scope, self.eligible_ids)


class TestLocalQdrantIndex(unittest.TestCase):
    def test_search_ranks_synthetic_vectors_deterministically(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            scope = MemoryScope(owner_id="owner-a", agent_id="agent-a")
            authority = StaticAuthority(scope, frozenset({"memory-a", "memory-b", "memory-c"}))
            index = make_index(Path(directory), scope, authority)
            try:
                index.rebuild(
                    (
                        make_record("memory-a", (0.8, 0.6)),
                        make_record("memory-b", (1.0, 0.0)),
                        make_record("memory-c", (0.0, 1.0)),
                    )
                )

                first = index.search((1.0, 0.0), limit=3)
                second = index.search((1.0, 0.0), limit=3)

                self.assertEqual(
                    tuple(hit.memory_id for hit in first),
                    ("memory-b", "memory-a", "memory-c"),
                )
                self.assertEqual(first, second)
            finally:
                index.close()

    def test_agent_and_owner_scope_excludes_crafted_foreign_payloads(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            agent_b_scope = MemoryScope(owner_id="owner-a", agent_id="agent-b")
            agent_b_authority = StaticAuthority(agent_b_scope, frozenset({"memory-b"}))
            agent_b_index = make_index(
                path,
                agent_b_scope,
                agent_b_authority,
            )
            agent_b_index.rebuild((make_record("memory-b", (1.0, 0.0)),))
            agent_b_index.close()

            scope = MemoryScope(owner_id="owner-a", agent_id="agent-a")
            index = make_index(path, scope, StaticAuthority(scope, frozenset({"memory-a"})))
            try:
                index.rebuild((make_record("memory-a", (1.0, 0.0)),))
                client = index._client
                assert client is not None
                client.upsert(
                    collection_name=index._collection_name,
                    points=[
                        models.PointStruct(
                            id=str(uuid4()),
                            vector=[1.0, 0.0],
                            payload={
                                "owner_id": "owner-a",
                                "agent_id": "agent-b",
                                "memory_id": "memory-a",
                                "embedding_model_id": DEFAULT_EMBEDDING.model_id,
                                "embedding_model_version": DEFAULT_EMBEDDING.model_version,
                                "embedding_dimensions": DEFAULT_EMBEDDING.dimensions,
                                "text": "private agent-b content",
                            },
                        ),
                        models.PointStruct(
                            id=str(uuid4()),
                            vector=[1.0, 0.0],
                            payload={
                                "owner_id": "owner-b",
                                "agent_id": "agent-a",
                                "memory_id": "memory-a",
                                "embedding_model_id": DEFAULT_EMBEDDING.model_id,
                                "embedding_model_version": DEFAULT_EMBEDDING.model_version,
                                "embedding_dimensions": DEFAULT_EMBEDDING.dimensions,
                                "text": "private owner-b content",
                            },
                        ),
                        models.PointStruct(
                            id=str(uuid4()),
                            vector=[1.0, 0.0],
                            payload={
                                "owner_id": "owner-a",
                                "agent_id": "agent-a",
                                "memory_id": "memory-b",
                                "embedding_model_id": DEFAULT_EMBEDDING.model_id,
                                "embedding_model_version": DEFAULT_EMBEDDING.model_version,
                                "embedding_dimensions": DEFAULT_EMBEDDING.dimensions,
                            },
                        ),
                        models.PointStruct(
                            id=str(uuid4()),
                            vector=[1.0, 0.0],
                            payload={
                                "owner_id": "owner-a",
                                "agent_id": "agent-a",
                                "memory_id": "memory-a",
                                "embedding_model_id": DEFAULT_EMBEDDING.model_id,
                                "embedding_model_version": DEFAULT_EMBEDDING.model_version,
                                "embedding_dimensions": DEFAULT_EMBEDDING.dimensions,
                                "text": "forged private content",
                            },
                        ),
                    ],
                    wait=True,
                )

                with patch.object(client, "query_points", wraps=client.query_points) as query:
                    hits = index.search((1.0, 0.0), limit=10)

                self.assertEqual(tuple(hit.memory_id for hit in hits), ("memory-a",))
                self.assertIsNotNone(query.call_args)
                self.assertEqual(
                    query.call_args.kwargs["with_payload"],
                    (
                        "owner_id",
                        "agent_id",
                        "memory_id",
                        "embedding_model_id",
                        "embedding_model_version",
                        "embedding_dimensions",
                    ),
                )
            finally:
                index.close()

    def test_search_rejects_caller_filter_override(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            scope = MemoryScope(owner_id="owner-a", agent_id="agent-a")
            index = make_index(
                Path(directory), scope, StaticAuthority(scope, frozenset({"memory-a"}))
            )
            try:
                index.rebuild((make_record("memory-a", (1.0, 0.0)),))
                search = cast(Any, index.search)

                with self.assertRaises(TypeError):
                    search((1.0, 0.0), limit=1, query_filter=object())
            finally:
                index.close()

    def test_missing_authority_fails_closed_and_empty_set_returns_no_hits(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            scope = MemoryScope(owner_id="owner-a", agent_id="agent-a")
            authority = StaticAuthority(scope, frozenset({"memory-a"}))
            index = make_index(Path(directory), scope, authority)
            try:
                index.rebuild((make_record("memory-a", (1.0, 0.0)),))
                client = index._client
                assert client is not None
                authority.eligible_ids = None

                with patch.object(client, "query_points", wraps=client.query_points) as query:
                    with self.assertRaises(AuthorityUnavailable):
                        index.search((1.0, 0.0), limit=1)
                    query.assert_not_called()

                authority.eligible_ids = frozenset()
                with patch.object(client, "query_points", wraps=client.query_points) as query:
                    self.assertEqual(index.search((1.0, 0.0), limit=1), ())
                    query.assert_not_called()
            finally:
                index.close()

    def test_authority_scope_mismatch_fails_closed(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            scope = MemoryScope(owner_id="owner-a", agent_id="agent-a")
            authority = StaticAuthority(scope, frozenset({"memory-a"}))
            index = make_index(Path(directory), scope, authority)
            try:
                index.rebuild((make_record("memory-a", (1.0, 0.0)),))
                client = index._client
                assert client is not None
                authority.scope = MemoryScope(owner_id="owner-b", agent_id="agent-b")

                with patch.object(client, "query_points", wraps=client.query_points) as query:
                    with self.assertRaises(AuthorityUnavailable):
                        index.search((1.0, 0.0), limit=1)
                    query.assert_not_called()
            finally:
                index.close()

    def test_empty_eligibility_then_stale_id_restoration_requires_rebuild(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            scope = MemoryScope(owner_id="owner-a", agent_id="agent-a")
            authority = StaticAuthority(scope, frozenset({"memory-a"}))
            index = make_index(Path(directory), scope, authority)
            try:
                index.rebuild((make_record("memory-a", (1.0, 0.0)),))
                authority.eligible_ids = frozenset()
                self.assertEqual(index.search((1.0, 0.0), limit=1), ())

                authority.eligible_ids = frozenset({"memory-a"})
                with self.assertRaises(IndexUnavailable):
                    index.search((1.0, 0.0), limit=1)

                index.rebuild((make_record("memory-a", (0.0, 1.0)),))
                hits = index.search((0.0, 1.0), limit=1)
                self.assertEqual(tuple(hit.memory_id for hit in hits), ("memory-a",))
                self.assertGreater(hits[0].score, 0.99)
            finally:
                index.close()

    def test_invalidate_failure_keeps_index_unavailable_until_full_rebuild(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            scope = MemoryScope(owner_id="owner-a", agent_id="agent-a")
            authority = StaticAuthority(scope, frozenset({"memory-a", "memory-b"}))
            index = make_index(Path(directory), scope, authority)
            try:
                index.rebuild(
                    (
                        make_record("memory-a", (1.0, 0.0)),
                        make_record("memory-b", (0.0, 1.0)),
                    )
                )

                with (
                    patch.object(
                        index._client, "delete", side_effect=RuntimeError("delete failed")
                    ),
                    self.assertRaisesRegex(RuntimeError, "delete failed"),
                ):
                    index.invalidate("memory-a")

                authority.eligible_ids = frozenset({"memory-b"})
                with self.assertRaises(IndexUnavailable):
                    index.search((1.0, 0.0), limit=10)

                index.rebuild((make_record("memory-b", (0.0, 1.0)),))

                hits = index.search((1.0, 0.0), limit=10)
                self.assertEqual(tuple(hit.memory_id for hit in hits), ("memory-b",))
            finally:
                index.close()

    def test_partial_rebuild_and_reopen_exclude_stale_ids(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            scope = MemoryScope(owner_id="owner-a", agent_id="agent-a")
            authority = StaticAuthority(scope, frozenset({"memory-old", "memory-keep"}))
            first = make_index(path, scope, authority)
            first.rebuild(
                (
                    make_record("memory-old", (1.0, 0.0)),
                    make_record("memory-keep", (0.8, 0.2)),
                )
            )
            first.close()

            authority.eligible_ids = frozenset({"memory-keep", "memory-new"})
            reopened = make_index(path, scope, authority)
            try:
                with self.assertRaises(IndexUnavailable):
                    reopened.search((1.0, 0.0), limit=10)

                original_factory = reopened._client_type

                def partial_client_factory(*, path: str) -> Any:
                    client = original_factory(path=path)
                    original_upsert = client.upsert

                    def partial_upsert(**kwargs: Any) -> None:
                        original_upsert(
                            collection_name=kwargs["collection_name"],
                            points=kwargs["points"][:1],
                            wait=True,
                        )
                        raise RuntimeError("partial rebuild")

                    client.upsert = partial_upsert
                    return client

                with (
                    patch.object(reopened, "_client_type", side_effect=partial_client_factory),
                    self.assertRaisesRegex(RuntimeError, "partial rebuild"),
                ):
                    reopened.rebuild(
                        (
                            make_record("memory-keep", (0.8, 0.2)),
                            make_record("memory-new", (0.0, 1.0)),
                        )
                    )

                with self.assertRaises(IndexUnavailable):
                    reopened.search((1.0, 0.0), limit=10)

                reopened.rebuild(
                    (
                        make_record("memory-keep", (0.8, 0.2)),
                        make_record("memory-new", (0.0, 1.0)),
                    )
                )
                hits = reopened.search((1.0, 0.0), limit=10)
                self.assertEqual(
                    {hit.memory_id for hit in hits},
                    {"memory-keep", "memory-new"},
                )
            finally:
                reopened.close()

    def test_embedding_version_and_dimension_change_requires_full_rebuild(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            scope = MemoryScope(owner_id="owner-a", agent_id="agent-a")
            authority = StaticAuthority(scope, frozenset({"memory-a"}))
            first = make_index(path, scope, authority)
            first.rebuild((make_record("memory-a", (1.0, 0.0)),))
            first.close()

            embedding_v2 = EmbeddingConfig("synthetic", "v2", 3)
            reopened = make_index(path, scope, authority, embedding_v2)
            try:
                with self.assertRaises(IndexUnavailable):
                    reopened.search((0.0, 0.0, 1.0), limit=1)

                reopened.rebuild((make_record("memory-a", (0.0, 0.0, 1.0), embedding_v2),))

                hits = reopened.search((0.0, 0.0, 1.0), limit=1)
                self.assertEqual(tuple(hit.memory_id for hit in hits), ("memory-a",))
                self.assertGreater(hits[0].score, 0.99)
            finally:
                reopened.close()


if __name__ == "__main__":
    unittest.main()

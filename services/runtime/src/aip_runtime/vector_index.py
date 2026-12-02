"""Optional local vector index, bounded by a trusted canonical eligibility provider."""

from __future__ import annotations

import shutil
from collections.abc import Sequence
from dataclasses import dataclass
from hashlib import sha256
from math import isfinite
from pathlib import Path
from typing import Any, Protocol
from uuid import NAMESPACE_URL, uuid5


class AuthorityUnavailable(RuntimeError):
    """The canonical owner/agent eligibility source could not be read."""


class IndexUnavailable(RuntimeError):
    """The local index is not a complete, current snapshot."""


class VectorIndexDependencyMissing(ImportError):
    """The optional Qdrant client extra is not installed."""


@dataclass(frozen=True)
class MemoryScope:
    """Trusted owner/agent identity supplied by the Rust-backed host."""

    owner_id: str
    agent_id: str

    def __post_init__(self) -> None:
        if not self.owner_id.strip() or not self.agent_id.strip():
            raise ValueError("owner_id and agent_id must be non-empty")


@dataclass(frozen=True)
class EmbeddingConfig:
    """Immutable embedding identity used to validate and rebuild the local collection."""

    model_id: str
    model_version: str
    dimensions: int

    def __post_init__(self) -> None:
        if not self.model_id.strip() or not self.model_version.strip():
            raise ValueError("model_id and model_version must be non-empty")
        if (
            isinstance(self.dimensions, bool)
            or not isinstance(self.dimensions, int)
            or self.dimensions <= 0
        ):
            raise ValueError("dimensions must be a positive integer")


@dataclass(frozen=True)
class EligibilitySnapshot:
    """One canonical owner/agent scope and its currently eligible memory IDs."""

    scope: MemoryScope
    eligible_memory_ids: frozenset[str]


@dataclass(frozen=True)
class VectorRecord:
    """An opaque memory ID and its vector; memory text is never accepted."""

    memory_id: str
    vector: tuple[float, ...]
    model_id: str
    model_version: str

    def __post_init__(self) -> None:
        if not self.memory_id.strip():
            raise ValueError("memory_id must be non-empty")
        if not self.model_id.strip() or not self.model_version.strip():
            raise ValueError("model_id and model_version must be non-empty")
        normalized = tuple(float(value) for value in self.vector)
        if not normalized or any(not isfinite(value) for value in normalized):
            raise ValueError("vector must contain finite values")
        object.__setattr__(self, "vector", normalized)


@dataclass(frozen=True)
class SearchHit:
    """Only an authorized opaque memory ID and similarity score are returned."""

    memory_id: str
    score: float


class EligibilityAuthority(Protocol):
    """Must return fresh owner/agent identity and eligibility from canonical authority."""

    def current_snapshot(self) -> EligibilitySnapshot | None: ...


class LocalQdrantIndex:
    """Embedded Qdrant adapter; the caller must provide a trusted host authority."""

    _MAX_LIMIT = 100
    _PAYLOAD_FIELDS = (
        "owner_id",
        "agent_id",
        "memory_id",
        "embedding_model_id",
        "embedding_model_version",
        "embedding_dimensions",
    )

    def __init__(
        self,
        path: Path | str,
        scope: MemoryScope,
        authority: EligibilityAuthority,
        embedding: EmbeddingConfig,
    ) -> None:
        try:
            from qdrant_client import QdrantClient
            from qdrant_client.http import models
        except ImportError as exc:
            raise VectorIndexDependencyMissing(
                "Install the optional aip-runtime[qdrant] extra to use local vector search"
            ) from exc

        self._models: Any = models
        self._client_type: Any = QdrantClient
        self._scope = scope
        self._authority = authority
        self._embedding = embedding
        self._storage_root = Path(path).resolve()
        namespace = sha256(f"{scope.owner_id}\0{scope.agent_id}".encode()).hexdigest()[:32]
        self._storage_path = self._storage_root / f"aip_qdrant_{namespace}"
        if self._storage_path.resolve().parent != self._storage_root:
            raise ValueError("scope storage path must remain inside the configured index directory")
        self._collection_name = self._collection_for_scope(scope)
        self._indexed_ids: frozenset[str] = frozenset()
        self._vector_size: int | None = None
        self._ready = False
        self._closed = False
        self._client: Any | None = self._client_type(path=str(self._storage_path))

    def rebuild(self, records: Sequence[VectorRecord]) -> None:
        """Replace this scope's collection from a complete current authority snapshot."""
        self._ready = False
        self._indexed_ids = frozenset()
        self._vector_size = None
        self._ensure_not_closed()

        eligible_ids = self._current_eligible_ids()
        record_ids = tuple(record.memory_id for record in records)
        if len(record_ids) != len(set(record_ids)) or frozenset(record_ids) != eligible_ids:
            raise ValueError("rebuild records must exactly match current eligible memory IDs")

        vector_size: int | None = None
        for record in records:
            if record.model_id != self._embedding.model_id:
                raise ValueError("rebuild record model_id does not match the embedding config")
            if record.model_version != self._embedding.model_version:
                raise ValueError("rebuild record model_version does not match the embedding config")
            if len(record.vector) != self._embedding.dimensions:
                raise ValueError("rebuild vector dimensions do not match the embedding config")
            if vector_size is None:
                vector_size = len(record.vector)
            elif len(record.vector) != vector_size:
                raise ValueError("all rebuild vectors must have the same dimensions")

        self._replace_storage()
        if not records:
            self._indexed_ids = eligible_ids
            self._vector_size = self._embedding.dimensions
            self._ready = True
            return

        assert vector_size is not None
        client = self._require_client()
        client.create_collection(
            collection_name=self._collection_name,
            vectors_config=self._models.VectorParams(
                size=vector_size,
                distance=self._models.Distance.COSINE,
            ),
        )
        client.upsert(
            collection_name=self._collection_name,
            points=[self._point(record) for record in records],
            wait=True,
        )
        self._indexed_ids = eligible_ids
        self._vector_size = vector_size
        self._ready = True

    def search(self, vector: Sequence[float], *, limit: int = 10) -> tuple[SearchHit, ...]:
        """Search only the current fixed scope and the authority's latest eligible IDs."""
        self._ensure_open()
        if (
            isinstance(limit, bool)
            or not isinstance(limit, int)
            or not 1 <= limit <= self._MAX_LIMIT
        ):
            raise ValueError(f"limit must be between 1 and {self._MAX_LIMIT}")

        eligible_ids = self._current_eligible_ids()
        if not eligible_ids:
            if self._indexed_ids:
                self._ready = False
                self._indexed_ids = frozenset()
                self._vector_size = None
            return ()
        if not self._ready or eligible_ids != self._indexed_ids:
            self._ready = False
            raise IndexUnavailable("a full authoritative rebuild is required before search")

        query_vector = self._normalize_vector(vector)
        if len(query_vector) != self._vector_size:
            raise ValueError("query vector dimensions must match the indexed collection")
        client = self._require_client()
        if not client.collection_exists(self._collection_name):
            self._ready = False
            raise IndexUnavailable("the scoped Qdrant collection is missing")

        response = client.query_points(
            collection_name=self._collection_name,
            query=query_vector,
            query_filter=self._filter(eligible_ids),
            limit=limit,
            with_payload=self._PAYLOAD_FIELDS,
        )
        current_ids = self._current_eligible_ids()
        if current_ids != eligible_ids:
            self._ready = False
            raise IndexUnavailable("canonical eligibility changed during search")

        hits: list[SearchHit] = []
        for point in response.points:
            payload = point.payload
            if not isinstance(payload, dict):
                continue
            memory_id = payload.get("memory_id")
            if (
                payload.get("owner_id") != self._scope.owner_id
                or payload.get("agent_id") != self._scope.agent_id
                or not isinstance(memory_id, str)
                or memory_id not in eligible_ids
                or payload.get("embedding_model_id") != self._embedding.model_id
                or payload.get("embedding_model_version") != self._embedding.model_version
                or payload.get("embedding_dimensions") != self._embedding.dimensions
                or str(point.id) != self._point_id(self._scope, memory_id)
            ):
                continue
            score = float(point.score)
            if isfinite(score):
                hits.append(SearchHit(memory_id=memory_id, score=score))
        return tuple(hits)

    def invalidate(self, memory_id: str) -> None:
        """Invalidate one scoped point and require a complete rebuild before reuse."""
        self._ready = False
        self._indexed_ids = frozenset()
        self._vector_size = None
        self._ensure_open()
        if not memory_id.strip():
            raise ValueError("memory_id must be non-empty")
        client = self._require_client()
        if client.collection_exists(self._collection_name):
            client.delete(
                collection_name=self._collection_name,
                points_selector=self._models.FilterSelector(
                    filter=self._filter(frozenset({memory_id}))
                ),
                wait=True,
            )

    def close(self) -> None:
        self._ready = False
        self._closed = True
        client = self._client
        self._client = None
        if client is not None:
            client.close()

    def _current_eligible_ids(self) -> frozenset[str]:
        try:
            snapshot = self._authority.current_snapshot()
        except Exception as exc:
            raise AuthorityUnavailable(
                "could not read current canonical memory eligibility"
            ) from exc
        if snapshot is None:
            raise AuthorityUnavailable("canonical memory eligibility is unavailable")
        if not isinstance(snapshot, EligibilitySnapshot):
            raise AuthorityUnavailable("canonical memory eligibility is invalid")
        if snapshot.scope != self._scope:
            raise AuthorityUnavailable("canonical owner/agent scope does not match this index")
        if not isinstance(snapshot.eligible_memory_ids, frozenset):
            raise AuthorityUnavailable("canonical memory eligibility must be an immutable ID set")
        try:
            eligible_ids = frozenset(snapshot.eligible_memory_ids)
        except TypeError as exc:
            raise AuthorityUnavailable("canonical memory eligibility is invalid") from exc
        if any(
            not isinstance(memory_id, str) or not memory_id.strip() for memory_id in eligible_ids
        ):
            raise AuthorityUnavailable("canonical memory eligibility contains an invalid ID")
        return eligible_ids

    def _replace_storage(self) -> None:
        client = self._client
        self._client = None
        if client is not None:
            client.close()
        if self._storage_path.exists():
            shutil.rmtree(self._storage_path)
        self._client = self._client_type(path=str(self._storage_path))

    def _filter(self, memory_ids: frozenset[str]) -> Any:
        return self._models.Filter(
            must=[
                self._models.FieldCondition(
                    key="owner_id",
                    match=self._models.MatchValue(value=self._scope.owner_id),
                ),
                self._models.FieldCondition(
                    key="agent_id",
                    match=self._models.MatchValue(value=self._scope.agent_id),
                ),
                self._models.FieldCondition(
                    key="memory_id",
                    match=self._models.MatchAny(any=sorted(memory_ids)),
                ),
                self._models.FieldCondition(
                    key="embedding_model_id",
                    match=self._models.MatchValue(value=self._embedding.model_id),
                ),
                self._models.FieldCondition(
                    key="embedding_model_version",
                    match=self._models.MatchValue(value=self._embedding.model_version),
                ),
                self._models.FieldCondition(
                    key="embedding_dimensions",
                    match=self._models.MatchValue(value=self._embedding.dimensions),
                ),
            ]
        )

    def _point(self, record: VectorRecord) -> Any:
        return self._models.PointStruct(
            id=self._point_id(self._scope, record.memory_id),
            vector=list(record.vector),
            payload={
                "owner_id": self._scope.owner_id,
                "agent_id": self._scope.agent_id,
                "memory_id": record.memory_id,
                "embedding_model_id": record.model_id,
                "embedding_model_version": record.model_version,
                "embedding_dimensions": len(record.vector),
            },
        )

    @staticmethod
    def _collection_for_scope(scope: MemoryScope) -> str:
        namespace = f"{scope.owner_id}\0{scope.agent_id}".encode()
        return f"aip_mem_{sha256(namespace).hexdigest()[:32]}"

    @staticmethod
    def _point_id(scope: MemoryScope, memory_id: str) -> str:
        name = f"aip-memory:{scope.owner_id}\0{scope.agent_id}\0{memory_id}"
        return str(uuid5(NAMESPACE_URL, name))

    @staticmethod
    def _normalize_vector(vector: Sequence[float]) -> list[float]:
        normalized = [float(value) for value in vector]
        if not normalized or any(not isfinite(value) for value in normalized):
            raise ValueError("vector must contain finite values")
        return normalized

    def _ensure_open(self) -> None:
        if self._closed:
            raise IndexUnavailable("the Qdrant client is closed")
        if self._client is None:
            raise IndexUnavailable("the Qdrant client is unavailable")

    def _ensure_not_closed(self) -> None:
        if self._closed:
            raise IndexUnavailable("the Qdrant client is closed")

    def _require_client(self) -> Any:
        self._ensure_open()
        return self._client

# AIP Python Runtime

This package is the replaceable Python process boundary managed by the Rust desktop core.
It uses versioned NDJSON over managed stdin/stdout and does not open a network port or access
SQLite. Rust owns durable workflow plans, checkpoints, identity, permissions, approvals, and tools.

The supervised workflow adapter is pinned to LangGraph 1.2.24 at commit
58a6e1cc5b7dfc3619fc6e7e7573b040d554649b. It uses an in-memory checkpointer per run; only
Rust-owned workflow tables provide durable restart recovery. No LangGraph source is vendored.
The upstream project declares MIT, and uv.lock records the pinned package and its transitives.
Temporary-chat checkpoints remain in process memory and tool steps are rejected.

From the repository root:

```powershell
$env:PYTHONPATH = "services/runtime/src"
python -m aip_runtime --health
python -m aip_runtime --stdio
```

`--stdio` reserves stdout for protocol envelopes. Diagnostics are fixed, bounded messages
written to stderr.

## Optional local vector index

The standalone vector adapter is available with the `qdrant` extra (`aip-runtime[qdrant]`). It uses the official
Qdrant client in embedded local mode at a caller-configured private data path; it does not start a server or use a
hosted service. It stores vectors and opaque owner, agent, memory, and embedding identity fields, never memory text.
Vectors can still encode private information, so the configured directory must remain inside the application's
private local data area. Embedded storage supports one writer per owner/agent scope.

Every adapter instance requires a trusted `MemoryScope`, an `EmbeddingConfig` (`model_id`, `model_version`, and
dimensions), and an `EligibilityAuthority`. On each search and rebuild, the authority must return an
`EligibilitySnapshot` containing the current owner/agent scope and eligible memory IDs from Rust/SQLite through a
future versioned host contract. The snapshot scope must match the trusted instance scope. No such provider or
vector-search protocol is currently wired into AIP; chat and context assembly do not use this adapter. Missing or
mismatched authority fails closed, and an authoritative empty ID set returns no hits without querying Qdrant. Search
returns only opaque IDs and scores; Rust must resolve IDs against current canonical authority before exposing memory
content.

Deletion, reindexing, model/version or dimension changes, and recovery require a full rebuild from a fresh
authoritative snapshot. Invalidation marks the index unavailable before attempting Qdrant deletion. A partial
rebuild, storage reset failure, or reopened index remains unavailable until a complete rebuild succeeds. The
adapter never treats cached Qdrant points as the source of eligibility.

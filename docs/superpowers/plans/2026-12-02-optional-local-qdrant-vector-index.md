# AIP #83: optional local Qdrant vector index

## Intent

Add a replaceable Python adapter using the official Qdrant client in embedded local mode. Rust/SQLite remains authoritative for owner/agent identity, current memory eligibility, and deletion decisions. The adapter is a standalone capability: current AIP has no vector-search protocol or embedding path, so this change will not wire retrieval into chat or context assembly.

## Goals

- Deterministic, offline similarity tests use a real `QdrantClient(path=...)` and synthetic vectors.
- Queries cannot cross owner or agent scopes, even with crafted payloads or caller-supplied filter arguments.
- Delete, full reindex, partial failure, and reopen/recovery cannot expose stale IDs; the adapter stays unavailable until a complete authoritative rebuild succeeds.
- Qdrant remains an optional install extra and stores vectors plus opaque identity fields only, never memory text.

## Non-goals and anti-goals

- No Rust/Python protocol changes, runtime server route, UI, embedding model, model asset, HTTP listener, hosted service, or automatic production integration.
- No mock-only substitute for Qdrant behavior and no vendored Qdrant engine or copied upstream code/assets.
- Do not treat cached Qdrant payloads, filters, or IDs as authority when canonical authority is missing.

## Constraints and verified current state

- Worktree branch: `bielxdh3/aip-83-qdrant-local-20261202`; base branch `bielxdh3/aip-85-langgraph-stack-86` at `c2257317404a28693504aae92bcc6c9743043355`.
- The current Python protocol/server has no memory or vector methods. Rust owns SQLite and the versioned protocol; Python has no direct database access. `docs/CONTEXT_MEMORY_ARCHITECTURE.md` is the canonical memory target.
- Pin `qdrant-client==1.20.0`, whose official client supports `QdrantClient(path=...)` embedded persistence and declares Apache-2.0. Do not enable FastEmbed. Resolve and inspect the pinned direct/transitive package license metadata; keep installed package license/notice files intact and add no copied code. Confirm the PyInstaller entry-point import graph does not pull this standalone adapter into the packaged runtime.
- Keep changes limited to the files below plus the generated lockfile. The runtime's base dependencies remain unchanged.

## Global Constraints

- Work only on `bielxdh3/aip-83-qdrant-local-20261202`, whose exact base is `c2257317404a28693504aae92bcc6c9743043355`.
- Do not access real/private documents, use a hosted Qdrant service, expose a listener, or alter Rust authority or the versioned protocol.
- Tests may use synthetic vectors and a test-only authority provider, but must exercise real Qdrant embedded storage and the adapter's authorization logic.
- One local client writer is supported per owner/agent scope because Qdrant embedded mode locks its storage directory; concurrent same-scope opens fail closed.
- Do not claim the standalone adapter is production-wired or that packaged/native behavior was tested unless direct evidence proves it.

## Approaches considered

1. Wire vector search through the existing protocol now. Rejected: no approved versioned vector/embedding contract exists, and doing so would cross the current authority boundary.
2. Implement a standalone adapter behind a required canonical-eligibility provider. Selected: it delivers a real, testable local index while making absence of a future Rust-backed provider fail closed.
3. Add a Qdrant-shaped in-memory mock. Rejected: it would not exercise local persistence, actual filters, or recovery behavior and would not meet issue acceptance.

## Interfaces and files

- `services/runtime/src/aip_runtime/vector_index.py`
  - Frozen `MemoryScope(owner_id, agent_id)` fixes the owner/agent namespace for an index instance and must be created only from the trusted Rust-backed host identity, never from request or Qdrant payload data.
  - Frozen `EligibilitySnapshot(scope, eligible_memory_ids)` carries the current canonical owner/agent scope and its eligible memory IDs together.
  - Frozen `EmbeddingConfig(model_id, model_version, dimensions)` records the exact embedding contract for one index generation.
  - Frozen `VectorRecord(memory_id, vector, model_id, model_version)` contains no text or arbitrary payload; rebuild rejects records whose model identity/version or vector dimension differs from the configured embedding contract.
  - Frozen `SearchHit(memory_id, score)` is the only result shape exposed to callers.
  - `EligibilityAuthority.current_snapshot() -> EligibilitySnapshot | None` is the trust boundary and is bound to the caller's trusted Rust-backed identity. A production implementation must obtain the current owner/agent scope and eligible IDs from Rust/SQLite through a future versioned host contract on every search and rebuild; it must never answer from the Qdrant index or a stale cache. A `None` or mismatched scope means authority unavailable and fails closed; an empty ID set is authoritative and returns no hits.
- `LocalQdrantIndex(path, scope, authority, embedding)` derives both a private per-scope storage directory and collection name, plus all owner/agent/eligible-ID/model filters internally. `search(vector, *, limit) -> tuple[SearchHit, ...]` exposes no filter/collection override, asks Qdrant for only the six identity payload fields, raises a bounded `AuthorityUnavailable` or `IndexUnavailable` error when it cannot prove safety, and post-validates each returned identity against the current authoritative set and fixed scope.
  - `rebuild(records)` marks the index unavailable first, requires a live non-`None` authoritative ID set and an exact one-to-one match between that set and unique input record IDs, validates model identity/version/dimensions, closes Qdrant, removes only the derived per-scope storage directory, reopens local Qdrant, and replaces the collection. Model or dimension changes therefore require a full fresh rebuild. It marks ready only after the entire replacement succeeds. An empty authoritative set is a successful empty rebuild.
  - `invalidate(memory_id)` marks the index unavailable before attempting scoped deletion and remains unavailable on both success and failure until a full `rebuild` succeeds. Reopen always starts unavailable; recovery requires a full rebuild from a fresh authoritative snapshot.
- `services/runtime/tests/test_vector_index.py`
  - Use real embedded Qdrant in temporary directories and synthetic vectors. Use a small test authority only at the documented authority seam; do not mock Qdrant calls.
- `services/runtime/pyproject.toml`
  - Add an optional `qdrant` extra pinned to `qdrant-client==1.20.0`; include the same pin in the `dev` extra so the existing CI/runtime test and package-validation environment exercises it while the base install remains Qdrant-free.
- `services/runtime/README.md`
  - Document local-only storage, adapter boundaries, fresh canonical authority requirement, and the fact that chat retrieval is not wired.
- `services/runtime/uv.lock`
  - Record the pinned client and resolved dependency graph.

## Failure and recovery transitions

| Event | Required transition |
| --- | --- |
| New instance or reopen | Start unavailable; never query existing persisted candidates before a full authoritative rebuild. |
| Authority missing/unavailable on search | Raise `AuthorityUnavailable` before Qdrant query; do not use cached candidate IDs. |
| Authority returns empty IDs | Return no hits without querying Qdrant; if the prior snapshot had IDs, invalidate its readiness so those IDs cannot become usable again without a full rebuild. |
| Invalidation/delete starts | Mark unavailable before Qdrant mutation. Whether deletion succeeds or fails, remain unavailable until full rebuild. |
| Full rebuild starts | Mark unavailable; read a fresh authority set and validate exact unique ID coverage before replacement. |
| Clear/create/upsert or validation fails | Remain unavailable; never search a partial collection. |
| Full rebuild succeeds | Mark available only after exact snapshot replacement; every search still fetches current eligible IDs and post-validates results. |

## Tasks

### Task 1: add the optional client dependency

Files: `services/runtime/pyproject.toml`, `services/runtime/uv.lock`.

1. Add `qdrant = ["qdrant-client==1.20.0"]` and mirror the exact pin in `dev` so the existing CI test environment can exercise the adapter while base installs stay Qdrant-free.
2. Run `uv lock --project services/runtime`.
3. Run `uv export --project services/runtime --extra qdrant --format requirements.txt --no-hashes` and inspect direct/transitive pins and license metadata against upstream package declarations. Do not copy source/assets; confirm the Qdrant adapter is unreachable from `aip_runtime_entry.py`'s import graph.

Expected: base dependencies do not gain Qdrant; the optional extra resolves the official pinned client and its transitive graph; the normal runtime entry point does not import the adapter.

### Task 2: deterministic embedded search (TDD)

Files: `services/runtime/tests/test_vector_index.py`, `services/runtime/src/aip_runtime/vector_index.py`.

1. Add `TestLocalQdrantIndex.test_search_ranks_synthetic_vectors_deterministically`, using a temporary directory, `QdrantClient(path=...)`, and fixed vectors. Run `python -m unittest discover -s services/runtime/tests -p test_vector_index.py -v` and observe RED before writing the adapter.
2. Define frozen `MemoryScope(owner_id, agent_id)`, `EmbeddingConfig(model_id, model_version, dimensions)`, `VectorRecord(memory_id, vector, model_id, model_version)`, and `LocalQdrantIndex(path, scope, authority, embedding)`; implement a real embedded collection and deterministic top-k ordering. Rerun the focused command.

Expected: the test is RED before implementation and GREEN afterward, with stable ranking from the official local client while offline.

### Task 3: owner/agent and authority isolation (TDD)

Files: `services/runtime/tests/test_vector_index.py`, `services/runtime/src/aip_runtime/vector_index.py`.

1. Add `test_agent_and_owner_scope_excludes_crafted_foreign_payloads`, `test_search_rejects_caller_filter_override`, `test_missing_authority_fails_closed_and_empty_set_returns_no_hits`, and `test_authority_scope_mismatch_fails_closed`. These regression tests exercise the fixed-scope authority/filter logic necessary in the Task 2 end-to-end adapter; if they pass immediately, retain that evidence rather than removing security code to manufacture RED.
2. Define `EligibilityAuthority.current_snapshot() -> EligibilitySnapshot | None`. Require its owner/agent scope to match the trusted fixed `MemoryScope`; derive collection names and Qdrant filters internally from that scope and the fresh eligible ID set; expose only `search(vector, *, limit)`, reject unknown filter/collection override kwargs, and post-validate returned owner, agent, memory, and embedding IDs.
3. Call the authority provider for every search. `None` raises `AuthorityUnavailable` before querying Qdrant; an empty set returns `()` without querying. Document that only a future Rust-backed versioned host contract may supply the production provider; there is no current AIP implementation or fallback cache.

Expected: crafted foreign payloads do not cross either owner or agent boundaries; caller filters cannot replace required predicates; unavailable authority yields no Qdrant access, and authoritative empty scope yields no hits.

### Task 4: invalidation, rebuild, reopen, and documentation (TDD)

Files: `services/runtime/tests/test_vector_index.py`, `services/runtime/src/aip_runtime/vector_index.py`, `services/runtime/README.md`.

1. Add `test_invalidate_failure_keeps_index_unavailable_until_full_rebuild`, `test_partial_rebuild_and_reopen_exclude_stale_ids`, `test_empty_eligibility_then_stale_id_restoration_requires_rebuild`, and `test_embedding_version_and_dimension_change_requires_full_rebuild`; run the focused command. The delete/rebuild lifecycle core was introduced with Task 2, so these tests verify it and produce RED for any remaining migration gap without rolling back safe behavior.
2. Ensure `invalidate(memory_id)` marks unavailable before delete and remains unavailable until a full rebuild. Ensure `rebuild(records)` starts unavailable, obtains a fresh authoritative ID set, requires exact unique record-ID coverage and a matching `EmbeddingConfig`, closes the scoped client, removes only its derived storage directory, reopens Qdrant local mode, creates and populates a fresh collection, and marks ready only after all operations succeed. A failed validation/storage reset/create/upsert remains unavailable. A reopened instance is unavailable until the same full rebuild completes; successful empty rebuild is valid.
3. Document the adapter's optional local path, no-text payload, fresh authority contract, failure behavior, model/version/dimension full-rebuild requirement, and lack of chat/context integration in `services/runtime/README.md`.

Expected: invalidation, partial replacement, and reopen never return stale IDs; a subsequent full authoritative rebuild restores only current records.

### Task 5: bounded final validation and publication

Run from the repository root after relevant changes: `uv run --project services/runtime --extra dev --extra qdrant python -m unittest discover -s services/runtime/tests -p test_vector_index.py -v`, `uv lock --check --project services/runtime`, `uv export --project services/runtime --extra qdrant --format requirements.txt --no-hashes`, `pnpm check` (which includes `pnpm python:check`), and `git diff --check`. Inspect every result; do not repeat a failed phase without a targeted fix. Commit one coherent task change with exactly one required Codex co-author trailer, push the task branch, then create/update a draft PR on the exact dependency base and verify metadata/body.

Expected: all requested synthetic acceptance tests and applicable local gates pass; if any gate cannot run or fails, the draft and report state the exact evidence and limitation.

## Review Focus

- Can any caller-controlled scope, payload, filter, collection name, cache, stale snapshot, or temporarily empty eligibility set cause a foreign or invalidated memory ID to be returned?
- Does any failure between invalidation, collection clearing, upsert, and reopen permit querying a partial or stale index?
- Is the source of eligible IDs explicitly trusted and fresh, with `None` distinct from an authoritative empty set?
- Does the package remain Qdrant-optional at runtime, avoid loading memory text, and avoid pulling Qdrant into the shipped sidecar import graph?
- Are the actual Qdrant local APIs and pinned dependency/license metadata supported by upstream sources and the generated lock?

## Publication

Commit coherent changes on the task branch with exactly one `Co-authored-by: Codex <codex@openai.com>` trailer, then push and create/update a draft PR against `bielxdh3/aip-85-langgraph-stack-86` at exact base SHA `c2257317404a28693504aae92bcc6c9743043355` using the configured PR helper. Verify draft metadata and body. Do not merge, deploy, release, close issue #83, or alter the published base.

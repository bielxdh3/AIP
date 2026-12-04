# AIP #87 Pre-implementation Delta Audit

**Baseline:** `c2257317404a28693504aae92bcc6c9743043355` on `bielxdh3/aip-85-langgraph-stack-86`.
**Audit timing:** Completed before resuming product implementation. The contract tests and initial graph contract/Rust test edits were already present in the worker tree when the coordinator requested this audit; those edits are preserved.

## Current baseline

- The base already provides the supervised workflow path: `WorkflowStep[]` supports `agent`, `retrieve`, and `tool` in the versioned runtime protocol (`packages/contracts/src/index.ts:732–803`); Rust validates bounded plans (`apps/desktop/src-tauri/src/workflows.rs:406–413`) and guards run creation/start (`apps/desktop/src-tauri/src/lib.rs:1188–1513`); Python owns only the LangGraph adapter (`services/runtime/src/aip_runtime/workflows.py:48–298`).
- The desktop workspace union in `apps/desktop/src/App.tsx:618–620` is `chat`, `memories`, `state`, `appearance`, `resources`, and `settings`. There is no visual workflow workspace or graph editor.
- `docs/ROADMAP.md` records supervised tools as Phase 9 and separately marks the broader context architecture as a future normative target. It does not describe an AIP visual workflow graph editor.

## Governing constraints

- `docs/ROADMAP.md` lines 18–27 says to preserve scope, stabilize contracts, and avoid implementing later features merely because an abstraction could support them.
- `docs/CONTEXT_MEMORY_ARCHITECTURE.md` lines 3–7 and 34 distinguish the normative target from current implementation and keep Rust/SQLite authoritative. Lines 245–269 define temporary context as separate, short-lived state; lines 437 and 529–544 forbid temporary-to-durable leakage and automatic full-history prompt injection.
- `docs/SECURITY_AND_PERMISSIONS.md` lines 39 and 442–461 require Rust validation behind React controls, owner/agent/temp-scope/deadline/checkpoint checks, separate durable workflow persistence, temporary runs that remain in memory, and tool execution behind existing Rust approval and action binding.
- The same security document lines 117–146 keep temporary chat externally read-only and require non-persistence evidence; lines 216–233 require individual approval for state-changing actions.

## Specific gap this editor closes

The baseline can supervise a preconstructed linear step list, but it has no versioned graph format and no accessible UI for creating, editing, connecting, validating, importing, or exporting a workflow. That leaves the existing supervised executor without a user-facing graph authoring surface and without an authoritative graph-to-step validation boundary. This issue adds that bounded authoring and translation layer only.

## Implementation boundary

- Add `aip.workflow.graph/v1` validation/serialization and a React 19 / `@xyflow/react` editor, using the pinned Langflow connection-line implementation and React Flow graph topology as the narrowly adapted source pattern with the planned MIT notice.
- Rust revalidates graph structure, resolves only currently authorized tool sessions, and compiles executable linear graphs into the existing step contract through the existing workflow scope, safe-mode, temporary-chat, persistence, checkpoint, and deadline path.
- Branch drafts may round-trip but cannot execute. Retrieval uses the existing confirmed-memory checkpoint; retrieved content is shown as untrusted text and is not injected into later agent prompts. The model node only displays the Rust-selected model.
- No new runtime protocol, backend, retrieval binding, model routing, permission grant, persistence path, or executor capability is introduced.\n
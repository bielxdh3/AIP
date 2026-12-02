# AIP Memory Inspector Design

## Intent

Give the Owner a read-only view of persisted agent-memory records and their available provenance so stored state is easier to inspect and debug.

## Goals and constraints

- Read records through the existing Rust/SQLite-backed `search_agent_memories` command.
- Show the metadata exposed by `AgentMemory`, including source type and origin IDs, status, confidence, importance, conflict key, and creation/update timestamps.
- Make it clear that prior edit events are unavailable; the current schema stores no memory event log.
- Keep all new interface code in a dedicated inspector module and add one mount in the existing Memórias workspace.
- Keep interface copy in Portuguese, preserve the existing memory management controls, and perform no writes during inspection.

## Non-goals

This slice does not add an event log, database/API/contract changes, graph or timeline visualization, temporary-context inspection, or the full acceptance scope of issue #24. It does not claim to reconstruct missing edit history.

## Approaches

1. **Dedicated read-only inspector module mounted in the existing workspace (chosen).** Reuses authoritative record data, keeps implementation isolated, preserves current controls, and needs only one narrow `App.tsx` mount.
2. **Replace the existing memory workspace.** Smaller mount surface, but removes current Owner memory management and is not acceptable.
3. **Add a Rust/SQLite event-history API and schema.** Could support richer diagnostics going forward, but expands shared files and cannot recover historical edits that were never recorded. Deferred.

The coordinator approved the first approach, including displaying authoritative metadata and origin IDs, labeling unavailable edit history, avoiding an event-log/schema expansion, and reporting the remaining issue acceptance gap.

## Acceptance

The inspector lists records returned for the selected agent, supports text and status filtering, exposes their persisted metadata and origin IDs, and labels previous edit history as unavailable. Inspection invokes only the existing read command. Existing memory-management behavior remains available outside the collapsed inspector section.

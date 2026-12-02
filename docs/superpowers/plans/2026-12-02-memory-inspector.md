# AIP Memory Inspector Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a read-only inspector for persisted agent memories, their available provenance, and the explicit limit on edit history.

**Architecture:** A dedicated React module queries the existing Rust/SQLite-backed `search_agent_memories` command and renders only the returned authoritative record fields. One narrow mount adds it below the existing memory-management workspace; no schema or command changes are needed.

**Tech Stack:** React, TypeScript, Tauri invoke, Vitest, existing CSS design tokens.

**Spec:** `docs/superpowers/specs/2026-12-02-memory-inspector-design.md`

## Global Constraints

- Rust remains the source of truth for persistence.
- UI text is Portuguese; source and documentation are English.
- Temporary chat stays in memory.
- Inspection is read-only and must not call mutation commands.
- The implementation is limited to dedicated inspector modules plus one mount in the memory branch of `App.tsx`; do not touch the voice/chat region, shared styles, database, library commands, contracts, or migrations.
- Target PR base is `main` at `d19a37615bac67e9a41c55b83128a802cab667af`; the branch starts at `451de07de61b92d381b60a9f8bfcc61112e99d93` and is six commits behind.

## Review Focus

- An archived, rejected, or trashed record remains distinguishable from an active record.
- Missing source message or conversation IDs are shown as unavailable rather than fabricated.
- A failed read shows an error state and offers a retry.
- An agent or filter change cannot let a stale request replace the current result.

---

### Task 1: Read-only memory inspector

**Files:**
- Create: `apps/desktop/src/memory-inspector.tsx`
- Create: `apps/desktop/src/memory-inspector.css`
- Modify: `apps/desktop/src/App.tsx` (one import and one mount in the `memories` workspace branch)
- Test: `apps/desktop/src/memory-inspector.test.tsx`

**Interfaces:**
- Consumes: `AgentMemory` and `search_agent_memories` with `{ agentId, query, status, category: null, sourceType: null }`.
- Produces: exported `MemoryInspector({ agentId }: { agentId: string })`, a read-only collapsed inspector section.

- [ ] **Step 1: Write the failing test**

Test rendering through `MemoryWorkspace` with a complete archived-memory fixture. Assert the inspector shows persisted content, status, source type, source message/conversation IDs, created/updated dates, and the unavailable-history label. Assert only `search_agent_memories` is called and no create/status/update command is invoked.

- [ ] **Step 2: Run the targeted test and verify RED**

Run: `pnpm --filter @aip/desktop test -- memory-inspector.test.tsx`
Expected: the test fails because the inspector section is not mounted.

- [ ] **Step 3: Implement the minimal inspector module and mount**

Render all current record fields in Portuguese, with text/status filters, loading/error/empty states, and native `<details>/<summary>` disclosure. Label source IDs directly and state that earlier edit events are not stored. Add only the import and mount in the existing `memories` workspace branch of `App.tsx`.

- [ ] **Step 4: Run focused verification**

Run: `pnpm --filter @aip/desktop test -- memory-inspector.test.tsx`
Expected: PASS, including the read-only command assertion.

Run: `pnpm --filter @aip/desktop typecheck`
Expected: exit 0.

- [ ] **Step 5: Review the diff and commit**

Review changed paths and confirm the `App.tsx` hunk is limited to the memory branch. Commit one coherent change with exactly one `Co-authored-by: Codex <codex@openai.com>` trailer.

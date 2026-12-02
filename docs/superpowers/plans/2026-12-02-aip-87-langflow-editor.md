# AIP #87 Visual Workflow Editor Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver an accessible visual editor for versioned AIP workflow graphs and route executable linear graphs through AIP's existing supervised workflow path.

**Architecture:** React owns graph editing, import/export, and feedback. The TypeScript contract parses the versioned graph for the UI; Rust validates it again, checks AIP tool authorization, compiles only supported linear graphs into existing `WorkflowStep[]`, and starts them through existing workflow guards. Python remains unchanged and executes the existing agent/retrieve/tool step contract.

**Tech Stack:** React 19, TypeScript, `@xyflow/react@12.12.1`, Tauri commands, Rust/Serde, Vitest, Cargo tests, existing Python workflow checks.

**Spec:** `docs/superpowers/specs/2026-12-02-aip-87-langflow-editor-design.md`

## Stacked Branch Baseline

- Task worktree: `bielxdh3/aip-87-langflow-editor-20261202` at `c2257317404a28693504aae92bcc6c9743043355`.
- Required base: `bielxdh3/aip-85-langgraph-stack-86`; local parent and `origin` both point to `c2257317404a28693504aae92bcc6c9743043355`.
- The task worktree was clean before creating these planning documents. Current untracked changes are only this plan and its linked design.
- Selected product files are exactly those listed under Tasks 1–4; do not edit the PR #115 sibling runtime files listed in Global Constraints.

## Global Constraints

- Preserve the AIP local Owner model, two-agent scope, Rust-owned persistence, permissions, and approval.
- Keep Python as a replaceable inference runtime; do not add database access, tool execution, or a new listener.
- User-facing UI text is Portuguese; source, identifiers, and documentation are English.
- Keep the change phase-scoped; do not edit PR #115's runtime README, pyproject, `vector_index.py`, its test, or `uv.lock`.
- Use the existing AIP theme tokens and responsive conventions; do not generate a product-wide design system.
- Do not claim screen-reader, native packaging, or hosted validation without direct evidence.
- Do not execute a branch, model override, or retrieval-to-agent data binding that the current runtime does not support.
- Reuse only the small pinned Langflow connection-line component and React Flow graph shape listed in the design; preserve MIT attribution. Do not copy FlowPage, Langflow application/backend code, or Python `lfx` components.
- The coordinator confirmed the bounded branch, retrieval, and selected-model behavior in the design; do not expand runtime/protocol scope.
- The coordinator reported no reviewer was available and directed the worker to decide independently; the worker chose the minimal pinned connection-line/schema adaptation in the design and proceeded without runtime/protocol expansion.

## Review Focus

- An imported graph with duplicate node IDs, dangling edges, unknown node types, or a directed cycle must be rejected by TypeScript and Rust; pin with `rejects duplicate IDs, dangling edges, unknown nodes, and cycles` in contract and Rust tests.
- A known `branch` node may round-trip as a draft but must never launch; pin with `reports a branch as structurally valid but not executable` and `workflow graph rejects branch execution`.
- A tool node using another agent's, inactive, or unauthorized session must fail before workflow start; pin with `workflow graph rejects an unapproved or cross-agent tool session`.
- Expired or stale retrieval checkpoints must not be resumed by the editor; pin with `does not resume an expired retrieval checkpoint`.
- Tool output and retrieved memory text are untrusted; display as plain text and require the existing explicit approval/second-confirmation actions; pin with `renders workflow results as text` and `tool checkpoint requires explicit Owner actions`.

---

### Task 1: Versioned graph contract and safe serializer

**Files:**
- Modify: `packages/contracts/src/index.ts`
- Modify: `packages/contracts/tests/contracts.test.ts`

**Interfaces:**
- Add `WorkflowGraphNodeType = "model" | "branch" | "agent" | "retrieve" | "tool" | "output"`.
- Add discriminated `WorkflowGraphNode`, `WorkflowGraphEdge`, `WorkflowGraphV1`, and `WorkflowGraphValidation` types. Adapt only the React Flow node/edge topology and position/handle concepts from Langflow `src/frontend/src/types/flow/index.ts` at the pinned revision; document the source and changes in `NOTICE`. `WorkflowGraphV1` is `{ schemaVersion: "aip.workflow.graph/v1"; name: string; nodes: WorkflowGraphNode[]; edges: WorkflowGraphEdge[] }`; each node is `{ id, type, position: { x, y }, data }`, each edge is `{ id, source, target, sourceHandle?: "true" | "false" | null, targetHandle?: null }`, and validation returns `{ valid, executable, errors: Array<{ code, nodeId?, edgeId? }> }`. Tool node data is `{ sessionId: string; toolId: string; input: ToolActionInput }`; the validators accept current dotted AIP tool IDs, validate nested input against existing `ToolActionInput` variants, and require each current tool ID to match its action-input variant. Agent data is `{ prompt: string }`, retrieval data is `{ query: string }`, branch data is `{ condition: string }`, model data is empty, and output data is `{ label: string }`.
- Add `WorkflowGraphValidationRequest = { agentId: string; graph: WorkflowGraphV1 }` and `WorkflowGraphStartRequest = { agentId: string; idempotencyKey: string; graph: WorkflowGraphV1; temporaryChat: boolean }` for the two Rust commands.
- Add `parseWorkflowGraph(value: unknown): WorkflowGraphV1 | null`, `validateWorkflowGraph(value: unknown): WorkflowGraphValidation`, and `serializeWorkflowGraph(graph: WorkflowGraphV1): string`. Structural validation permits known branch nodes with distinct `true`/`false` source handles but reports `executable: false`; executable graphs require one acyclic model-to-output sequence, one to eight operation nodes, and only current runtime operations.

- [ ] **Step 1: Write failing contract tests** named `parses and round-trips a versioned workflow graph`, `workflow graph rejects duplicate IDs, dangling edges, unknown nodes, and cycles`, `workflow graph reports a branch structurally valid but not executable`, and `workflow graph rejects model override data`. Assert schema identifier, node/edge/position preservation from the adapted React Flow shape, rejection, branch executability, and absence of a graph-controlled model.
- Include `workflow graph accepts current tool identifiers and rejects malformed tool input`; valid cases cover dotted `calendar.list_events` and `workspace.inspect_scope` IDs with their matching inputs, while malformed input, an empty workspace path list, and a valid but mismatched `calendarCreate` input are rejected by TypeScript and Rust.
- [ ] **Step 2: Run the focused tests and observe failure**

Run: `pnpm --filter @aip/contracts exec vitest run tests/contracts.test.ts -t "workflow graph"`

Expected: FAIL because the graph types and parser/serializer do not exist.
- [ ] **Step 3: Implement the bounded graph types, parser, structural validator, and deterministic JSON serializer** in `packages/contracts/src/index.ts`; enforce finite bounded positions, exact node data keys, unique identifiers, valid endpoints, unique edges, acyclicity, and the one-to-eight operation limit.
- [ ] **Step 4: Re-run the focused tests and verify they pass**

Run: `pnpm --filter @aip/contracts exec vitest run tests/contracts.test.ts -t "workflow graph"`

Expected: PASS for all five graph tests.
- [ ] **Step 5: Run contract typecheck**

Run: `pnpm --filter @aip/contracts typecheck`

Expected: exit code 0.

### Task 2: Rust authoritative validation and graph start

**Files:**
- Modify: `apps/desktop/src-tauri/src/workflows.rs`
- Modify: `apps/desktop/src-tauri/src/lib.rs`
- Modify: `apps/desktop/src-tauri/src/chat.rs` only to expose the existing `#[cfg(test)] ChatCoordinator::new_for_test` constructor within the crate for guarded command tests.
- Test: graph tests in `apps/desktop/src-tauri/src/workflows.rs` and guarded command tests in `apps/desktop/src-tauri/src/lib.rs`

**Interfaces:**
- Add Rust graph validation matching Task 1's schema and exact node data fields; validate graph tool inputs with the existing Rust `ToolActionInput` type without changing `tools.rs`.
- Add `validate_workflow_graph(value: &Value) -> WorkflowGraphValidation` and `compile_supported_workflow_graph(value: &Value, model: &str, keep_alive_minutes: u32) -> Result<Value, &'static str>` in `workflows.rs`. Compilation emits existing `{id, kind, input}` steps; branch nodes, unsupported data edges, multiple paths, and unsupported operation sequences return a fail-closed error.
- Add `validate_supervised_workflow_graph` and `start_supervised_workflow_graph` in `lib.rs`; graph start derives the selected model and keep-alive from current Rust chat state, validates tools, compiles, builds an existing `WorkflowStartRequest`, then calls the existing guarded start implementation. Tool authorization uses the existing `Database::list_tool_sessions` and `Database::list_tool_catalog` reads, checking same-agent active ownership plus `Preview` and the manifest-matched execution permission; it adds no duplicate persistence helper in `tools.rs`. This reuses current scope, safe-mode, temporary-tool, persistence, checkpoint, deadline, and model guards. Register both Tauri commands.
- For command tests in `lib.rs`, make the existing test-only `ChatCoordinator::new_for_test` constructor `pub(crate)`; do not add graph-specific scope or persistence helpers solely to test these guards.

- [ ] **Step 1: Write failing Rust tests** named `workflow graph compiles a supported linear flow`, `workflow graph rejects branch execution`, `workflow graph rejects unknown nodes cycles and model overrides`, `workflow graph accepts current tool IDs and rejects malformed input`, `workflow graph rejects an unapproved or cross-agent tool session`, `temporary workflow flag mismatch is rejected without persistence`, and `temporary workflow runs are not persisted`. The tool authorization test requires both preview and the manifest-matched execution permission. Use the existing supervised start guard for mismatch and temporary persistence checks; do not add test-only runtime helpers.
- [ ] **Step 2: Run the focused tests and observe failure**

Run: `cargo test --locked --manifest-path apps/desktop/src-tauri/Cargo.toml workflow_graph`

Expected: FAIL because the graph compiler and validator are absent.
- [ ] **Step 3: Implement strict Rust parsing, graph validation, authorization lookup, and supported linear compilation**; route graph start through the existing safe-mode, temporary-chat, selected-model, idempotency, checkpoint, deadline, and persistence checks.
- [ ] **Step 4: Re-run focused Rust tests and verify they pass**

Run: `cargo test --locked --manifest-path apps/desktop/src-tauri/Cargo.toml workflow_graph`

Expected: PASS for the graph tests.
- [ ] **Step 5: Run Rust formatting and focused checks**

Run: `cargo fmt --manifest-path apps/desktop/src-tauri/Cargo.toml --check`

Expected: exit code 0.

### Task 3: Accessible visual graph editor

**Files:**
- Modify: `apps/desktop/package.json`
- Modify: `pnpm-lock.yaml`
- Modify: `NOTICE`
- Create: `THIRD_PARTY_LICENSES/LANGFLOW-MIT.txt`
- Create: `THIRD_PARTY_LICENSES/REACT-FLOW-LICENSES.txt`
- Create: `apps/desktop/src/WorkflowEditor.tsx`
- Create: `apps/desktop/src/WorkflowEditor.css`
- Create: `apps/desktop/src/WorkflowConnectionLine.tsx`
- Create: `apps/desktop/src/WorkflowEditor.test.tsx`

**Interfaces:**
- Pin `@xyflow/react` to `12.12.1`. Current npm registry metadata shows this candidate closure (verify every exact version after pnpm lock resolution):

  | Package | Resolved version | Published license |
  | --- | --- | --- |
  | `@xyflow/react` | `12.12.1` | MIT |
  | `@xyflow/system` | `0.0.84` | MIT |
  | `classcat` | `5.0.5` | MIT |
  | `zustand` | `4.5.7` | MIT |
  | `use-sync-external-store` | `1.7.0` | MIT |
  | `d3-drag`, `d3-zoom`, `d3-selection`, `d3-interpolate`, `d3-dispatch`, `d3-color`, `d3-transition`, `d3-timer` | `3.0.1`, `3.0.1`, `3.0.1`, `3.0.2`, `3.0.2`, `3.1.1`, `3.0.2`, `3.0.2` | ISC |
  | `d3-ease` | `3.0.2` | BSD-3-Clause |
  | `@types/d3-color`, `@types/d3-drag`, `@types/d3-interpolate`, `@types/d3-selection`, `@types/d3-transition`, `@types/d3-zoom` | `3.1.3`, `3.0.7`, `3.0.4`, `3.0.13`, `3.0.9`, `3.0.9` | MIT |

  Before accepting the dependency, use `npm view <package>@<exact-version> license dependencies repository.url gitHead dist.tarball --json` for every exact locked package; inspect the `LICENSE*` in that exact registry tarball and the matching upstream repository revision. The actual closure was resolved in an isolated pnpm lockfile with the pinned React 19 peers and contains the exact versions listed above plus existing `react@19.3.1`, `react-dom@19.3.1`, and `scheduler@0.28.0`. Registry metadata and every exact tarball license were inspected. The release tags for `@xyflow/react@12.12.1` and `@xyflow/system@0.0.84` resolve to signed commit `1bc405cd113618c17fd181b931a9fe573bec9fee`; their MIT text matches that source revision. Published `gitHead` values were checked and their license text matched for `classcat@5.0.5` (`e7889b4d7671f785c16440c0559809736e256753`), `zustand@4.5.7` (`869cd7aeb6ab7b0b7f019410b94a873be9bc8501`), `use-sync-external-store@1.7.0` (`1d34f91dfde6bba84d08b683aaba164c7194dacb`), and all nine D3 runtime packages (`d3-color@3.1.1`: `67b05a924a85e79016254dbbd5ddccc46f51edc6`; `d3-dispatch@3.0.2`: `3d7d734c26a09a7d97c566808f311201602c7267`; `d3-drag@3.0.1`: `b994b118d4d761e0d764133bea8f18c15025f45d`; `d3-ease@3.0.2`: `4a37057588130cd791ebaaaf079f1a8f9be2b88e`; `d3-interpolate@3.0.2`: `979398cca6a94144d4fa5ba17ccae3fcb123163a`; `d3-selection@3.0.1`: `ec6aa4a8eaa7d52eeb7a085190ebccdfc12a14b1`; `d3-timer@3.0.2`: `9791611274aa7ab05f2a1015b27e4a0aa7181284`; `d3-transition@3.0.2`: `3205982958ea2050abbdc558387fbec7a14e6120`; `d3-zoom@3.0.1`: `6072b76679f94f3ca009b0001f56a9f71add1b4d`). The six `@types/d3-*` publications do not supply `gitHead`; their exact registry tarballs were inspected and each carried the same MIT license file. No package was missing a license, no package had conflicting metadata, and the MIT/ISC/BSD-3-Clause closure is approved for inclusion. Record full notices for the exact redistributed closure; include Langflow source attribution and MIT text only for the adapted component/schema paths below, and include no lfx attribution.
- Adapt the small SVG connection-line component from `src/frontend/src/pages/FlowPage/components/ConnectionLineComponent/index.tsx` at Langflow commit `2a5a4360e4192a658f0a53fdc48f6d0f0acbe4ea`. Keep its SVG path and endpoint marker; remove Langflow's `useFlowStore` and datatype color lookup; use AIP `--color-focus`. Record both adapted paths: `https://github.com/langflow-ai/langflow/blob/2a5a4360e4192a658f0a53fdc48f6d0f0acbe4ea/src/frontend/src/pages/FlowPage/components/ConnectionLineComponent/index.tsx` and `https://github.com/langflow-ai/langflow/blob/2a5a4360e4192a658f0a53fdc48f6d0f0acbe4ea/src/frontend/src/types/flow/index.ts`, the pinned commit, `Copyright (c) 2024 Langflow`, exact changes, and the full root MIT license from `https://github.com/langflow-ai/langflow/blob/2a5a4360e4192a658f0a53fdc48f6d0f0acbe4ea/LICENSE` in `NOTICE` and `THIRD_PARTY_LICENSES/LANGFLOW-MIT.txt`.
- Export `WorkflowEditor({ agentId, selectedModel, temporaryChat, safeMode, onStart })`, with `selectedModel: string | null` for read-only display and `onStart(graph: WorkflowGraphV1): Promise<void>`; it owns in-memory graph edits, JSON import/export, validation display, and calls parent only when the graph is structurally valid and executable.
- Provide keyboard operable add/select/edit/connect/disconnect/remove controls alongside React Flow; include a labeled node list, source/target selects and connect button, inline field labels, visible focus, and announced error summary. Show the model from Rust-selected agent state as read-only with copy `O modelo é definido pela seleção atual do AIP e não pode ser alterado no fluxo.`; show branch-node draft status with copy `O nó de ramificação pode ser salvo, mas ainda não pode ser executado.`; show retrieval limitation with copy `Os resultados da busca são exibidos como dados não confiáveis e não são adicionados ao contexto do agente.`
- Localize React Flow node, edge, zoom, fit-view, interaction, and connection-handle accessibility descriptions in Portuguese.

- [ ] **Step 1: Write failing UI tests** named `renders the AIP-themed Langflow-adapted connection line`, `creates, edits, connects, and removes nodes with keyboard controls`, `keeps incomplete tool JSON editable until it parses`, `announces validation errors and focuses recovery`, `imports and exports graph JSON without running it`, `imports and re-exports a branch draft without enabling Run`, `states that retrieval results are not added to agent context`, and `shows the Rust-selected model as read-only`. Assert that import/export never calls `onStart` and that the Portuguese model, branch, and retrieval copy exactly matches the design.
- [ ] **Step 2: Run the focused UI tests and observe failure**

Run: `pnpm --filter @aip/desktop exec vitest run src/WorkflowEditor.test.tsx`

Expected: FAIL because the editor component does not exist.
- [ ] **Step 3: Audit exact upstream and dependency licenses before installation/adaptation.** For Langflow, inspect root `LICENSE` and verify neither adapted file has a different file-level license at pinned commit `2a5a4360e4192a658f0a53fdc48f6d0f0acbe4ea`; retain full MIT provenance for both adapted source paths. For React Flow, resolve the `@xyflow/react@12.12.1` lock closure and, for every exact package/version, run `npm view <package>@<exact-version> license dependencies repository.url gitHead dist.tarball --json`; inspect the `LICENSE*` in that exact registry tarball and at the matching official repository revision. Confirm or update the candidate license table above; stop on missing, conflicting, or unapproved licenses. Add only the pinned package/closure and their required notices.
- [ ] **Step 4: Implement the React Flow canvas, the adapted `WorkflowConnectionLine`, and semantic keyboard controls** using AIP CSS tokens; keep drag as an optional pointer affordance and graph state local to the editor.
- [ ] **Step 5: Re-run the focused UI tests and verify they pass**, including the valid AIP tool-action JSON editor case.

Run: `pnpm --filter @aip/desktop exec vitest run src/WorkflowEditor.test.tsx`

Expected: PASS for all editor tests.
- [ ] **Step 6: Check the dependency diff and notice**

Run: `git diff -- apps/desktop/package.json pnpm-lock.yaml NOTICE`
Run: `Get-Content NOTICE`
Run: `Get-Content THIRD_PARTY_LICENSES/LANGFLOW-MIT.txt`
Run: `Get-Content apps/desktop/src/WorkflowConnectionLine.tsx`

Expected: only the pinned dependency, its required resolved closure, the adapted connection-line component/schema, and exact required notices for the redistributed packages and adapted Langflow source are present; no Langflow backend or lfx code is present and no PR #115 runtime files are touched.

### Task 4: Desktop navigation, supervised execution, and approval handoff

**Files:**
- Modify: `apps/desktop/src/App.tsx`
- Modify: `apps/desktop/src/app-conversation-navigation.test.tsx`

**Interfaces:**
- Add the `Fluxos` workspace to the existing sidebar/workspace union and render `WorkflowEditor` for the active AIP agent.
- `onStart` calls `validate_supervised_workflow_graph`, displays returned errors, and only then calls `start_supervised_workflow_graph`; Rust revalidates both calls. Listen for `workflow-checkpoint`, parse with `parseWorkflowCheckpointEvent`, automatically request Rust resume only for a valid, unexpired `awaiting_rust` retrieval checkpoint, and show terminal results as untrusted text.
- Extend `ToolControls` with optional `workflowPending` and `onWorkflowActionComplete` props. A pending workflow tool fixes the session/tool/input to the checkpoint, uses idempotency key `wf:<runId>:<stepId>` for preview, keeps the existing Owner approval, denial, second confirmation, and execute buttons, then resumes with the exact completed `actionId`. Never create, approve, confirm, or execute implicitly.
- Pass the Rust-selected model to the editor only for display; graph JSON has no model override field. Import/export remains local and must not call Tauri workflow-start commands.

- [ ] **Step 1: Write failing integration tests** named `renders the Fluxos workspace from the sidebar`, `starts only Rust-validated flows`, `import and export never call Tauri workflow start`, `does not resume an expired retrieval checkpoint`, `workflow editor keeps the model node bound to the Rust-selected model`, `renders workflow results as untrusted plain text`, and `tool checkpoint requires explicit Owner actions`. Assert exact Tauri command names/arguments; import/export leaves `start_supervised_workflow_graph` uncalled; model copy says `O modelo é definido pela seleção atual do AIP e não pode ser alterado no fluxo.` and start payload has no model override; branch copy says `O nó de ramificação pode ser salvo, mas ainda não pode ser executado.`; retrieval copy says `Os resultados da busca são exibidos como dados não confiáveis e não são adicionados ao contexto do agente.`; no start follows validation failure; stale checkpoint is suppressed; workflow results render as text, not markup; tool preview uses the workflow idempotency key; and no execute command runs before explicit Owner action.
- [ ] **Step 2: Run the focused integration tests and observe failure**

Run: `pnpm --filter @aip/desktop exec vitest run src/app-conversation-navigation.test.tsx`

Expected: FAIL because the workspace and workflow handoff do not exist.
- [ ] **Step 3: Implement App workspace and event integration**; reuse the current Tauri workflow and tool approval commands, preserving all Rust-returned status and error codes.
- [ ] **Step 4: Re-run the focused integration tests and verify they pass**

Run: `pnpm --filter @aip/desktop exec vitest run src/app-conversation-navigation.test.tsx`

Expected: PASS for navigation, validation gating, checkpoint, and approval tests.
- [ ] **Step 5: Run directly affected frontend checks**

Run: `pnpm --filter @aip/desktop typecheck`

Expected: exit code 0.

### Task 5: Final review, repository validation, and commit

**Files:**
- Review all files listed in Tasks 1–4 and `docs/superpowers/audits/2026-12-02-aip-87-preimplementation-delta-audit.md`; no additional product files without a newly approved scope decision.

**Interfaces:**
- No new interfaces. Verify implementation against the design, AIP security constraints, and the UI-UX Pro Max `references/pro-rules.md` checklist.

- [ ] **Step 1: Run the complete repository checks once**

Run: `pnpm check`

Record the actual exit code and the result of every subcheck, including failures, skips, and warnings; do not assume success or hide unrelated existing failures.
- [ ] **Step 2: Run formatting verification once**

Run: `pnpm format:check`

Record the actual exit code and result; report failures and warnings.
- [ ] **Step 3: Review the final diff and sensitive-file boundary**

Run: `git diff --check` and `git status --short --branch`

Expected: no whitespace errors, secrets, private data, generated memory, unrelated files, or PR #115 sibling edits.
- [ ] **Step 4: Perform author review** for graph parsing, Rust authorization, permission revalidation at action preview/approval, deadline/checkpoint behavior, keyboard operation, visible focus, validation recovery, zoom, and responsive layout. Do not start subagents; this dispatch prohibits helper workers.
- [ ] **Step 5: Commit the task branch** with one code commit carrying exactly one `Co-authored-by: Codex <codex@openai.com>` trailer.

Run: `git add apps/desktop/package.json pnpm-lock.yaml NOTICE THIRD_PARTY_LICENSES/LANGFLOW-MIT.txt THIRD_PARTY_LICENSES/REACT-FLOW-LICENSES.txt apps/desktop/src/WorkflowEditor.tsx apps/desktop/src/WorkflowEditor.css apps/desktop/src/WorkflowConnectionLine.tsx apps/desktop/src/WorkflowEditor.test.tsx apps/desktop/src/App.tsx apps/desktop/src/app-conversation-navigation.test.tsx packages/contracts/src/index.ts packages/contracts/tests/contracts.test.ts apps/desktop/src-tauri/src/workflows.rs apps/desktop/src-tauri/src/lib.rs apps/desktop/src-tauri/src/chat.rs docs/superpowers/specs/2026-12-02-aip-87-langflow-editor-design.md docs/superpowers/plans/2026-12-02-aip-87-langflow-editor.md docs/superpowers/audits/2026-12-02-aip-87-preimplementation-delta-audit.md; git commit -m "feat: add supervised workflow visual editor" -m "Co-authored-by: Codex <codex@openai.com>"`

Expected: one commit on the requested task branch with the exact trailer.

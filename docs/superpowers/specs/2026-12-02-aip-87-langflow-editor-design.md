# AIP #87 Visual Workflow Editor — Design

## Goal

Add a local, accessible visual editor for versioned AIP workflow graphs. The editor defines workflows; Rust validates and compiles executable graphs into the existing supervised workflow request, and Python continues to execute only that bounded request through the current LangGraph adapter.

## Existing boundary

The current contract and runtime accept a linear list of at most eight `agent`, `retrieve`, and `tool` steps. Rust owns agent scope, safe-mode and temporary-chat checks, selected-model validation, confirmed-memory retrieval, tool session/action permission, approval, confirmation, and persistence. Python can run an agent step and pause for Rust retrieval or an approved tool action; it cannot access the database or execute tools. Retrieval results are recorded as untrusted workflow results and are not inserted into a later agent prompt. There is no conditional branch executor or arbitrary model selection.

## Design

- Pin Langflow source to `langflow-ai/langflow@2a5a4360e4192a658f0a53fdc48f6d0f0acbe4ea`; the root `LICENSE` at that commit is MIT. Make one small source adaptation: derive AIP's `WorkflowConnectionLine` from `src/frontend/src/pages/FlowPage/components/ConnectionLineComponent/index.tsx`, retaining its SVG connection path and endpoint marker while removing Langflow's flow-store/datatype color dependency and using AIP's focus token. Record the source path, pinned commit, copyright, changes, and full MIT license text in `NOTICE` and `THIRD_PARTY_LICENSES/LANGFLOW-MIT.txt`.
- Adapt only the React Flow graph shape from `src/frontend/src/types/flow/index.ts`: nodes, edges, positions, and connection handles. Replace Langflow's generic `FlowType`, `APIClassType`, and open-ended component node data with AIP's strict versioned graph contract. `FlowPage/index.tsx` and `PageComponent/index.tsx` are coupled to Langflow routing, stores, API clients, history, and backend events, so do not copy those files. The issue's `src/lfx/src/lfx/components` directory contains Python component registry/integration modules, not React editor components; do not import or copy it.
- Use React 19 with `@xyflow/react@12.12.1` for the canvas and AIP-owned node components. Verify the exact published license and official upstream license for every package in the resolved React Flow dependency closure, then retain only required notices for packages actually redistributed by AIP.
- Define `WorkflowGraphV1` with schema identifier `aip.workflow.graph/v1`, a name, typed nodes `{id, type, position: {x, y}, data}`, and directed edges `{id, source, target, sourceHandle?, targetHandle?}`. The known node types are `model`, `branch`, `agent`, `retrieve`, `tool`, and `output`; branch edges use `true` or `false` source handles. The graph contract keeps layout positions for round-trip serialization. Reject unknown types, malformed or duplicate IDs, dangling edges, duplicate edges, and cycles.
- Separate structural validity from executability. A structurally valid branch graph can be saved/exported, but Rust reports it as unsupported for execution because the current runtime has no branch semantics. The model node reflects the model selected by Rust for the current AIP agent; users cannot override it in the graph. Edges mean execution order only and never bind prior results into later inputs. The editor says plainly that retrieved memories are not inserted into an agent prompt.
- Rust provides graph validation and graph start commands. Graph start repeats validation, checks each tool session against the target agent and current AIP permission state, compiles only a single supported sequence into the existing step request, and then follows the existing safe-mode, temporary-chat, checkpoint, deadline, and persistence path. It does not persist the editor graph or grant tool authority. A tool node pauses at the existing Owner approval flow, including second confirmation when required; the editor resumes only after that action is explicitly completed.
- Keep authored graph state in the editor and import/export JSON through a user-visible text/file control. Do not add a database migration, Python listener, retrieval provider, network service, or automatic approval. Render workflow outputs as untrusted plain text.
- Keyboard users can add, select, edit, connect, disconnect, and remove nodes through labeled buttons, selects, and forms in addition to the canvas. React Flow node, edge, zoom, fit-view, interaction, and connection-handle descriptions use Portuguese labels. Validation errors use an announced summary, inline messages, and focusable recovery actions. Styling reuses AIP theme tokens and existing responsive patterns.

## Required Portuguese UI copy

- Model: `O modelo é definido pela seleção atual do AIP e não pode ser alterado no fluxo.`
- Branch: `O nó de ramificação pode ser salvo, mas ainda não pode ser executado.`
- Retrieval: `Os resultados da busca são exibidos como dados não confiáveis e não são adicionados ao contexto do agente.`

## Coordinator scope decision

The coordinator confirmed that #87 does not require branch execution or retrieved-result binding. Branch graphs may round-trip and validate structurally but remain non-executable; retrieval uses only the existing Rust checkpoint and never injects retrieved results into later agent prompts; the model node reflects Rust's selected model and cannot override it. No protocol/runtime expansion or model routing is in scope. After the coordinator reported no worker was available to review the plan and directed the worker to decide independently, the worker chose this bounded source adaptation and proceeded without runtime expansion.

## Scope exclusions

No Langflow backend or unrelated Langflow source. No MCP configuration, document UX, RAG provider, memory storage, new runtime service, or change to Rust/Python authority. No execution path bypasses the existing workflow or tool-approval commands.

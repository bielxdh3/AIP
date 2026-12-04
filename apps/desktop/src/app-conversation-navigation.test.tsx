// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PhaseOneState, WorkflowGraphV1 } from "@aip/contracts";
import { OPEN_AGENT_CONVERSATIONS_EVENT } from "./agent-navigation";
import App from "./App";
import { ThemeProvider } from "./theme";

type EventCallback = (event: { payload: unknown }) => void;

const { invoke, listen, usePhaseOne } = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
  usePhaseOne: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen }));
vi.mock("./use-phase-one", () => ({ usePhaseOne }));
vi.mock("@xyflow/react", () => ({
  ReactFlow: ({ children }: { children?: ReactNode }) => (
    <div className="react-flow-test-canvas">{children}</div>
  ),
  Background: () => null,
  Controls: () => null,
  Handle: () => null,
  Position: { Left: "left", Right: "right" },
  ReactFlowProvider: ({ children }: { children?: ReactNode }) => children,
  addEdge: (
    edge: { source?: string | null; target?: string | null },
    edges: unknown[],
  ) => [...edges, { ...edge, id: `${edge.source}-${edge.target}` }],
}));

const conversations = [
  {
    id: "main",
    agentId: "agent",
    title: "Conversa inicial",
    modelOverrideRef: null,
    isPinned: true,
  },
  {
    id: "extra",
    agentId: "agent",
    title: "Conversa secundária",
    modelOverrideRef: null,
    isPinned: false,
  },
];

const phase = {
  agent: { id: "agent", name: "Astra" },
  conversation: conversations[0],
  messages: [],
  branches: [],
  turnVariants: [],
  activeBranchId: "main",
  provider: {
    state: "available",
    detailCode: "provider_available",
    models: [],
    refreshedAt: 1,
  },
  selectedModelRef: null,
  defaultModelRef: null,
  modelOverrideRef: null,
  effectiveModelSource: "agent_default",
  selectedModelAvailable: false,
  keepAliveMinutes: 5,
  queue: [],
  canSend: false,
  sendBlockedCode: "provider_empty",
} as unknown as PhaseOneState;
let currentPhase = phase;
let listedConversations = conversations;

const workflowGraph: WorkflowGraphV1 = {
  schemaVersion: "aip.workflow.graph/v1",
  name: "Fluxo de aprovaÃ§Ã£o",
  nodes: [
    { id: "model", type: "model", position: { x: 40, y: 60 }, data: {} },
    {
      id: "tool",
      type: "tool",
      position: { x: 280, y: 60 },
      data: {
        sessionId: "session-1",
        toolId: "calendar.create_event",
        input: {
          kind: "calendarCreate",
          title: "RevisÃ£o",
          date: "2026-12-05",
          start: "10:00",
          end: "11:00",
        },
      },
    },
    {
      id: "output",
      type: "output",
      position: { x: 520, y: 60 },
      data: { label: "Resultado" },
    },
  ],
  edges: [
    { id: "model-tool", source: "model", target: "tool" },
    { id: "tool-output", source: "tool", target: "output" },
  ],
};

const approvedCalendarManifest = {
  toolId: "calendar.create_event",
  manifestVersion: 1,
  name: "Criar evento",
  classification: "state_changing",
  adapterKind: "calendar_mock",
  scopeKind: "calendar",
  requiresSecondConfirmation: true,
  capabilities: ["calendar.create"],
  updatedAt: 1,
};

const activeCalendarSession = {
  id: "session-1",
  agentId: "agent",
  scopeRef: "fixture:calendar/owner",
  status: "active",
  permissions: [
    { toolId: "calendar.create_event", permission: "preview" },
    { toolId: "calendar.create_event", permission: "execute_state_changing" },
  ],
  createdAt: 1,
  updatedAt: 1,
};

const calendarAction = {
  id: "action-1",
  sessionId: "session-1",
  agentId: "agent",
  toolId: "calendar.create_event",
  classification: "state_changing",
  input:
    workflowGraph.nodes[1]?.data && "input" in workflowGraph.nodes[1].data
      ? workflowGraph.nodes[1].data.input
      : {
          kind: "calendarCreate",
          title: "RevisÃ£o",
          date: "2026-12-05",
          start: "10:00",
          end: "11:00",
        },
  summary: "Criar evento de calendÃ¡rio",
  affectedResources: ["calendar:fixture"],
  exactEffect: "Cria um evento local fixture.",
  status: "previewed",
  dryRun: false,
  requiresOwnerApproval: true,
  requiresSecondConfirmation: true,
  ownerApproved: false,
  secondConfirmed: false,
  result: null,
  compensation: null,
  code: null,
  createdAt: 1,
  updatedAt: 1,
};

const snapshot = {
  appVersion: "0.2.2",
  buildRevision: "0.2.4.1",
  buildSha: "test",
  buildTimestamp: "test",
  runtimePackagingMode: "managed",
  safeMode: false,
  databaseReady: true,
  migrationVersion: 1,
  runtime: { state: "ready", protocolVersion: 1, detailCode: "ready" },
  agents: [
    {
      id: "agent",
      name: "Astra",
      profileKey: "owner",
      spriteKey: "astra",
      position: { x: 0, y: 0 },
      birthday: "2000-01-01",
      fictiveAge: 26,
      ageCategory: "adult",
      species: "humana",
      pronouns: "ela/dela",
      personalitySummary: "Resumo",
      traitsJson: "{}",
      appearancePreset: "default",
    },
  ],
  onboardingRequired: false,
};

describe("App conversation navigation integration", () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;
  let listeners: Map<string, EventCallback[]>;

  afterEach(() => {
    if (root !== undefined) act(() => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
    listeners.clear();
    window.localStorage.removeItem("aip.ui.sidebar-collapsed");
    vi.clearAllMocks();
  });

  async function renderApp(options: { selectedModel?: string | null } = {}) {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    listeners = new Map();
    listen.mockImplementation((event: string, callback: EventCallback) => {
      const callbacks = listeners.get(event) ?? [];
      callbacks.push(callback);
      listeners.set(event, callbacks);
      return Promise.resolve(vi.fn());
    });
    invoke.mockImplementation((command: string) => {
      if (command === "get_app_snapshot") return Promise.resolve(snapshot);
      if (command === "list_agent_conversations")
        return Promise.resolve(listedConversations);
      if (command === "get_phase_one_state") return Promise.resolve(phase);
      if (command === "load_pixel_document") return Promise.resolve("{}");
      if (command === "validate_supervised_workflow_graph")
        return Promise.resolve({ valid: true, executable: true, errors: [] });
      if (command === "start_supervised_workflow_graph")
        return Promise.resolve({
          runId: "run-1",
          status: "starting",
          expiresAt: Date.now() + 120_000,
          temporaryChat: false,
        });
      if (command === "list_tool_catalog") return Promise.resolve([]);
      if (command === "list_tool_sessions") return Promise.resolve([]);
      if (command === "list_tool_audit") return Promise.resolve([]);
      if (command === "list_workspace_roots") return Promise.resolve([]);
      if (command.startsWith("list_")) return Promise.resolve([]);
      return Promise.resolve(undefined);
    });
    currentPhase = phase;
    if (options.selectedModel) {
      currentPhase = {
        ...phase,
        selectedModelRef: options.selectedModel,
        selectedModelAvailable: true,
      } as PhaseOneState;
    }
    listedConversations = conversations;
    usePhaseOne.mockImplementation(() => ({
      phase: currentPhase,
      error: false,
      load: vi.fn(),
    }));
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <ThemeProvider>
          <App />
        </ThemeProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  function activeRow() {
    return container?.querySelector<HTMLElement>(
      '.conversation-list-item[data-active="true"]',
    );
  }

  function emitConversationListChanged(agentId = "agent") {
    for (const callback of listeners.get("phase-one-event") ?? []) {
      callback({
        payload: { eventType: "conversation-list.changed", agentId },
      });
    }
  }

  async function openWorkflowWorkspace() {
    const button = [
      ...(container?.querySelectorAll<HTMLButtonElement>(
        ".sidebar-secondary button",
      ) ?? []),
    ].find((candidate) => candidate.textContent?.trim() === "Fluxos");
    if (button === undefined)
      throw new Error("Missing Fluxos workspace button");
    await act(async () => {
      button.click();
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  function changeValue(
    element: HTMLInputElement | HTMLTextAreaElement,
    value: string,
  ) {
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(
        Object.getPrototypeOf(element),
        "value",
      )?.set;
      setter?.call(element, value);
      element.dispatchEvent(new Event("input", { bubbles: true }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
    });
  }

  async function clickButton(name: string) {
    const button = [...(container?.querySelectorAll("button") ?? [])].find(
      (candidate) => candidate.textContent?.trim() === name,
    );
    if (button === undefined) throw new Error(`Missing button: ${name}`);
    await act(async () => {
      button.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    return button;
  }

  async function emitWorkflowCheckpoint(payload: unknown) {
    await act(async () => {
      for (const callback of listeners.get("workflow-checkpoint") ?? []) {
        callback({ payload });
      }
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  it("renders the restored PhaseOneState conversation as the active row", async () => {
    await renderApp();

    expect(
      activeRow()?.querySelector(".conversation-list-select")?.textContent,
    ).toContain("Conversa inicial");
    expect(
      activeRow()
        ?.querySelector(".conversation-list-select")
        ?.getAttribute("aria-current"),
    ).toBe("page");
  });

  it("keeps collapsed reopen access separate from the conversation header", async () => {
    window.localStorage.setItem("aip.ui.sidebar-collapsed", "true");
    await renderApp();

    const shell = container?.querySelector<HTMLElement>(".app-shell");
    const reopen =
      container?.querySelector<HTMLButtonElement>(".sidebar-reopen");
    const headerTitle = container?.querySelector<HTMLHeadingElement>(
      ".conversation-header h1",
    );

    expect(shell?.classList.contains("sidebar-is-collapsed")).toBe(true);
    expect(reopen?.getAttribute("aria-label")).toBe("Reabrir barra lateral");
    expect(reopen?.closest(".conversation-main")).not.toBeNull();
    expect(headerTitle?.textContent).toBe("Astra");
    expect(reopen?.compareDocumentPosition(headerTitle!)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );

    await act(async () => {
      reopen?.click();
      await Promise.resolve();
    });
    expect(container?.querySelector(".sidebar")).not.toBeNull();

    const brand = container?.querySelector<HTMLButtonElement>(".brand-mark");
    if (brand === null || brand === undefined)
      throw new Error("Missing brand button");
    await act(async () => {
      brand.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container?.querySelector(".settings-surface")).not.toBeNull();

    const collapse =
      container?.querySelector<HTMLButtonElement>(".sidebar-collapse");
    if (collapse === null || collapse === undefined)
      throw new Error("Missing collapse button");
    await act(async () => {
      collapse.click();
      await Promise.resolve();
    });
    expect(
      container?.querySelector(
        ".app-shell.sidebar-is-collapsed .settings-surface .workspace-heading h1",
      )?.textContent,
    ).toBe("Configurações");
    expect(container?.querySelector(".sidebar-reopen")).not.toBeNull();
  });

  it("opens global settings from the brand while conversations stay in the sidebar", async () => {
    await renderApp();
    const brand = container?.querySelector<HTMLButtonElement>(".brand-mark");
    if (brand === null || brand === undefined)
      throw new Error("Missing brand button");
    await act(async () => {
      brand.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container?.querySelector(".settings-surface")).not.toBeNull();
    expect(container?.querySelector(".conversation-list")).not.toBeNull();
    expect(
      container?.querySelector(".sidebar-secondary")?.textContent,
    ).not.toContain("Configurações");
  });

  it("keeps global resources reachable from the settings surface", async () => {
    await renderApp();
    const brand = container?.querySelector<HTMLButtonElement>(".brand-mark");
    if (brand === null || brand === undefined)
      throw new Error("Missing brand button");
    await act(async () => {
      brand.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const resources = Array.from(
      container?.querySelectorAll<HTMLButtonElement>(".settings-nav button") ??
        [],
    ).find((button) => button.textContent === "Recursos locais");
    if (resources === undefined) throw new Error("Missing resources setting");
    await act(async () => resources.click());
    const openResources = Array.from(
      container?.querySelectorAll<HTMLButtonElement>(".settings-card button") ??
        [],
    ).find((button) => button.textContent === "Abrir recursos locais");
    if (openResources === undefined)
      throw new Error("Missing resources destination");
    await act(async () => openResources.click());
    expect(
      container?.querySelector(".local-capabilities-surface"),
    ).not.toBeNull();
  });

  it("refreshes the sidebar after an authoritative title commit", async () => {
    await renderApp();
    listedConversations = conversations.map((conversation) =>
      conversation.id === "main"
        ? { ...conversation, title: "Título gerado" }
        : conversation,
    );

    await act(async () => {
      emitConversationListChanged();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container?.textContent).toContain("Título gerado");
  });

  it("refreshes while the titled conversation surface is absent and stays fresh on return", async () => {
    await renderApp();
    const brand = container?.querySelector<HTMLButtonElement>(".brand-mark");
    if (brand === null || brand === undefined)
      throw new Error("Missing brand button");
    await act(async () => {
      brand.click();
      await Promise.resolve();
    });

    listedConversations = conversations.map((conversation) =>
      conversation.id === "main"
        ? { ...conversation, title: "Título fora da superfície" }
        : conversation,
    );
    await act(async () => {
      emitConversationListChanged();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container?.textContent).toContain("Título fora da superfície");

    const select = Array.from(
      container?.querySelectorAll<HTMLButtonElement>(
        ".conversation-list-select",
      ) ?? [],
    ).find((button) =>
      button.textContent?.includes("Título fora da superfície"),
    );
    await act(async () => {
      select?.click();
      await Promise.resolve();
    });
    expect(container?.textContent).toContain("Título fora da superfície");
  });

  it("performs one bounded list reload for one title commit event", async () => {
    await renderApp();
    const initialLoads = invoke.mock.calls.filter(
      ([command]) => command === "list_agent_conversations",
    ).length;
    await act(async () => {
      emitConversationListChanged("other-agent");
      await Promise.resolve();
      await Promise.resolve();
    });
    const inactiveLoads = invoke.mock.calls.filter(
      ([command]) => command === "list_agent_conversations",
    ).length;
    expect(inactiveLoads).toBe(initialLoads);
    await act(async () => {
      emitConversationListChanged();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    const finalLoads = invoke.mock.calls.filter(
      ([command]) => command === "list_agent_conversations",
    ).length;
    expect(finalLoads).toBe(initialLoads + 1);
  });

  it("reloads titles without remounting an in-progress rename", async () => {
    await renderApp();
    const actionTrigger = container?.querySelector<HTMLButtonElement>(
      ".conversation-actions-trigger",
    );
    if (actionTrigger === null || actionTrigger === undefined)
      throw new Error("Missing conversation actions");
    await act(async () => actionTrigger.click());
    const rename = Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        ".conversation-actions-menu button",
      ),
    ).find((button) => button.textContent === "Renomear");
    if (rename === undefined) throw new Error("Missing rename action");
    await act(async () => rename.click());
    const input = container?.querySelector<HTMLInputElement>(
      ".conversation-rename input",
    );
    if (input === null || input === undefined)
      throw new Error("Missing rename input");

    listedConversations = conversations.map((conversation) =>
      conversation.id === "main"
        ? { ...conversation, title: "Título atualizado" }
        : conversation,
    );
    await act(async () => {
      emitConversationListChanged();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container?.querySelector(".conversation-rename input")).toBe(input);
    expect(container?.textContent).toContain("Título atualizado");
  });

  it("moves selection only after successful activation and preserves it on failure", async () => {
    await renderApp();
    const select = (title: string) =>
      Array.from(
        container?.querySelectorAll<HTMLButtonElement>(
          ".conversation-list-select",
        ) ?? [],
      ).find((button) => button.textContent?.includes(title));

    invoke.mockImplementation(
      (command: string, args?: { conversationId?: string }) => {
        if (command === "set_active_agent_conversation") {
          const selected = conversations.find(
            (conversation) => conversation.id === args?.conversationId,
          );
          if (selected !== undefined)
            currentPhase = { ...currentPhase, conversation: selected };
          return Promise.resolve();
        }
        return command === "list_agent_conversations"
          ? Promise.resolve(conversations)
          : Promise.resolve(undefined);
      },
    );
    await act(async () => {
      select("secundária")?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      activeRow()?.querySelector(".conversation-list-select")?.textContent,
    ).toContain("Conversa secundária");

    invoke.mockImplementation((command: string) => {
      if (command === "set_active_agent_conversation") {
        return Promise.reject(new Error("activation_failed"));
      }
      if (command === "list_agent_conversations")
        return Promise.resolve(conversations);
      return Promise.resolve(undefined);
    });
    await act(async () => {
      select("inicial")?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(
      activeRow()?.querySelector(".conversation-list-select")?.textContent,
    ).toContain("Conversa secundária");
  });

  it("renders the Fluxos workspace from the sidebar", async () => {
    await renderApp();
    await openWorkflowWorkspace();
    expect(container?.querySelector(".workflow-editor")).not.toBeNull();
  });

  it("starts only Rust-validated flows", async () => {
    await renderApp();
    await openWorkflowWorkspace();
    let validations = 0;
    invoke.mockImplementation((command: string) => {
      if (command === "validate_supervised_workflow_graph") {
        validations += 1;
        return Promise.resolve(
          validations === 1
            ? {
                valid: false,
                executable: false,
                errors: [{ code: "bad_graph" }],
              }
            : { valid: true, executable: true, errors: [] },
        );
      }
      if (command === "start_supervised_workflow_graph")
        return Promise.resolve({
          runId: "run-1",
          status: "starting",
          expiresAt: Date.now() + 60_000,
          temporaryChat: false,
        });
      return Promise.resolve(undefined);
    });
    await clickButton("Executar fluxo");
    expect(
      invoke.mock.calls.some(
        ([name]) => name === "start_supervised_workflow_graph",
      ),
    ).toBe(false);
    await clickButton("Executar fluxo");
    const start = invoke.mock.calls.find(
      ([name]) => name === "start_supervised_workflow_graph",
    );
    expect(start?.[1]).toEqual({
      request: expect.objectContaining({
        agentId: "agent",
        temporaryChat: false,
      }),
    });
  });

  it("import and export never call Tauri workflow start", async () => {
    await renderApp();
    await openWorkflowWorkspace();
    await clickButton("Exportar fluxo");
    await clickButton("Importar fluxo");
    expect(
      invoke.mock.calls.some(
        ([name]) => name === "start_supervised_workflow_graph",
      ),
    ).toBe(false);
  });

  it("does not resume an expired retrieval checkpoint", async () => {
    await renderApp();
    await openWorkflowWorkspace();
    await emitWorkflowCheckpoint({
      requestId: "event-expired",
      runId: "run-expired",
      agentId: "agent",
      status: "awaiting_rust",
      temporaryChat: false,
      checkpoint: {
        runId: "run-expired",
        agentId: "agent",
        temporaryChat: false,
        expiresAtMs: Date.now() - 1,
        steps: [
          {
            id: "retrieve",
            kind: "retrieve",
            input: { source: "confirmed_memories", query: "x" },
          },
        ],
        cursor: 0,
        results: [],
        status: "awaiting_rust",
        pendingStep: {
          id: "retrieve",
          kind: "retrieve",
          input: { source: "confirmed_memories", query: "x" },
        },
        resumeResult: null,
        errorCode: null,
      },
    });
    expect(
      invoke.mock.calls.some(([name]) => name === "resume_supervised_workflow"),
    ).toBe(false);
    expect(container?.textContent).toContain("checkpoint expirado");
  });

  it("keeps the workflow model read-only and bound to the Rust selection", async () => {
    await renderApp({ selectedModel: "ollama:llama3.2" });
    await openWorkflowWorkspace();
    expect(container?.textContent).toContain("ollama:llama3.2");
    expect(container?.textContent).toContain(
      "O modelo \u00e9 definido pela sele\u00e7\u00e3o atual do AIP e n\u00e3o pode ser alterado no fluxo.",
    );
    await clickButton("Executar fluxo");
    const call = invoke.mock.calls.find(
      ([name]) => name === "start_supervised_workflow_graph",
    );
    const graph = (call?.[1] as { request?: { graph?: WorkflowGraphV1 } })
      ?.request?.graph;
    expect(graph?.nodes.find((node) => node.type === "model")?.data).toEqual(
      {},
    );
    expect(JSON.stringify(graph)).not.toContain("modelId");
  });

  it("renders workflow results as untrusted plain text", async () => {
    await renderApp();
    await openWorkflowWorkspace();
    const hostile = "<img src=x onerror=alert(1)>";
    await emitWorkflowCheckpoint({
      requestId: "event-done",
      runId: "run-done",
      agentId: "agent",
      status: "completed",
      temporaryChat: false,
      checkpoint: {
        runId: "run-done",
        agentId: "agent",
        temporaryChat: false,
        expiresAtMs: Date.now() + 60_000,
        steps: [{ id: "agent-step", kind: "agent", input: { messages: [] } }],
        cursor: 1,
        results: [{ stepId: "agent-step", value: { text: hostile } }],
        status: "completed",
        pendingStep: null,
        resumeResult: null,
        errorCode: null,
      },
    });
    const results = container?.querySelector<HTMLElement>(
      "[aria-label='Resultados do fluxo']",
    );
    expect(results?.textContent).toContain(hostile);
    expect(results?.querySelector("img")).toBeNull();
  });

  it("requires explicit Owner actions for a workflow tool checkpoint", async () => {
    await renderApp();
    await openWorkflowWorkspace();
    const jsonInput = container?.querySelector<HTMLTextAreaElement>(
      '[aria-label="JSON do fluxo"]',
    );
    if (jsonInput === null || jsonInput === undefined)
      throw new Error("Missing workflow JSON input");
    changeValue(jsonInput, JSON.stringify(workflowGraph));
    await clickButton("Importar fluxo");
    await clickButton("Executar fluxo");

    const checkpointInput = {
      kind: "calendarCreate",
      title: "Revisão",
      date: "2026-12-05",
      start: "10:00",
      end: "11:00",
    };
    invoke.mockImplementation(
      (command: string, args?: Record<string, unknown>) => {
        if (command === "get_app_snapshot") return Promise.resolve(snapshot);
        if (command === "list_agent_conversations")
          return Promise.resolve(listedConversations);
        if (command === "list_tool_catalog")
          return Promise.resolve([approvedCalendarManifest]);
        if (command === "list_tool_sessions")
          return Promise.resolve([activeCalendarSession]);
        if (command === "list_tool_audit" || command === "list_workspace_roots")
          return Promise.resolve([]);
        if (command === "preview_tool_action")
          return Promise.resolve({
            ...calendarAction,
            id: String(args?.idempotencyKey).includes("run-denied")
              ? "action-2"
              : "action-1",
            input: checkpointInput,
          });
        if (command === "approve_tool_action")
          return Promise.resolve({
            ...calendarAction,
            id: args?.actionId,
            input: checkpointInput,
            status: args?.approved === false ? "rejected" : "approved",
            ownerApproved: args?.approved === true,
          });
        if (command === "confirm_tool_action")
          return Promise.resolve({
            ...calendarAction,
            input: checkpointInput,
            status: "confirmed",
            ownerApproved: true,
            secondConfirmed: true,
          });
        if (command === "execute_tool_action")
          return Promise.resolve({
            ...calendarAction,
            input: checkpointInput,
            status: "executed",
            ownerApproved: true,
            secondConfirmed: true,
            result: {
              status: "executed",
              output: "Created fixture event",
              changed: false,
              untrusted: true,
            },
          });
        if (command === "resume_supervised_workflow")
          return Promise.resolve({
            runId: "run-tool",
            status: "running",
            expiresAt: Date.now() + 60_000,
            temporaryChat: false,
          });
        return Promise.resolve(undefined);
      },
    );

    await emitWorkflowCheckpoint({
      requestId: "event-awaiting-tool",
      runId: "run-tool",
      agentId: "agent",
      status: "awaiting_approval",
      temporaryChat: false,
      checkpoint: {
        runId: "run-tool",
        agentId: "agent",
        temporaryChat: false,
        expiresAtMs: Date.now() + 60_000,
        steps: [
          {
            id: "tool",
            kind: "tool",
            input: {
              sessionId: "session-1",
              toolId: "calendar.create_event",
              input: checkpointInput,
            },
          },
        ],
        cursor: 0,
        results: [],
        status: "awaiting_approval",
        pendingStep: {
          id: "tool",
          kind: "tool",
          input: {
            sessionId: "session-1",
            toolId: "calendar.create_event",
            input: checkpointInput,
          },
        },
        resumeResult: null,
        errorCode: null,
      },
    });

    await clickButton("Gerar prévia limitada");
    const preview = invoke.mock.calls.find(
      ([name]) => name === "preview_tool_action",
    );
    expect(preview?.[1]).toEqual(
      expect.objectContaining({
        sessionId: "session-1",
        toolId: "calendar.create_event",
        input: checkpointInput,
        idempotencyKey: "wf:run-tool:tool",
      }),
    );
    expect(
      invoke.mock.calls.some(([name]) => name === "execute_tool_action"),
    ).toBe(false);
    expect(
      invoke.mock.calls.some(([name]) => name === "resume_supervised_workflow"),
    ).toBe(false);

    await clickButton("Aprovar como Owner");
    expect(
      invoke.mock.calls.some(([name]) => name === "execute_tool_action"),
    ).toBe(false);
    await clickButton("Confirmar segunda vez");
    expect(
      invoke.mock.calls.some(([name]) => name === "execute_tool_action"),
    ).toBe(false);
    await clickButton("Executar mock explicitamente");
    const resume = invoke.mock.calls.find(
      ([name]) => name === "resume_supervised_workflow",
    );
    expect(resume?.[1]).toEqual({
      request: {
        agentId: "agent",
        runId: "run-tool",
        temporaryChat: false,
        actionId: "action-1",
      },
    });

    await emitWorkflowCheckpoint({
      requestId: "event-awaiting-tool-denial",
      runId: "run-denied",
      agentId: "agent",
      status: "awaiting_approval",
      temporaryChat: false,
      checkpoint: {
        runId: "run-denied",
        agentId: "agent",
        temporaryChat: false,
        expiresAtMs: Date.now() + 60_000,
        steps: [
          {
            id: "tool-deny",
            kind: "tool",
            input: {
              sessionId: "session-1",
              toolId: "calendar.create_event",
              input: checkpointInput,
            },
          },
        ],
        cursor: 0,
        results: [],
        status: "awaiting_approval",
        pendingStep: {
          id: "tool-deny",
          kind: "tool",
          input: {
            sessionId: "session-1",
            toolId: "calendar.create_event",
            input: checkpointInput,
          },
        },
        resumeResult: null,
        errorCode: null,
      },
    });
    await clickButton("Gerar prévia limitada");
    await clickButton("Recusar ação");
    const rejectedResume = invoke.mock.calls.find(
      ([name, args]) =>
        name === "resume_supervised_workflow" &&
        (args as { request?: { runId?: string } })?.request?.runId ===
          "run-denied",
    );
    expect(rejectedResume?.[1]).toEqual({
      request: {
        agentId: "agent",
        runId: "run-denied",
        temporaryChat: false,
        actionId: "action-2",
      },
    });
  });

  it("uses the overlay conversation and clears selection when starting a draft", async () => {
    await renderApp();
    const open = listeners.get(OPEN_AGENT_CONVERSATIONS_EVENT)?.[0];
    if (open === undefined) throw new Error("Missing conversation listener");

    await act(async () =>
      open({
        payload: { agentId: "agent", conversationId: "extra" },
      }),
    );
    expect(
      activeRow()?.querySelector(".conversation-list-select")?.textContent,
    ).toContain("Conversa secundária");

    const create = container?.querySelector<HTMLButtonElement>(
      ".conversation-list-create",
    );
    if (create === undefined || create === null)
      throw new Error("Missing draft control");
    await act(async () => create.click());
    expect(activeRow()).toBeNull();
    expect(container?.textContent).toContain("Rascunho ainda não persistido");
  });
});

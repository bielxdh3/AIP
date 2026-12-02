// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkflowConnectionLine } from "./WorkflowConnectionLine";
import WorkflowEditor from "./WorkflowEditor";
import type { WorkflowGraphV1 } from "@aip/contracts";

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

const modelCopy =
  "O modelo é definido pela seleção atual do AIP e não pode ser alterado no fluxo.";
const branchCopy =
  "O nó de ramificação pode ser salvo, mas ainda não pode ser executado.";
const retrievalCopy =
  "Os resultados da busca são exibidos como dados não confiáveis e não são adicionados ao contexto do agente.";

function graph(): WorkflowGraphV1 {
  return {
    schemaVersion: "aip.workflow.graph/v1",
    name: "Fluxo de teste",
    nodes: [
      { id: "model", type: "model", position: { x: 40, y: 60 }, data: {} },
      {
        id: "agent",
        type: "agent",
        position: { x: 280, y: 60 },
        data: { prompt: "Resuma a solicitação." },
      },
      {
        id: "output",
        type: "output",
        position: { x: 520, y: 60 },
        data: { label: "Resultado" },
      },
    ],
    edges: [
      { id: "model-agent", source: "model", target: "agent" },
      { id: "agent-output", source: "agent", target: "output" },
    ],
  };
}

function branchGraph(): WorkflowGraphV1 {
  return {
    ...graph(),
    name: "Rascunho com ramificação",
    nodes: [
      graph().nodes[0]!,
      {
        id: "branch",
        type: "branch",
        position: { x: 220, y: 60 },
        data: { condition: "Quando a solicitação mencionar uma data." },
      },
      graph().nodes[1]!,
      graph().nodes[2]!,
    ],
    edges: [
      { id: "model-branch", source: "model", target: "branch" },
      {
        id: "branch-true",
        source: "branch",
        target: "agent",
        sourceHandle: "true",
      },
      {
        id: "branch-false",
        source: "branch",
        target: "output",
        sourceHandle: "false",
      },
      { id: "agent-output", source: "agent", target: "output" },
    ],
  };
}

describe("WorkflowEditor", () => {
  let root: Root | undefined;
  let lineRoot: Root | undefined;
  let container: HTMLDivElement | undefined;
  let lineContainer: HTMLDivElement | undefined;
  let onStart: ReturnType<
    typeof vi.fn<(flow: WorkflowGraphV1) => Promise<void>>
  >;

  afterEach(() => {
    if (root !== undefined) act(() => root?.unmount());
    if (lineRoot !== undefined) act(() => lineRoot?.unmount());
    container?.remove();
    lineContainer?.remove();
    root = undefined;
    lineRoot = undefined;
    container = undefined;
    lineContainer = undefined;
    vi.clearAllMocks();
  });

  async function renderEditor(options: { selectedModel?: string | null } = {}) {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    onStart = vi
      .fn<(flow: WorkflowGraphV1) => Promise<void>>()
      .mockResolvedValue(undefined);
    await act(async () => {
      root?.render(
        <WorkflowEditor
          agentId="agent"
          selectedModel={options.selectedModel ?? "ollama:model"}
          temporaryChat={false}
          safeMode={false}
          onStart={async (flow) => {
            await onStart(flow);
          }}
        />,
      );
      await Promise.resolve();
    });
    return container;
  }

  function getByLabelText<T extends HTMLElement>(label: string): T {
    const element = container?.querySelector<T>(`[aria-label="${label}"]`);
    if (element === null || element === undefined)
      throw new Error(`Expected accessible element: ${label}`);
    return element;
  }

  function changeValue(
    element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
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

  function clickButton(name: string) {
    const button = [...(container?.querySelectorAll("button") ?? [])].find(
      (candidate) => candidate.textContent?.trim() === name,
    );
    if (button === undefined) throw new Error(`Expected button: ${name}`);
    act(() => button.click());
    return button;
  }

  it("renders the AIP-themed Langflow-adapted connection line", async () => {
    await renderEditor();
    const shell = container?.querySelector(".workflow-editor");
    lineContainer = document.createElement("div");
    document.body.append(lineContainer);
    lineRoot = createRoot(lineContainer);
    act(() => {
      lineRoot?.render(
        <svg>
          <WorkflowConnectionLine
            fromX={1}
            fromY={2}
            toX={30}
            toY={40}
            connectionLineStyle={{}}
          />
        </svg>,
      );
    });
    expect(shell).not.toBeNull();
    expect(
      lineContainer
        .querySelector(".workflow-connection-line path")
        ?.getAttribute("d"),
    ).toContain("M1,2");
    expect(
      lineContainer
        .querySelector(".workflow-connection-line circle")
        ?.getAttribute("stroke"),
    ).toBe("var(--color-focus)");
  });

  it("creates, edits, connects, and removes nodes with keyboard controls", async () => {
    await renderEditor();
    changeValue(getByLabelText<HTMLSelectElement>("Tipo de nó"), "retrieve");
    clickButton("Adicionar nó");
    const selectNode = getByLabelText<HTMLSelectElement>("Nó selecionado");
    changeValue(selectNode, "retrieve-1");
    expect(getByLabelText<HTMLInputElement>("Consulta").value).toContain(
      "memórias",
    );
    changeValue(getByLabelText<HTMLInputElement>("Consulta"), "agenda local");
    expect(getByLabelText<HTMLInputElement>("Consulta").value).toBe(
      "agenda local",
    );

    changeValue(
      getByLabelText<HTMLSelectElement>("Origem da conexão"),
      "model",
    );
    changeValue(
      getByLabelText<HTMLSelectElement>("Destino da conexão"),
      "retrieve-1",
    );
    clickButton("Conectar nós");
    expect(
      getByLabelText<HTMLSelectElement>("Conexão selecionada").options.length,
    ).toBe(4);
    clickButton("Remover nó selecionado");
    expect(
      [...(container?.querySelectorAll(".workflow-node-choice") ?? [])].some(
        (node) => node.textContent?.includes("retrieve-1"),
      ),
    ).toBe(false);
  });

  it("keeps incomplete tool JSON editable until it parses", async () => {
    await renderEditor();
    changeValue(getByLabelText<HTMLSelectElement>("Tipo de nó"), "tool");
    clickButton("Adicionar nó");
    const input = getByLabelText<HTMLTextAreaElement>(
      "Entrada JSON da ferramenta",
    );
    const partial = '{"kind":';
    changeValue(input, partial);
    expect(input.value).toBe(partial);
    expect(container?.querySelector('[role="alert"]')?.textContent).toContain(
      "JSON",
    );

    const validInput = JSON.stringify({
      kind: "calendarList",
      date: "2026-12-02",
    });
    changeValue(input, validInput);
    expect(input.value).toBe(validInput);
    expect(container?.querySelector('[role="alert"]')).toBeNull();
  });

  it("announces validation errors and focuses recovery", async () => {
    await renderEditor();
    const jsonInput = getByLabelText<HTMLTextAreaElement>("JSON do fluxo");
    changeValue(jsonInput, '{"schemaVersion":"unknown"}');
    clickButton("Importar fluxo");

    expect(container?.querySelector('[role="alert"]')?.textContent).toContain(
      "JSON",
    );
    expect(document.activeElement).toBe(jsonInput);
  });

  it("imports and exports graph JSON without running it", async () => {
    await renderEditor();
    const jsonInput = getByLabelText<HTMLTextAreaElement>("JSON do fluxo");
    changeValue(jsonInput, JSON.stringify(graph()));
    clickButton("Importar fluxo");
    clickButton("Exportar fluxo");

    expect(JSON.parse(jsonInput.value)).toEqual(graph());
    expect(onStart).not.toHaveBeenCalled();
  });

  it("imports and re-exports a branch draft without enabling Run", async () => {
    await renderEditor();
    const branch = branchGraph();
    const jsonInput = getByLabelText<HTMLTextAreaElement>("JSON do fluxo");
    changeValue(jsonInput, JSON.stringify(branch));
    clickButton("Importar fluxo");

    expect(container?.textContent).toContain(branchCopy);
    expect(clickButton("Exportar fluxo").disabled).toBe(false);
    expect(clickButton("Executar fluxo").disabled).toBe(true);
    clickButton("Exportar fluxo");
    expect(JSON.parse(jsonInput.value)).toEqual(branch);
    expect(onStart).not.toHaveBeenCalled();
  });

  it("states that retrieval results are not added to agent context", async () => {
    await renderEditor();
    expect(container?.textContent).toContain(retrievalCopy);
  });

  it("shows the Rust-selected model as read-only", async () => {
    await renderEditor({ selectedModel: "ollama:llama3.2" });
    expect(container?.textContent).toContain(modelCopy);
    expect(
      container?.querySelector('[aria-label="Modelo do fluxo"]'),
    ).toBeNull();
    clickButton("Executar fluxo");
    await act(async () => Promise.resolve());

    const startedGraph = onStart.mock.calls[0]?.[0] as
      WorkflowGraphV1 | undefined;
    expect(
      startedGraph?.nodes.find((node) => node.type === "model")?.data,
    ).toEqual({});
    expect(JSON.stringify(startedGraph)).not.toContain("modelId");
  });
});

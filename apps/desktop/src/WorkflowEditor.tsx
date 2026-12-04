import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ComponentType,
} from "react";
import {
  addEdge,
  applyEdgeChanges,
  applyNodeChanges,
  Background,
  Controls,
  Handle,
  Position,
  ReactFlow,
  ReactFlowProvider,
  type Connection,
  type Edge,
  type EdgeChange,
  type Node,
  type NodeChange,
  type NodeProps,
} from "@xyflow/react";
import {
  parseToolActionInput,
  parseWorkflowGraph,
  serializeWorkflowGraph,
  validateWorkflowGraph,
} from "@aip/contracts";
import type {
  WorkflowGraphNode,
  WorkflowGraphNodeData,
  WorkflowGraphNodeType,
  WorkflowGraphV1,
} from "@aip/contracts";
import WorkflowConnectionLine from "./WorkflowConnectionLine";
import "@xyflow/react/dist/style.css";
import "./WorkflowEditor.css";

export type WorkflowEditorProps = {
  agentId: string;
  selectedModel: string | null;
  temporaryChat: boolean;
  safeMode: boolean;
  onStart: (graph: WorkflowGraphV1) => Promise<void>;
};

type EditorNode = Node<WorkflowGraphNodeData, WorkflowGraphNodeType>;
type NodeDataRecord = Record<string, unknown>;

const nodeLabels: Record<WorkflowGraphNodeType, string> = {
  model: "Modelo",
  branch: "Ramificação",
  agent: "Agente",
  retrieve: "Busca de memórias",
  tool: "Ferramenta aprovada",
  output: "Saída",
};

const nodeTypes: Record<
  WorkflowGraphNodeType,
  ComponentType<NodeProps<EditorNode>>
> = {
  model: WorkflowNodeCard,
  branch: WorkflowNodeCard,
  agent: WorkflowNodeCard,
  retrieve: WorkflowNodeCard,
  tool: WorkflowNodeCard,
  output: WorkflowNodeCard,
};

const modelCopy =
  "O modelo é definido pela seleção atual do AIP e não pode ser alterado no fluxo.";
const branchCopy =
  "O nó de ramificação pode ser salvo, mas ainda não pode ser executado.";
const retrievalCopy =
  "Os resultados da busca são exibidos como dados não confiáveis e não são adicionados ao contexto do agente.";

function createInitialGraph(): WorkflowGraphV1 {
  return {
    schemaVersion: "aip.workflow.graph/v1",
    name: "Novo fluxo",
    nodes: [
      { id: "model", type: "model", position: { x: 40, y: 110 }, data: {} },
      {
        id: "agent",
        type: "agent",
        position: { x: 280, y: 110 },
        data: { prompt: "Descreva o que este agente deve fazer." },
      },
      {
        id: "output",
        type: "output",
        position: { x: 520, y: 110 },
        data: { label: "Resultado" },
      },
    ],
    edges: [
      { id: "model-agent", source: "model", target: "agent" },
      { id: "agent-output", source: "agent", target: "output" },
    ],
  };
}

function dataForNewNode(type: WorkflowGraphNodeType): WorkflowGraphNodeData {
  switch (type) {
    case "model":
      return {};
    case "branch":
      return { condition: "Descreva quando este caminho se aplica." };
    case "agent":
      return { prompt: "Descreva o que este agente deve fazer." };
    case "retrieve":
      return { query: "Consultar memórias confirmadas" };
    case "tool":
      return {
        sessionId: "",
        toolId: "",
        input: {
          kind: "calendarList",
          date: new Date().toISOString().slice(0, 10),
        },
      };
    case "output":
      return { label: "Resultado" };
  }
}

function WorkflowNodeCard({ id, type, data, selected }: NodeProps<EditorNode>) {
  const label = nodeLabels[type as WorkflowGraphNodeType];
  const detail =
    type === "agent"
      ? String((data as NodeDataRecord).prompt ?? "")
      : type === "retrieve"
        ? String((data as NodeDataRecord).query ?? "")
        : type === "branch"
          ? String((data as NodeDataRecord).condition ?? "")
          : type === "tool"
            ? String(
                (data as NodeDataRecord).toolId ||
                  "Selecione uma ferramenta autorizada",
              )
            : type === "output"
              ? String((data as NodeDataRecord).label ?? "")
              : "Modelo atual selecionado no AIP";

  return (
    <div
      className={`workflow-node-card${selected ? " is-selected" : ""}`}
      aria-label={`Nó ${label}: ${id}`}
    >
      {type !== "model" && (
        <Handle type="target" position={Position.Left} isConnectable={false} />
      )}
      <span className="workflow-node-card__type">{label}</span>
      <strong className="workflow-node-card__id">{id}</strong>
      <span className="workflow-node-card__detail">{detail}</span>
      {type !== "output" && type !== "branch" && (
        <Handle type="source" position={Position.Right} isConnectable={false} />
      )}
      {type === "branch" && (
        <>
          <Handle
            type="source"
            id="true"
            position={Position.Right}
            isConnectable={false}
            style={{ top: "38%" }}
          />
          <Handle
            type="source"
            id="false"
            position={Position.Right}
            isConnectable={false}
            style={{ top: "68%" }}
          />
          <span
            className="workflow-node-card__branch-labels"
            aria-hidden="true"
          >
            true / false
          </span>
        </>
      )}
    </div>
  );
}

function errorCopy(code: string): string {
  switch (code) {
    case "workflow_graph_duplicate_node_id":
    case "workflow_graph_duplicate_edge_id":
      return "Há identificadores repetidos. Edite ou remova o item duplicado.";
    case "workflow_graph_dangling_edge":
      return "Uma conexão aponta para um nó que não existe. Remova ou refaça essa conexão.";
    case "workflow_graph_unknown_node":
      return "O fluxo contém um tipo de nó não reconhecido.";
    case "workflow_graph_cycle":
      return "O fluxo contém um ciclo, que ainda não é aceito.";
    case "workflow_graph_branch_unsupported":
      return branchCopy;
    case "workflow_graph_model_override":
      return modelCopy;
    default:
      return "Revise os nós, campos e conexões do fluxo.";
  }
}

function validationCopy(graph: WorkflowGraphV1) {
  const validation = validateWorkflowGraph(graph);
  if (validation.valid && validation.executable) {
    return "O fluxo está válido e pode ser executado.";
  }
  if (validation.errors.length > 0) {
    return validation.errors.map((error) => errorCopy(error.code)).join(" ");
  }
  return "O fluxo precisa ser corrigido antes da execução.";
}

function uniqueNodeId(nodes: WorkflowGraphNode[], type: WorkflowGraphNodeType) {
  let index = 1;
  while (nodes.some((node) => node.id === `${type}-${index}`)) index += 1;
  return `${type}-${index}`;
}

function uniqueEdgeId(
  edges: WorkflowGraphV1["edges"],
  source: string,
  target: string,
) {
  let index = 1;
  let id = `${source}-${target}`;
  while (edges.some((edge) => edge.id === id)) {
    index += 1;
    id = `${source}-${target}-${index}`;
  }
  return id;
}

export function WorkflowEditor({
  agentId,
  selectedModel,
  temporaryChat,
  safeMode,
  onStart,
}: WorkflowEditorProps) {
  const [graph, setGraph] = useState(createInitialGraph);
  const [nodeType, setNodeType] = useState<WorkflowGraphNodeType>("agent");
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>("agent");
  const [toolInputDraft, setToolInputDraft] = useState("{}");
  const [selectedEdgeId, setSelectedEdgeId] = useState<string>("");
  const [sourceId, setSourceId] = useState("model");
  const [targetId, setTargetId] = useState("output");
  const [branchHandle, setBranchHandle] = useState<"true" | "false">("true");
  const [jsonText, setJsonText] = useState("");
  const [actionError, setActionError] = useState("");
  const [running, setRunning] = useState(false);
  const jsonInputRef = useRef<HTMLTextAreaElement>(null);
  const nodeSelectRef = useRef<HTMLSelectElement>(null);

  const selectedNode =
    graph.nodes.find((node) => node.id === selectedNodeId) ?? null;
  const selectNodeById = (
    nodeId: string | null,
    nodes: WorkflowGraphNode[] = graph.nodes,
  ) => {
    const node = nodes.find((candidate) => candidate.id === nodeId);
    setSelectedNodeId(nodeId);
    setToolInputDraft(
      node?.type === "tool"
        ? JSON.stringify((node.data as NodeDataRecord).input ?? {}, null, 2)
        : "{}",
    );
  };
  const validation = useMemo(() => validateWorkflowGraph(graph), [graph]);
  const flowNodes = graph.nodes as unknown as EditorNode[];
  const flowEdges = graph.edges as unknown as Edge[];
  const hasTemporaryTool =
    temporaryChat && graph.nodes.some((node) => node.type === "tool");
  const canRun =
    validation.valid &&
    validation.executable &&
    !safeMode &&
    !hasTemporaryTool &&
    !running;

  const updateNodeData = useCallback(
    (key: string, value: unknown) => {
      if (selectedNode === null || selectedNode.type === "model") return;
      setGraph((current) => ({
        ...current,
        nodes: current.nodes.map((node) =>
          node.id === selectedNode.id
            ? ({
                ...node,
                data: { ...(node.data as NodeDataRecord), [key]: value },
              } as WorkflowGraphNode)
            : node,
        ),
      }));
      setActionError("");
    },
    [selectedNode],
  );

  const addNode = () => {
    const id = uniqueNodeId(graph.nodes, nodeType);
    const node: WorkflowGraphNode = {
      id,
      type: nodeType,
      position: {
        x: 160 + graph.nodes.length * 32,
        y: 230 + graph.nodes.length * 24,
      },
      data: dataForNewNode(nodeType),
    };
    setGraph((current) => ({ ...current, nodes: [...current.nodes, node] }));
    selectNodeById(id, [...graph.nodes, node]);
    setActionError("");
  };

  const removeSelectedNode = () => {
    if (selectedNode === null) return;
    const nextNodes = graph.nodes.filter((node) => node.id !== selectedNode.id);
    const nextEdges = graph.edges.filter(
      (edge) =>
        edge.source !== selectedNode.id && edge.target !== selectedNode.id,
    );
    setGraph((current) => ({ ...current, nodes: nextNodes, edges: nextEdges }));
    selectNodeById(nextNodes[0]?.id ?? null, nextNodes);
    setSelectedEdgeId("");
    setActionError("");
  };

  const connectSelectedNodes = () => {
    if (sourceId === targetId) {
      setActionError("Escolha dois nós diferentes para criar uma conexão.");
      nodeSelectRef.current?.focus();
      return;
    }
    const source = graph.nodes.find((node) => node.id === sourceId);
    const target = graph.nodes.find((node) => node.id === targetId);
    if (source === undefined || target === undefined) {
      setActionError("Escolha nós existentes para criar uma conexão.");
      return;
    }
    const id = uniqueEdgeId(graph.edges, sourceId, targetId);
    const edge = {
      id,
      source: sourceId,
      target: targetId,
      ...(source.type === "branch" ? { sourceHandle: branchHandle } : {}),
    } as WorkflowGraphV1["edges"][number];
    setGraph((current) => ({ ...current, edges: [...current.edges, edge] }));
    setSelectedEdgeId(id);
    setActionError("");
  };

  const disconnectSelectedEdge = () => {
    if (!selectedEdgeId) return;
    setGraph((current) => ({
      ...current,
      edges: current.edges.filter((edge) => edge.id !== selectedEdgeId),
    }));
    setSelectedEdgeId("");
    setActionError("");
  };

  const importGraph = () => {
    setActionError("");
    let decoded: unknown;
    try {
      decoded = JSON.parse(jsonText);
    } catch {
      setActionError(
        "O JSON do fluxo não pôde ser lido. Corrija o conteúdo e tente novamente.",
      );
      jsonInputRef.current?.focus();
      return;
    }
    const imported = parseWorkflowGraph(decoded);
    if (imported === null) {
      setActionError(
        "O JSON do fluxo é inválido ou contém campos não reconhecidos.",
      );
      jsonInputRef.current?.focus();
      return;
    }
    setGraph(imported);
    selectNodeById(imported.nodes[0]?.id ?? null, imported.nodes);
    setSelectedEdgeId("");
    setActionError("Fluxo importado. Nenhuma execução foi iniciada.");
  };

  const exportGraph = () => {
    try {
      setJsonText(serializeWorkflowGraph(graph));
      setActionError(
        "Fluxo exportado localmente. Nenhuma execução foi iniciada.",
      );
    } catch {
      setActionError("Corrija os erros do fluxo antes de exportá-lo.");
      nodeSelectRef.current?.focus();
    }
  };

  const validateGraph = () => {
    setActionError("");
    if (!validation.valid || !validation.executable) {
      nodeSelectRef.current?.focus();
      return;
    }
  };

  const startGraph = async () => {
    if (!canRun) {
      nodeSelectRef.current?.focus();
      return;
    }
    setRunning(true);
    setActionError("");
    try {
      await onStart(graph);
    } catch {
      setActionError(
        "O AIP não conseguiu iniciar o fluxo. Revise a validação e tente novamente.",
      );
      nodeSelectRef.current?.focus();
    } finally {
      setRunning(false);
    }
  };

  const onNodesChange = (changes: NodeChange<EditorNode>[]) => {
    const removed = new Set(
      changes
        .filter((change) => change.type === "remove")
        .map((change) => change.id),
    );
    const updated = applyNodeChanges(changes, flowNodes);
    const positions = new Map(updated.map((node) => [node.id, node.position]));
    setGraph((current) => {
      const nodes = current.nodes
        .filter((node) => !removed.has(node.id))
        .map((node) => ({
          ...node,
          position: positions.get(node.id) ?? node.position,
        }));
      const edges = current.edges.filter(
        (edge) => !removed.has(edge.source) && !removed.has(edge.target),
      );
      return { ...current, nodes, edges };
    });
    if (selectedNodeId !== null && removed.has(selectedNodeId)) {
      selectNodeById(null);
    }
  };

  const onEdgesChange = (changes: EdgeChange<Edge>[]) => {
    const updated = applyEdgeChanges(changes, flowEdges);
    const remainingIds = new Set(updated.map((edge) => edge.id));
    setGraph((current) => ({
      ...current,
      edges: current.edges.filter((edge) => remainingIds.has(edge.id)),
    }));
    if (selectedEdgeId && !remainingIds.has(selectedEdgeId))
      setSelectedEdgeId("");
  };

  const onConnect = (connection: Connection) => {
    if (!connection.source || !connection.target) return;
    const id = uniqueEdgeId(graph.edges, connection.source, connection.target);
    const next = addEdge({ ...connection, id }, flowEdges);
    setGraph((current) => ({
      ...current,
      edges: next as unknown as WorkflowGraphV1["edges"],
    }));
    setActionError("");
  };

  const onJsonChange = (event: ChangeEvent<HTMLTextAreaElement>) => {
    setJsonText(event.currentTarget.value);
    if (actionError) setActionError("");
  };

  const statusCopy = validationCopy(graph);
  const branchExists = graph.nodes.some((node) => node.type === "branch");
  const retrieveExists = graph.nodes.some((node) => node.type === "retrieve");

  return (
    <section
      className="workflow-editor"
      aria-labelledby="workflow-editor-heading"
    >
      <header className="workflow-editor__header">
        <div>
          <p className="workflow-editor__eyebrow">AIP · {agentId}</p>
          <h2 id="workflow-editor-heading">Editor visual de fluxos</h2>
          <p className="workflow-editor__intro">
            Crie e revise fluxos supervisionados. A execução passa pela
            validação e pelas permissões do AIP.
          </p>
        </div>
        <div className="workflow-editor__model" aria-label={modelCopy}>
          <span>{modelCopy}</span>
          <strong>{selectedModel ?? "Nenhum modelo selecionado"}</strong>
        </div>
      </header>

      <div className="workflow-editor__notices">
        {branchExists && (
          <p className="workflow-editor__notice" data-kind="branch">
            {branchCopy}
          </p>
        )}
        {(retrieveExists || validation.valid) && (
          <p className="workflow-editor__notice" data-kind="retrieval">
            {retrievalCopy}
          </p>
        )}
        {temporaryChat && (
          <p className="workflow-editor__notice">
            Este fluxo permanece nesta conversa temporária e não será salvo no
            histórico.
          </p>
        )}
      </div>

      <div className="workflow-editor__layout">
        <section
          className="workflow-editor__canvas-panel"
          aria-label="Tela do fluxo"
        >
          <div className="workflow-editor__panel-heading">
            <h3>Fluxo</h3>
            <span>
              {graph.nodes.length} nós · {graph.edges.length} conexões
            </span>
          </div>
          <div
            className="workflow-editor__canvas"
            role="region"
            aria-label="Visualização do fluxo"
          >
            <ReactFlowProvider>
              <ReactFlow
                nodes={flowNodes}
                edges={flowEdges}
                nodeTypes={nodeTypes}
                onNodesChange={onNodesChange}
                onEdgesChange={onEdgesChange}
                onConnect={onConnect}
                onNodeClick={(_event, node) => selectNodeById(node.id)}
                onEdgeClick={(_event, edge) => setSelectedEdgeId(edge.id)}
                connectionLineComponent={WorkflowConnectionLine}
                fitView
                nodesDraggable
                nodesConnectable
                elementsSelectable
                deleteKeyCode={["Backspace", "Delete"]}
                ariaLabelConfig={{
                  "node.a11yDescription.default":
                    "{label}, {position}. Pressione Enter ou espaço para selecionar. Pressione Delete para remover e Esc para cancelar.",
                  "node.a11yDescription.keyboardDisabled":
                    "{label}, {position}. Pressione Enter ou espaço para selecionar. Use as setas para mover. Pressione Delete para remover e Esc para cancelar.",
                  "node.a11yDescription.ariaLiveMessage": ({
                    direction,
                    x,
                    y,
                  }) => `Nó movido ${direction}. Nova posição: x ${x}, y ${y}.`,
                  "edge.a11yDescription.default":
                    "Pressione Enter ou espaço para selecionar a conexão. Pressione Delete para removê-la ou Esc para cancelar.",
                  "controls.ariaLabel": "Controles da visualização",
                  "controls.zoomIn.ariaLabel": "Aumentar zoom",
                  "controls.zoomOut.ariaLabel": "Diminuir zoom",
                  "controls.fitView.ariaLabel": "Ajustar fluxo à tela",
                  "controls.interactive.ariaLabel": "Alternar interação",
                  "minimap.ariaLabel": "Minimapa",
                  "handle.ariaLabel": "Alça de conexão",
                }}
              >
                <Background color="var(--color-border)" gap={20} />
                <Controls aria-label="Controles da visualização" />
              </ReactFlow>
            </ReactFlowProvider>
          </div>
        </section>

        <section
          className="workflow-editor__controls"
          aria-label="Controles do fluxo"
        >
          <div className="workflow-editor__panel-heading">
            <h3>Editar fluxo</h3>
          </div>

          <div className="workflow-editor__field-row">
            <label htmlFor="workflow-node-type">Tipo de nó</label>
            <div className="workflow-editor__inline-controls">
              <select
                id="workflow-node-type"
                aria-label="Tipo de nó"
                value={nodeType}
                onChange={(event) =>
                  setNodeType(
                    event.currentTarget.value as WorkflowGraphNodeType,
                  )
                }
              >
                {Object.entries(nodeLabels).map(([type, label]) => (
                  <option key={type} value={type}>
                    {label}
                  </option>
                ))}
              </select>
              <button type="button" onClick={addNode}>
                Adicionar nó
              </button>
            </div>
          </div>

          <div className="workflow-editor__field-row">
            <label htmlFor="workflow-selected-node">Nó selecionado</label>
            <select
              id="workflow-selected-node"
              aria-label="Nó selecionado"
              ref={nodeSelectRef}
              value={selectedNodeId ?? ""}
              onChange={(event) =>
                selectNodeById(event.currentTarget.value || null)
              }
            >
              <option value="">Selecione um nó</option>
              {graph.nodes.map((node) => (
                <option key={node.id} value={node.id}>
                  {nodeLabels[node.type]} · {node.id}
                </option>
              ))}
            </select>
          </div>

          <div className="workflow-editor__node-list" aria-label="Nós no fluxo">
            <ul>
              {graph.nodes.map((node) => (
                <li key={node.id}>
                  <button
                    className="workflow-node-choice"
                    type="button"
                    aria-pressed={selectedNodeId === node.id}
                    onClick={() => selectNodeById(node.id)}
                  >
                    <span>{nodeLabels[node.type]}</span>
                    <strong>{node.id}</strong>
                  </button>
                </li>
              ))}
            </ul>
          </div>

          {selectedNode !== null && selectedNode.type !== "model" && (
            <fieldset className="workflow-editor__node-fields">
              <legend>
                {nodeLabels[selectedNode.type]} · {selectedNode.id}
              </legend>
              {selectedNode.type === "agent" && (
                <label>
                  Instruções do agente
                  <textarea
                    aria-label="Instruções do agente"
                    rows={4}
                    value={String(
                      (selectedNode.data as NodeDataRecord).prompt ?? "",
                    )}
                    onChange={(event) =>
                      updateNodeData("prompt", event.currentTarget.value)
                    }
                  />
                </label>
              )}
              {selectedNode.type === "retrieve" && (
                <label>
                  Consulta
                  <input
                    aria-label="Consulta"
                    value={String(
                      (selectedNode.data as NodeDataRecord).query ?? "",
                    )}
                    onChange={(event) =>
                      updateNodeData("query", event.currentTarget.value)
                    }
                  />
                </label>
              )}
              {selectedNode.type === "branch" && (
                <label>
                  Condição
                  <input
                    aria-label="Condição"
                    value={String(
                      (selectedNode.data as NodeDataRecord).condition ?? "",
                    )}
                    onChange={(event) =>
                      updateNodeData("condition", event.currentTarget.value)
                    }
                  />
                </label>
              )}
              {selectedNode.type === "tool" && (
                <>
                  <label>
                    Sessão de ferramenta autorizada
                    <input
                      aria-label="Sessão de ferramenta autorizada"
                      value={String(
                        (selectedNode.data as NodeDataRecord).sessionId ?? "",
                      )}
                      onChange={(event) =>
                        updateNodeData("sessionId", event.currentTarget.value)
                      }
                    />
                  </label>
                  <label>
                    Ferramenta
                    <input
                      aria-label="Ferramenta"
                      value={String(
                        (selectedNode.data as NodeDataRecord).toolId ?? "",
                      )}
                      onChange={(event) =>
                        updateNodeData("toolId", event.currentTarget.value)
                      }
                    />
                  </label>
                  <label>
                    Entrada JSON da ferramenta
                    <textarea
                      aria-label="Entrada JSON da ferramenta"
                      rows={3}
                      value={toolInputDraft}
                      onChange={(event) => {
                        const draft = event.currentTarget.value;
                        setToolInputDraft(draft);
                        try {
                          const input: unknown = JSON.parse(draft);
                          if (parseToolActionInput(input) !== null) {
                            updateNodeData("input", input);
                          } else {
                            setActionError(
                              "A entrada da ferramenta precisa ser um objeto JSON válido.",
                            );
                          }
                        } catch {
                          setActionError(
                            "A entrada da ferramenta precisa ser um objeto JSON válido.",
                          );
                        }
                      }}
                    />
                  </label>
                  <p className="workflow-editor__helper">
                    O Rust confirma a sessão e a permissão antes de iniciar.
                    Cada ação ainda exige aprovação explícita do responsável.
                  </p>
                </>
              )}
              {selectedNode.type === "output" && (
                <label>
                  Rótulo da saída
                  <input
                    aria-label="Rótulo da saída"
                    value={String(
                      (selectedNode.data as NodeDataRecord).label ?? "",
                    )}
                    onChange={(event) =>
                      updateNodeData("label", event.currentTarget.value)
                    }
                  />
                </label>
              )}
            </fieldset>
          )}
          {selectedNode?.type === "model" && (
            <div className="workflow-editor__readonly-model">
              <strong>Modelo do fluxo</strong>
              <span>{modelCopy}</span>
              <output>{selectedModel ?? "Nenhum modelo selecionado"}</output>
            </div>
          )}

          <div className="workflow-editor__field-row">
            <label htmlFor="workflow-source-node">Origem da conexão</label>
            <select
              id="workflow-source-node"
              aria-label="Origem da conexão"
              value={sourceId}
              onChange={(event) => setSourceId(event.currentTarget.value)}
            >
              {graph.nodes.map((node) => (
                <option key={node.id} value={node.id}>
                  {nodeLabels[node.type]} · {node.id}
                </option>
              ))}
            </select>
          </div>
          {graph.nodes.find((node) => node.id === sourceId)?.type ===
            "branch" && (
            <div className="workflow-editor__field-row">
              <label htmlFor="workflow-branch-handle">
                Caminho da ramificação
              </label>
              <select
                id="workflow-branch-handle"
                aria-label="Caminho da ramificação"
                value={branchHandle}
                onChange={(event) =>
                  setBranchHandle(event.currentTarget.value as "true" | "false")
                }
              >
                <option value="true">true</option>
                <option value="false">false</option>
              </select>
            </div>
          )}
          <div className="workflow-editor__field-row">
            <label htmlFor="workflow-target-node">Destino da conexão</label>
            <select
              id="workflow-target-node"
              aria-label="Destino da conexão"
              value={targetId}
              onChange={(event) => setTargetId(event.currentTarget.value)}
            >
              {graph.nodes.map((node) => (
                <option key={node.id} value={node.id}>
                  {nodeLabels[node.type]} · {node.id}
                </option>
              ))}
            </select>
          </div>
          <div className="workflow-editor__inline-controls">
            <button type="button" onClick={connectSelectedNodes}>
              Conectar nós
            </button>
            <button
              type="button"
              className="workflow-editor__secondary-button"
              disabled={
                !selectedNode ||
                selectedNode.type === "model" ||
                selectedNode.type === "output"
              }
              onClick={removeSelectedNode}
            >
              Remover nó selecionado
            </button>
          </div>

          <div className="workflow-editor__field-row">
            <label htmlFor="workflow-selected-edge">Conexão selecionada</label>
            <select
              id="workflow-selected-edge"
              aria-label="Conexão selecionada"
              value={selectedEdgeId}
              onChange={(event) => setSelectedEdgeId(event.currentTarget.value)}
            >
              <option value="">Selecione uma conexão</option>
              {graph.edges.map((edge) => (
                <option key={edge.id} value={edge.id}>
                  {edge.source} → {edge.target}
                </option>
              ))}
            </select>
          </div>
          <button
            type="button"
            className="workflow-editor__secondary-button"
            disabled={!selectedEdgeId}
            onClick={disconnectSelectedEdge}
          >
            Desconectar nós
          </button>
        </section>
      </div>

      <section
        className="workflow-editor__data-tools"
        aria-label="Importar e exportar fluxo"
      >
        <h3>JSON do fluxo</h3>
        <label htmlFor="workflow-json">Fluxo versionado</label>
        <textarea
          id="workflow-json"
          aria-label="JSON do fluxo"
          ref={jsonInputRef}
          rows={8}
          spellCheck={false}
          value={jsonText}
          onChange={onJsonChange}
        />
        <div className="workflow-editor__inline-controls">
          <button type="button" onClick={importGraph}>
            Importar fluxo
          </button>
          <button
            type="button"
            className="workflow-editor__secondary-button"
            disabled={!validation.valid}
            onClick={exportGraph}
          >
            Exportar fluxo
          </button>
        </div>
      </section>

      <div className="workflow-editor__footer">
        <div
          className="workflow-editor__feedback"
          role={actionError ? "alert" : "status"}
          aria-live="polite"
        >
          {actionError || statusCopy}
          {hasTemporaryTool && (
            <span>
              {" "}
              Ferramentas não podem ser executadas em conversa temporária.
            </span>
          )}
        </div>
        <div className="workflow-editor__inline-controls">
          <button
            type="button"
            className="workflow-editor__secondary-button"
            onClick={validateGraph}
          >
            Validar fluxo
          </button>
          <button
            type="button"
            className="workflow-editor__primary-button"
            disabled={!canRun}
            onClick={startGraph}
          >
            {running ? "Iniciando…" : "Executar fluxo"}
          </button>
          {safeMode && (
            <span className="workflow-editor__helper">
              O modo seguro bloqueia a execução.
            </span>
          )}
        </div>
      </div>
    </section>
  );
}

export default WorkflowEditor;

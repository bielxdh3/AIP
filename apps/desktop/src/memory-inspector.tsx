import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { AgentMemory } from "@aip/contracts";
import { AgentTimeline } from "./agent-timeline";
import "./memory-inspector.css";

type MemoryStatusFilter = "all" | AgentMemory["status"];

const statusLabels: Record<AgentMemory["status"], string> = {
  active: "Ativa",
  archived: "Arquivada",
  trashed: "Na lixeira",
  candidate_rejected: "Rejeitada",
};

const confirmationLabels: Record<AgentMemory["confirmationStatus"], string> = {
  confirmed: "Confirmada",
  pending: "Pendente",
  rejected: "Rejeitada",
};

const statusOptions: { value: MemoryStatusFilter; label: string }[] = [
  { value: "all", label: "Todas" },
  { value: "active", label: "Ativas" },
  { value: "archived", label: "Arquivadas" },
  { value: "trashed", label: "Na lixeira" },
  { value: "candidate_rejected", label: "Rejeitadas" },
];

const dateFormatter = new Intl.DateTimeFormat("pt-BR", {
  dateStyle: "medium",
  timeStyle: "short",
});

function dateParts(timestamp: number) {
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime())
    ? { dateTime: undefined, label: "Data inválida" }
    : { dateTime: date.toISOString(), label: dateFormatter.format(date) };
}

function metadataValue(value: string | null) {
  return value?.trim() ? value : "Não informado";
}

export function MemoryInspector({ agentId }: { agentId: string }) {
  const [items, setItems] = useState<AgentMemory[]>([]);
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<MemoryStatusFilter>("all");
  const [retryCount, setRetryCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  useEffect(() => {
    let current = true;
    setItems([]);
    setError(false);
    setLoading(true);

    void invoke<AgentMemory[]>("search_agent_memories", {
      agentId,
      query: query.trim() || null,
      status: status === "all" ? null : status,
      category: null,
      sourceType: null,
    })
      .then((memories) => {
        if (current) setItems(memories);
      })
      .catch(() => {
        if (current) {
          setItems([]);
          setError(true);
        }
      })
      .finally(() => {
        if (current) setLoading(false);
      });

    return () => {
      current = false;
    };
  }, [agentId, query, retryCount, status]);

  return (
    <details className="memory-inspector">
      <summary>
        <span>Inspecionar memórias</span>
        <span className="memory-inspector-readonly">Somente leitura</span>
      </summary>
      <section
        className="memory-inspector-content"
        aria-label="Inspeção de memórias persistidas"
        aria-busy={loading}
      >
        <p className="memory-inspector-guidance">
          Dados atuais fornecidos pelo armazenamento Rust/SQLite. O contexto
          temporário da conversa não aparece nesta lista.
        </p>
        <p className="memory-inspector-history">
          Histórico de edições indisponível: o armazenamento mantém a criação e
          a última atualização, mas não registra versões anteriores.
        </p>
        <div className="memory-inspector-filters">
          <label>
            Buscar
            <input
              aria-label="Buscar memórias inspecionadas"
              maxLength={256}
              placeholder="Buscar memórias"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
          <label>
            Status
            <select
              aria-label="Filtrar por status"
              value={status}
              onChange={(event) =>
                setStatus(event.target.value as MemoryStatusFilter)
              }
            >
              {statusOptions.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
        </div>
        {error ? (
          <div className="memory-inspector-error" role="alert">
            <span>Não foi possível carregar as memórias.</span>
            <button type="button" onClick={() => setRetryCount((value) => value + 1)}>
              Tentar novamente
            </button>
          </div>
        ) : loading ? (
          <p className="memory-inspector-status" role="status">
            Carregando memórias…
          </p>
        ) : items.length === 0 ? (
          <p className="memory-inspector-status">Nenhuma memória encontrada.</p>
        ) : (
          <div className="memory-inspector-records">
            {items.map((item) => {
              const createdAt = dateParts(item.createdAt);
              const updatedAt = dateParts(item.updatedAt);
              return (
                <article className="memory-inspector-record" key={item.id}>
                  <header className="memory-inspector-record-heading">
                    <h3>{item.content}</h3>
                    <span>{statusLabels[item.status]}</span>
                  </header>
                  <dl className="memory-inspector-metadata">
                    <div>
                      <dt>Identificador</dt>
                      <dd>
                        <code>{item.id}</code>
                      </dd>
                    </div>
                    <div>
                      <dt>Agente</dt>
                      <dd>
                        <code>{item.agentId}</code>
                      </dd>
                    </div>
                    <div>
                      <dt>Categoria</dt>
                      <dd>{item.category}</dd>
                    </div>
                    <div>
                      <dt>Confirmação</dt>
                      <dd>{confirmationLabels[item.confirmationStatus]}</dd>
                    </div>
                    <div>
                      <dt>Confiança</dt>
                      <dd>
                        {new Intl.NumberFormat("pt-BR", {
                          style: "percent",
                          maximumFractionDigits: 1,
                        }).format(item.confidenceMilli / 1000)}
                      </dd>
                    </div>
                    <div>
                      <dt>Importância</dt>
                      <dd>{item.importance}/100</dd>
                    </div>
                    <div>
                      <dt>Tipo de origem</dt>
                      <dd>{metadataValue(item.sourceType)}</dd>
                    </div>
                    <div>
                      <dt>Mensagem de origem</dt>
                      <dd>
                        <code>{metadataValue(item.sourceMessageId)}</code>
                      </dd>
                    </div>
                    <div>
                      <dt>Conversa de origem</dt>
                      <dd>
                        <code>{metadataValue(item.sourceConversationId)}</code>
                      </dd>
                    </div>
                    <div>
                      <dt>Chave de conflito</dt>
                      <dd>
                        <code>{metadataValue(item.conflictKey)}</code>
                      </dd>
                    </div>
                    <div>
                      <dt>Criada</dt>
                      <dd>
                        <time dateTime={createdAt.dateTime}>
                          {createdAt.label}
                        </time>
                      </dd>
                    </div>
                    <div>
                      <dt>Última atualização</dt>
                      <dd>
                        <time dateTime={updatedAt.dateTime}>
                          {updatedAt.label}
                        </time>
                      </dd>
                    </div>
                  </dl>
                </article>
              );
            })}
          </div>
        )}
      </section>
      <AgentTimeline agentId={agentId} />
    </details>
  );
}

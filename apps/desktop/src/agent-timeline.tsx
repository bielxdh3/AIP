import { useEffect, useRef, useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import "./agent-timeline.css";

type TimelineCursor = { occurredAt: number; id: string };

type TimelineEntry = {
  id: string;
  agentId: string;
  eventType: string;
  entityType: string;
  entityRef: string;
  provenance: {
    sourceRecordType: string;
    sourceRecordId: string;
    sourceKind: string;
    sourceReference: string | null;
    attribution: "explicit" | "inferred" | "derived" | "unknown";
    classification: string | null;
  };
  confidence: number;
  status: string;
  relatedEventId: string | null;
  occurredAt: number;
  reason: string;
  details: unknown;
};

type TimelinePage = {
  entries: TimelineEntry[];
  nextCursor: TimelineCursor | null;
};

type FailedPageRequest = {
  cursor: TimelineCursor | null;
  index: number;
  appendToHistory: boolean;
};

type TimelineFilters = {
  eventType: string;
  entityType: string;
  entityRef: string;
  minConfidence: string;
  maxConfidence: string;
  since: string;
  until: string;
};

type TimelineQuery = {
  agentId: string;
  eventType?: string;
  entityType?: string;
  entityRef?: string;
  minConfidence?: number;
  maxConfidence?: number;
  since?: number;
  until?: number;
  cursor?: TimelineCursor;
  pageSize: number;
};

const emptyFilters: TimelineFilters = {
  eventType: "",
  entityType: "",
  entityRef: "",
  minConfidence: "",
  maxConfidence: "",
  since: "",
  until: "",
};

const dateFormatter = new Intl.DateTimeFormat("pt-BR", {
  dateStyle: "medium",
  timeStyle: "short",
});

const attributionLabels = {
  explicit: "Explícita",
  inferred: "Inferida",
  derived: "Derivada",
  unknown: "Desconhecida",
} satisfies Record<TimelineEntry["provenance"]["attribution"], string>;

const statusLabels: Record<string, string> = {
  applied: "Aplicado",
  superseded: "Substituído",
  rolled_back: "Revertido",
};

function dateParts(timestamp: number) {
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime())
    ? { dateTime: undefined, label: "Data inválida" }
    : { dateTime: date.toISOString(), label: dateFormatter.format(date) };
}

function metadataValue(value: string | null) {
  return value?.trim() ? value : "Não informado";
}

function filterTimestamp(value: string) {
  if (!value) return undefined;
  const timestamp = new Date(value).getTime();
  return Number.isNaN(timestamp) ? undefined : timestamp;
}

function buildQuery(
  agentId: string,
  filters: TimelineFilters,
  cursor?: TimelineCursor,
): TimelineQuery {
  const query: TimelineQuery = { agentId, pageSize: 50 };
  for (const key of ["eventType", "entityType", "entityRef"] as const) {
    const value = filters[key].trim();
    if (value) query[key] = value;
  }
  for (const key of ["minConfidence", "maxConfidence"] as const) {
    if (filters[key] !== "") {
      const value = Number(filters[key]);
      if (Number.isFinite(value)) query[key] = value / 100;
    }
  }
  const since = filterTimestamp(filters.since);
  const until = filterTimestamp(filters.until);
  if (since !== undefined) query.since = since;
  if (until !== undefined) query.until = until;
  if (cursor !== undefined) query.cursor = cursor;
  return query;
}

export function AgentTimeline({ agentId }: { agentId: string }) {
  const [entries, setEntries] = useState<TimelineEntry[]>([]);
  const [nextCursor, setNextCursor] = useState<TimelineCursor | null>(null);
  const [pageCursors, setPageCursors] = useState<(TimelineCursor | null)[]>([
    null,
  ]);
  const [pageIndex, setPageIndex] = useState(0);
  const [filters, setFilters] = useState<TimelineFilters>(emptyFilters);
  const [appliedFilters, setAppliedFilters] =
    useState<TimelineFilters>(emptyFilters);
  const [retryCount, setRetryCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingPage, setLoadingPage] = useState(false);
  const [error, setError] = useState(false);
  const [pageError, setPageError] = useState(false);
  const [failedPage, setFailedPage] = useState<FailedPageRequest | null>(null);
  const requestGeneration = useRef(0);

  useEffect(() => {
    let current = true;
    const generation = ++requestGeneration.current;
    setEntries([]);
    setNextCursor(null);
    setPageCursors([null]);
    setPageIndex(0);
    setError(false);
    setPageError(false);
    setFailedPage(null);
    setLoadingPage(false);
    setLoading(true);

    void invoke<TimelinePage>("list_agent_timeline", {
      query: buildQuery(agentId, appliedFilters),
    })
      .then((page) => {
        if (current && generation === requestGeneration.current) {
          setEntries(page.entries);
          setNextCursor(page.nextCursor);
        }
      })
      .catch(() => {
        if (current) {
          setEntries([]);
          setError(true);
        }
      })
      .finally(() => {
        if (current) setLoading(false);
      });

    return () => {
      current = false;
    };
  }, [agentId, appliedFilters, retryCount]);

  async function fetchPage(
    cursor: TimelineCursor | null,
    index: number,
    appendToHistory: boolean,
  ) {
    if (loadingPage) return;
    const generation = requestGeneration.current;
    setLoadingPage(true);
    setPageError(false);
    setFailedPage(null);
    try {
      const page = await invoke<TimelinePage>("list_agent_timeline", {
        query: buildQuery(agentId, appliedFilters, cursor ?? undefined),
      });
      if (generation === requestGeneration.current) {
        setEntries(page.entries);
        setNextCursor(page.nextCursor);
        setPageIndex(index);
        if (appendToHistory) {
          setPageCursors((current) => [...current.slice(0, index), cursor]);
        }
      }
    } catch {
      if (generation === requestGeneration.current) {
        setPageError(true);
        setFailedPage({ cursor, index, appendToHistory });
      }
    } finally {
      if (generation === requestGeneration.current) setLoadingPage(false);
    }
  }

  function applyFilters(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setAppliedFilters({ ...filters });
  }

  return (
    <details className="agent-timeline">
      <summary>
        <span>Linha do tempo do agente</span>
        <span className="agent-timeline-readonly">Somente leitura</span>
      </summary>
      <section
        className="agent-timeline-content"
        aria-label="Linha do tempo de eventos persistidos"
        aria-busy={loading || loadingPage}
      >
        <p className="agent-timeline-guidance">
          Eventos cognitivos registrados no armazenamento. Conversas temporárias
          e memórias sem evento associado não aparecem aqui. Alterações de voz,
          configurações, modelo e perfil ainda não têm histórico nesta linha do
          tempo.
        </p>
        <p className="agent-timeline-agent">
          Agente selecionado: <code>{agentId}</code>
        </p>
        <form
          className="agent-timeline-filters"
          onSubmit={applyFilters}
          onReset={(event) => {
            event.preventDefault();
            setFilters(emptyFilters);
            setAppliedFilters(emptyFilters);
          }}
        >
          <label>
            Tipo do evento
            <input
              aria-label="Tipo do evento"
              maxLength={80}
              value={filters.eventType}
              onChange={(event) =>
                setFilters({ ...filters, eventType: event.target.value })
              }
            />
          </label>
          <label>
            Tipo da entidade
            <input
              aria-label="Tipo da entidade"
              maxLength={128}
              value={filters.entityType}
              onChange={(event) =>
                setFilters({ ...filters, entityType: event.target.value })
              }
            />
          </label>
          <label>
            Referência da entidade
            <input
              aria-label="Referência da entidade"
              maxLength={128}
              value={filters.entityRef}
              onChange={(event) =>
                setFilters({ ...filters, entityRef: event.target.value })
              }
            />
          </label>
          <label>
            Confiança mínima (%)
            <input
              aria-label="Confiança mínima (%)"
              type="number"
              min="0"
              max="100"
              step="1"
              value={filters.minConfidence}
              onChange={(event) =>
                setFilters({ ...filters, minConfidence: event.target.value })
              }
            />
          </label>
          <label>
            Confiança máxima (%)
            <input
              aria-label="Confiança máxima (%)"
              type="number"
              min="0"
              max="100"
              step="1"
              value={filters.maxConfidence}
              onChange={(event) =>
                setFilters({ ...filters, maxConfidence: event.target.value })
              }
            />
          </label>
          <label>
            Desde
            <input
              aria-label="Desde"
              type="datetime-local"
              step="60"
              value={filters.since}
              onChange={(event) =>
                setFilters({ ...filters, since: event.target.value })
              }
            />
          </label>
          <label>
            Até
            <input
              aria-label="Até"
              type="datetime-local"
              step="60"
              value={filters.until}
              onChange={(event) =>
                setFilters({ ...filters, until: event.target.value })
              }
            />
          </label>
          <div className="agent-timeline-filter-actions">
            <button type="submit">Filtrar</button>
            <button type="reset">Limpar filtros</button>
          </div>
        </form>
        {error ? (
          <div className="agent-timeline-error" role="alert">
            <span>Não foi possível carregar a linha do tempo.</span>
            <button
              type="button"
              onClick={() => setRetryCount((value) => value + 1)}
            >
              Tentar novamente
            </button>
          </div>
        ) : loading ? (
          <p className="agent-timeline-status" role="status">
            Carregando eventos…
          </p>
        ) : entries.length === 0 ? (
          <p className="agent-timeline-status">
            Nenhum evento persistido encontrado.
          </p>
        ) : (
          <div className="agent-timeline-records">
            {entries.map((entry) => {
              const occurredAt = dateParts(entry.occurredAt);
              return (
                <article className="agent-timeline-record" key={entry.id}>
                  <header className="agent-timeline-record-heading">
                    <h3>
                      <code>{entry.eventType}</code>
                    </h3>
                    <span>{statusLabels[entry.status] ?? entry.status}</span>
                  </header>
                  <p className="agent-timeline-reason">{entry.reason}</p>
                  <dl className="agent-timeline-metadata">
                    <div>
                      <dt>Agente</dt>
                      <dd>
                        <code>{entry.agentId}</code>
                      </dd>
                    </div>
                    <div>
                      <dt>Entidade</dt>
                      <dd>
                        <code>
                          {entry.entityType}:{entry.entityRef}
                        </code>
                      </dd>
                    </div>
                    <div>
                      <dt>Atribuição</dt>
                      <dd>{attributionLabels[entry.provenance.attribution]}</dd>
                    </div>
                    <div>
                      <dt>Confiança</dt>
                      <dd>
                        {new Intl.NumberFormat("pt-BR", {
                          style: "percent",
                          maximumFractionDigits: 1,
                        }).format(entry.confidence)}
                      </dd>
                    </div>
                    <div>
                      <dt>Registro de origem</dt>
                      <dd>
                        <code>
                          {entry.provenance.sourceRecordType}:
                          {entry.provenance.sourceRecordId}
                        </code>
                      </dd>
                    </div>
                    <div>
                      <dt>Tipo de origem</dt>
                      <dd>{entry.provenance.sourceKind}</dd>
                    </div>
                    <div>
                      <dt>Referência de origem</dt>
                      <dd>
                        <code>
                          {metadataValue(entry.provenance.sourceReference)}
                        </code>
                      </dd>
                    </div>
                    <div>
                      <dt>Classificação</dt>
                      <dd>{metadataValue(entry.provenance.classification)}</dd>
                    </div>
                    <div>
                      <dt>Evento relacionado</dt>
                      <dd>
                        <code>{metadataValue(entry.relatedEventId)}</code>
                      </dd>
                    </div>
                    <div>
                      <dt>Ocorrido em</dt>
                      <dd>
                        <time dateTime={occurredAt.dateTime}>
                          {occurredAt.label}
                        </time>
                      </dd>
                    </div>
                  </dl>
                  <details className="agent-timeline-details">
                    <summary>Detalhes do evento</summary>
                    <pre>{JSON.stringify(entry.details, null, 2)}</pre>
                  </details>
                </article>
              );
            })}
          </div>
        )}
        {pageError && failedPage !== null && (
          <div className="agent-timeline-error" role="alert">
            <span>Não foi possível carregar a página.</span>
            <button
              type="button"
              onClick={() =>
                void fetchPage(
                  failedPage.cursor,
                  failedPage.index,
                  failedPage.appendToHistory,
                )
              }
            >
              Tentar novamente
            </button>
          </div>
        )}
        {!loading && !error && (
          <nav className="agent-timeline-pagination" aria-label="Paginação">
            <button
              type="button"
              disabled={pageIndex === 0 || loadingPage}
              onClick={() => {
                const previousIndex = pageIndex - 1;
                void fetchPage(
                  pageCursors[previousIndex] ?? null,
                  previousIndex,
                  false,
                );
              }}
            >
              Página anterior
            </button>
            <span aria-live="polite" aria-atomic="true">
              Página {pageIndex + 1}
            </span>
            {nextCursor !== null && (
              <button
                type="button"
                disabled={loadingPage}
                onClick={() => void fetchPage(nextCursor, pageIndex + 1, true)}
              >
                {loadingPage ? "Carregando…" : "Próxima página"}
              </button>
            )}
          </nav>
        )}
      </section>
    </details>
  );
}

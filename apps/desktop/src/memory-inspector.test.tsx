// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentMemory } from "@aip/contracts";
import { MemoryWorkspace } from "./App";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const memory: AgentMemory = {
  id: "memory-17",
  agentId: "agent",
  category: "fact",
  content: "Estuda astronomia.",
  status: "archived",
  confirmationStatus: "confirmed",
  confidenceMilli: 875,
  importance: 80,
  sourceType: "explicit_owner_statement",
  sourceMessageId: "message-origin-42",
  sourceConversationId: "conversation-origin-9",
  conflictKey: "home-city",
  createdAt: Date.UTC(2026, 0, 12, 8, 30),
  updatedAt: Date.UTC(2026, 1, 12, 8, 30),
};
const memoryWithoutSource: AgentMemory = {
  ...memory,
  id: "memory-manual",
  category: "preference",
  content: "Preferência manual.",
  status: "active",
  confirmationStatus: "pending",
  sourceType: "manual",
  sourceMessageId: null,
  sourceConversationId: null,
  conflictKey: null,
};

const mutations = new Set([
  "create_agent_memory",
  "set_agent_memory_status",
  "update_agent_memory",
]);

function changeValue(
  element: HTMLInputElement | HTMLSelectElement,
  value: string,
) {
  const prototype =
    element instanceof HTMLInputElement
      ? HTMLInputElement.prototype
      : HTMLSelectElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(element, value);
  element.dispatchEvent(
    new Event(element instanceof HTMLInputElement ? "input" : "change", {
      bubbles: true,
    }),
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

describe("MemoryInspector", () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;

  afterEach(() => {
    if (root !== undefined) act(() => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
    invoke.mockReset();
  });

  async function renderWorkspace() {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root?.render(<MemoryWorkspace agentId="agent" />));
    return container;
  }

  it("shows authoritative fields and origin IDs while disclosing unavailable edit history without writes", async () => {
    invoke.mockImplementation(
      (command: string, args: { status: string | null }) => {
        if (command === "list_agent_timeline")
          return Promise.resolve({ entries: [], nextCursor: null });
        if (command !== "search_agent_memories")
          return Promise.reject(new Error(`Unexpected command: ${command}`));
        return Promise.resolve(
          args.status === null ? [memory, memoryWithoutSource] : [],
        );
      },
    );

    const view = await renderWorkspace();

    expect(view.textContent).toContain("Inspecionar memórias");
    expect(view.textContent).toContain("Estuda astronomia.");
    expect(view.textContent).toContain("Arquivada");
    expect(view.textContent).toContain("explicit_owner_statement");
    expect(view.textContent).toContain("message-origin-42");
    expect(view.textContent).toContain("conversation-origin-9");
    expect(view.textContent).toContain("home-city");
    expect(view.textContent).toContain("Histórico de edições indisponível");
    expect(view.textContent).toContain("Não informado");
    expect(view.textContent).toContain("memory-17");
    expect(view.textContent).toContain("87,5%");
    expect(view.textContent).toContain("80/100");
    expect(
      Array.from(view.querySelectorAll("time")).map((item) => item.dateTime),
    ).toEqual(
      expect.arrayContaining([
        "2026-01-12T08:30:00.000Z",
        "2026-02-12T08:30:00.000Z",
      ]),
    );
    expect(invoke.mock.calls.length).toBeGreaterThan(0);
    expect(
      invoke.mock.calls.every(
        ([command]) =>
          command === "search_agent_memories" ||
          command === "list_agent_timeline",
      ),
    ).toBe(true);
    expect(invoke.mock.calls.some(([command]) => mutations.has(command))).toBe(false);
  });

  it("passes text and status filters to the read-only Rust query", async () => {
    invoke.mockImplementation((command: string) =>
      command === "search_agent_memories"
        ? Promise.resolve([memory])
        : Promise.reject(new Error(`Unexpected command: ${command}`)),
    );

    const view = await renderWorkspace();
    const query = view.querySelector<HTMLInputElement>(
      'input[aria-label="Buscar memórias inspecionadas"]',
    );
    const status = view.querySelector<HTMLSelectElement>(
      'select[aria-label="Filtrar por status"]',
    );
    if (query === null || status === null)
      throw new Error("Missing inspector filters");

    await act(async () => {
      changeValue(query, "astronomia");
      changeValue(status, "archived");
    });

    expect(
      invoke.mock.calls.some(
        ([command, args]) =>
          command === "search_agent_memories" &&
          (args as { query?: string; status?: string }).query === "astronomia" &&
          (args as { query?: string; status?: string }).status === "archived",
      ),
    ).toBe(true);
  });

  it("shows a read error and retries the query", async () => {
    let inspectorRequests = 0;
    invoke.mockImplementation((command: string, args: { status: string | null }) => {
      if (command !== "search_agent_memories")
        return Promise.reject(new Error(`Unexpected command: ${command}`));
      if (args.status !== null) return Promise.resolve([]);
      inspectorRequests += 1;
      return inspectorRequests === 1
        ? Promise.reject(new Error("Database unavailable"))
        : Promise.resolve([]);
    });

    const view = await renderWorkspace();
    expect(view.textContent).toContain("Não foi possível carregar as memórias.");

    const retry = Array.from(view.querySelectorAll("button")).find(
      (button) => button.textContent === "Tentar novamente",
    );
    if (retry === undefined) throw new Error("Missing retry control");
    await act(async () => retry.click());

    expect(view.textContent).toContain("Nenhuma memória encontrada.");
    expect(inspectorRequests).toBe(2);
  });

  it("ignores an older query result after the search changes", async () => {
    const first = deferred<AgentMemory[]>();
    const second = deferred<AgentMemory[]>();
    invoke.mockImplementation((command: string, args: { status: string | null; query: string | null }) => {
      if (command !== "search_agent_memories")
        return Promise.reject(new Error(`Unexpected command: ${command}`));
      if (args.status !== null) return Promise.resolve([]);
      return args.query === "newer" ? second.promise : first.promise;
    });

    const view = await renderWorkspace();
    const query = view.querySelector<HTMLInputElement>(
      'input[aria-label="Buscar memórias inspecionadas"]',
    );
    if (query === null) throw new Error("Missing inspector search");
    await act(async () => changeValue(query, "newer"));
    await act(async () => second.resolve([{ ...memory, content: "Resultado atual." }]));
    expect(view.textContent).toContain("Resultado atual.");

    await act(async () => first.resolve([{ ...memory, content: "Resultado antigo." }]));
    expect(view.textContent).toContain("Resultado atual.");
    expect(view.textContent).not.toContain("Resultado antigo.");
  });

  it("shows persisted agent timeline events and their provenance in the memory workspace", async () => {
    const timelineEntry = {
      id: "cognitive_event:trait-7",
      agentId: "agent",
      eventType: "owner_correction",
      entityType: "trait",
      entityRef: "curiosity",
      provenance: {
        sourceRecordType: "cognitive_event",
        sourceRecordId: "trait-7",
        sourceKind: "owner_correction",
        sourceReference: "owner",
        attribution: "explicit",
        classification: null,
      },
      confidence: 1,
      status: "applied",
      relatedEventId: null,
      occurredAt: Date.UTC(2026, 0, 12, 8, 30),
      reason: "Ajuste explícito do Owner.",
      details: { priorValue: 0.7, resultingValue: 0.8 },
    };
    invoke.mockImplementation((command: string) => {
      if (command === "search_agent_memories") return Promise.resolve([]);
      if (command === "list_agent_timeline")
        return Promise.resolve({ entries: [timelineEntry], nextCursor: null });
      return Promise.reject(new Error(`Unexpected command: ${command}`));
    });

    const view = await renderWorkspace();
    await act(async () => Promise.resolve());

    expect(view.textContent).toContain("Linha do tempo do agente");
    expect(view.textContent).toContain("Ajuste explícito do Owner.");
    expect(view.textContent).toContain("owner_correction");
    expect(view.textContent).toContain("cognitive_event:trait-7");
    expect(invoke.mock.calls).toContainEqual([
      "list_agent_timeline",
      { query: { agentId: "agent", pageSize: 50 } },
    ]);
  });

  it("filters events and follows the stable cursor for the next page", async () => {
    const firstEntry = {
      id: "cognitive_event:trait-7",
      agentId: "agent",
      eventType: "owner_correction",
      entityType: "trait",
      entityRef: "curiosity",
      provenance: {
        sourceRecordType: "cognitive_event",
        sourceRecordId: "trait-7",
        sourceKind: "owner_correction",
        sourceReference: "owner",
        attribution: "explicit",
        classification: null,
      },
      confidence: 1,
      status: "applied",
      relatedEventId: null,
      occurredAt: Date.UTC(2026, 0, 12, 8, 30),
      reason: "Ajuste explícito do Owner.",
      details: { priorValue: 0.7, resultingValue: 0.8 },
    };
    const secondEntry = {
      ...firstEntry,
      id: "cognitive_event:trait-8",
      provenance: { ...firstEntry.provenance, sourceRecordId: "trait-8" },
      occurredAt: Date.UTC(2026, 0, 11, 8, 30),
      reason: "Segundo evento.",
    };
    const cursor = { occurredAt: firstEntry.occurredAt, id: firstEntry.id };
    const requests: { query: Record<string, unknown> }[] = [];
    invoke.mockImplementation(
      (
        command: string,
        args: { query?: { cursor?: { id: string; occurredAt: number } } },
      ) => {
        if (command === "search_agent_memories") return Promise.resolve([]);
        if (command !== "list_agent_timeline")
          return Promise.reject(new Error(`Unexpected command: ${command}`));
        requests.push(args as { query: Record<string, unknown> });
        return Promise.resolve(
          args.query?.cursor
            ? { entries: [secondEntry], nextCursor: null }
            : { entries: [firstEntry], nextCursor: cursor },
        );
      },
    );

    const view = await renderWorkspace();
    const filters: Record<string, string> = {
      "Tipo do evento": "owner_correction",
      "Tipo da entidade": "trait",
      "Referência da entidade": "curiosity",
      "Confiança mínima (%)": "75",
      "Confiança máxima (%)": "95",
      Desde: "2026-01-01T08:00",
      Até: "2026-02-01T08:00",
    };
    await act(async () => {
      for (const [label, value] of Object.entries(filters)) {
        const input = view.querySelector<HTMLInputElement>(
          `input[aria-label="${label}"]`,
        );
        if (input === null) throw new Error(`Missing timeline filter: ${label}`);
        changeValue(input, value);
      }
      const apply = Array.from(view.querySelectorAll("button")).find(
        (button) => button.textContent === "Filtrar",
      );
      if (apply === undefined) throw new Error("Missing timeline filter action");
      apply.click();
    });

    const filteredRequest = requests[requests.length - 1]?.query;
    expect(filteredRequest).toMatchObject({
      agentId: "agent",
      eventType: "owner_correction",
      entityType: "trait",
      entityRef: "curiosity",
      minConfidence: 0.75,
      maxConfidence: 0.95,
      since: new Date("2026-01-01T08:00").getTime(),
      until: new Date("2026-02-01T08:00").getTime(),
      pageSize: 50,
    });

    const next = Array.from(view.querySelectorAll("button")).find(
      (button) => button.textContent === "Próxima página",
    );
    if (next === undefined) throw new Error("Missing next-page control");
    await act(async () => next.click());
    expect(requests[requests.length - 1]?.query.cursor).toEqual(cursor);
    expect(view.textContent).toContain("Segundo evento.");
    expect(view.textContent).not.toContain("Ajuste explícito do Owner.");

    const previous = Array.from(view.querySelectorAll("button")).find(
      (button) => button.textContent === "Página anterior",
    );
    if (previous === undefined) throw new Error("Missing previous-page control");
    await act(async () => previous.click());
    expect(requests[requests.length - 1]?.query.cursor).toBeUndefined();
    expect(view.textContent).toContain("Ajuste explícito do Owner.");
    expect(view.textContent).not.toContain("Segundo evento.");
  });
});

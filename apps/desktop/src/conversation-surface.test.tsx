// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PhaseOneState } from "@aip/contracts";
import { ConversationSurface } from "./App";

let phase: PhaseOneState | null = null;
const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke }));

vi.mock("./use-phase-one", () => ({
  usePhaseOne: () => ({ phase, error: false, load: vi.fn() }),
}));

const loadedPhase = {
  agent: { id: "agent", name: "Astra" },
  conversation: {
    id: "conversation",
    agentId: "agent",
    title: "Conversa",
    modelOverrideRef: null,
    isPinned: false,
  },
  messages: [
    {
      id: "assistant",
      conversationId: "conversation",
      agentId: "agent",
      author: "agent",
      content: "Resposta elegível",
      modelRef: "ollama:test",
      status: "complete",
      createdAt: 1,
      completedAt: 1,
      errorCode: null,
      branchId: "main",
      turnGroupId: "turn",
    },
  ],
  branches: [],
  turnVariants: [],
  activeBranchId: "main",
  provider: {
    state: "available",
    detailCode: "provider_available",
    models: [{ ref: "ollama:test" }],
    refreshedAt: 1,
  },
  selectedModelRef: "ollama:test",
  defaultModelRef: "ollama:test",
  modelOverrideRef: null,
  effectiveModelSource: "agent_default",
  selectedModelAvailable: true,
  keepAliveMinutes: 5,
  queue: [],
  canSend: true,
  sendBlockedCode: null,
} as unknown as PhaseOneState;

const voiceSettings = (voiceEnabled: boolean) => ({
  agentId: "agent",
  schemaVersion: 1,
  baseVoiceId: "aip-base-v1",
  baseVoiceProtected: true,
  customVoiceRef: null,
  customVoiceConsent: "not_granted",
  recognitionModelRef: "local:stt:owner",
  synthesisModelRef: "local:tts:owner",
  inputDeviceRef: "local:wavein:0",
  outputDeviceRef: "local:waveout:0",
  mode: "normal",
  voiceEnabled,
  voiceMuted: false,
  silent: false,
  suspended: false,
  updatedAt: 1,
});

describe("ConversationSurface", () => {
  let root: Root;
  let container: HTMLDivElement;
  const onActiveConversationChange = vi.fn();

  beforeEach(() => {
    invoke.mockResolvedValue(undefined);
  });

  afterEach(() => {
    act(() => root?.unmount());
    container?.remove();
    phase = null;
    vi.clearAllMocks();
  });

  function renderSurface(
    temporary = false,
    onToggleTemporary?: () => void,
    safeMode = false,
  ) {
    act(() => {
      root.render(
        <ConversationSurface
          agentId="agent"
          temporary={temporary}
          safeMode={safeMode}
          onToggleTemporary={onToggleTemporary}
          onActiveConversationChange={onActiveConversationChange}
        />,
      );
    });
  }

  function change(element: HTMLTextAreaElement, value: string) {
    const setter = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    )?.set;
    setter?.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  }

  it("rerenders from loading without a hook-order error and shows retry", () => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    expect(() =>
      act(() =>
        root.render(
          <ConversationSurface
            agentId="agent"
            temporary={false}
            onActiveConversationChange={onActiveConversationChange}
          />,
        ),
      ),
    ).not.toThrow();
    expect(container.textContent).toContain("Carregando conversa");

    phase = loadedPhase;
    expect(() =>
      act(() =>
        root.render(
          <ConversationSurface
            agentId="agent"
            temporary={false}
            onActiveConversationChange={onActiveConversationChange}
          />,
        ),
      ),
    ).not.toThrow();
    expect(container.textContent).toContain("Resposta elegível");
    const assistantAuthor = container.querySelector(".message-author-label");
    expect(assistantAuthor?.textContent).toBe("Agente");
    expect(assistantAuthor?.classList.contains("visually-hidden")).toBe(true);
    expect(onActiveConversationChange).toHaveBeenCalledWith("conversation");
    expect(container.textContent).toContain("Tentar novamente");
    expect(
      container.querySelector('.composer-footer [aria-haspopup="listbox"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('.composer-footer [aria-haspopup="listbox"]')
        ?.textContent,
    ).toContain("Automático");
    expect(
      container.querySelector(".conversation-model-selector select"),
    ).toBeNull();
    expect(container.querySelector(".model-advanced-controls")).toBeNull();
    expect(consoleError).not.toHaveBeenCalledWith(
      expect.stringContaining("Rendered more hooks"),
    );
    consoleError.mockRestore();
  });

  it("keeps user and assistant authorship accessible without visible labels", () => {
    phase = {
      ...loadedPhase,
      messages: [
        {
          ...loadedPhase.messages[0],
          id: "user",
          author: "user",
          content: "Pergunta do Owner",
          modelRef: null,
        },
        loadedPhase.messages[0],
      ],
    } as unknown as PhaseOneState;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    renderSurface();

    const labels = Array.from(
      container.querySelectorAll(".message-author-label"),
    );
    expect(labels.map((label) => label.textContent)).toEqual([
      "Você",
      "Agente",
    ]);
    expect(
      labels.every((label) => label.classList.contains("visually-hidden")),
    ).toBe(true);
    expect(container.querySelectorAll(".message-heading")).toHaveLength(0);
  });

  it("labels copy actions by message author", () => {
    phase = {
      ...loadedPhase,
      messages: [
        {
          ...loadedPhase.messages[0],
          id: "user",
          author: "user",
          content: "Pergunta do Owner",
          modelRef: null,
        },
        loadedPhase.messages[0],
      ],
    } as unknown as PhaseOneState;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    renderSurface();

    expect(
      Array.from(
        container.querySelectorAll<HTMLButtonElement>(
          '.message-actions button[aria-label^="Copiar"]',
        ),
      ).map((button) => button.getAttribute("aria-label")),
    ).toEqual(["Copiar mensagem", "Copiar resposta"]);
  });

  it("hides assistant actions while keeping queue cancellation available", () => {
    phase = {
      ...loadedPhase,
      messages: [
        {
          ...loadedPhase.messages[0],
          status: "streaming",
        },
      ],
      queue: [
        {
          agentId: "agent",
          requestId: "request",
          assistantMessageId: "assistant",
          active: true,
          cancellationRequested: false,
        },
      ],
    } as unknown as PhaseOneState;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    renderSurface();

    expect(
      container.querySelector(".chat-message .message-actions"),
    ).toBeNull();
    expect(
      container.querySelector(".chat-message .message-status")?.textContent,
    ).toBe("Gerando resposta…");
    expect(container.querySelector(".generation-status")).toBeNull();
    expect(
      container
        .querySelector<HTMLButtonElement>(".composer-submit")
        ?.getAttribute("aria-label"),
    ).toBe("Parar geração");

    phase = {
      ...loadedPhase,
      messages: [{ ...loadedPhase.messages[0], status: "streaming" }],
      queue: [
        {
          agentId: "agent",
          requestId: "request",
          assistantMessageId: "assistant",
          active: true,
          cancellationRequested: true,
        },
      ],
    } as unknown as PhaseOneState;
    renderSurface();
    expect(
      container.querySelector(".chat-message .message-status")?.textContent,
    ).toBe("Cancelando resposta…");
  });

  it("removes the only generation indicator on every terminal state", () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    for (const status of ["complete", "failed", "cancelled"] as const) {
      phase = {
        ...loadedPhase,
        messages: [{ ...loadedPhase.messages[0], status }],
        queue: [],
      } as unknown as PhaseOneState;
      renderSurface();
      expect(container.querySelector(".generation-status")).toBeNull();
      expect(container.textContent).not.toContain("Gerando resposta…");
    }
  });

  it("keeps retry details collapsed until the user asks for model controls", () => {
    phase = loadedPhase;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    renderSurface();

    expect(container.querySelector(".message-advanced")).toBeNull();
    const advanced = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Abrir avançado"]',
    );
    expect(advanced).not.toBeNull();
    act(() => advanced?.click());
    expect(container.querySelector(".message-advanced")?.textContent).toContain(
      "Modelo usado: ollama:test",
    );
    expect(
      container.querySelector('[aria-label="Modelo para nova tentativa"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain("Tentar com este modelo");
  });

  it("keeps the draft editable but blocks send and Enter during generation", async () => {
    phase = {
      ...loadedPhase,
      queue: [
        {
          agentId: "agent",
          requestId: "request",
          assistantMessageId: "assistant",
          active: true,
          cancellationRequested: false,
        },
      ],
    } as unknown as PhaseOneState;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    renderSurface();

    const textarea =
      container.querySelector<HTMLTextAreaElement>(".composer textarea")!;
    const send =
      container.querySelector<HTMLButtonElement>(".composer-submit")!;
    expect(textarea.disabled).toBe(false);
    expect(send.disabled).toBe(false);
    await act(async () => {
      change(textarea, "rascunho para depois");
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
    });
    expect(invoke).not.toHaveBeenCalledWith(
      "send_phase_one_message",
      expect.anything(),
    );
  });

  it("allows a new send after cancellation removes the queued request", async () => {
    invoke.mockResolvedValue(undefined);
    phase = {
      ...loadedPhase,
      queue: [
        {
          agentId: "agent",
          requestId: "request",
          assistantMessageId: "assistant",
          active: true,
          cancellationRequested: false,
        },
      ],
    } as unknown as PhaseOneState;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    renderSurface();
    await act(async () =>
      container.querySelector<HTMLButtonElement>(".composer-submit")?.click(),
    );
    expect(invoke).toHaveBeenCalledWith("cancel_phase_one_generation", {
      requestId: "request",
    });

    phase = loadedPhase;
    renderSurface();
    const textarea =
      container.querySelector<HTMLTextAreaElement>(".composer textarea")!;
    change(textarea, "próxima mensagem");
    await act(async () =>
      container.querySelector<HTMLButtonElement>(".composer-submit")?.click(),
    );
    expect(invoke).toHaveBeenCalledWith("send_phase_one_message", {
      agentId: "agent",
      conversationId: "conversation",
      content: "próxima mensagem",
      policy: {
        mode: "auto",
        excludedModelRefs: [],
        fallbackOnlyModelRefs: [],
        preferredModelRef: null,
      },
    });
  });

  it("passes the bounded routing policy to temporary sends", async () => {
    phase = loadedPhase;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    renderSurface(true);
    expect(onActiveConversationChange).not.toHaveBeenCalled();

    const textarea =
      container.querySelector<HTMLTextAreaElement>(".composer textarea")!;
    change(textarea, "mensagem temporária");
    await act(async () =>
      container.querySelector<HTMLButtonElement>(".composer-submit")?.click(),
    );

    expect(invoke).toHaveBeenCalledWith("send_temporary_phase_one_message", {
      agentId: "agent",
      content: "mensagem temporária",
      policy: {
        mode: "auto",
        excludedModelRefs: [],
        fallbackOnlyModelRefs: [],
        preferredModelRef: null,
      },
    });
  });

  it("shows exactly one unavailable-provider error inside the composer", () => {
    phase = {
      ...loadedPhase,
      messages: [],
      provider: { ...loadedPhase.provider, state: "unavailable" },
      selectedModelAvailable: false,
      canSend: false,
      sendBlockedCode: "provider_unavailable",
    } as unknown as PhaseOneState;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const onToggleTemporary = vi.fn();
    renderSurface(false, onToggleTemporary);

    expect(
      container.querySelector<HTMLButtonElement>(
        '.conversation-header-action[aria-label="Atualizar modelos"]',
      ),
    ).not.toBeNull();
    expect(
      container.querySelector(".conversation-header .provider-state"),
    ).toBeNull();
    expect(
      container.querySelector(".composer .provider-state")?.textContent,
    ).toBe("Servidor de IA indisponível.");
    expect(container.querySelectorAll(".provider-state")).toHaveLength(1);
    expect(container.querySelectorAll(".provider-recovery")).toHaveLength(0);
    expect(
      container.textContent?.match(/Servidor de IA indisponível\./g),
    ).toHaveLength(1);
    expect(
      container.querySelector(".composer-helper")?.textContent,
    ).not.toContain("Servidor de IA indisponível");
    const temporaryControl = container.querySelector<HTMLButtonElement>(
      '.conversation-header-action[aria-label="Iniciar conversa temporária"]',
    );
    expect(temporaryControl?.getAttribute("aria-label")).toBe(
      "Iniciar conversa temporária",
    );
    expect(temporaryControl?.title).toBe("Iniciar conversa temporária");
    expect(
      container.querySelector<HTMLButtonElement>(".composer-submit")?.disabled,
    ).toBe(true);
  });

  it("keeps the model residency policy at agent level instead of each conversation", () => {
    phase = loadedPhase;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    renderSurface(false, vi.fn());
    expect(container.textContent).not.toContain("Manter modelo carregado");
    expect(container.querySelector(".model-advanced-controls")).toBeNull();

    renderSurface(true, vi.fn());
    expect(container.textContent).not.toContain("Manter modelo carregado");
    expect(container.querySelector(".model-advanced-controls")).toBeNull();
  });

  it("does not load voice settings for temporary chat or safe mode", async () => {
    invoke.mockImplementation(async (command: string) =>
      command === "get_voice_settings" ? voiceSettings(true) : undefined,
    );
    phase = loadedPhase;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    renderSurface(true);

    await act(async () => Promise.resolve());

    expect(invoke).not.toHaveBeenCalledWith("get_voice_settings", expect.anything());
    expect(container.querySelector('[aria-label="Falar para Astra"]')).toBeNull();

    await act(async () => root.unmount());
    vi.clearAllMocks();
    container.remove();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    renderSurface(false, undefined, true);

    await act(async () => Promise.resolve());

    expect(invoke).not.toHaveBeenCalledWith("get_voice_settings", expect.anything());
    expect(container.querySelector('[aria-label="Falar para Astra"]')).toBeNull();
  });

  it("keeps text send available when voice is disabled", async () => {
    invoke.mockImplementation(async (command: string) =>
      command === "get_voice_settings" ? voiceSettings(false) : undefined,
    );
    phase = loadedPhase;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    renderSurface();

    await act(async () => Promise.resolve());

    expect(container.querySelector('[aria-label="Falar para Astra"]')).toBeNull();
    expect(container.querySelector('[aria-label="Ouvir resposta"]')).toBeNull();
    const textarea = container.querySelector<HTMLTextAreaElement>(".composer textarea")!;
    expect(textarea.disabled).toBe(false);
    change(textarea, "mensagem somente texto");
    await act(async () =>
      container.querySelector<HTMLButtonElement>(".composer-submit")?.click(),
    );

    expect(invoke).toHaveBeenCalledWith(
      "send_phase_one_message",
      expect.objectContaining({ content: "mensagem somente texto" }),
    );
  });

  it("keeps successful local transcription in the draft until Send", async () => {
    invoke.mockImplementation(async (command: string) => {
      if (command === "get_voice_settings") return voiceSettings(true);
      if (command === "transcribe_voice_local") {
        return {
          operationId: "capture-1",
          status: "completed",
          code: null,
          text: "Olá, Astra.",
          confidence: 0.9,
          durationMs: 1_000,
          providerRef: "local:stt:owner",
          source: "local_provider",
          metadataOnly: false,
          rawAudioPersisted: false,
          textChatFallback: false,
        };
      }
      return undefined;
    });
    phase = loadedPhase;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    renderSurface();

    await act(async () => Promise.resolve());

    const captureButton = container.querySelector<HTMLButtonElement>(
      '[aria-label="Falar para Astra"]',
    );
    expect(captureButton).not.toBeNull();
    await act(async () => captureButton?.click());

    expect(container.querySelector<HTMLTextAreaElement>(".composer textarea")?.value).toBe("Olá, Astra.");
    expect(invoke).not.toHaveBeenCalledWith(
      "send_phase_one_message",
      expect.anything(),
    );
  });

  it("keeps text chat usable after local capture or playback fails", async () => {
    invoke.mockImplementation(async (command: string) => {
      if (command === "get_voice_settings") return voiceSettings(true);
      if (command === "transcribe_voice_local" || command === "synthesize_voice_local") {
        throw "voice_model_unavailable";
      }
      return undefined;
    });
    phase = loadedPhase;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    renderSurface();

    await act(async () => Promise.resolve());

    const captureAction = container.querySelector<HTMLButtonElement>(
      '[aria-label="Falar para Astra"]',
    );
    expect(captureAction).not.toBeNull();
    const draftField = container.querySelector<HTMLTextAreaElement>(".composer textarea")!;
    change(draftField, "rascunho existente");
    await act(async () => {
      captureAction?.click();
      await Promise.resolve();
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("voz");
    expect(draftField.disabled).toBe(false);
    expect(draftField.value).toBe("rascunho existente");

    const speakAction = container.querySelector<HTMLButtonElement>(
      '[aria-label="Ouvir resposta"]',
    );
    expect(speakAction).not.toBeNull();
    await act(async () => {
      speakAction?.click();
      await Promise.resolve();
    });
    expect(container.textContent).toContain("Resposta elegível");
    change(draftField, "texto continua disponível");
    await act(async () =>
      container.querySelector<HTMLButtonElement>(".composer-submit")?.click(),
    );
    expect(invoke).toHaveBeenCalledWith(
      "send_phase_one_message",
      expect.objectContaining({ content: "texto continua disponível" }),
    );
  });
});

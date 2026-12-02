// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AipSelect, FilePicker, type AipSelectOption } from "./shared-controls";

const options: readonly AipSelectOption[] = [
  { value: "alpha", label: "Alfa" },
  { value: "bravo", label: "Bravo" },
  { value: "charlie", label: "Charlie" },
];

const manyOptions: readonly AipSelectOption[] = Array.from(
  { length: 12 },
  (_, index) => ({
    value: `option-${index}`,
    label: `Opção ${index + 1}`,
  }),
);

const tabWithoutEnabledOptionCases: {
  name: string;
  options: readonly AipSelectOption[];
}[] = [
  { name: "empty options", options: [] },
  {
    name: "only disabled options",
    options: [{ value: "disabled", label: "Disabled", disabled: true }],
  },
];

function accessibleName(element: HTMLElement): string {
  const labelledBy = element.getAttribute("aria-labelledby");
  if (labelledBy !== null) {
    return labelledBy
      .split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent?.trim() ?? "")
      .filter(Boolean)
      .join(" ");
  }
  return (
    element.getAttribute("aria-label") ?? element.textContent?.trim() ?? ""
  );
}

function getByRole(root: ParentNode, role: string, name?: string): HTMLElement {
  const match = Array.from(
    root.querySelectorAll<HTMLElement>(`[role="${role}"]`),
  ).find((element) => name === undefined || accessibleName(element) === name);
  if (match === undefined) {
    throw new Error(`Unable to find role="${role}" with name "${name}"`);
  }
  return match;
}

function getByLabel(root: ParentNode, name: string): HTMLElement {
  const match = Array.from(
    root.querySelectorAll<HTMLElement>("[aria-labelledby], [aria-label]"),
  ).find((element) => accessibleName(element) === name);
  if (match === undefined) {
    throw new Error(`Unable to find control with accessible name "${name}"`);
  }
  return match;
}

describe("AipSelect", () => {
  let root: Root | undefined;
  let container: HTMLDivElement | undefined;
  const originalInnerHeight = window.innerHeight;
  const originalInnerWidth = window.innerWidth;

  afterEach(() => {
    if (root !== undefined) act(() => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
    Object.defineProperty(window, "innerHeight", {
      configurable: true,
      value: originalInnerHeight,
    });
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: originalInnerWidth,
    });
    vi.restoreAllMocks();
  });

  function render(
    value = "bravo",
    onChange = vi.fn(),
    selectOptions: readonly AipSelectOption[] = options,
  ) {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    act(() =>
      root?.render(
        <AipSelect
          id="language"
          label="Idioma"
          value={value}
          options={selectOptions}
          onChange={onChange}
        />,
      ),
    );
    return onChange;
  }

  function trigger() {
    const element =
      container?.querySelector<HTMLButtonElement>("#language-trigger");
    if (element === null || element === undefined)
      throw new Error("Missing select trigger");
    return element;
  }

  function press(key: string): KeyboardEvent {
    const event = new KeyboardEvent("keydown", {
      key,
      bubbles: true,
      cancelable: true,
    });
    trigger().dispatchEvent(event);
    return event;
  }

  it("exposes stable listbox semantics and keyboard selection", async () => {
    const onChange = render();
    const button = trigger();
    expect(button.getAttribute("aria-haspopup")).toBe("listbox");
    expect(button.getAttribute("aria-controls")).toBe("language-listbox");
    expect(button.getAttribute("aria-expanded")).toBe("false");

    button.focus();
    await act(async () => press("Enter"));
    const listbox = document.querySelector<HTMLElement>("#language-listbox");
    if (listbox === null) throw new Error("Missing listbox");
    const optionElements = Array.from(
      listbox.querySelectorAll<HTMLElement>('[role="option"]'),
    );
    const optionIds = optionElements.map((option) => option.id);
    expect(button.getAttribute("aria-owns")).toBe("language-listbox");
    expect(button.getAttribute("aria-activedescendant")).toBe(
      "language-option-bravo",
    );
    expect(listbox.getAttribute("aria-labelledby")).toBe("language-label");
    expect(optionElements[1]?.getAttribute("aria-selected")).toBe("true");

    await act(async () => {
      press("ArrowDown");
      press("Home");
      press("End");
      press("ArrowUp");
    });
    expect(button.getAttribute("aria-activedescendant")).toBe(
      "language-option-bravo",
    );
    await act(async () => press("ArrowDown"));
    expect(button.getAttribute("aria-activedescendant")).toBe(
      "language-option-charlie",
    );
    await act(async () => press("Enter"));
    expect(onChange).toHaveBeenCalledWith("charlie");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(button);

    await act(async () => button.click());
    expect(
      Array.from(
        document.querySelectorAll<HTMLElement>(
          '#language-listbox [role="option"]',
        ),
      ).map((option) => option.id),
    ).toEqual(optionIds);
    await act(async () => press("Escape"));
    expect(button.getAttribute("aria-expanded")).toBe("false");
  });

  it("exposes a labeled select-only combobox to assistive technology", () => {
    render();
    const combobox = getByRole(container!, "combobox", "Idioma");

    expect(combobox.getAttribute("aria-expanded")).toBe("false");
    expect(combobox.getAttribute("aria-controls")).toBe("language-listbox");
    expect(combobox.getAttribute("aria-haspopup")).toBe("listbox");
  });

  it("opens at the first and last option with Home and End", async () => {
    const onChange = render();
    const combobox = getByRole(container!, "combobox", "Idioma");
    combobox.focus();

    await act(async () => press("Home"));
    expect(combobox.getAttribute("aria-activedescendant")).toBe(
      "language-option-alpha",
    );
    expect(document.activeElement).toBe(combobox);

    await act(async () => press("Escape"));
    await act(async () => press("End"));
    expect(combobox.getAttribute("aria-activedescendant")).toBe(
      "language-option-charlie",
    );
    expect(document.activeElement).toBe(combobox);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("opens at the first option with ArrowUp", async () => {
    render();
    const combobox = getByRole(container!, "combobox", "Idioma");
    combobox.focus();

    await act(async () => press("ArrowUp"));

    expect(combobox.getAttribute("aria-activedescendant")).toBe(
      "language-option-alpha",
    );
    expect(document.activeElement).toBe(combobox);
  });

  it("commits the active option and closes on Tab without preventing focus navigation", async () => {
    const onChange = render();
    const combobox = getByRole(container!, "combobox", "Idioma");
    combobox.focus();

    await act(async () => press("Enter"));
    await act(async () => press("ArrowDown"));
    let tabEvent: KeyboardEvent | undefined;
    await act(async () => {
      tabEvent = press("Tab");
    });

    expect(onChange).toHaveBeenCalledWith("charlie");
    expect(combobox.getAttribute("aria-expanded")).toBe("false");
    expect(tabEvent?.defaultPrevented).toBe(false);
  });

  it.each(tabWithoutEnabledOptionCases)(
    "closes on Tab with $name without preventing focus navigation",
    async ({ options: selectOptions }) => {
      const onChange = vi.fn();
      render("bravo", onChange, selectOptions);
      const combobox = getByRole(container!, "combobox", "Idioma");
      combobox.focus();

      await act(async () => press("Enter"));
      expect(combobox.getAttribute("aria-expanded")).toBe("true");

      let tabEvent: KeyboardEvent | undefined;
      await act(async () => {
        tabEvent = press("Tab");
      });

      expect(onChange).not.toHaveBeenCalled();
      expect(combobox.getAttribute("aria-expanded")).toBe("false");
      expect(tabEvent?.defaultPrevented).toBe(false);
    },
  );

  it("scrolls the active descendant into view when the listbox opens", async () => {
    const original = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      "scrollIntoView",
    );
    const scrolled: HTMLElement[] = [];
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: function (this: HTMLElement, options?: ScrollIntoViewOptions) {
        if (options?.block === "nearest") scrolled.push(this);
      },
    });

    try {
      render();
      const combobox = getByRole(container!, "combobox", "Idioma");
      combobox.focus();
      await act(async () => press("Enter"));
      await act(async () => press("End"));

      const activeOption = document.getElementById("language-option-charlie");
      expect(activeOption).not.toBeNull();
      expect(combobox.getAttribute("aria-activedescendant")).toBe(
        activeOption?.id,
      );
      expect(scrolled).toContain(activeOption);
    } finally {
      if (original === undefined) {
        Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
      } else {
        Object.defineProperty(
          HTMLElement.prototype,
          "scrollIntoView",
          original,
        );
      }
    }
  });

  it("moves accessible focus to a character-matched option without committing it", async () => {
    const onChange = render();
    const combobox = getByLabel(container!, "Idioma");
    combobox.focus();

    await act(async () => press("c"));

    const listbox = getByRole(document.body, "listbox", "Idioma");
    const option = getByRole(listbox, "option", "Charlie");
    expect(combobox.getAttribute("aria-expanded")).toBe("true");
    expect(combobox.getAttribute("aria-activedescendant")).toBe(option.id);
    expect(document.activeElement).toBe(combobox);
    expect(option.getAttribute("aria-selected")).toBe("false");
    expect(combobox.textContent).toContain("Bravo");
    expect(onChange).not.toHaveBeenCalled();

    await act(async () => press("Enter"));
    expect(onChange).toHaveBeenCalledWith("charlie");
    expect(combobox.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(combobox);
  });

  it("matches text within fragment option labels", async () => {
    const richOptions: readonly AipSelectOption[] = [
      {
        value: "alpha",
        label: (
          <>
            Alpha <strong>One</strong>
          </>
        ),
      },
      { value: "bravo", label: "Bravo" },
      { value: "charlie", label: "Charlie" },
    ];
    render("charlie", vi.fn(), richOptions);
    const combobox = getByLabel(container!, "Idioma");
    combobox.focus();

    await act(async () => press("a"));

    const listbox = getByRole(document.body, "listbox", "Idioma");
    const option = getByRole(listbox, "option", "Alpha One");
    expect(combobox.getAttribute("aria-activedescendant")).toBe(option.id);
  });

  it("keeps the active match when extending a typeahead prefix", async () => {
    const matchingOptions: readonly AipSelectOption[] = [
      { value: "charlie", label: "Charlie" },
      { value: "check", label: "Check" },
      { value: "bravo", label: "Bravo" },
    ];
    render("bravo", vi.fn(), matchingOptions);
    const combobox = getByLabel(container!, "Idioma");
    combobox.focus();

    await act(async () => press("c"));
    await act(async () => press("h"));

    const listbox = getByRole(document.body, "listbox", "Idioma");
    const option = getByRole(listbox, "option", "Charlie");
    expect(combobox.getAttribute("aria-activedescendant")).toBe(option.id);
  });

  it("starts with the first match and cycles on repeated characters", async () => {
    const matchingOptions: readonly AipSelectOption[] = [
      { value: "alpha", label: "Alpha" },
      { value: "alpine", label: "Alpine" },
      { value: "bravo", label: "Bravo" },
    ];
    render("alpha", vi.fn(), matchingOptions);
    const combobox = getByLabel(container!, "Idioma");
    combobox.focus();

    await act(async () => press("a"));
    let listbox = getByRole(document.body, "listbox", "Idioma");
    let option = getByRole(listbox, "option", "Alpha");
    expect(combobox.getAttribute("aria-activedescendant")).toBe(option.id);

    await act(async () => press("a"));
    listbox = getByRole(document.body, "listbox", "Idioma");
    option = getByRole(listbox, "option", "Alpine");
    expect(combobox.getAttribute("aria-activedescendant")).toBe(option.id);
  });

  it("closes on outside pointer input and flips above the trigger", async () => {
    Object.defineProperty(window, "innerHeight", {
      configurable: true,
      value: 400,
    });
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 600,
    });
    render();
    const button = trigger();
    vi.spyOn(button, "getBoundingClientRect").mockReturnValue({
      top: 320,
      bottom: 356,
      left: 80,
      right: 260,
      width: 180,
      height: 36,
      x: 80,
      y: 320,
      toJSON: () => ({}),
    });
    await act(async () => button.click());
    const menu = document.querySelector<HTMLElement>("#language-listbox");
    if (menu === null) throw new Error("Missing listbox");
    Object.defineProperty(menu, "scrollHeight", {
      configurable: true,
      value: 180,
    });
    await act(async () => window.dispatchEvent(new Event("resize")));
    expect(menu.dataset.placement).toBe("above");
    expect(menu.style.top).toBe("136px");
    expect(menu.style.left).toBe("80px");

    const outside = document.createElement("div");
    document.body.append(outside);
    await act(async () =>
      outside.dispatchEvent(new Event("pointerdown", { bubbles: true })),
    );
    expect(button.getAttribute("aria-expanded")).toBe("false");
    outside.remove();
  });

  it("uses unconstrained content height before applying the viewport clamp", async () => {
    Object.defineProperty(window, "innerHeight", {
      configurable: true,
      value: 800,
    });
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 600,
    });
    render("option-2", vi.fn(), manyOptions);
    const button = trigger();
    vi.spyOn(button, "getBoundingClientRect").mockReturnValue({
      top: 120,
      bottom: 156,
      left: 80,
      right: 260,
      width: 180,
      height: 36,
      x: 80,
      y: 120,
      toJSON: () => ({}),
    });
    await act(async () => button.click());
    const menu = document.querySelector<HTMLElement>("#language-listbox");
    if (menu === null) throw new Error("Missing listbox");
    Object.defineProperty(menu, "scrollHeight", {
      configurable: true,
      value: 420,
    });
    await act(async () => window.dispatchEvent(new Event("resize")));
    expect(Number.parseFloat(menu.style.maxHeight)).toBe(420);
    expect(Number.parseFloat(menu.style.maxHeight)).toBeGreaterThan(96);
  });

  it("flips and clamps the natural menu height near a viewport edge", async () => {
    Object.defineProperty(window, "innerHeight", {
      configurable: true,
      value: 240,
    });
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 600,
    });
    render("option-2", vi.fn(), manyOptions);
    const button = trigger();
    vi.spyOn(button, "getBoundingClientRect").mockReturnValue({
      top: 160,
      bottom: 196,
      left: 80,
      right: 260,
      width: 180,
      height: 36,
      x: 80,
      y: 160,
      toJSON: () => ({}),
    });
    await act(async () => button.click());
    const menu = document.querySelector<HTMLElement>("#language-listbox");
    if (menu === null) throw new Error("Missing listbox");
    Object.defineProperty(menu, "scrollHeight", {
      configurable: true,
      value: 420,
    });
    await act(async () => window.dispatchEvent(new Event("resize")));
    expect(menu.dataset.placement).toBe("above");
    expect(Number.parseFloat(menu.style.maxHeight)).toBe(152);
    expect(Number.parseFloat(menu.style.maxHeight)).toBeLessThan(420);
    expect(Number.parseFloat(menu.style.top)).toBe(8);
  });

  it("keeps select and file input interactions custom and accessible", () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    act(() =>
      root?.render(
        <>
          <AipSelect
            id="custom-control"
            label="Opção"
            value="alpha"
            options={options}
            onChange={vi.fn()}
          />
          <FilePicker id="attachment" label="Arquivo" onChange={vi.fn()} />
        </>,
      ),
    );

    expect(container.querySelector("select")).toBeNull();
    const fileInput =
      container.querySelector<HTMLInputElement>('input[type="file"]');
    expect(fileInput).not.toBeNull();
    expect(fileInput?.className).toContain("visually-hidden");
    expect(
      container
        .querySelector<HTMLButtonElement>(".aip-file-picker-action")
        ?.getAttribute("aria-controls"),
    ).toBe("attachment-input");
  });
});

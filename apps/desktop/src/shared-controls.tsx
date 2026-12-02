import {
  isValidElement,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

export type AipSelectOption = {
  value: string;
  label: ReactNode;
  disabled?: boolean;
};

type SelectPosition = {
  top: number;
  left: number;
  width: number;
  maxHeight: number;
  placement: "above" | "below";
  ready: boolean;
};

type AipSelectProps = {
  id: string;
  label: ReactNode;
  value: string;
  options: readonly AipSelectOption[];
  onChange: (value: string) => void;
  description?: ReactNode;
  disabled?: boolean;
};

export type FilePickerProps = {
  id: string;
  label: ReactNode;
  accept?: string;
  buttonLabel?: string;
  description?: ReactNode;
  disabled?: boolean;
  onChange: (file: File | undefined) => void;
};

const VIEWPORT_PADDING = 8;
const MENU_GAP = 4;
const MIN_MENU_HEIGHT = 96;
const MIN_VISIBLE_MENU_HEIGHT = 40;
const TYPEAHEAD_RESET_MS = 500;

export function naturalMenuHeight(
  element: HTMLElement,
  fallback: number,
): number {
  const contentHeight = element.scrollHeight;
  if (Number.isFinite(contentHeight) && contentHeight > 0) {
    return contentHeight;
  }
  return Number.isFinite(fallback) && fallback > 0 ? fallback : MIN_MENU_HEIGHT;
}

function stableIdPart(value: string): string {
  return value.replace(/[^a-z0-9_-]+/gi, "-").replace(/^-|-$/g, "") || "value";
}

function optionId(selectId: string, value: string): string {
  return `${selectId}-option-${stableIdPart(value)}`;
}

function firstEnabledIndex(options: readonly AipSelectOption[]): number {
  return options.findIndex((option) => !option.disabled);
}

function lastEnabledIndex(options: readonly AipSelectOption[]): number {
  for (let index = options.length - 1; index >= 0; index -= 1) {
    if (!options[index]?.disabled) return index;
  }
  return -1;
}

function optionText(label: ReactNode): string {
  if (typeof label === "string" || typeof label === "number") {
    return String(label);
  }
  if (Array.isArray(label)) return label.map(optionText).join("");
  if (isValidElement<{ children?: ReactNode }>(label)) {
    return optionText(label.props.children);
  }
  return "";
}

function selectedIndex(
  options: readonly AipSelectOption[],
  value: string,
): number {
  const selected = options.findIndex((option) => option.value === value);
  return selected >= 0 && !options[selected]?.disabled
    ? selected
    : firstEnabledIndex(options);
}

function nextEnabledIndex(
  options: readonly AipSelectOption[],
  current: number,
  direction: 1 | -1,
): number {
  if (options.length === 0) return -1;
  let index = current;
  for (let step = 0; step < options.length; step += 1) {
    index = (index + direction + options.length) % options.length;
    if (!options[index]?.disabled) return index;
  }
  return current;
}

export function AipSelect({
  id,
  label,
  value,
  options,
  onChange,
  description,
  disabled = false,
}: AipSelectProps) {
  const selectId = id;
  const labelId = `${selectId}-label`;
  const descriptionId = `${selectId}-description`;
  const listboxId = `${selectId}-listbox`;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const rootRef = useRef<HTMLLabelElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(() =>
    selectedIndex(options, value),
  );
  const [position, setPosition] = useState<SelectPosition>({
    top: 0,
    left: 0,
    width: 0,
    maxHeight: MIN_MENU_HEIGHT,
    placement: "below",
    ready: false,
  });
  const typeaheadRef = useRef("");
  const typeaheadTimeoutRef = useRef<number | undefined>(undefined);

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    const menu = menuRef.current;
    if (trigger === null || menu === null) return;
    const rect = trigger.getBoundingClientRect();
    const menuHeight = Math.max(
      MIN_VISIBLE_MENU_HEIGHT,
      naturalMenuHeight(
        menu,
        Math.min(Math.max(MIN_MENU_HEIGHT, options.length * 38), 480),
      ),
    );
    const spaceBelow = Math.max(
      0,
      window.innerHeight - rect.bottom - VIEWPORT_PADDING,
    );
    const spaceAbove = Math.max(0, rect.top - VIEWPORT_PADDING);
    const placement =
      menuHeight > spaceBelow && spaceAbove > spaceBelow ? "above" : "below";
    const availableHeight = placement === "above" ? spaceAbove : spaceBelow;
    const maxHeight = Math.min(menuHeight, Math.max(1, availableHeight));
    const left = Math.min(
      Math.max(VIEWPORT_PADDING, rect.left),
      Math.max(
        VIEWPORT_PADDING,
        window.innerWidth - rect.width - VIEWPORT_PADDING,
      ),
    );
    const requestedTop =
      placement === "above"
        ? Math.max(
            VIEWPORT_PADDING,
            rect.top - Math.min(menuHeight, maxHeight) - MENU_GAP,
          )
        : rect.bottom + MENU_GAP;
    const top = Math.min(
      Math.max(VIEWPORT_PADDING, requestedTop),
      Math.max(
        VIEWPORT_PADDING,
        window.innerHeight - maxHeight - VIEWPORT_PADDING,
      ),
    );
    setPosition({
      top,
      left,
      width: rect.width,
      maxHeight,
      placement,
      ready: true,
    });
  }, [options.length]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (
        rootRef.current?.contains(target) ||
        menuRef.current?.contains(target)
      )
        return;
      setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
    const frame = window.requestAnimationFrame(updatePosition);
    const onViewportChange = () => updatePosition();
    window.addEventListener("resize", onViewportChange);
    window.addEventListener("scroll", onViewportChange, true);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("resize", onViewportChange);
      window.removeEventListener("scroll", onViewportChange, true);
    };
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) setPosition((current) => ({ ...current, ready: false }));
  }, [open]);

  useEffect(
    () => () => {
      if (typeaheadTimeoutRef.current !== undefined) {
        window.clearTimeout(typeaheadTimeoutRef.current);
      }
    },
    [],
  );

  const close = useCallback(() => {
    setOpen(false);
    triggerRef.current?.focus();
  }, []);

  const choose = useCallback(
    (index: number) => {
      const option = options[index];
      if (option === undefined || option.disabled) return;
      onChange(option.value);
      close();
    },
    [close, onChange, options],
  );

  function moveActive(direction: 1 | -1) {
    setActiveIndex((current) => nextEnabledIndex(options, current, direction));
  }

  function searchByCharacter(key: string) {
    const character = key.toLocaleLowerCase();
    const currentBuffer = typeaheadRef.current;
    const repeatedCharacter =
      currentBuffer !== "" &&
      Array.from(currentBuffer).every((part) => part === character);
    const query = repeatedCharacter
      ? character
      : `${currentBuffer}${character}`;
    const currentIndex = open ? activeIndex : selectedIndex(options, value);
    const currentText = optionText(options[currentIndex]?.label)
      .trimStart()
      .toLocaleLowerCase();

    function findMatch(search: string, startIndex: number): number {
      for (let offset = 1; offset <= options.length; offset += 1) {
        const index = (startIndex + offset + options.length) % options.length;
        const option = options[index];
        const text = optionText(option?.label).trimStart().toLocaleLowerCase();
        if (!option?.disabled && text.startsWith(search)) return index;
      }
      return -1;
    }

    let nextIndex = repeatedCharacter
      ? findMatch(character, currentIndex)
      : currentBuffer !== "" && currentText.startsWith(query)
        ? currentIndex
        : findMatch(query, -1);
    let nextBuffer = query;
    if (nextIndex === -1 && query !== character) {
      nextIndex = findMatch(character, -1);
      nextBuffer = character;
    }

    if (typeaheadTimeoutRef.current !== undefined) {
      window.clearTimeout(typeaheadTimeoutRef.current);
    }
    if (nextIndex === -1) {
      typeaheadRef.current = "";
      typeaheadTimeoutRef.current = undefined;
      return;
    }

    typeaheadRef.current = nextBuffer;
    typeaheadTimeoutRef.current = window.setTimeout(() => {
      typeaheadRef.current = "";
      typeaheadTimeoutRef.current = undefined;
    }, TYPEAHEAD_RESET_MS);
    setActiveIndex(nextIndex);
    setOpen(true);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    const key = event.key;
    if (
      key.length === 1 &&
      key !== " " &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey
    ) {
      event.preventDefault();
      searchByCharacter(key);
      return;
    }
    if (!open) {
      if (!["ArrowDown", "ArrowUp", "Home", "End", "Enter", " "].includes(key))
        return;
      event.preventDefault();
      setActiveIndex(
        key === "Home" || key === "ArrowUp"
          ? firstEnabledIndex(options)
          : key === "End"
            ? lastEnabledIndex(options)
            : selectedIndex(options, value),
      );
      setOpen(true);
      return;
    }
    if (key === "ArrowDown" || key === "ArrowUp") {
      event.preventDefault();
      moveActive(key === "ArrowDown" ? 1 : -1);
    } else if (key === "Home" || key === "End") {
      event.preventDefault();
      setActiveIndex(
        key === "Home" ? firstEnabledIndex(options) : lastEnabledIndex(options),
      );
    } else if (key === "Enter" || key === " ") {
      event.preventDefault();
      choose(activeIndex);
    } else if (key === "Tab") {
      const activeOption = options[activeIndex];
      if (activeOption === undefined || activeOption.disabled) {
        close();
      } else {
        choose(activeIndex);
      }
    } else if (key === "Escape") {
      event.preventDefault();
      close();
    }
  }

  const activeOptionId =
    activeIndex >= 0 && options[activeIndex] !== undefined
      ? optionId(selectId, options[activeIndex]!.value)
      : undefined;

  useLayoutEffect(() => {
    if (!open || activeOptionId === undefined) return;
    const activeOption = document.getElementById(activeOptionId);
    if (typeof activeOption?.scrollIntoView === "function") {
      activeOption.scrollIntoView({ block: "nearest" });
    }
  }, [activeOptionId, open]);

  const selected = options.find((option) => option.value === value);
  const selectedLabel = selected?.label ?? value;

  const menu = open
    ? createPortal(
        <div
          id={listboxId}
          ref={menuRef}
          className="aip-select-menu"
          role="listbox"
          aria-labelledby={labelId}
          data-placement={position.placement}
          style={{
            top: position.top,
            left: position.left,
            width: position.width,
            maxHeight: position.maxHeight,
            visibility: position.ready ? "visible" : "hidden",
          }}
        >
          {options.map((option, index) => (
            <div
              key={option.value}
              id={optionId(selectId, option.value)}
              className="aip-select-option"
              role="option"
              aria-selected={option.value === value}
              aria-disabled={option.disabled || undefined}
              data-active={index === activeIndex || undefined}
              data-value={option.value}
              onMouseDown={(event) => event.preventDefault()}
              onMouseEnter={() => {
                if (!option.disabled) setActiveIndex(index);
              }}
              onClick={() => choose(index)}
            >
              {option.label}
            </div>
          ))}
        </div>,
        document.body,
      )
    : null;

  return (
    <label ref={rootRef} className="aip-select" data-aip-select={selectId}>
      <span id={labelId} className="aip-select-label">
        {label}
      </span>
      <button
        id={`${selectId}-trigger`}
        ref={triggerRef}
        type="button"
        role="combobox"
        className="aip-select-trigger"
        aria-haspopup="listbox"
        aria-controls={listboxId}
        aria-owns={open ? listboxId : undefined}
        aria-expanded={open}
        aria-labelledby={labelId}
        aria-describedby={description ? descriptionId : undefined}
        aria-activedescendant={open ? activeOptionId : undefined}
        data-value={value}
        disabled={disabled}
        onClick={() => {
          if (open) {
            close();
          } else {
            setActiveIndex(selectedIndex(options, value));
            setOpen(true);
          }
        }}
        onKeyDown={handleKeyDown}
      >
        <span>{selectedLabel}</span>
        <span className="aip-select-chevron" aria-hidden="true">
          ▾
        </span>
      </button>
      {description ? (
        <span id={descriptionId} className="aip-select-description">
          {description}
        </span>
      ) : null}
      {menu}
    </label>
  );
}

export function FilePicker({
  id,
  label,
  accept,
  buttonLabel = "Escolher arquivo",
  description,
  disabled = false,
  onChange,
}: FilePickerProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const labelId = `${id}-label`;
  const inputId = `${id}-input`;
  const filenameId = `${id}-filename`;
  const descriptionId = `${id}-description`;
  const [fileName, setFileName] = useState("");

  return (
    <div className="aip-file-picker" data-aip-file-picker={id}>
      <span id={labelId} className="aip-file-picker-label">
        {label}
      </span>
      <div className="aip-file-picker-row">
        <button
          type="button"
          className="aip-file-picker-action"
          disabled={disabled}
          aria-controls={inputId}
          aria-describedby={
            description ? `${filenameId} ${descriptionId}` : filenameId
          }
          onClick={() => inputRef.current?.click()}
        >
          {buttonLabel}
        </button>
        <span
          id={filenameId}
          className="aip-file-picker-name readable-helper"
          aria-live="polite"
        >
          {fileName || "Nenhum arquivo selecionado"}
        </span>
      </div>
      <input
        ref={inputRef}
        id={inputId}
        className="visually-hidden"
        type="file"
        accept={accept}
        aria-labelledby={labelId}
        aria-describedby={
          description ? `${filenameId} ${descriptionId}` : filenameId
        }
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          setFileName(file?.name ?? "");
          onChange(file);
          event.currentTarget.value = "";
        }}
      />
      {description ? (
        <span id={descriptionId} className="aip-file-picker-description">
          {description}
        </span>
      ) : null}
    </div>
  );
}

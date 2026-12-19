import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  computeMenuCoords,
  findFirstEnabledIndex,
  type MenuCoords,
  OPEN_KEYS,
  optionRowClass,
  resolveNavigationIndex,
  resolvePortalContainer,
  type SelectOption,
} from "./borderlessSelectUtils";
import { ChevronIcon } from "./Icons";

export type { SelectOption };

export interface BorderlessSelectProps {
  readonly ariaLabel: string;
  readonly value: string;
  readonly options: readonly SelectOption[];
  readonly placeholder?: string;
  readonly disabled?: boolean;
  readonly title?: string;
  readonly testId?: string;
  readonly className?: string;
  readonly menuAlign?: "left" | "right";
  readonly menuClassName?: string;
  readonly onChange: (value: string) => void;
}

export function BorderlessSelect(props: BorderlessSelectProps) {
  const {
    ariaLabel,
    value,
    options,
    placeholder = "请选择",
    disabled = false,
    className = "",
    menuAlign = "left",
    menuClassName = "",
    onChange,
  } = props;

  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<MenuCoords>(() =>
    computeMenuCoords(null, options.length, menuAlign),
  );
  const [activeIndex, setActiveIndex] = useState(-1);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const listId = useId();
  const isOpen = open && !disabled;

  const closeMenu = useCallback(() => {
    setOpen(false);
  }, []);

  const syncPosition = useCallback(() => {
    setCoords(computeMenuCoords(triggerRef.current, options.length, menuAlign));
  }, [options.length, menuAlign]);

  useEffect(() => {
    if (disabled && open) setOpen(false);
  }, [disabled, open]);

  useLayoutEffect(() => {
    if (!isOpen) return;
    syncPosition();
    const onScroll = (event: Event): void => {
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) return;
      syncPosition();
    };
    window.addEventListener("resize", syncPosition);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("resize", syncPosition);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [isOpen, syncPosition]);

  useEffect(() => {
    if (!isOpen) return;
    const onPointerDown = (event: PointerEvent): void => {
      if (!(event.target instanceof Node)) return;
      const inTrigger = rootRef.current?.contains(event.target) ?? false;
      const inMenu = menuRef.current?.contains(event.target) ?? false;
      if (!inTrigger && !inMenu) setOpen(false);
    };
    const onKeyDownCapture = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
      if (rootRef.current?.closest("[hidden], [inert], .hidden")) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      setOpen(false);
      triggerRef.current?.focus();
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDownCapture, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDownCapture, true);
    };
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen || activeIndex < 0) return;
    const activeEl = menuRef.current?.querySelector<HTMLElement>(
      `[data-option-index="${activeIndex}"]`,
    );
    activeEl?.scrollIntoView?.({ block: "nearest" });
  }, [isOpen, activeIndex]);

  const openMenu = (): void => {
    if (disabled) return;
    syncPosition();
    const currentIdx = options.findIndex((opt) => opt.value === value && !opt.disabled);
    setActiveIndex(currentIdx >= 0 ? currentIdx : findFirstEnabledIndex(options));
    setOpen(true);
  };

  const commitOption = (opt: SelectOption): void => {
    if (disabled || opt.disabled) return;
    setOpen(false);
    onChange(opt.value);
    triggerRef.current?.focus();
  };

  const handleOpenKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    const navIndex = resolveNavigationIndex(event.key, options, activeIndex);
    if (navIndex !== null) {
      event.preventDefault();
      setActiveIndex(navIndex);
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      const target = options[activeIndex];
      if (target) commitOption(target);
      return;
    }
    if (event.key === "Tab") setOpen(false);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (disabled) return;
    if (isOpen) {
      handleOpenKeyDown(event);
      return;
    }
    if (OPEN_KEYS.has(event.key)) {
      event.preventDefault();
      openMenu();
    }
  };

  const optionId = (idx: number): string => `${listId}-opt-${idx}`;
  const selectedOption = options.find((opt) => opt.value === value);
  const displayLabel = selectedOption?.label ?? placeholder;
  const activeDescendant = isOpen && activeIndex >= 0 ? optionId(activeIndex) : undefined;
  const portalTarget = isOpen ? resolvePortalContainer(triggerRef.current) : null;

  return (
    <div ref={rootRef} className="relative inline-flex max-w-full">
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        aria-controls={isOpen ? listId : undefined}
        aria-activedescendant={activeDescendant}
        aria-label={ariaLabel}
        data-borderless-select="true"
        data-value={value}
        data-testid={props.testId}
        title={props.title}
        disabled={disabled}
        onClick={() => (isOpen ? closeMenu() : openMenu())}
        onKeyDown={handleKeyDown}
        className={`ui-transition inline-flex min-w-0 items-center justify-between gap-1.5 rounded-lg border-0 text-left disabled:cursor-not-allowed disabled:opacity-45 ${className}`}
      >
        <span className="min-w-0 truncate">{displayLabel}</span>
        <ChevronIcon
          className={`h-3 w-3 shrink-0 text-[var(--text-muted)] transition-transform duration-150 ${
            isOpen ? "-rotate-90" : "rotate-90"
          }`}
        />
      </button>

      {isOpen &&
        portalTarget &&
        createPortal(
          <div
            ref={menuRef}
            id={listId}
            role="listbox"
            aria-label={ariaLabel}
            data-borderless-menu="true"
            data-placement={coords.flipUp ? "top" : "bottom"}
            style={coords.style}
            className={`z-[120] overflow-y-auto rounded-xl bg-[var(--bg-elevated)] p-1 text-left [box-shadow:var(--shadow-popover)] ${menuClassName}`}
          >
            {options.map((opt, idx) => {
              const isSelected = opt.value === value;
              const isActive = idx === activeIndex;
              return (
                <button
                  key={opt.value}
                  id={optionId(idx)}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  data-option-index={idx}
                  data-option-value={opt.value}
                  disabled={disabled || opt.disabled}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => commitOption(opt)}
                  className={`ui-transition flex w-full items-center justify-between gap-2 rounded-lg border-0 px-2.5 py-1.5 text-left text-xs disabled:cursor-not-allowed disabled:opacity-40 ${optionRowClass(isSelected, isActive)}`}
                >
                  <span className="truncate">{opt.label}</span>
                  {isSelected && (
                    <span
                      aria-hidden="true"
                      className="shrink-0 text-2xs text-[var(--state-running)]"
                    >
                      ✓
                    </span>
                  )}
                </button>
              );
            })}
          </div>,
          portalTarget,
        )}
    </div>
  );
}

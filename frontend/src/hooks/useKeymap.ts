import { type RefObject, useEffect, useRef } from "react";

type Handler = (event: KeyboardEvent) => boolean;
const bindings: { priority: number; handle: Handler }[] = [];

interface KeyState {
  readonly keyCode?: number;
  readonly isComposing?: boolean;
  readonly defaultPrevented?: boolean;
  readonly nativeEvent?: KeyState;
}

export function isImeComposingKeyEvent(event: KeyState, composing = false): boolean {
  const native = event.nativeEvent ?? event;
  return Boolean(
    composing ||
      event.defaultPrevented ||
      native.isComposing ||
      native.keyCode === 229 ||
      event.keyCode === 229,
  );
}

export function guardFormEnter(event: import("react").KeyboardEvent) {
  if (event.key === "Enter" && isImeComposingKeyEvent(event)) event.preventDefault();
}

function dispatch(event: KeyboardEvent) {
  if (isImeComposingKeyEvent(event)) return;
  if (document.querySelector("dialog[open], [data-security-modal]")) return;
  for (const binding of bindings) {
    if (binding.handle(event)) return;
  }
}

// 同层按打开顺序后进先出。更新回调不改变栈序。
export function useKeymap(priority: number, handle: Handler, enabled = true) {
  const current = useRef(handle);
  current.current = handle;
  useEffect(() => {
    if (!enabled) return;
    const binding = { priority, handle: (event: KeyboardEvent) => current.current(event) };
    if (!bindings.length) window.addEventListener("keydown", dispatch);
    bindings.unshift(binding);
    bindings.sort((a, b) => b.priority - a.priority);
    return () => {
      bindings.splice(bindings.indexOf(binding), 1);
      if (!bindings.length) window.removeEventListener("keydown", dispatch);
    };
  }, [priority, enabled]);
}

export function useEscapeLayer(
  open: boolean,
  close: () => void,
  root?: RefObject<HTMLElement | null>,
  priority = 2,
) {
  useKeymap(
    priority,
    (event) => {
      if (event.key !== "Escape") return false;
      if (root && (!root.current || root.current.closest("[hidden], [inert], .hidden")))
        return false;
      event.preventDefault();
      close();
      return true;
    },
    open,
  );
}

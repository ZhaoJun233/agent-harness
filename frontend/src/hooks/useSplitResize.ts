import {
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

export interface UseSplitResizeOptions {
  readonly axis: "col" | "row";
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly invert?: boolean;
  readonly getScale?: () => number;
  readonly snapCollapseThreshold?: number;
  readonly step?: number;
  readonly onCommit: (nextValue: number) => void;
  readonly onSnapCollapse?: () => void;
  readonly onReset?: () => void;
}

interface DragSession {
  readonly pointerId: number;
  readonly target: HTMLElement;
  readonly startPos: number;
  readonly startValue: number;
  readonly scale: number;
  readonly isRatio: boolean;
  lastPos: number;
  moved: boolean;
}

const COL_DIRS: Readonly<Record<string, number>> = { ArrowLeft: -1, ArrowRight: 1 };
const ROW_DIRS: Readonly<Record<string, number>> = { ArrowUp: -1, ArrowDown: 1 };

const roundVal = (value: number, min: number, max: number, isRatio: boolean): number => {
  const bounded = Math.min(Math.max(min, max), Math.max(min, value));
  return isRatio ? Math.round(bounded * 10000) / 10000 : Math.round(bounded);
};

export function computeNextDragState(
  rawValue: number,
  bounds: {
    readonly min: number;
    readonly max: number;
    readonly snapThreshold?: number;
    readonly isRatio: boolean;
  },
): { readonly clamped: number; readonly isSnapped: boolean } {
  const isSnapped = bounds.snapThreshold !== undefined && rawValue < bounds.snapThreshold;
  return { clamped: roundVal(rawValue, bounds.min, bounds.max, bounds.isRatio), isSnapped };
}

function computeSessionState(session: DragSession, clientPos: number, cur: UseSplitResizeOptions) {
  const delta = clientPos - session.startPos;
  const raw = session.startValue + (cur.invert ? -delta : delta) / session.scale;
  return computeNextDragState(raw, {
    min: cur.min,
    max: cur.max,
    snapThreshold: cur.snapCollapseThreshold,
    isRatio: session.isRatio,
  });
}

function finishSessionRelease(
  session: DragSession,
  finalPos: number,
  cur: UseSplitResizeOptions,
): void {
  const next = computeSessionState(session, finalPos, cur);
  if (next.isSnapped && cur.onSnapCollapse) cur.onSnapCollapse();
  else cur.onCommit(next.clamped);
}

function applyKeyboardResize(e: ReactKeyboardEvent<HTMLElement>, cur: UseSplitResizeOptions): void {
  const isRatio = cur.getScale !== undefined || cur.max <= 1;
  if (e.key === "Home" || e.key === "End") {
    e.preventDefault();
    cur.onCommit(roundVal(e.key === "Home" ? cur.min : cur.max, cur.min, cur.max, isRatio));
    return;
  }
  const dir = (cur.axis === "col" ? COL_DIRS : ROW_DIRS)[e.key];
  if (dir === undefined) return;
  const step = cur.step ?? 16;
  const delta = dir * (e.shiftKey ? step * 2 : step) * (cur.invert ? -1 : 1);
  e.preventDefault();
  cur.onCommit(roundVal(cur.value + delta, cur.min, cur.max, isRatio));
}

function manageCapture(target: HTMLElement, pointerId: number, action: "set" | "release"): void {
  try {
    if (action === "set") target.setPointerCapture?.(pointerId);
    else if (target.hasPointerCapture?.(pointerId)) target.releasePointerCapture(pointerId);
  } catch {
    // 忽略测试环境合成事件或已释放指针异常
  }
}

export function useSplitResize(opts: UseSplitResizeOptions) {
  const [dragging, setDragging] = useState(false);
  const [liveValue, setLiveValue] = useState<number | null>(null);
  const [snappedCollapsed, setSnappedCollapsed] = useState(false);
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const dragRef = useRef<DragSession | null>(null);
  const rafRef = useRef<number | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);

  const stopSession = useCallback((): DragSession | null => {
    const session = dragRef.current;
    if (!session) return null;
    dragRef.current = null;
    if (rafRef.current !== null && typeof cancelAnimationFrame === "function")
      cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
    cleanupRef.current?.();
    cleanupRef.current = null;
    manageCapture(session.target, session.pointerId, "release");
    if (typeof document !== "undefined") delete document.documentElement.dataset.resizing;
    setDragging(false);
    setLiveValue(null);
    setSnappedCollapsed(false);
    return session;
  }, []);

  useEffect(() => () => void stopSession(), [stopSession]);

  const flushPreview = useCallback((session: DragSession): void => {
    const next = computeSessionState(session, session.lastPos, optsRef.current);
    setLiveValue(next.clamped);
    setSnappedCollapsed(next.isSnapped);
  }, []);

  const processMove = useCallback(
    (ev: PointerEvent): void => {
      const active = dragRef.current;
      if (!active || ev.pointerId !== active.pointerId) return;
      const pos = optsRef.current.axis === "col" ? ev.clientX : ev.clientY;
      if (pos !== active.lastPos) active.moved = true;
      active.lastPos = pos;
      if (rafRef.current !== null) return;
      if (typeof requestAnimationFrame !== "function") {
        flushPreview(active);
        return;
      }
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        if (dragRef.current) flushPreview(dragRef.current);
      });
    },
    [flushPreview],
  );

  const processUp = useCallback(
    (ev: PointerEvent): void => {
      const active = dragRef.current;
      if (!active || ev.pointerId !== active.pointerId) return;
      const finalPos = optsRef.current.axis === "col" ? ev.clientX : ev.clientY;
      if (finalPos !== active.startPos) active.moved = true;
      const finished = stopSession();
      if (finished?.moved) finishSessionRelease(finished, finalPos, optsRef.current);
    },
    [stopSession],
  );

  const processCancel = useCallback(
    (ev: Event): void => {
      if (!(ev instanceof PointerEvent) || dragRef.current?.pointerId === ev.pointerId)
        stopSession();
    },
    [stopSession],
  );

  const handlePointerDown = useCallback(
    (e: ReactPointerEvent<HTMLElement>): void => {
      if (e.button !== 0) return;
      e.preventDefault();
      stopSession();
      const cur = optsRef.current;
      const startPos = cur.axis === "col" ? e.clientX : e.clientY;
      const scale = cur.getScale?.();
      dragRef.current = {
        pointerId: e.pointerId,
        target: e.currentTarget,
        startPos,
        startValue: cur.value,
        scale: scale && scale > 0 ? scale : 1,
        isRatio: cur.getScale !== undefined || cur.max <= 1,
        lastPos: startPos,
        moved: false,
      };
      manageCapture(e.currentTarget, e.pointerId, "set");
      document.documentElement.dataset.resizing = cur.axis;
      setDragging(true);
      setLiveValue(cur.value);
      setSnappedCollapsed(false);
      const pairs: readonly [string, EventListener][] = [
        ["pointermove", processMove as EventListener],
        ["pointerup", processUp as EventListener],
        ["pointercancel", processCancel],
        ["blur", processCancel],
      ];
      for (const [ev, fn] of pairs) window.addEventListener(ev, fn);
      cleanupRef.current = () => {
        for (const [ev, fn] of pairs) window.removeEventListener(ev, fn);
      };
    },
    [processCancel, processMove, processUp, stopSession],
  );

  const handleDoubleClick = useCallback((): void => optsRef.current.onReset?.(), []);
  const handleKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLElement>): void => applyKeyboardResize(e, optsRef.current),
    [],
  );

  return {
    dragging,
    liveValue,
    snappedCollapsed,
    handlePointerDown,
    handleDoubleClick,
    handleKeyDown,
  };
}

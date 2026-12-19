import { useEffect, useLayoutEffect, useRef } from "react";

export function useTimelineScrollAnchor(opts: {
  readonly goalId: string | null;
  readonly windowTailSeq: number;
  readonly itemCount: number;
  readonly verdictsLen: number;
  readonly prependCount: number;
  readonly hasNewerGap: boolean;
  readonly loadingHistory: boolean;
  readonly jumpToLatestCount: number;
}) {
  const {
    goalId,
    windowTailSeq,
    itemCount,
    verdictsLen,
    prependCount,
    hasNewerGap,
    loadingHistory,
    jumpToLatestCount,
  } = opts;
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const lastRef = useRef({
    goalId,
    windowTailSeq: 0,
    verdictsLen: 0,
    prependCount,
    jumpToLatestCount,
    prevHeight: 0,
  });

  useLayoutEffect(() => {
    const prev = lastRef.current;
    const container = scrollRef.current;
    if (prependCount > prev.prependCount && container) {
      const delta = container.scrollHeight - prev.prevHeight;
      if (delta > 0) container.scrollTop += delta;
    }
    prev.prependCount = prependCount;
    prev.prevHeight = container?.scrollHeight ?? 0;
  }, [prependCount]);

  useEffect(() => {
    const prev = lastRef.current;
    const goalChanged = prev.goalId !== goalId;
    const jumpedToLatest = jumpToLatestCount > prev.jumpToLatestCount;
    const appendedLive =
      !hasNewerGap &&
      !loadingHistory &&
      (windowTailSeq > prev.windowTailSeq || verdictsLen > prev.verdictsLen);
    prev.goalId = goalId;
    prev.windowTailSeq = windowTailSeq;
    prev.verdictsLen = verdictsLen;
    prev.jumpToLatestCount = jumpToLatestCount;
    if ((goalChanged || jumpedToLatest || appendedLive) && itemCount > 0) {
      bottomRef.current?.scrollIntoView({ block: "end" });
    }
  }, [
    goalId,
    hasNewerGap,
    itemCount,
    jumpToLatestCount,
    loadingHistory,
    verdictsLen,
    windowTailSeq,
  ]);

  const captureScrollHeight = (): void => {
    lastRef.current.prevHeight = scrollRef.current?.scrollHeight ?? 0;
  };
  return { scrollRef, bottomRef, captureScrollHeight };
}

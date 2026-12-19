import { mergeTranscriptEvents } from "../services/transcriptWs";
import type { TranscriptEvent } from "../types/agentOs";
import type { WsConnectionState } from "../types/protocol";

export const TRANSCRIPT_TAIL_LIMIT = 200;
export const TRANSCRIPT_PAGE_LIMIT = 200;
const TRANSCRIPT_WINDOW_LIMIT = 600;
const INITIAL_RETRY_BASE_MS = 500;
const INITIAL_RETRY_MAX_MS = 8000;

export interface TranscriptSnapshot {
  readonly transcript: readonly TranscriptEvent[];
  readonly transcriptStatus: WsConnectionState;
  readonly oldestSeq: number | null;
  readonly newestSeq: number | null;
  readonly hasMoreHistory: boolean;
  readonly hasNewerGap: boolean;
  readonly missedLiveCount: number;
  readonly loadingHistory: boolean;
  readonly historyError: string | null;
  readonly prependCount: number;
  readonly jumpToLatestCount: number;
}

export const EMPTY_TRANSCRIPT_SNAPSHOT: TranscriptSnapshot = {
  transcript: [],
  transcriptStatus: "closed",
  oldestSeq: null,
  newestSeq: null,
  hasMoreHistory: false,
  hasNewerGap: false,
  missedLiveCount: 0,
  loadingHistory: false,
  historyError: null,
  prependCount: 0,
  jumpToLatestCount: 0,
};

export function computeRetryDelay(attempt: number): number {
  return Math.min(INITIAL_RETRY_MAX_MS, INITIAL_RETRY_BASE_MS * 2 ** Math.min(attempt, 4));
}

export function applyTranscriptWindow(
  events: readonly TranscriptEvent[],
  keep: "tail" | "head",
): readonly TranscriptEvent[] {
  if (events.length <= TRANSCRIPT_WINDOW_LIMIT) return events;
  return keep === "tail"
    ? events.slice(-TRANSCRIPT_WINDOW_LIMIT)
    : events.slice(0, TRANSCRIPT_WINDOW_LIMIT);
}

// Keep only the potentially visible prefix; compact ordered seqs into a cursor.
export class HistoryLiveBuffer {
  private readonly prefix = new Map<number, TranscriptEvent>();
  private readonly pending = new Set<number>();
  private contiguous: number;
  private visible: number;

  constructor(private readonly baseTail: number) {
    this.contiguous = this.visible = baseTail;
  }

  record(event: TranscriptEvent, inHistory: boolean) {
    const { seq } = event;
    if (seq <= this.contiguous || this.pending.has(seq)) return;
    this.pending.add(seq);
    while (this.pending.delete(this.contiguous + 1)) this.contiguous++;
    if (!inHistory && seq <= this.baseTail + TRANSCRIPT_WINDOW_LIMIT) {
      this.prefix.set(seq, event);
    }
  }

  appendTo(rows: readonly TranscriptEvent[]) {
    const result = [...rows];
    for (let seq = this.baseTail + 1; result.length < TRANSCRIPT_WINDOW_LIMIT; seq++) {
      const event = this.prefix.get(seq);
      if (!event) break;
      result.push(event);
      this.visible = seq;
    }
    this.prefix.clear();
    return result;
  }

  get missed() {
    return this.contiguous - this.visible + this.pending.size;
  }
}

export function applyLiveTranscriptEvent(
  snapshot: TranscriptSnapshot,
  event: TranscriptEvent,
  reachedStart: boolean,
  live: HistoryLiveBuffer | null,
): { readonly patch: Partial<TranscriptSnapshot>; readonly resetReachedStart: boolean } {
  const prevNewest = snapshot.newestSeq ?? 0;
  const nextNewest = Math.max(prevNewest, event.seq);
  live?.record(event, snapshot.hasNewerGap);
  if (snapshot.hasNewerGap) {
    return {
      resetReachedStart: false,
      patch: {
        newestSeq: nextNewest,
        missedLiveCount: live?.missed ?? snapshot.missedLiveCount,
      },
    };
  }
  const merged = mergeTranscriptEvents(snapshot.transcript, [event]);
  const bounded = applyTranscriptWindow(merged, "tail");
  const oldestSeq = bounded[0]?.seq ?? snapshot.oldestSeq;
  const trimmedOlder = bounded.length < merged.length;
  const effectiveReachedStart = trimmedOlder ? false : reachedStart;
  return {
    resetReachedStart: trimmedOlder,
    patch: {
      transcript: bounded,
      oldestSeq,
      newestSeq: nextNewest,
      hasMoreHistory:
        trimmedOlder || (!effectiveReachedStart && oldestSeq !== null && oldestSeq > 1),
    },
  };
}

export function mergeOlderTranscriptPage(opts: {
  readonly snapshot: TranscriptSnapshot;
  readonly older: readonly TranscriptEvent[];
  readonly baseTranscript: readonly TranscriptEvent[];
  readonly cursor: number;
  readonly live: HistoryLiveBuffer;
}): Partial<TranscriptSnapshot> {
  const { snapshot, older, baseTranscript, cursor, live } = opts;
  const merged = mergeTranscriptEvents(older, baseTranscript);
  const head = applyTranscriptWindow(merged, "head");
  const bounded = snapshot.hasNewerGap ? head : live.appendTo(head);
  const nextOldest = bounded[0]?.seq ?? cursor;
  const boundedTail = bounded.at(-1)?.seq ?? 0;
  const highWatermark = Math.max(snapshot.newestSeq ?? 0, merged.at(-1)?.seq ?? 0);
  const trimmedTail = bounded.length < merged.length || boundedTail < highWatermark;
  const hasNewerGap = snapshot.hasNewerGap || trimmedTail;
  const missedLiveCount = live.missed;
  return {
    transcript: bounded,
    oldestSeq: nextOldest,
    newestSeq: highWatermark,
    hasMoreHistory: nextOldest > 1,
    hasNewerGap,
    missedLiveCount,
    loadingHistory: false,
    historyError: null,
    prependCount: snapshot.prependCount + 1,
  };
}

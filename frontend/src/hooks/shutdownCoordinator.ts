import { z } from "zod";
import { createTransport } from "../services/apiTransport";

export const REQUEST_CLOSE_EVENT = "lockbay://request-close";

const count = z.number().int().nonnegative();
const FailureItemSchema = z.object({
  workspace_id: z.string(),
  target_id: z.string(),
  reason: z.string(),
});
const counters = {
  stopped_goals: count,
  stopped_slots: count,
  failed: z.array(FailureItemSchema),
  remaining: count,
};
const ShutdownActiveResponseSchema = z.object({
  can_exit: z.boolean(),
  all_stopped: z.boolean(),
  ...counters,
  workspaces: z.array(z.object({ workspace_id: z.string(), ...counters })),
});

export type ShutdownActiveResponse = z.infer<typeof ShutdownActiveResponseSchema>;
export interface ShutdownFailureState {
  readonly message: string;
  readonly remaining: number | null;
  readonly failures: readonly {
    readonly workspaceId: string | null;
    readonly targetId: string | null;
    readonly reason: string;
  }[];
}
interface CoordinatedShutdownDeps {
  readonly isBusy: () => boolean;
  readonly setBusy: (busy: boolean) => void;
  readonly stopActive: () => Promise<ShutdownActiveResponse>;
  readonly onFailure: (failure: ShutdownFailureState) => void;
  readonly onClearFailure: () => void;
  readonly destroyWindow: (() => Promise<void>) | null;
  readonly onError?: (err: unknown) => void;
  readonly onResetModal: () => void;
}

type FailureDetail = ShutdownFailureState["failures"][number];

function collectFailures(result: ShutdownActiveResponse): readonly FailureDetail[] {
  const details: FailureDetail[] = [];
  const seen = new Set<string>();
  const push = (d: FailureDetail): void => {
    const key = `${d.workspaceId ?? ""}|${d.targetId ?? ""}|${d.reason}`;
    if (!seen.has(key) && seen.add(key)) details.push(d);
  };
  for (const ws of result.workspaces) {
    for (const item of ws.failed)
      push({ workspaceId: item.workspace_id, targetId: item.target_id, reason: item.reason });
    if (ws.failed.length === 0 && ws.remaining > 0)
      push({ workspaceId: ws.workspace_id, targetId: null, reason: `仍有 ${ws.remaining} 项活跃` });
  }
  for (const item of result.failed)
    push({ workspaceId: item.workspace_id, targetId: item.target_id, reason: item.reason });
  return details;
}

function toPartialFailure(res: ShutdownActiveResponse): ShutdownFailureState | null {
  const failures = collectFailures(res);
  const wsRem = res.workspaces.reduce((sum, ws) => sum + ws.remaining, 0);
  const remaining = Math.max(res.remaining, wsRem);
  if (res.can_exit && res.all_stopped && failures.length === 0 && remaining === 0) return null;
  const reason =
    remaining > 0
      ? `仍有 ${remaining} 个活跃任务未能停止`
      : failures.length > 0
        ? `部分工作区停止失败（${failures.length} 项）`
        : "后端未确认全部活跃任务已停止";
  return { message: `${reason}，请重试停止或显式强制退出。`, remaining, failures };
}

export function requestShutdownActive(baseUrl: string, timeoutMs = 30_000) {
  const transport = createTransport(baseUrl);
  return transport.post(
    "/api/agent-os/shutdown-active",
    ShutdownActiveResponseSchema,
    undefined,
    timeoutMs,
  );
}

/** 协调停机：仅当 can_exit 为 true 且无失败/剩余项时放行退出，否则留窗暴露逐工作区明细。 */
export async function runCoordinatedShutdown(deps: CoordinatedShutdownDeps): Promise<boolean> {
  if (deps.isBusy()) return false;
  deps.setBusy(true);
  deps.onClearFailure();
  const stopWithError = (err: unknown, failure?: ShutdownFailureState): false => {
    if (failure) deps.onFailure(failure);
    if (err !== undefined) deps.onError?.(err);
    deps.setBusy(false);
    return false;
  };
  try {
    const failure = toPartialFailure(await deps.stopActive());
    if (failure) return stopWithError(undefined, failure);
  } catch (err) {
    const msg = err instanceof Error && err.message ? err.message : "停止活跃任务请求失败";
    const detail: FailureDetail = { workspaceId: null, targetId: null, reason: msg };
    return stopWithError(err, { message: msg, remaining: null, failures: [detail] });
  }
  if (!deps.destroyWindow) {
    deps.setBusy(false);
    deps.onResetModal();
    return true;
  }
  return deps.destroyWindow().then(
    () => true,
    (err) => stopWithError(err),
  );
}

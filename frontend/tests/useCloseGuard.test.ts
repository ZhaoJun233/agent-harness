import { describe, expect, it, vi } from "vitest";
import { runForceCloseFlow, shouldInterceptCloseRequest } from "../src/hooks/useCloseGuard";

describe("useCloseGuard helpers", () => {
  it("intercepts close when active or force-closing unless disposed", () => {
    expect(shouldInterceptCloseRequest(false, true, false)).toBe(true);
    expect(shouldInterceptCloseRequest(false, false, true)).toBe(true);
    expect(shouldInterceptCloseRequest(false, false, false)).toBe(false);
    expect(shouldInterceptCloseRequest(true, true, true)).toBe(false);
  });

  it("prevents concurrent re-entrant force close calls", async () => {
    let busy = false;
    let releaseStop: (() => void) | null = null;
    const stopWork = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseStop = resolve;
        }),
    );
    const destroyWindow = vi.fn(async () => {});

    const first = runForceCloseFlow({
      isBusy: () => busy,
      setBusy: (next) => {
        busy = next;
      },
      stopWork,
      destroyWindow,
      onResetModal: vi.fn(),
    });
    const second = await runForceCloseFlow({
      isBusy: () => busy,
      setBusy: (next) => {
        busy = next;
      },
      stopWork,
      destroyWindow,
      onResetModal: vi.fn(),
    });

    expect(second).toBe(false);
    expect(stopWork).toHaveBeenCalledTimes(1);
    if (releaseStop) (releaseStop as () => void)();
    expect(await first).toBe(true);
    expect(destroyWindow).toHaveBeenCalledTimes(1);
  });

  it("still attempts destroy when stopWork fails and resets busy on destroy error", async () => {
    let busy = false;
    const onError = vi.fn();
    const destroyWindow = vi.fn(async () => {
      throw new Error("destroy failed");
    });

    const result = await runForceCloseFlow({
      isBusy: () => busy,
      setBusy: (next) => {
        busy = next;
      },
      stopWork: async () => {
        throw new Error("stop failed");
      },
      destroyWindow,
      onError,
      onResetModal: vi.fn(),
    });

    expect(result).toBe(false);
    expect(destroyWindow).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(2);
    expect(busy).toBe(false);
  });
});

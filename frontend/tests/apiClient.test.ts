import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, createApiClient } from "../src/services/apiClient";

const VALID_WORKSPACE = {
  repo_root: "E:\\item\\myAgent",
  is_git_repo: true,
  branch: "main",
  head_commit: "abcdef1",
  recent_workspaces: ["E:\\item\\myAgent"],
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("apiClient", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("validates health fingerprint and classifies port conflicts vs transient errors", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    globalThis.fetch = fetchMock;
    const api = createApiClient("http://127.0.0.1:18420");

    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        status: "ok",
        app: "agent-harness",
        workspace: VALID_WORKSPACE,
        active_agents: 0,
        parent_pid: null,
      }),
    );
    const ok = await api.checkHealth();
    expect(ok.app).toBe("agent-harness");
    expect(ok.parent_pid).toBeNull();

    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        status: "ok",
        app: "agent-harness",
        workspace: VALID_WORKSPACE,
        active_agents: 0,
      }),
    );
    await expect(api.checkHealth()).rejects.toMatchObject({ code: "SCHEMA_ERROR" });

    fetchMock.mockResolvedValueOnce(jsonResponse({ status: "ok", app: "other-app" }));
    await expect(api.checkHealth()).rejects.toMatchObject({ code: "PORT_CONFLICT" });

    fetchMock.mockResolvedValueOnce(new Response("<html>404</html>", { status: 200 }));
    await expect(api.checkHealth()).rejects.toMatchObject({ code: "PORT_CONFLICT" });

    fetchMock.mockResolvedValueOnce(new Response("Not Found", { status: 404 }));
    await expect(api.checkHealth()).rejects.toMatchObject({ code: "PORT_CONFLICT" });

    fetchMock.mockResolvedValueOnce(new Response("Unavailable", { status: 503 }));
    await expect(api.checkHealth()).rejects.toMatchObject({ code: "INTERNAL_ERROR" });

    fetchMock.mockResolvedValueOnce(jsonResponse({ code: "GIT_ERROR", message: "git busy" }, 500));
    await expect(api.checkHealth()).rejects.toMatchObject({
      code: "GIT_ERROR",
      message: "git busy",
    });

    fetchMock.mockResolvedValueOnce(jsonResponse({ app: "agent-harness", status: "broken" }));
    await expect(api.checkHealth()).rejects.toMatchObject({ code: "SCHEMA_ERROR" });
  });

  it("sends X-Harness-Client, omits empty JSON body, and respects timeoutMs", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    globalThis.fetch = fetchMock;
    const api = createApiClient("http://127.0.0.1:18420");

    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        orchestrator_running: false,
        auto_fix_enabled: true,
        active_agent_ids: [],
      }),
    );
    await api.stopOrchestrator();
    const [, init] = fetchMock.mock.calls[0] ?? [];
    const headers = new Headers(init?.headers);
    expect(headers.get("X-Harness-Client")).toBe("desktop-ui");
    expect(init?.body).toBeUndefined();

    fetchMock.mockImplementationOnce(
      (_input, reqInit) =>
        new Promise((_resolve, reject) => {
          reqInit?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        }),
    );
    await expect(api.stopOrchestrator(15)).rejects.toBeInstanceOf(ApiError);
  });
});

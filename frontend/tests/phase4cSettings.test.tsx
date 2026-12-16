// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CloseConfirmModal } from "../src/components/CloseConfirmModal";
import { SettingsDiagnostics } from "../src/components/SettingsDiagnostics";
import { SettingsGeneral } from "../src/components/SettingsGeneral";
import { SettingsSecurity } from "../src/components/SettingsSecurity";
import { LAYOUT_PREFS_V2_KEY } from "../src/hooks/layoutPrefsSchema";
import { useCloseGuard } from "../src/hooks/useCloseGuard";
import { useDaemonDiagnostics } from "../src/hooks/useDaemonDiagnostics";
import { useLayoutPreferences } from "../src/hooks/useLayoutPreferences";
import { type SettingsEditor, useSettingsDefaults } from "../src/hooks/useSettingsDefaults";
import { useThemePreference } from "../src/hooks/useThemePreference";
import { DiagnosticsSchema, SimulationSchema } from "../src/types/settingsDefaults";

import { idleDiagnostics } from "./diagnosticsFixture";

const baseUrl = "http://localhost";
const snapshot = {
  ...idleDiagnostics,
  active_goals_count: 2,
  active_processes_count: 7,
};
const defaults = {
  schema_version: 1,
  version: 1,
  selected_preset_id: null,
  preset_defaults: {},
  default_permission_mode: "auto",
  workspace_reference_dirs: { a: Array.from({ length: 7 }, (_, i) => `/dir${i}`), b: ["/private"] },
};
let host: HTMLDivElement;
let root: Root;
let editor: SettingsEditor;
function Security() {
  editor = useSettingsDefaults(baseUrl, "a");
  return <SettingsSecurity workspace="A" baseUrl={baseUrl} editor={editor} />;
}
function General() {
  return <SettingsGeneral theme={useThemePreference()} layout={useLayoutPreferences()} />;
}
const closeListener = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ onCloseRequested: closeListener }),
}));
function Diagnostics() {
  const diagnostics = useDaemonDiagnostics(baseUrl, true);
  const guard = useCloseGuard(diagnostics.active, vi.fn(), vi.fn(), [], {
    dirtyTabCount: 0,
    diagnostics,
  });
  return (
    <>
      <SettingsDiagnostics baseUrl={baseUrl} diagnostics={diagnostics} />
      <CloseConfirmModal
        open={guard.closeConfirmOpen}
        busy={false}
        diagnostics={diagnostics}
        onCancel={guard.cancelClose}
        onConfirmForceClose={guard.confirmForceClose}
      />
    </>
  );
}
function button(name: string) {
  const el = Array.from(host.querySelectorAll("button")).find(
    (b) => b.getAttribute("aria-label") === name || b.textContent?.trim() === name,
  );
  if (!el) throw new Error(`Missing ${name}`);
  return el;
}
const click = (name: string) => act(async () => button(name).click());
const input = (label: string, value: string) =>
  act(async () => {
    const element = host.querySelector<HTMLInputElement>(`[aria-label="${label}"]`);
    if (!element) throw new Error("missing input");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  localStorage.clear();
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("renders server decisions without authorization or a policy check and discards stale command responses", async () => {
  let decision = "SAFE";
  const calls: unknown[] = [];
  let finish: (response: Response) => void = () => {};
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (init.method === "GET") return Response.json(defaults);
    calls.push([url, init.method, JSON.parse(String(init.body))]);
    if (decision === "delay")
      return new Promise<Response>((resolve) => {
        finish = resolve;
      });
    return Response.json({
      risk_level: decision,
      needs_context: decision === "NEEDS_CONTEXT",
      authorized: false,
      reason: "static reason",
    });
  });
  await act(async () => root.render(<Security />));
  const label = "输入待模拟判定命令";
  await input(label, "git status");
  for (const level of ["SAFE", "NEEDS_CONTEXT", "BLOCKED", "REQUIRES_APPROVAL"]) {
    decision = level;
    await click("模拟判定");
    const result = host.querySelector('[role="status"]');
    expect(result?.textContent).toContain(level);
    expect(result?.textContent).toContain("static reason");
    expect(result?.textContent).not.toContain("git status");
  }
  expect(calls).toEqual(
    Array(4).fill([
      `${baseUrl}/api/policy/simulate`,
      "POST",
      { ws_id: "a", permission_mode: "auto", command: "git status" },
    ]),
  );
  decision = "delay";
  await click("模拟判定");
  await input(label, "pwd");
  await act(async () =>
    finish(
      Response.json({
        risk_level: "SAFE",
        needs_context: false,
        authorized: false,
        reason: "old result",
      }),
    ),
  );
  expect(host.querySelector('[role="status"]')).toBeNull();
  expect(
    SimulationSchema.safeParse({
      risk_level: "SAFE",
      needs_context: false,
      authorized: true,
      reason: "bad",
    }).success,
  ).toBe(false);
});

it("validates absolute paths and caps at eight, then renders only server-normalized workspace directories", async () => {
  const send = vi.fn();
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    if (init.method === "GET") return Response.json(defaults);
    send(JSON.parse(String(init.body)));
    return Response.json({
      ...defaults,
      version: 2,
      workspace_reference_dirs: { a: ["/canonical"] },
    });
  });
  await act(async () => root.render(<Security />));
  const label = "新增工作区只读参考目录";
  await input(label, "relative");
  await click("+ 添加只读目录");
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("绝对路径");
  await input(label, "/docs");
  const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true });
  Object.defineProperty(enter, "keyCode", { value: 229 });
  await act(async () => {
    host.querySelector(`[aria-label="${label}"]`)?.dispatchEvent(enter);
  });
  expect(editor.dirty).toBe(false);
  await click("+ 添加只读目录");
  await input(label, "/more");
  expect(button("+ 添加只读目录").disabled).toBe(true);
  await act(async () => editor.save());
  expect(send).toHaveBeenCalledWith({
    version: 1,
    workspace_reference_dirs: { a: [...defaults.workspace_reference_dirs.a, "/docs"] },
  });
  expect(host.textContent).toContain("/canonical");
  expect(host.textContent).not.toContain("/private");
});

it("follows live media changes and persists the 11–16px terminal limits", async () => {
  const media = Object.assign(new EventTarget(), { matches: false });
  const match = vi.fn(() => media);
  vi.stubGlobal("matchMedia", match);
  await act(async () => root.render(<General />));
  await click("跟随系统");
  expect(match).toHaveBeenCalledWith("(prefers-color-scheme: dark)");
  expect(document.documentElement.dataset.theme).toBe("light");
  await act(async () => {
    media.dispatchEvent(Object.assign(new Event("change"), { matches: true }));
  });
  expect(document.documentElement.dataset.theme).toBe("dark");
  await click("浅色");
  expect(localStorage.getItem("lockbay.themeMode")).toBe("light");
  for (const [name, bound] of [
    ["减小终端字号", 11],
    ["增大终端字号", 16],
  ] as const) {
    for (let i = 0; i < 7; i++) await click(name);
    expect(button(name).disabled).toBe(true);
    expect(host.querySelector("output")?.textContent).toBe(`${bound}px`);
    expect(JSON.parse(localStorage.getItem(LAYOUT_PREFS_V2_KEY) ?? "{}").terminalFontSize).toBe(
      bound,
    );
  }
});

it("redacts local diagnostics and guards both unload and native close independently of foreground terminals", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  closeListener.mockResolvedValue(vi.fn());
  let data = snapshot;
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.endsWith("/health"))
      return Response.json({
        app: "lockbay",
        status: "ok",
        active_workspace_id: null,
        active_workspace: null,
        parent_pid: null,
        workspaces_count: 2,
        total_active_agents: 0,
      });
    return Response.json(data);
  });
  await act(async () => root.render(<Diagnostics />));
  expect(host.textContent).toContain("2 个 Goal · 7 个进程");
  expect(host.textContent).toContain("<data_dir>/logs/crash.log");
  expect(host.textContent).not.toContain("private");
  expect(host.textContent).toContain("lockbay · ok");
  expect(DiagnosticsSchema.safeParse({ ...snapshot, token: "forbidden" }).success).toBe(false);
  const unload = () => window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
  expect(unload()).toBe(false);
  await vi.waitFor(() => expect(closeListener).toHaveBeenCalled());
  const preventDefault = vi.fn();
  await act(async () => closeListener.mock.calls[0]?.[0]({ preventDefault }));
  expect(preventDefault).toHaveBeenCalledOnce();
  expect(host.textContent).toContain("2 个活跃 Goal、7 个活跃进程");
  data = { ...snapshot, active_goals_count: 0, active_processes_count: 0 };
  await click("刷新诊断");
  expect(unload()).toBe(true);
});

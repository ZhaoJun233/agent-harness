// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ChatComposer } from "../src/components/ChatComposer";
import type { CreateGoalPayload } from "../src/types/agentOsPayloads";

let root: Root;
let host: HTMLDivElement;
const create = vi.fn(async (_payload: CreateGoalPayload) => true);
function find<T extends HTMLElement = HTMLElement>(selector: string) {
  const el = host.querySelector<T>(selector);
  if (!el) throw Error(`Missing ${selector}`);
  return el;
}
const click = (selector: string) => act(async () => find(selector).click());
const send = () => click('[aria-label="发送消息"]');
const text = () => find<HTMLTextAreaElement>("textarea");
const field = (label: string) => find<HTMLInputElement>(`[aria-label="${label}"]`);
const type = (element: HTMLInputElement | HTMLTextAreaElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")?.set?.call(
      element,
      value,
    );
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
const enter = (target: HTMLElement, kind: string) =>
  act(async () => {
    const event = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
      isComposing: kind === "ime",
    });
    if (kind === "229") Object.defineProperty(event, "keyCode", { value: 229 });
    if (kind === "consumed") event.preventDefault();
    target.dispatchEvent(event);
  });
beforeEach(async () => {
  create.mockClear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root.render(
      <ChatComposer
        workspaceName="a"
        workspaceId="a"
        presets={[]}
        processes={[]}
        skills={[]}
        branch={null}
        activeGoal={null}
        submitting={false}
        rootUsage={null}
        onCreateGoal={create}
        onSendMessage={vi.fn()}
        onUpdatePermission={vi.fn()}
        onOpenCli={vi.fn()}
      />,
    ),
  );
  await type(text(), "draft");
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("A7 ignores composing, keyCode 229 and consumed Enter in Chat and reference directory inputs", async () => {
  await click("[data-composer-plus]");
  const dir = field("输入只读参考目录路径");
  await type(dir, "/doc");
  for (const kind of ["229", "consumed", "ime"]) {
    await enter(dir, kind);
    expect(dir.value).toBe("/doc");
    await enter(text(), kind);
    expect(create).not.toHaveBeenCalled();
  }
  await enter(dir, "normal");
  await enter(text(), "normal");
  expect(create).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ reference_dirs: ["/doc"] }),
  );
  expect(create.mock.calls[0]?.[0].usage_limits).toBeUndefined();
});

it("rejects malformed hard limits, preserves failed submissions and clears the successful draft", async () => {
  const limits = '[aria-label="新建 Goal 硬限额"]';
  await click(limits);
  const tokens = field("Token 上限");
  const minor = field("费用上限（minor）");
  const currency = field("币种");
  for (const bad of ["0", "-1", "1.5", "1e3", "9007199254740992"]) {
    await type(tokens, bad);
    await enter(text(), "normal");
    expect(find('[role="alert"]').textContent).toContain("正整数");
  }
  await type(tokens, "999");
  await type(minor, "56");
  for (const bad of ["", "US", "US1", "USDY"]) {
    await type(currency, bad);
    await send();
    expect(find('[role="alert"]').textContent).toContain("币种");
  }
  await type(currency, "JPY");
  for (const bad of ["", "0", "-3", "5.6"]) {
    await type(minor, bad);
    await send();
    expect(find('[role="alert"]').textContent).toContain("正整数");
  }
  expect(create).not.toHaveBeenCalled();
  await type(minor, "56");
  create.mockResolvedValueOnce(false);
  await send();
  expect(text().value).toBe("draft");
  expect(tokens.value).toBe("999");
  await send();
  expect(create.mock.calls[1]?.[0].usage_limits).toEqual({
    tokens: 999,
    cost: { currency: "JPY", minor: 56 },
  });
  expect(text().value).toBe("");
  if (find(limits).getAttribute("aria-expanded") === "false") await click(limits);
  expect(field("Token 上限").value).toBe("");
  expect(field("费用上限（minor）").value).toBe("");
});

it.each(["tokens", "cost"])(
  "sends only the optional %s limit and a null counterpart",
  async (kind) => {
    await click('[aria-label="新建 Goal 硬限额"]');
    if (kind === "tokens") await type(field("Token 上限"), "150");
    else {
      await type(field("费用上限（minor）"), "123");
      await type(field("币种"), "USD");
    }
    await send();
    expect(create.mock.calls[0]?.[0].usage_limits).toEqual(
      kind === "tokens"
        ? { tokens: 150, cost: null }
        : { tokens: null, cost: { currency: "USD", minor: 123 } },
    );
  },
);

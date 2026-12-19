// @vitest-environment happy-dom
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BorderlessSelect } from "../src/components/BorderlessSelect";
import { StartupGuard } from "../src/components/StartupGuard";
import { WindowControls } from "../src/components/WindowControls";

function collectTsxFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) results.push(...collectTsxFiles(full));
    else if (full.endsWith(".tsx")) results.push(full);
  }
  return results;
}

function relativeLuminance(hex: string): number {
  const clean = hex.replace("#", "");
  const rgb = [0, 2, 4].map((offset) => Number.parseInt(clean.slice(offset, offset + 2), 16) / 255);
  const lin = rgb.map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * (lin[0] ?? 0) + 0.7152 * (lin[1] ?? 0) + 0.0722 * (lin[2] ?? 0);
}

function contrastRatio(a: string, b: string): number {
  const l1 = relativeLuminance(a);
  const l2 = relativeLuminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function extractLightThemeTokens(css: string): Record<string, string> {
  const blockMatch = css.match(/\[data-theme="light"\]\s*\{([^}]+)\}/);
  const tokens: Record<string, string> = {};
  if (!blockMatch?.[1]) return tokens;
  for (const match of blockMatch[1].matchAll(/(--[a-z0-9-]+)\s*:\s*(#[0-9a-fA-F]{6})\s*;/g)) {
    if (match[1] && match[2]) tokens[match[1]] = match[2];
  }
  return tokens;
}

describe("D9 Borderless UI components and contracts", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("BorderlessSelect supports click, keyboard navigation (skipping disabled), Esc, and outside-click close", async () => {
    const onChange = vi.fn();
    const options = [
      { value: "low", label: "低" },
      { value: "disabled-mid", label: "禁用项", disabled: true },
      { value: "high", label: "高" },
      { value: "xhigh", label: "极高" },
    ];

    await act(async () =>
      root.render(
        createElement(BorderlessSelect, {
          ariaLabel: "推理强度",
          value: "low",
          options,
          onChange,
        }),
      ),
    );

    expect(container.querySelector("select")).toBeNull();
    const trigger = container.querySelector<HTMLButtonElement>('[data-borderless-select="true"]');
    expect(trigger).not.toBeNull();
    expect(trigger?.getAttribute("aria-expanded")).toBe("false");

    // ArrowDown opens menu
    await act(async () => {
      trigger?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    expect(trigger?.getAttribute("aria-expanded")).toBe("true");
    expect(document.body.querySelector('[role="listbox"]')).not.toBeNull();

    // ArrowDown skips disabled item -> highlights "high" -> Enter selects "high"
    await act(async () => {
      trigger?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    await act(async () => {
      trigger?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(onChange).toHaveBeenCalledWith("high");
    expect(document.body.querySelector('[role="listbox"]')).toBeNull();

    // Open again via click, End -> Enter selects "xhigh"
    await act(async () => trigger?.click());
    await act(async () => {
      trigger?.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    });
    await act(async () => {
      trigger?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(onChange).toHaveBeenCalledWith("xhigh");

    // Open and close via outside pointerdown on document.body
    await act(async () => trigger?.click());
    expect(document.body.querySelector('[role="listbox"]')).not.toBeNull();
    await act(async () => {
      document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    });
    expect(document.body.querySelector('[role="listbox"]')).toBeNull();

    // Open and close via Escape
    await act(async () => trigger?.click());
    expect(document.body.querySelector('[role="listbox"]')).not.toBeNull();
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(document.body.querySelector('[role="listbox"]')).toBeNull();
  });

  it("R1-01/02/04/05: portals fixed menu out of overflow-hidden, consumes Escape in capture, exposes aria-activedescendant + scrollIntoView, and closes when disabled", async () => {
    const onChange = vi.fn();
    const outerEscape = vi.fn();
    const onWindowKeyDown = (e: KeyboardEvent): void => {
      if (e.key === "Escape") outerEscape(e);
    };
    window.addEventListener("keydown", onWindowKeyDown);
    const options = Array.from({ length: 40 }, (_, i) => ({
      value: `opt-${i}`,
      label: `选项 ${i}`,
    }));

    const renderSelect = (disabled: boolean) =>
      act(async () =>
        root.render(
          createElement(
            "div",
            { className: "overflow-hidden h-8" },
            createElement(BorderlessSelect, {
              ariaLabel: "长列表选择器",
              value: "opt-0",
              options,
              disabled,
              onChange,
            }),
          ),
        ),
      );

    try {
      await renderSelect(false);
      const trigger = container.querySelector<HTMLButtonElement>('[data-borderless-select="true"]');
      expect(trigger).not.toBeNull();

      // Open menu: verify R1-01 Portal into document.body with fixed positioning
      await act(async () => trigger?.click());
      const listbox = document.body.querySelector<HTMLElement>(
        '[role="listbox"][aria-label="长列表选择器"]',
      );
      expect(listbox).not.toBeNull();
      expect(listbox?.parentElement).toBe(document.body);
      expect(listbox?.style.position).toBe("fixed");
      expect(container.querySelector('[role="listbox"]')).toBeNull();

      // R1-04: verify stable option IDs, aria-activedescendant, and scrollIntoView on End
      const lastOpt = listbox?.querySelector<HTMLElement>('[data-option-value="opt-39"]');
      expect(lastOpt?.id).toBeTruthy();
      const scrollSpy = vi.fn();
      if (lastOpt) lastOpt.scrollIntoView = scrollSpy;
      await act(async () => {
        trigger?.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
      });
      expect(trigger?.getAttribute("aria-activedescendant")).toBe(lastOpt?.id);
      expect(scrollSpy).toHaveBeenCalledWith({ block: "nearest" });

      // R1-02: Escape is intercepted in window capture and does NOT reach outer bubble listener
      const escEvent = new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      });
      await act(async () => {
        trigger?.dispatchEvent(escEvent);
      });
      expect(escEvent.defaultPrevented).toBe(true);
      expect(outerEscape).not.toHaveBeenCalled();
      expect(document.body.querySelector('[role="listbox"]')).toBeNull();
      expect(document.activeElement).toBe(trigger);

      // Second Escape after menu closes reaches outer listener (one layer per Escape)
      await act(async () => {
        trigger?.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        );
      });
      expect(outerEscape).toHaveBeenCalledTimes(1);

      // R1-02: Tab closes dropdown without calling preventDefault
      await act(async () => trigger?.click());
      const tabEvent = new KeyboardEvent("keydown", {
        key: "Tab",
        bubbles: true,
        cancelable: true,
      });
      await act(async () => {
        trigger?.dispatchEvent(tabEvent);
      });
      expect(tabEvent.defaultPrevented).toBe(false);
      expect(document.body.querySelector('[role="listbox"]')).toBeNull();

      // R1-05: dynamic disabled=true closes open menu immediately
      await act(async () => trigger?.click());
      expect(document.body.querySelector('[role="listbox"]')).not.toBeNull();
      await renderSelect(true);
      expect(document.body.querySelector('[role="listbox"]')).toBeNull();
      expect(trigger?.disabled).toBe(true);
      expect(onChange).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", onWindowKeyDown);
    }
  });

  it("StartupGuard renders minimalist spinner while connecting and escalates cleanly on timeout/error", async () => {
    const onRetry = vi.fn();
    const onExit = vi.fn();

    await act(async () =>
      root.render(
        createElement(StartupGuard, {
          phase: "connecting",
          attempt: 1,
          message: "正在连接本地引擎…",
          apiBaseUrl: "http://127.0.0.1:18420",
          onRetry,
          onExit,
        }),
      ),
    );
    expect(container.querySelector('[data-startup-loader="true"]')).not.toBeNull();
    expect(container.querySelector('[data-startup-spinner="true"]')).not.toBeNull();
    expect(container.textContent).toContain("Lockbay");
    expect(container.textContent).not.toContain("排障指引");

    await act(async () =>
      root.render(
        createElement(StartupGuard, {
          phase: "daemon_failed",
          attempt: 3,
          message: "daemon exited unexpectedly",
          apiBaseUrl: "http://127.0.0.1:18420",
          onRetry,
          onExit,
        }),
      ),
    );
    expect(container.querySelector('[data-startup-loader="true"]')).toBeNull();
    expect(container.textContent).toContain("排障指引");
    const retryBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "重新检测",
    );
    await act(async () => retryBtn?.click());
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("WindowControls hides outside Tauri by default and renders frameless controls when visible", async () => {
    const onClose = vi.fn();
    await act(async () => root.render(createElement(WindowControls, { onClose })));
    expect(container.querySelector('[data-window-controls="true"]')).toBeNull();

    await act(async () =>
      root.render(createElement(WindowControls, { onClose, forceVisible: true })),
    );
    expect(container.querySelector('button[aria-label="最小化窗口"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="最大化窗口"]')).not.toBeNull();
    const closeBtn = container.querySelector<HTMLButtonElement>('button[aria-label="关闭窗口"]');
    await act(async () => closeBtn?.click());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("enforces zero native <select> in frontend/src, frameless Tauri window, D9 tokens, and R1-03 light state WCAG AA >= 4.5", () => {
    const srcDir = resolve(process.cwd(), "src");
    const tsxFiles = collectTsxFiles(srcDir);
    const filesWithSelect = tsxFiles.filter((file) => /<select\b/.test(readFileSync(file, "utf8")));
    expect(filesWithSelect).toEqual([]);

    const tauriConf = JSON.parse(
      readFileSync(resolve(process.cwd(), "..", "src-tauri", "tauri.conf.json"), "utf8"),
    ) as {
      readonly productName: string;
      readonly app: {
        readonly windows: ReadonlyArray<{
          readonly title?: string;
          readonly decorations?: boolean;
          readonly backgroundColor?: string;
        }>;
      };
    };
    expect(tauriConf.productName).toBe("Lockbay");
    expect(tauriConf.app.windows[0]?.title).toBe("Lockbay");
    expect(tauriConf.app.windows[0]?.decorations).toBe(false);
    expect(tauriConf.app.windows[0]?.backgroundColor).toBe("#141210");

    const html = readFileSync(resolve(process.cwd(), "index.html"), "utf8");
    expect(html).toContain("<title>Lockbay</title>");

    const css = readFileSync(resolve(process.cwd(), "src", "index.css"), "utf8");
    for (const token of [
      "--bg-canvas",
      "--bg-sidebar",
      "--bg-chrome",
      "--bg-card",
      "--bg-elevated",
      "--shadow-popover",
      "--shadow-modal",
      ".lockbay-spinner",
    ]) {
      expect(css).toContain(token);
    }

    // R1-03: verify light theme state foreground tokens meet WCAG AA (>= 4.5:1) on elevated & card
    const light = extractLightThemeTokens(css);
    const elevated = light["--bg-elevated"];
    const card = light["--bg-card"];
    expect(elevated).toBe("#e7e4de");
    expect(card).toBe("#ffffff");
    for (const key of [
      "--state-running",
      "--state-completed",
      "--state-warning",
      "--state-verifying",
      "--state-danger",
    ]) {
      const fg = light[key];
      expect(fg).toBeTruthy();
      if (fg && elevated && card) {
        expect(contrastRatio(fg, elevated)).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(fg, card)).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});

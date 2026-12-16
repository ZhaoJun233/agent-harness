// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { UsageGoalRow } from "../src/components/UsageGoalRow";
import { WARM_LIGHT_XTERM_THEME } from "../src/types/terminalThemes";
import { UsageSummarySchema } from "../src/types/usageLedger";
import { summary, wide } from "./phase4dFixtures";

function source(file: string) {
  return readFileSync(resolve(__dirname, "..", file), "utf8");
}

function luminance(hex: string) {
  expect(hex).toMatch(/^#[\da-f]{6}$/i);
  function linear(offset: number) {
    const s = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  }
  return 0.2126 * linear(1) + 0.7152 * linear(3) + 0.0722 * linear(5);
}

function contrast(foreground: string, background: string) {
  const a = luminance(foreground);
  const b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

it("meets AA on the light terminal for all 16 ANSI foregrounds", () => {
  const theme = WARM_LIGHT_XTERM_THEME;
  expect(theme.background).toBe("#FCFBF9");
  const colors = [
    "black",
    "red",
    "green",
    "yellow",
    "blue",
    "magenta",
    "cyan",
    "white",
    "brightBlack",
    "brightRed",
    "brightGreen",
    "brightYellow",
    "brightBlue",
    "brightMagenta",
    "brightCyan",
    "brightWhite",
  ] as const;
  for (const color of colors) {
    expect(contrast(theme[color] ?? "", "#FCFBF9"), color).toBeGreaterThanOrEqual(4.5);
  }
});

it("keeps muted text and the delete action legible on their actual surfaces", () => {
  const css = source("src/index.css");
  function token(mode: string, key: string) {
    const block = css.split(`[data-theme="${mode}"] {`)[1]?.split("}")[0];
    return block?.split(`--${key}: `)[1]?.split(";")[0] ?? "";
  }
  for (const surface of ["bg-elevated", "bg-card"]) {
    expect(contrast(token("dark", "text-muted"), token("dark", surface))).toBeGreaterThanOrEqual(
      4.5,
    );
  }
  expect(contrast(token("light", "state-danger"), token("light", "cta-danger-bg"))).toBeGreaterThan(
    6,
  );
});

it("provides a self-contained SVG favicon", () => {
  const parser = new DOMParser();
  const html = parser.parseFromString(source("index.html"), "text/html");
  const href = html.querySelector('link[rel="icon"]')?.getAttribute("href") ?? "";
  expect(href).toMatch(/^data:image\/svg\+xml,/);
  const xml = decodeURIComponent(href.slice(href.indexOf(",") + 1));
  expect(parser.parseFromString(xml, "image/svg+xml").querySelector("svg path")).toBeTruthy();
});

it("paints native budget tracks and fills explicitly in Chromium and Firefox", () => {
  const css = source("src/components/secondary.css");
  function rule(suffix: string) {
    const selector = `.secondary-stage progress${suffix} {`;
    return css.split(selector)[1]?.split("}")[0] ?? "";
  }
  expect(rule("")).toMatch(/\sappearance: none;/);
  expect(rule("")).toContain("-webkit-appearance: none;");
  expect(rule("")).toContain("overflow: hidden;");
  expect(rule("::-webkit-progress-bar")).toContain("background-color: var(--border-subtle);");
  for (const fill of ["::-webkit-progress-value", "::-moz-progress-bar"]) {
    expect(rule(fill)).toContain("background-color: var(--info-ink);");
    expect(rule(`[data-exhausted="true"]${fill}`)).toContain(
      "background-color: var(--state-danger);",
    );
  }
});

it.each([
  ["999", "9999", false, false, false],
  ["1000", "9999", false, true, false],
  [wide, "9999", true, true, false],
  ["999", "10001", true, false, true],
  ["1000", "10000", true, true, true],
] as const)(
  "marks tokens %s and cost %s independently (Goal exhausted=%s)",
  (tokens, cost, exhausted, tokenWarn, costWarn) => {
    const [goal] = UsageSummarySchema.parse(summary).agent_os.goals;
    if (!goal) throw Error("Missing Goal fixture");
    const row = { ...goal, exhausted, usage: { ...goal.usage, tokens, costs: { CNY: cost } } };
    const stage = document.createElement("div");
    stage.innerHTML = `<table><tbody>${renderToStaticMarkup(<UsageGoalRow goal={row} />)}</tbody></table>`;
    const tokenBar = stage.querySelector('progress[aria-label="Token 限额进度"]');
    const costBar = stage.querySelector('progress[aria-label="CNY 限额进度"]');
    expect(tokenBar?.getAttribute("value")).toBe(tokenWarn ? "100" : "99");
    expect(tokenBar?.getAttribute("data-exhausted")).toBe(String(tokenWarn));
    expect(costBar?.getAttribute("data-exhausted")).toBe(String(costWarn));
    expect(stage.querySelector("tr[data-exhausted]")).toBeNull();
  },
);

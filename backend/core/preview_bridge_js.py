"""Design Mode 注入桥接脚本生成（零外部依赖、严格 Origin+Token 双向校验）。"""

from __future__ import annotations

import base64
import hashlib
import json

BRIDGE_CHANNEL = "agent-harness-design-mode"
BRIDGE_MARKER = "design-mode-bridge"

_BRIDGE_TEMPLATE = r"""
(() => {
  try {
    const u = new URL(window.location.href);
    if (u.searchParams.has("__harness_preview_token")) {
      u.searchParams.delete("__harness_preview_token");
      window.history.replaceState(window.history.state, "", u.pathname + u.search + u.hash);
    }
  } catch (_) {}
  if (window.__HARNESS_DESIGN_BRIDGE__) return;
  window.__HARNESS_DESIGN_BRIDGE__ = true;
  const CHANNEL = __CHANNEL__, SESSION_TOKEN = __TOKEN__, ALLOWED_ORIGINS = __ORIGINS__;
  const STYLE_KEYS = [
    "display", "position", "width", "height", "marginTop", "marginRight", "marginBottom",
    "marginLeft", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft", "gap",
    "flexDirection", "justifyContent", "alignItems", "color", "backgroundColor", "fontSize",
    "fontWeight", "fontFamily", "lineHeight", "border", "borderRadius", "boxShadow",
    "opacity", "zIndex"
  ];
  const consoleErrors = [];
  let enabled = false, announcedReady = false, inConsoleHook = false, parentOrigin = null;
  let selectedEl = null, childTrail = [], breadcrumbEls = [], boxEl = null, labelEl = null;
  const postToParent = (payload) => {
    if (!parentOrigin || !window.parent || window.parent === window) return;
    window.parent.postMessage({ channel: CHANNEL, token: SESSION_TOKEN, ...payload }, parentOrigin);
  };
  const pushError = (m) => {
    const c = String(m || "").replace(/\s+/g, " ").trim().slice(0, 300);
    if (!c) return;
    consoleErrors.push(c); if (consoleErrors.length > 10) consoleErrors.shift();
    postToParent({ type: "console_errors", errors: consoleErrors.slice() });
  };
  window.addEventListener("error", (e) => {
    pushError(e.message || (e.error && e.error.message) || "Window error");
  });
  window.addEventListener("unhandledrejection", (e) => {
    const r = e.reason; pushError((r && (r.message || String(r))) || "Unhandled rejection");
  });
  const origConsoleError = console.error;
  console.error = function (...args) {
    if (!inConsoleHook) {
      inConsoleHook = true;
      try { pushError(args.map((a) => (typeof a === "string" ? a : String(a))).join(" ")); }
      catch (_) {} finally { inConsoleHook = false; }
    }
    return origConsoleError.apply(console, args);
  };
  const mkOverlay = (css) => {
    const n = document.createElement("div"); n.setAttribute("data-harness-overlay", "1");
    Object.assign(n.style, { position: "fixed", pointerEvents: "none", display: "none", ...css });
    document.documentElement.appendChild(n); return n;
  };
  const ensureOverlay = () => {
    if (boxEl) return;
    boxEl = mkOverlay({
      zIndex: "2147483646", border: "2px solid #d97757", background: "rgba(217,119,87,0.12)",
      borderRadius: "2px", boxSizing: "border-box"
    });
    labelEl = mkOverlay({
      zIndex: "2147483647", background: "#1c1917", color: "#fafaf9", fontSize: "11px",
      fontFamily: "ui-monospace, monospace", padding: "2px 6px", borderRadius: "3px",
      whiteSpace: "nowrap"
    });
  };
  const hideOverlay = () => [boxEl, labelEl].forEach((n) => { if (n) n.style.display = "none"; });
  const shortTag = (el) => {
    const tag = (el.tagName || "el").toLowerCase();
    const c = typeof el.className === "string"
      ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 2).join(".") : "";
    return c ? `${tag}.${c}` : tag;
  };
  const drawOverlay = (el, locked) => {
    if (!el || !el.getBoundingClientRect) return hideOverlay();
    ensureOverlay();
    const r = el.getBoundingClientRect();
    Object.assign(boxEl.style, {
      display: "block", left: `${r.left}px`, top: `${r.top}px`,
      width: `${Math.max(0, r.width)}px`, height: `${Math.max(0, r.height)}px`,
      borderColor: locked ? "#2563eb" : "#d97757",
      background: locked ? "rgba(37,99,235,0.14)" : "rgba(217,119,87,0.12)"
    });
    labelEl.textContent = `${shortTag(el)} ${Math.round(r.width)}x${Math.round(r.height)}`;
    Object.assign(labelEl.style, {
      display: "block", left: `${Math.max(4, r.left)}px`, top: `${Math.max(4, r.top - 22)}px`
    });
  };
  const cssEsc = (v) => (window.CSS && CSS.escape ? CSS.escape(v) : v.replace(/"/g, '\\"'));
  const buildSelector = (el) => {
    if (!el || el.nodeType !== 1) return "";
    const tid = el.getAttribute("data-testid");
    if (tid) return `[data-testid="${cssEsc(tid)}"]`;
    if (el.id) return `#${cssEsc(el.id)}`;
    const parts = [];
    for (let cur = el, d = 0; cur && cur.nodeType === 1 && d < 5; d += 1, cur = cur.parentElement) {
      if (cur.id) { parts.unshift(`#${cssEsc(cur.id)}`); break; }
      let seg = cur.tagName.toLowerCase();
      const cls = typeof cur.className === "string"
        ? cur.className.trim().split(/\s+/).filter(Boolean).slice(0, 2) : [];
      if (cls.length) seg += "." + cls.map(cssEsc).join(".");
      if (cur.parentElement) {
        const s = [...cur.parentElement.children].filter((x) => x.tagName === cur.tagName);
        if (s.length > 1) seg += `:nth-of-type(${s.indexOf(cur) + 1})`;
      }
      parts.unshift(seg);
    }
    return parts.join(" > ");
  };
  const extractSourceHint = (el) => {
    const fKey = Object.keys(el).find(
      (k) => k.startsWith("__reactFiber$") || k.startsWith("__reactInternal")
    );
    if (fKey) {
      for (let f = el[fKey], comp = null, i = 0; f && i < 12; i += 1, f = f.return) {
        if (!comp && typeof f.type === "function") comp = f.type.displayName || f.type.name || null;
        const s = f._debugSource;
        if (s && s.fileName) {
          return {
            fileName: String(s.fileName), lineNumber: s.lineNumber ?? null,
            columnNumber: s.columnNumber ?? null, componentName: comp
          };
        }
      }
    }
    const loc = el.getAttribute("data-source-loc");
    if (!loc) return null;
    const m = loc.match(/^(.*?):(\d+)(?::(\d+))?$/);
    const col = m && m[3] ? Number(m[3]) : null;
    return m
      ? { fileName: m[1], lineNumber: Number(m[2]), columnNumber: col, componentName: null }
      : { fileName: loc, lineNumber: null, columnNumber: null, componentName: null };
  };
  const collectSelection = (el) => {
    const cs = window.getComputedStyle(el), styles = {};
    for (const k of STYLE_KEYS) {
      if (cs[k] !== undefined && cs[k] !== "") styles[k] = String(cs[k]).slice(0, 512);
    }
    const r = el.getBoundingClientRect(), chain = [];
    for (let c = el; c && c !== document.documentElement && chain.length < 6; c = c.parentElement) {
      chain.unshift(c);
    }
    breadcrumbEls = chain;
    const round = (n) => Math.round(n * 100) / 100;
    const rect = { x: round(r.x), y: round(r.y), width: round(r.width), height: round(r.height) };
    return {
      pageUrl: window.location.href,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      scrollX: Math.max(0, Math.round(window.scrollX || 0)),
      scrollY: Math.max(0, Math.round(window.scrollY || 0)),
      selector: buildSelector(el), tagName: el.tagName.toLowerCase(),
      outerHtml: (el.outerHTML || "").slice(0, 2048), computedStyles: styles, boundingRect: rect,
      textSummary: (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 240),
      sourceHint: extractSourceHint(el), breadcrumbs: chain.map((n) => shortTag(n)),
      hasParent: Boolean(el.parentElement && el.parentElement !== document.documentElement),
      hasChild: Boolean(el.firstElementChild), consoleErrors: consoleErrors.slice()
    };
  };
  const isOverlay = (t) => !t || t.nodeType !== 1 || t.getAttribute("data-harness-overlay") === "1";
  const selectElement = (el) => {
    if (isOverlay(el) || !el.isConnected) return;
    selectedEl = el; drawOverlay(el, true);
    postToParent({ type: "element_selected", selection: collectSelection(el) });
  };
  const navigateHierarchy = (dir, idx) => {
    if (!selectedEl || !selectedEl.isConnected) return;
    if (dir === "parent") {
      const p = selectedEl.parentElement;
      if (p && p.isConnected && p !== document.documentElement) {
        childTrail.push(selectedEl); selectElement(p);
      }
    } else if (dir === "child") {
      const next = childTrail.length ? childTrail.pop() : selectedEl.firstElementChild;
      if (next && next.nodeType === 1 && next.isConnected) selectElement(next);
    } else if (dir === "index" && typeof idx === "number") {
      const target = breadcrumbEls[idx];
      if (target && target.isConnected) { childTrail = []; selectElement(target); }
    }
  };
  const clearSel = () => { selectedEl = null; childTrail = []; hideOverlay(); };
  window.addEventListener("mousemove", (ev) => {
    if (enabled && !isOverlay(ev.target)) drawOverlay(ev.target, ev.target === selectedEl);
  }, true);
  window.addEventListener("click", (ev) => {
    if (!enabled || isOverlay(ev.target)) return;
    ev.preventDefault(); ev.stopPropagation(); ev.stopImmediatePropagation();
    childTrail = []; selectElement(ev.target);
  }, true);
  window.addEventListener("keydown", (ev) => {
    if (!enabled || !selectedEl) return;
    if (ev.key === "ArrowUp") { ev.preventDefault(); navigateHierarchy("parent"); }
    else if (ev.key === "ArrowDown") { ev.preventDefault(); navigateHierarchy("child"); }
    else if (ev.key === "Escape") {
      ev.preventDefault(); clearSel(); postToParent({ type: "selection_cleared" });
    }
  }, true);
  window.addEventListener("message", (ev) => {
    const o = ev.origin, d = ev.data;
    if (!ALLOWED_ORIGINS.includes(o) || (parentOrigin && o !== parentOrigin)) return;
    if (!d || typeof d !== "object" || d.channel !== CHANNEL || d.token !== SESSION_TOKEN) return;
    parentOrigin = o;
    const announce = () => {
      postToParent({
        type: "bridge_ready", enabled, pageUrl: window.location.href,
        viewport: { width: window.innerWidth, height: window.innerHeight }
      });
      if (consoleErrors.length) {
        postToParent({ type: "console_errors", errors: [...consoleErrors] });
      }
    };
    if (d.type === "set_mode") {
      enabled = Boolean(d.enabled); if (!enabled) clearSel();
      if (!announcedReady) { announcedReady = true; announce(); }
    } else if (d.type === "ping" || d.type === "init") { announcedReady = true; announce(); }
    else if (d.type === "navigate" || d.type === "navigate_hierarchy") {
      navigateHierarchy(d.direction, d.index);
    } else if (d.type === "clear_selection") {
      clearSel(); postToParent({ type: "selection_cleared" });
    }
  });
})();
"""


def build_design_mode_bridge_js(session_token: str, allowed_parent_origins: tuple[str, ...]) -> str:
    js = (
        _BRIDGE_TEMPLATE.replace("__CHANNEL__", json.dumps(BRIDGE_CHANNEL))
        .replace("__TOKEN__", json.dumps(session_token))
        .replace("__ORIGINS__", json.dumps(list(allowed_parent_origins)))
    )
    return js.replace("</", "<\\/")


def build_bridge_script_hash(script_js: str) -> str:
    digest = base64.b64encode(hashlib.sha256(script_js.encode("utf-8")).digest()).decode("ascii")
    return f"'sha256-{digest}'"


def build_bridge_script_tag(session_token: str, allowed_parent_origins: tuple[str, ...]) -> str:
    script = build_design_mode_bridge_js(session_token, allowed_parent_origins)
    return f'<script data-harness-bridge="{BRIDGE_MARKER}">{script}</script>'

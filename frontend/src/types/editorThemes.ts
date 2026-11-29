import { HighlightStyle } from "@codemirror/language";
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";

export function createHarnessEditorTheme(): Extension {
  return EditorView.theme({
    "&": {
      backgroundColor: "var(--bg-terminal)",
      color: "var(--text-primary)",
      height: "100%",
      fontSize: "12px",
      fontFamily:
        'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace',
    },
    ".cm-scroller": {
      overflow: "auto",
      fontFamily: "inherit",
      lineHeight: "1.55",
    },
    ".cm-content": {
      caretColor: "var(--state-running)",
      padding: "8px 0",
    },
    ".cm-cursor, .cm-dropCursor": {
      borderLeftColor: "var(--state-running)",
      borderLeftWidth: "2px",
    },
    "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": {
      backgroundColor: "var(--selection-bg)",
    },
    ".cm-activeLine": {
      backgroundColor: "color-mix(in srgb, var(--bg-elevated) 55%, transparent)",
    },
    ".cm-gutters": {
      backgroundColor: "var(--bg-chrome)",
      color: "var(--text-muted)",
      borderRight: "1px solid var(--border-hairline)",
      minWidth: "2.5rem",
    },
    ".cm-activeLineGutter": {
      backgroundColor: "var(--bg-elevated)",
      color: "var(--text-primary)",
    },
    ".cm-panels": {
      backgroundColor: "var(--bg-chrome)",
      color: "var(--text-primary)",
      borderColor: "var(--border-hairline)",
    },
    ".cm-panels.cm-panels-top": {
      borderBottom: "1px solid var(--border-hairline)",
    },
    ".cm-panels.cm-panels-bottom": {
      borderTop: "1px solid var(--border-hairline)",
    },
    ".cm-searchMatch": {
      backgroundColor: "color-mix(in srgb, var(--state-warning) 28%, transparent)",
      outline: "1px solid var(--state-warning)",
    },
    ".cm-selectionMatch": {
      backgroundColor: "color-mix(in srgb, var(--state-running) 18%, transparent)",
    },
    ".cm-textfield": {
      backgroundColor: "var(--bg-canvas)",
      color: "var(--text-primary)",
      border: "1px solid var(--border-subtle)",
      borderRadius: "4px",
    },
    ".cm-button": {
      backgroundImage: "none",
      backgroundColor: "var(--bg-elevated)",
      color: "var(--text-primary)",
      border: "1px solid var(--border-subtle)",
      borderRadius: "4px",
    },
    ".cm-foldPlaceholder": {
      backgroundColor: "var(--bg-elevated)",
      color: "var(--text-secondary)",
      border: "1px solid var(--border-subtle)",
    },
  });
}

export function createHarnessHighlightStyle(): HighlightStyle {
  return HighlightStyle.define([
    {
      tag: [t.keyword, t.modifier, t.controlKeyword, t.moduleKeyword],
      color: "var(--syntax-keyword)",
    },
    { tag: [t.string, t.special(t.string), t.regexp], color: "var(--syntax-string)" },
    { tag: [t.number, t.bool, t.null, t.atom], color: "var(--syntax-number)" },
    {
      tag: [t.comment, t.lineComment, t.blockComment, t.docComment],
      color: "var(--syntax-comment)",
      fontStyle: "italic",
    },
    { tag: [t.typeName, t.className, t.namespace, t.macroName], color: "var(--syntax-type)" },
    {
      tag: [t.function(t.variableName), t.function(t.propertyName), t.definition(t.variableName)],
      color: "var(--syntax-func)",
    },
    { tag: [t.operator, t.punctuation, t.separator, t.bracket], color: "var(--syntax-operator)" },
    { tag: [t.tagName, t.attributeName, t.propertyName], color: "var(--syntax-tag)" },
    { tag: [t.heading, t.strong], color: "var(--text-primary)", fontWeight: "600" },
    { tag: t.emphasis, fontStyle: "italic" },
    { tag: t.invalid, color: "var(--state-danger)" },
  ]);
}

type LangLoader = () => Promise<Extension>;

const LANG_LOADERS: Readonly<Record<string, LangLoader>> = {
  javascript: () => import("@codemirror/lang-javascript").then((m) => m.javascript()),
  js: () => import("@codemirror/lang-javascript").then((m) => m.javascript()),
  mjs: () => import("@codemirror/lang-javascript").then((m) => m.javascript()),
  cjs: () => import("@codemirror/lang-javascript").then((m) => m.javascript()),
  jsx: () => import("@codemirror/lang-javascript").then((m) => m.javascript({ jsx: true })),
  typescript: () =>
    import("@codemirror/lang-javascript").then((m) => m.javascript({ typescript: true })),
  ts: () => import("@codemirror/lang-javascript").then((m) => m.javascript({ typescript: true })),
  mts: () => import("@codemirror/lang-javascript").then((m) => m.javascript({ typescript: true })),
  cts: () => import("@codemirror/lang-javascript").then((m) => m.javascript({ typescript: true })),
  tsx: () =>
    import("@codemirror/lang-javascript").then((m) =>
      m.javascript({ typescript: true, jsx: true }),
    ),
  python: () => import("@codemirror/lang-python").then((m) => m.python()),
  py: () => import("@codemirror/lang-python").then((m) => m.python()),
  json: () => import("@codemirror/lang-json").then((m) => m.json()),
  jsonc: () => import("@codemirror/lang-json").then((m) => m.json()),
  css: () => import("@codemirror/lang-css").then((m) => m.css()),
  scss: () => import("@codemirror/lang-css").then((m) => m.css()),
  html: () => import("@codemirror/lang-html").then((m) => m.html()),
  htm: () => import("@codemirror/lang-html").then((m) => m.html()),
  xml: () => import("@codemirror/lang-html").then((m) => m.html()),
  svg: () => import("@codemirror/lang-html").then((m) => m.html()),
  markdown: () => import("@codemirror/lang-markdown").then((m) => m.markdown()),
  md: () => import("@codemirror/lang-markdown").then((m) => m.markdown()),
  yaml: () => import("@codemirror/lang-yaml").then((m) => m.yaml()),
  yml: () => import("@codemirror/lang-yaml").then((m) => m.yaml()),
  rust: () => import("@codemirror/lang-rust").then((m) => m.rust()),
  rs: () => import("@codemirror/lang-rust").then((m) => m.rust()),
};

function extractExt(relPath: string): string {
  const base = relPath.split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

export async function loadEditorLanguage(
  languageHint: string,
  relPath: string,
): Promise<Extension | null> {
  const ext = extractExt(relPath);
  const hint = languageHint.trim().toLowerCase();
  const loader =
    (ext && Object.hasOwn(LANG_LOADERS, ext) ? LANG_LOADERS[ext] : undefined) ??
    (hint && Object.hasOwn(LANG_LOADERS, hint) ? LANG_LOADERS[hint] : undefined);
  return loader ? await loader() : null;
}

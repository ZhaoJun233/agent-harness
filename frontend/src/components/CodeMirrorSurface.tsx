import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { syntaxHighlighting } from "@codemirror/language";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState, Transaction } from "@codemirror/state";
import {
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  type ViewUpdate,
} from "@codemirror/view";
import { useEffect, useLayoutEffect, useRef } from "react";
import {
  createHarnessEditorTheme,
  createHarnessHighlightStyle,
  loadEditorLanguage,
} from "../types/editorThemes";

export interface EditorSelectionInfo {
  readonly startLine: number;
  readonly endLine: number;
  readonly text: string;
}

export interface CodeMirrorSurfaceProps {
  readonly docKey: string;
  readonly value: string;
  readonly languageHint: string;
  readonly relPath: string;
  readonly editable: boolean;
  readonly onChange: (nextValue: string) => void;
  readonly onSave: () => void;
  readonly onSelectionChange?: (selection: EditorSelectionInfo | null) => void;
}

function readSelectionInfo(state: EditorState): EditorSelectionInfo | null {
  const main = state.selection.main;
  if (main.empty) return null;
  const startLine = state.doc.lineAt(main.from).number;
  const endLine = state.doc.lineAt(main.to).number;
  const text = state.sliceDoc(main.from, main.to);
  return text.length > 0 ? { startLine, endLine, text } : null;
}

export function CodeMirrorSurface(props: CodeMirrorSurfaceProps) {
  const { docKey, value, languageHint, relPath, editable, onChange, onSave, onSelectionChange } =
    props;
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const langCompRef = useRef(new Compartment());
  const editCompRef = useRef(new Compartment());
  const syncingRef = useRef(false);
  const latestValueRef = useRef(value);
  latestValueRef.current = value;
  const latestEditableRef = useRef(editable);
  latestEditableRef.current = editable;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;
  const onSelectionRef = useRef(onSelectionChange);
  onSelectionRef.current = onSelectionChange;

  // biome-ignore lint/correctness/useExhaustiveDependencies: docKey intentionally isolates undo history and EOL per tab/revision
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const isEditable = latestEditableRef.current;
    const initialDoc = latestValueRef.current;
    const lineSep = initialDoc.includes("\r\n") ? "\r\n" : "\n";
    const updateListener = EditorView.updateListener.of((update: ViewUpdate) => {
      if (update.docChanged && !syncingRef.current) {
        onChangeRef.current(update.state.sliceDoc());
      }
      if (update.selectionSet || update.docChanged) {
        onSelectionRef.current?.(readSelectionInfo(update.state));
      }
    });
    const state = EditorState.create({
      doc: initialDoc,
      extensions: [
        EditorState.lineSeparator.of(lineSep),
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        history(),
        highlightSelectionMatches(),
        syntaxHighlighting(createHarnessHighlightStyle(), { fallback: true }),
        createHarnessEditorTheme(),
        keymap.of([
          {
            key: "Mod-s",
            run: () => {
              onSaveRef.current();
              return true;
            },
          },
          ...defaultKeymap,
          ...historyKeymap,
          ...searchKeymap,
        ]),
        editCompRef.current.of([
          EditorState.readOnly.of(!isEditable),
          EditorView.editable.of(isEditable),
        ]),
        langCompRef.current.of([]),
        updateListener,
      ],
    });
    const view = new EditorView({ state, parent: host });
    viewRef.current = view;
    onSelectionRef.current?.(null);
    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, [docKey]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const currentDoc = view.state.sliceDoc();
    if (currentDoc === value) return;
    syncingRef.current = true;
    try {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: value },
        annotations: Transaction.addToHistory.of(false),
      });
    } finally {
      syncingRef.current = false;
    }
  }, [value]);

  useLayoutEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: editCompRef.current.reconfigure([
        EditorState.readOnly.of(!editable),
        EditorView.editable.of(editable),
      ]),
    });
  }, [editable]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reload language whenever active tab docKey changes
  useEffect(() => {
    let cancelled = false;
    void loadEditorLanguage(languageHint, relPath)
      .then((ext) => {
        if (cancelled || !viewRef.current) return;
        viewRef.current.dispatch({
          effects: langCompRef.current.reconfigure(ext ?? []),
        });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [docKey, languageHint, relPath]);

  return (
    <div
      ref={hostRef}
      data-testid="codemirror-surface"
      className="min-h-0 flex-1 overflow-hidden bg-[var(--bg-terminal)]"
    />
  );
}

export default CodeMirrorSurface;

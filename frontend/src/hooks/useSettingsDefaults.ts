import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createSettingsApi } from "../services/settingsApi";
import { DefaultsPatchSchema, type SettingsDefaults } from "../types/settingsDefaults";
import { changes, mergeDefaults, type SettingsState } from "./settingsChanges";

type Status = "loading" | "ready" | "saving" | "saved" | "conflict" | "error";
const initial: SettingsState = { base: null, draft: null, conflict: false };

export function useSettingsDefaults(baseUrl: string, workspaceId: string | null) {
  const api = useMemo(() => createSettingsApi(baseUrl), [baseUrl]);
  const scope = useMemo(() => ({ api, workspaceId }), [api, workspaceId]);
  const scopeRef = useRef(scope);
  const loadSeq = useRef(0);
  const writing = useRef(false);
  const [state, setState] = useState(initial);
  const { base, draft, conflict } = state;
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [failure, setFailure] = useState("");
  const load = useCallback(
    async (mode: "focus" | "reload" | "discard" = "focus") => {
      if (scopeRef.current !== scope) return;
      const seq = ++loadSeq.current;
      setLoading(true);
      setSaved(false);
      setFailure("");
      try {
        const result = await api.defaults();
        if (seq !== loadSeq.current) return;
        setState((prev) =>
          mergeDefaults(prev, result, {
            reload: mode === "reload",
            discard: mode === "discard" ? workspaceId : undefined,
          }),
        );
      } catch {
        if (seq === loadSeq.current) setFailure("无法读取默认设置，请重新加载。");
      } finally {
        if (seq === loadSeq.current) setLoading(false);
      }
    },
    [scope, api, workspaceId],
  );
  useLayoutEffect(() => {
    if (scopeRef.current.api !== scope.api) {
      setState(initial);
      writing.current = false;
      setSaving(false);
    }
    scopeRef.current = scope;
    void load();
    return () => {
      loadSeq.current++;
    };
  }, [scope, load]);

  const patch = base && draft ? changes(base, draft, workspaceId) : undefined;
  const dirty = Boolean(patch && Object.keys(patch).length > 1);
  const busy = loading;
  const edit = (fields: Partial<SettingsDefaults>) => {
    if (!draft || busy || scope !== scopeRef.current) return;
    setState((prev) => {
      if (!prev.draft) return prev;
      const dirs = { ...prev.draft.workspace_reference_dirs };
      if (workspaceId && fields.workspace_reference_dirs)
        dirs[workspaceId] = fields.workspace_reference_dirs[workspaceId] ?? [];
      return { ...prev, draft: { ...prev.draft, ...fields, workspace_reference_dirs: dirs } };
    });
    setSaved(false);
    setFailure("");
  };
  const accept = (
    result: Awaited<ReturnType<typeof api.patch>>,
    submitted: NonNullable<typeof patch>,
  ) => {
    if (scopeRef.current.api !== api) return;
    if (result.kind === "conflict") setState((prev) => ({ ...prev, conflict: true }));
    else {
      setState((prev) => mergeDefaults(prev, result.value, { saved: submitted }));
      setSaved(scopeRef.current === scope);
    }
  };
  const canSave = dirty && !busy && !conflict;
  const save = async () => {
    if (!patch || !canSave || writing.current || scope !== scopeRef.current) return;
    if (!DefaultsPatchSchema.safeParse(patch).success) {
      setFailure("请检查模型名（最多 128 字节，允许 / 分组）和参考目录（最多 8 个绝对路径）。");
      return;
    }
    await persist(patch);
  };
  const persist = async (patch: NonNullable<ReturnType<typeof changes>>) => {
    writing.current = true;
    setSaving(true);
    setFailure("");
    try {
      accept(await api.patch(patch), patch);
    } catch {
      if (scopeRef.current.api === api)
        setFailure("未能保存，请检查模型名、目录是否存在及只读边界，或重新加载。");
    } finally {
      if (scopeRef.current.api === api) {
        writing.current = false;
        setSaving(false);
      }
    }
  };
  const status: Status = resolveStatus({
    loading,
    saving,
    conflict,
    failure,
    saved: saved && !dirty,
  });
  const error =
    failure || (conflict ? "版本冲突（409）。重新加载后将保留改动，请核对后再保存。" : "");
  return {
    base,
    draft,
    workspaceId,
    status,
    error,
    dirty,
    busy,
    edit,
    save,
    reload: () => load("reload"),
    discard: () => load("discard"),
  };
}

function resolveStatus(state: {
  loading: boolean;
  saving: boolean;
  conflict: boolean;
  failure: string;
  saved: boolean;
}): Status {
  if (state.loading) return "loading";
  if (state.saving) return "saving";
  if (state.conflict) return "conflict";
  if (state.failure) return "error";
  return state.saved ? "saved" : "ready";
}

export type SettingsEditor = ReturnType<typeof useSettingsDefaults>;

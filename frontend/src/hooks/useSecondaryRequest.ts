import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { ApiError } from "../services/apiErrors";

type Source<T> = () => Promise<T>;
interface Snapshot<T> {
  readonly source: Source<T>;
  readonly data?: T;
  readonly error: string;
  readonly loading: boolean;
}

function message(error: unknown) {
  if (error instanceof ApiError) {
    if (error.status === 404) return "记录不存在或已变更，请刷新列表。";
    if (error.status === 409) return "当前快照不可用，请稍后重试。";
    if (error.code === "SCHEMA_ERROR") return "响应与本机协议不符。";
  }
  return "读取失败，请检查守护进程状态。";
}

// source 的身份包含工作区、选中项、筛选条件或页码，切换后不渲染旧快照。
export function useSecondaryRequest<T>(source: Source<T> | null) {
  const loadSeqRef = useRef(0);
  const [snapshot, setSnapshot] = useState<Snapshot<T> | null>(null);
  const reload = useCallback(async () => {
    if (!source) return;
    const seq = ++loadSeqRef.current;
    setSnapshot((prev) => ({
      source,
      data: prev?.source === source ? prev.data : undefined,
      loading: true,
      error: "",
    }));
    try {
      const data = await source();
      if (seq === loadSeqRef.current) setSnapshot({ source, data, loading: false, error: "" });
    } catch (error) {
      if (seq === loadSeqRef.current)
        setSnapshot((prev) => ({
          source,
          data: prev?.source === source ? prev.data : undefined,
          loading: false,
          error: message(error),
        }));
    }
  }, [source]);
  useLayoutEffect(() => {
    void reload();
    return () => {
      loadSeqRef.current++;
    };
  }, [reload]);
  const current = snapshot?.source === source ? snapshot : null;
  return {
    data: current?.data,
    loading: current?.loading ?? Boolean(source),
    error: current?.error ?? "",
    reload,
  };
}

import { useCallback, useEffect, useState } from "react";
import { readMigratedStorageItem } from "./storageMigration";

export const ALIAS_STORAGE_KEY = "lockbay.agentAliases.v1";
export const LEGACY_ALIAS_STORAGE_KEY = "ah.agentAliases.v1";
export const MAX_AGENT_ALIAS_LENGTH = 32;

type AliasStore = Readonly<Record<string, Readonly<Record<string, string>>>>;

function sanitizeRepoAliases(rawMap: unknown): Record<string, string> {
  const clean: Record<string, string> = {};
  if (!rawMap || typeof rawMap !== "object" || Array.isArray(rawMap)) return clean;
  for (const [k, v] of Object.entries(rawMap)) {
    if (typeof v === "string") {
      const trimmed = normalizeAliasInput(v);
      if (trimmed.length > 0) clean[k] = trimmed;
    }
  }
  return clean;
}

function readAliasStore(): AliasStore {
  try {
    const storage = typeof window !== "undefined" ? window.localStorage : null;
    const raw = readMigratedStorageItem(storage, ALIAS_STORAGE_KEY, LEGACY_ALIAS_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const cleanStore: Record<string, Record<string, string>> = {};
      for (const [repoKey, repoVal] of Object.entries(parsed)) {
        const sanitized = sanitizeRepoAliases(repoVal);
        if (Object.keys(sanitized).length > 0) cleanStore[repoKey] = sanitized;
      }
      return cleanStore;
    }
  } catch {
    // 忽略受限环境或损坏的本地存储
  }
  return {};
}

function writeAliasStore(store: AliasStore): void {
  try {
    window.localStorage.setItem(ALIAS_STORAGE_KEY, JSON.stringify(store));
  } catch {
    // 忽略存储配额限制
  }
}

export function normalizeAliasInput(raw: string): string {
  return raw.trim().slice(0, MAX_AGENT_ALIAS_LENGTH);
}

export function resolveAgentDisplayName(
  agentId: string,
  aliases?: Readonly<Record<string, string>>,
): string {
  const raw = aliases && Object.hasOwn(aliases, agentId) ? aliases[agentId] : undefined;
  const custom = typeof raw === "string" ? raw.trim() : "";
  return custom.length > 0 ? custom : agentId;
}

export function formatAgentWithId(
  agentId: string,
  aliases?: Readonly<Record<string, string>>,
): string {
  const raw = aliases && Object.hasOwn(aliases, agentId) ? aliases[agentId] : undefined;
  const custom = typeof raw === "string" ? raw.trim() : "";
  return custom.length > 0 ? `${custom} (${agentId})` : agentId;
}

export function useAgentAliases(repoRoot: string | null) {
  const [store, setStore] = useState<AliasStore>(readAliasStore);

  useEffect(() => {
    setStore(readAliasStore());
  }, []);

  const aliases: Readonly<Record<string, string>> =
    repoRoot && Object.hasOwn(store, repoRoot) ? (store[repoRoot] ?? {}) : {};

  const getAliasesForRepo = useCallback(
    (targetRepo: string | null): Readonly<Record<string, string>> =>
      targetRepo && Object.hasOwn(store, targetRepo) ? (store[targetRepo] ?? {}) : {},
    [store],
  );

  const setAlias = useCallback(
    (agentId: string, rawName: string, targetRepoRoot?: string | null): void => {
      const target = targetRepoRoot ?? repoRoot;
      if (!target) return;
      const cleaned = normalizeAliasInput(rawName);
      setStore((prev) => {
        const existingRepo = Object.hasOwn(prev, target) ? prev[target] : undefined;
        const repoMap = { ...(existingRepo ?? {}) };
        if (cleaned.length === 0) {
          delete repoMap[agentId];
        } else {
          repoMap[agentId] = cleaned;
        }
        const next: Record<string, Readonly<Record<string, string>>> = { ...prev };
        if (Object.keys(repoMap).length === 0) {
          delete next[target];
        } else {
          next[target] = repoMap;
        }
        writeAliasStore(next);
        return next;
      });
    },
    [repoRoot],
  );

  const clearAlias = useCallback(
    (agentId: string, targetRepoRoot?: string | null): void => {
      setAlias(agentId, "", targetRepoRoot);
    },
    [setAlias],
  );

  return { aliases, aliasesByRepo: store, getAliasesForRepo, setAlias, clearAlias };
}

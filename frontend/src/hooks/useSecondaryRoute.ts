import { useLayoutEffect, useRef, useState } from "react";
import type { StageMode } from "../types/agentOs";
import { useEscapeLayer } from "./useKeymap";
import type { useWorkspaceNavigation } from "./useWorkspaceNavigation";
import { focusForegroundApprovalDock } from "./workbenchSlotActions";

export const secondaryPages = [
  { id: "skills-mcp", label: "Skills & MCP" },
  { id: "usage-budgets", label: "用量与预算" },
  { id: "worktrees-audit", label: "Worktrees & 安全审计" },
] as const;
export type SecondaryRoute = "workbench" | "settings" | (typeof secondaryPages)[number]["id"];

interface RouteOptions {
  readonly stageMode: StageMode;
  readonly selectStageMode: (mode: StageMode) => void;
  readonly foregroundPending: boolean;
  readonly backgroundId?: string;
  readonly workspaceId: string | null;
  readonly navigation: ReturnType<typeof useWorkspaceNavigation>;
}

export function useSecondaryRoute(options: RouteOptions) {
  const [page, setPage] = useState<SecondaryRoute>("workbench");
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [approvalTarget, setApprovalTarget] = useState<string | null>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const paletteFocus = useRef<HTMLElement | null>(null);
  const covered = page !== "workbench";
  const closePalette = () => setPaletteOpen(false);
  const togglePalette = () => {
    if (!paletteOpen) paletteFocus.current = activeElement();
    setPaletteOpen(!paletteOpen);
  };
  const go = (next: SecondaryRoute) => {
    if (!covered && next !== page) returnFocus.current = paletteFocus.current ?? activeElement();
    if (next !== page) paletteFocus.current = null;
    closePalette();
    setPage(next);
  };
  const back = () => go("workbench");
  const toggleSettings = () => go(page === "settings" ? "workbench" : "settings");
  const selectStageMode = (mode: StageMode) => {
    back();
    options.selectStageMode(mode);
  };
  const { workspaceId, stageMode, foregroundPending, backgroundId } = options;
  const focusApproval = () => {
    const target = foregroundPending ? workspaceId : backgroundId;
    if (!target) return;
    back();
    if (stageMode === "cli") options.selectStageMode("chat");
    if (target !== workspaceId) options.navigation.navigate(target, "approval");
    setApprovalTarget(target);
  };
  useLayoutEffect(() => {
    if (paletteOpen) return;
    paletteFocus.current?.focus();
    paletteFocus.current = null;
    if (covered) return;
    returnFocus.current?.focus();
    returnFocus.current = null;
    if (approvalTarget === workspaceId && foregroundPending && stageMode !== "cli") {
      focusForegroundApprovalDock();
      setApprovalTarget(null);
    }
  }, [approvalTarget, workspaceId, foregroundPending, covered, paletteOpen, stageMode]);
  useEscapeLayer(
    covered,
    () => {
      const focused = activeElement();
      if (focused?.matches("input, select, textarea, [contenteditable=true]")) focused.blur();
      else back();
    },
    undefined,
    1,
  );
  return {
    page,
    covered,
    go,
    back,
    toggleSettings,
    paletteOpen,
    togglePalette,
    closePalette,
    selectStageMode,
    focusApproval,
    pending: foregroundPending || Boolean(backgroundId),
  };
}

function activeElement() {
  return document.activeElement instanceof HTMLElement ? document.activeElement : null;
}

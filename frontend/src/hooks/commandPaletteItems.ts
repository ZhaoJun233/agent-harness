import type { AgentOsGoal, SkillSummary, StageMode } from "../types/agentOs";
import { repoDisplayName, type WorkspaceSummary } from "../types/workspaces";

import { type SecondaryRoute, secondaryPages } from "./useSecondaryRoute";

export interface CommandPaletteItem {
  readonly id: string;
  readonly group: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly shortcut?: string;
  readonly run: () => void;
}

export interface CommandBuilderInput {
  readonly workspaces: readonly WorkspaceSummary[];
  readonly goals: readonly AgentOsGoal[];
  readonly skills: readonly SkillSummary[];
  readonly onFocusWorkspace: (wsId: string) => void;
  readonly onSelectGoal: (goalId: string) => void;
  readonly onNewGoal: () => void;
  readonly onSelectStageMode: (mode: StageMode) => void;
  readonly onFocusApproval: () => void;
  readonly onToggleSidebar: () => void;
  readonly onToggleInspector: () => void;
  readonly onCycleTheme: () => void;
  readonly onOpenManualReview: () => void;
  readonly onOpenSettings?: () => void;
  readonly onNavigate?: (page: SecondaryRoute) => void;
}

export function buildCommandPaletteItems(
  input: CommandBuilderInput,
): readonly CommandPaletteItem[] {
  const core: CommandPaletteItem[] = [
    { id: "goal:new", group: "会话", title: "新建 Goal 对话", run: input.onNewGoal },
    {
      id: "stage:chat",
      group: "视图",
      title: "切换至对话模式 (Chat)",
      shortcut: "Alt+1",
      run: () => input.onSelectStageMode("chat"),
    },
    {
      id: "stage:cli",
      group: "视图",
      title: "切换至终端模式 (CLI)",
      shortcut: "Alt+2",
      run: () => input.onSelectStageMode("cli"),
    },
    {
      id: "stage:split",
      group: "视图",
      title: "切换至双栏分屏 (Chat + CLI)",
      shortcut: "Alt+3",
      run: () => input.onSelectStageMode("split"),
    },
    {
      id: "focus:approval",
      group: "调度",
      title: "聚焦当前审批或子进程提问",
      shortcut: "Alt+A",
      run: input.onFocusApproval,
    },
    {
      id: "panel:sidebar",
      group: "布局",
      title: "展开 / 收起左侧栏",
      shortcut: "Ctrl+B",
      run: input.onToggleSidebar,
    },
    {
      id: "panel:inspector",
      group: "布局",
      title: "展开 / 收起右侧检视器",
      shortcut: "Ctrl+]",
      run: input.onToggleInspector,
    },
    {
      id: "theme:cycle",
      group: "外观",
      title: "切换深色 / 浅色主题",
      shortcut: "Ctrl+Shift+L",
      run: input.onCycleTheme,
    },
    {
      id: "review:open",
      group: "检视",
      title: "打开进程只读回看与用量检视",
      run: input.onOpenManualReview,
    },
  ];
  if (input.onOpenSettings)
    core.push({
      id: "settings:open",
      group: "外观",
      title: "打开设置",
      shortcut: "Ctrl+,",
      run: input.onOpenSettings,
    });
  const { onNavigate } = input;
  if (onNavigate) {
    for (const { id, label } of secondaryPages) {
      core.push({ id: `${id}:open`, group: "导航", title: label, run: () => onNavigate(id) });
    }
  }
  const wsItems: CommandPaletteItem[] = input.workspaces.map((ws) => ({
    id: `ws:${ws.workspace_id}`,
    group: "工作区",
    title: `切换工作区 · ${repoDisplayName(ws.repo_root)}`,
    subtitle: ws.branch ?? ws.repo_root,
    run: () => input.onFocusWorkspace(ws.workspace_id),
  }));
  const goalItems: CommandPaletteItem[] = input.goals.map((g) => ({
    id: `goal:${g.goal_id}`,
    group: "会话",
    title: g.title,
    subtitle: `${g.state}${g.model_name ? ` · ${g.model_name}` : ""}`,
    run: () => input.onSelectGoal(g.goal_id),
  }));
  const skillItems: CommandPaletteItem[] = input.skills.map((s) => ({
    id: `skill:${s.id}`,
    group: "共享 Skills",
    title: s.name,
    subtitle: `${s.id} · ${s.trigger_summary}`,
    run: onNavigate ? () => onNavigate("skills-mcp") : input.onOpenManualReview,
  }));
  return [...core, ...goalItems, ...wsItems, ...skillItems];
}

import type { WsEvent } from "../types/protocol";
import type { WorkspaceInfo, WorkspaceSlice, WorkspaceSummary } from "../types/workspaces";
import type { MultiWorkspaceStore } from "./multiWorkspaceReducer";

type GitInfo = Pick<
  WorkspaceInfo,
  "workspace_id" | "branch" | "head_commit" | "is_git_repo" | "metadata_version"
>;

export function gitFields(info: GitInfo) {
  const { branch, head_commit, is_git_repo, metadata_version } = info;
  return { branch, head_commit, is_git_repo, metadata_version };
}

function advances(prev: GitInfo, incoming: GitInfo) {
  const a = prev.metadata_version;
  const b = incoming.metadata_version;
  if (prev.workspace_id !== incoming.workspace_id || !b) return false;
  if (!a) return true;
  return (
    a.instance === b.instance &&
    (b.mount > a.mount || (b.mount === a.mount && b.sequence > a.sequence))
  );
}

export function mergeGit(prev: GitInfo, incoming: GitInfo) {
  const legacy = !prev.metadata_version && prev.workspace_id === incoming.workspace_id;
  return gitFields(legacy || advances(prev, incoming) ? incoming : prev);
}

export function applyVersionedMetadata(
  state: MultiWorkspaceStore,
  items: readonly GitInfo[],
): MultiWorkspaceStore {
  let changed: Record<string, WorkspaceSlice> | undefined;
  for (const item of items) {
    const slice = state.workspacesById[item.workspace_id];
    if (!slice || !advances(slice.summary, item)) continue;
    const fields = gitFields(item);
    changed ??= { ...state.workspacesById };
    changed[item.workspace_id] = {
      ...slice,
      summary: { ...slice.summary, ...fields },
      info: slice.info && { ...slice.info, ...fields },
    };
  }
  return changed ? { ...state, workspacesById: changed } : state;
}

export function createMetadataAuthority() {
  let current: string | undefined;
  const retired = new Set<string>();
  return {
    acceptsEvent(event: WsEvent): boolean {
      if (event.type === "workspaces_changed")
        return this.acceptsSnapshot(event.payload.workspaces);
      return (
        event.type !== "workspace_changed" || this.accepts(event.payload.metadata_version?.instance)
      );
    },
    acceptsSnapshot(items: readonly WorkspaceSummary[]) {
      return items.every((w) => this.accepts(w.metadata_version?.instance));
    },
    accepts(instance: string | undefined) {
      return !instance || !current || instance === current;
    },
    confirm(instance: string | undefined, onReplacement: () => void) {
      if (!instance || instance === current) return true;
      if (retired.has(instance)) return false;
      if (current) {
        retired.add(current);
        onReplacement();
      }
      current = instance;
      return true;
    },
  };
}

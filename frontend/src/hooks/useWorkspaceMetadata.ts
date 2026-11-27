import { useCallback, useRef, useState } from "react";
import type { WorkspaceInfo } from "../types/protocol";

export function useWorkspaceMetadata() {
  const [workspace, setWorkspace] = useState<WorkspaceInfo | null>(null);
  const revision = useRef(0);
  const root = useRef<string | null>(null);
  const apply = useCallback((info: WorkspaceInfo, expected = revision.current): void => {
    if (expected !== revision.current) return;
    revision.current += 1;
    root.current = info.repo_root;
    setWorkspace(info);
  }, []);
  return { workspace, revision, root, apply };
}

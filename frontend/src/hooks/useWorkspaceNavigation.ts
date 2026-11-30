import { useCallback, useEffect, useRef, useState } from "react";

interface Navigation {
  readonly workspaceId: string;
  readonly arrival?: () => void;
}

export function useWorkspaceNavigation(
  activeId: string | null,
  focusWorkspace: (id: string, onAccepted: () => void, onRejected: () => void) => Promise<unknown>,
  retainFocus: () => void,
  approval: { readonly agentId?: string; readonly pending: boolean; readonly canReveal: boolean },
  revealAgent: (id: string) => void,
) {
  const latest = useRef<Navigation | null>(null);
  const [accepted, setAccepted] = useState<Navigation | null>(null);
  const [following, setFollowing] = useState<string | null>(null);
  const previousWorkspace = useRef(activeId);

  const cancel = useCallback(() => {
    latest.current = null;
    setAccepted(null);
    setFollowing(null);
  }, []);

  const navigate = (workspaceId: string, arrival?: (() => void) | "approval"): void => {
    setFollowing(arrival === "approval" ? workspaceId : null);
    const request = { workspaceId, arrival: typeof arrival === "function" ? arrival : undefined };
    latest.current = request;
    setAccepted(null);
    void focusWorkspace(
      workspaceId,
      () => {
        if (latest.current === request && arrival !== "approval") setAccepted(request);
      },
      () => {
        if (latest.current === request) cancel();
      },
    );
  };

  useEffect(() => {
    const departed = previousWorkspace.current;
    previousWorkspace.current = activeId;
    if (following === departed && departed !== activeId) setFollowing(null);
    if (!following || following !== activeId) return;
    if (approval.agentId && approval.canReveal) revealAgent(approval.agentId);
    else if (!approval.agentId && !approval.pending) setFollowing(null);
  }, [activeId, following, approval.agentId, approval.canReveal, approval.pending, revealAgent]);

  useEffect(() => {
    if (!accepted || accepted !== latest.current) return;
    if (accepted.workspaceId !== activeId) return cancel();
    accepted.arrival?.();
    cancel();
  }, [accepted, activeId, cancel]);

  return {
    navigate,
    clearArrival: cancel,
    showApproval: () => {
      retainFocus();
      cancel();
      setFollowing(activeId);
    },
    cancel: () => {
      retainFocus();
      cancel();
    },
  };
}

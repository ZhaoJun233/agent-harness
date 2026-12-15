import type { AgentOsWsEvent } from "../types/agentOsPayloads";

type AgentOsListener = (event: AgentOsWsEvent) => void;

const listeners = new Set<AgentOsListener>();

export function emitAgentOsEvent(event: AgentOsWsEvent): void {
  for (const listener of Array.from(listeners)) {
    listener(event);
  }
}

export function subscribeAgentOsEvent(listener: AgentOsListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

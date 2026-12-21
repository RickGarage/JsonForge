/**
 * Docked AI Agent panel (editor layout). The chat itself lives in
 * `AgentChat` so the same component powers the full-screen AI workspace.
 */
import { AgentChat } from "../agent/AgentChat";

interface Props {
  onOpenSettings(): void;
}

export function AgentPanel({ onOpenSettings }: Props) {
  return (
    <div className="jf-panel">
      <AgentChat variant="dock" onOpenSettings={onOpenSettings} />
    </div>
  );
}

import type { Agent } from "@/stores/session-store";
import { isSidebarActiveAgent } from "@/utils/sidebar-agent-state";

export const RECENT_CONVERSATION_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;

export function resolveConversationActivityTime(
  agent: Pick<Agent, "lastActivityAt" | "lastUserMessageAt" | "attentionTimestamp">,
  liveActivityAt?: Date,
): number {
  return Math.max(
    agent.lastActivityAt.getTime(),
    liveActivityAt?.getTime() ?? 0,
    agent.lastUserMessageAt?.getTime() ?? 0,
    agent.attentionTimestamp?.getTime() ?? 0,
  );
}

export function selectActivityConversations(input: {
  entries: readonly Agent[];
  liveActivityByAgentId: ReadonlyMap<string, Date>;
  isTurnActive: (agent: Agent) => boolean;
  now: number;
}): Agent[] {
  const seen = new Set<string>();
  const candidates: Array<{ agent: Agent; active: boolean; activityTime: number }> = [];

  for (const agent of input.entries) {
    const key = `${agent.serverId}:${agent.id}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);

    const activityTime = resolveConversationActivityTime(
      agent,
      input.liveActivityByAgentId.get(agent.id),
    );
    const active = isSidebarActiveAgent({
      status: input.isTurnActive(agent) ? "running" : agent.status,
      backgroundWork: agent.backgroundWork,
      pendingPermissionCount: agent.pendingPermissions.length,
      requiresAttention: agent.requiresAttention,
      attentionReason: agent.attentionReason,
    });
    // 活跃中的对话无论多久前创建都保留，避免漏掉需要处理或仍在运行的会话。
    if (!active && input.now - activityTime > RECENT_CONVERSATION_WINDOW_MS) {
      continue;
    }
    candidates.push({ agent, active, activityTime });
  }

  candidates.sort((a, b) => {
    const activeDiff = Number(b.active) - Number(a.active);
    if (activeDiff !== 0) {
      return activeDiff;
    }
    return b.activityTime - a.activityTime;
  });

  return candidates.map((item) => {
    return item.agent;
  });
}

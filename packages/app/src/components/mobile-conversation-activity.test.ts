import { describe, expect, test } from "vitest";
import type { Agent } from "@/stores/session-store";
import {
  RECENT_CONVERSATION_WINDOW_MS,
  resolveConversationActivityTime,
  selectActivityConversations,
} from "./mobile-conversation-activity";

const NOW = Date.parse("2026-12-25T12:00:00.000Z");

function createAgent(overrides: Partial<Agent> & Pick<Agent, "id">): Agent {
  const defaultTime = new Date(NOW - RECENT_CONVERSATION_WINDOW_MS - 60_000);
  return {
    serverId: "host-1",
    provider: "codex",
    status: "idle",
    turn: { phase: "idle", cancellationRequestId: null },
    createdAt: defaultTime,
    updatedAt: defaultTime,
    lastUserMessageAt: null,
    lastActivityAt: defaultTime,
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: false,
      supportsMcpServers: false,
      supportsReasoningStream: false,
      supportsToolInvocations: true,
    },
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    title: overrides.id,
    cwd: "/repo",
    model: null,
    parentAgentId: null,
    labels: {},
    ...overrides,
  };
}

describe("resolveConversationActivityTime", () => {
  test("takes the latest timestamp across agent fields and live activity", () => {
    const base = createAgent({
      id: "a",
      lastActivityAt: new Date(NOW - 10_000),
      lastUserMessageAt: new Date(NOW - 5_000),
      attentionTimestamp: new Date(NOW - 8_000),
    });

    expect(resolveConversationActivityTime(base)).toBe(NOW - 5_000);
    expect(resolveConversationActivityTime(base, new Date(NOW - 1_000))).toBe(NOW - 1_000);
  });
});

describe("selectActivityConversations", () => {
  test("keeps active conversations older than 3 days ahead of recent idle ones", () => {
    const oldRunning = createAgent({
      id: "old-running",
      status: "running",
      lastActivityAt: new Date(NOW - 10 * 24 * 60 * 60 * 1000),
    });
    const oldAttention = createAgent({
      id: "old-attention",
      status: "idle",
      requiresAttention: true,
      attentionReason: "finished",
      lastActivityAt: new Date(NOW - 5 * 24 * 60 * 60 * 1000),
    });
    const recentOlder = createAgent({
      id: "recent-older",
      lastActivityAt: new Date(NOW - RECENT_CONVERSATION_WINDOW_MS),
    });
    const recentNewer = createAgent({
      id: "recent-newer",
      lastActivityAt: new Date(NOW - 60_000),
    });
    const staleIdle = createAgent({
      id: "stale-idle",
      lastActivityAt: new Date(NOW - RECENT_CONVERSATION_WINDOW_MS - 1),
    });

    const result = selectActivityConversations({
      entries: [staleIdle, recentOlder, oldRunning, recentNewer, oldAttention],
      liveActivityByAgentId: new Map(),
      isTurnActive: () => {
        return false;
      },
      now: NOW,
    });

    expect(
      result.map((agent) => {
        return agent.id;
      }),
    ).toEqual(["old-attention", "old-running", "recent-newer", "recent-older"]);
  });

  test("honors live activity, user message time, attention time, and active turns", () => {
    const liveRecent = createAgent({ id: "live-recent" });
    const userRecent = createAgent({
      id: "user-recent",
      lastUserMessageAt: new Date(NOW - 2_000),
    });
    const attentionRecent = createAgent({
      id: "attention-recent",
      attentionTimestamp: new Date(NOW - 1_000),
    });
    const turnActive = createAgent({
      id: "turn-active",
      status: "idle",
    });

    const result = selectActivityConversations({
      entries: [liveRecent, userRecent, attentionRecent, turnActive],
      liveActivityByAgentId: new Map([["live-recent", new Date(NOW - 3_000)]]),
      isTurnActive: (agent) => {
        return agent.id === "turn-active";
      },
      now: NOW,
    });

    expect(
      result.map((agent) => {
        return agent.id;
      }),
    ).toEqual(["turn-active", "attention-recent", "user-recent", "live-recent"]);
  });

  test("deduplicates entries by serverId and id and handles empty lists", () => {
    const first = createAgent({
      id: "dup",
      lastActivityAt: new Date(NOW - 1_000),
    });
    const second = createAgent({
      id: "dup",
      lastActivityAt: new Date(NOW - 5_000),
    });
    const otherHost = createAgent({
      id: "dup",
      serverId: "host-2",
      lastActivityAt: new Date(NOW - 2_000),
    });

    expect(
      selectActivityConversations({
        entries: [],
        liveActivityByAgentId: new Map(),
        isTurnActive: () => {
          return false;
        },
        now: NOW,
      }),
    ).toEqual([]);

    const result = selectActivityConversations({
      entries: [first, second, otherHost],
      liveActivityByAgentId: new Map(),
      isTurnActive: () => {
        return false;
      },
      now: NOW,
    });

    expect(
      result.map((agent) => {
        return `${agent.serverId}:${agent.id}`;
      }),
    ).toEqual(["host-1:dup", "host-2:dup"]);
  });
});

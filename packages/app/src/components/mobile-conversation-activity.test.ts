import { describe, expect, test } from "vitest";
import type { Agent } from "@/stores/session-store";
import {
  RECENT_CONVERSATION_WINDOW_MS,
  resolveConversationActivityTime,
  selectActivityConversations,
} from "./mobile-conversation-activity";
import { groupConversations, indexCodexThreads } from "./mobile-conversation-groups";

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

test("按主机和线程匹配分区，保留手动顺序，定时任务移出后不留空目录", () => {
  const project = {
    viewKey: "repo",
    projectName: "Repo",
    projectKind: "git" as const,
    iconWorkingDir: "/repo",
    hosts: [],
    workspaces: [],
  };
  const first = createAgent({ id: "a", persistence: { provider: "codex", sessionId: "t1" } });
  const second = createAgent({ id: "b", persistence: { provider: "codex", sessionId: "t2" } });
  const job = createAgent({ id: "j", persistence: { provider: "codex", sessionId: "task" } });
  const otherHost = createAgent({ ...job, serverId: "host-2" });
  const local = createAgent({ id: "local" });
  const projects = [
    { project, entries: [first, otherHost, second, local] },
    {
      project: { ...project, viewKey: "task-dir", projectKind: "non_git" as const },
      entries: [job],
    },
    { project: { ...project, viewKey: "empty" }, entries: [] },
  ];
  const groups = groupConversations(projects, [
    {
      serverId: "host-1",
      threads: indexCodexThreads(projects).get("host-1")!,
      sections: [
        { id: "s1", name: "工作", threadIds: ["t2", "gone", "t1"] },
        { id: "s2", name: "定时", threadIds: ["task"] },
      ],
    },
  ]);
  expect(
    groups.map((group) => {
      return [group.name, group.entries];
    }),
  ).toEqual([
    ["工作", [second, first]],
    ["定时", [job]],
    ["Repo", [otherHost, local]],
    ["Repo", []],
  ]);
  expect(
    groupConversations(projects, []).map((group) => {
      return group.entries;
    }),
  ).toEqual(
    projects.map((group) => {
      return group.entries;
    }),
  );
});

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
  test("keeps active conversations older than 24 hours ahead of recent idle ones", () => {
    const oldRunning = createAgent({
      id: "old-running",
      status: "running",
      lastUserMessageAt: new Date(NOW - 10 * 24 * 60 * 60 * 1000),
    });
    const oldAttention = createAgent({
      id: "old-attention",
      status: "idle",
      requiresAttention: true,
      attentionReason: "finished",
      lastUserMessageAt: new Date(NOW - 5 * 24 * 60 * 60 * 1000),
    });
    const recentOlder = createAgent({
      id: "recent-older",
      lastUserMessageAt: new Date(NOW - RECENT_CONVERSATION_WINDOW_MS),
    });
    const recentNewer = createAgent({
      id: "recent-newer",
      lastUserMessageAt: new Date(NOW - 60_000),
    });
    const staleIdle = createAgent({
      id: "stale-idle",
      lastUserMessageAt: new Date(NOW - 24 * 60 * 60 * 1000 - 1),
    });

    const result = selectActivityConversations({
      entries: [staleIdle, recentOlder, oldRunning, recentNewer, oldAttention],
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

  test("ignores record and attention updates but keeps recent messages and active turns", () => {
    const renamed = createAgent({ id: "renamed", lastActivityAt: new Date(NOW) });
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
      entries: [renamed, userRecent, attentionRecent, turnActive],
      isTurnActive: (agent) => {
        return agent.id === "turn-active";
      },
      now: NOW,
    });

    expect(
      result.map((agent) => {
        return agent.id;
      }),
    ).toEqual(["turn-active", "user-recent"]);
  });

  test("deduplicates entries by serverId and id and handles empty lists", () => {
    const first = createAgent({
      id: "dup",
      lastUserMessageAt: new Date(NOW - 1_000),
    });
    const second = createAgent({
      id: "dup",
      lastUserMessageAt: new Date(NOW - 5_000),
    });
    const otherHost = createAgent({
      id: "dup",
      serverId: "host-2",
      lastUserMessageAt: new Date(NOW - 2_000),
    });

    expect(
      selectActivityConversations({
        entries: [],
        isTurnActive: () => {
          return false;
        },
        now: NOW,
      }),
    ).toEqual([]);

    const result = selectActivityConversations({
      entries: [first, second, otherHost],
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

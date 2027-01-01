import { assertCodexArchiveAllowed, codexHandoff, isCodexHandoffPending } from "./codex-handoff.js";
import { createServer } from "node:http";
import { once } from "node:events";
import { CodexSessionImport } from "./codex-import.js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  AgentManager,
  ManagedAgent,
  ManagedImportableProviderSession,
} from "./agent-manager.js";
import { AgentStorage, type StoredAgentRecord } from "./agent-storage.js";
import type { FetchRecentProviderSessionsRequestMessage } from "@getpaseo/protocol/messages";
import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import type { AgentTimelineItem } from "./agent-sdk-types.js";
import { createPersistedWorkspaceRecord } from "../workspace-registry.js";
import type { WorkspaceProvisioningService } from "../session/workspace-provisioning/workspace-provisioning-service.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import {
  type ImportSessionAgentManager,
  ImportSessionsRequestError,
  importProviderSession,
  listImportableProviderSessions,
  normalizeImportAgentRequest,
} from "./import-sessions.js";

const directorySymlinkType = process.platform === "win32" ? "junction" : "dir";
const importTestDirectories: string[] = [];

const TEST_CAPABILITIES = {
  supportsStreaming: true,
  supportsSessionPersistence: true,
  supportsDynamicModes: false,
  supportsMcpServers: false,
  supportsReasoningStream: false,
  supportsToolInvocations: true,
};

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  for (const directory of importTestDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function makeImportableSession(args: {
  provider?: string;
  sessionId: string;
  nativeHandle?: string;
  cwd?: string;
  title?: string | null;
  lastActivityAt: string;
  firstPrompt?: string;
  lastPrompt?: string;
}): ManagedImportableProviderSession {
  const provider = args.provider ?? "codex";
  const cwd = args.cwd ?? "/tmp/project";
  return {
    provider,
    providerHandleId: args.nativeHandle ?? args.sessionId,
    cwd,
    title: args.title ?? null,
    lastActivityAt: new Date(args.lastActivityAt),
    firstPromptPreview: args.firstPrompt ?? null,
    lastPromptPreview: args.lastPrompt ?? args.firstPrompt ?? null,
  };
}

function makeImportableSessionsResult(sessions: ManagedImportableProviderSession[]) {
  return { sessions, providerErrors: [] };
}

function makeManagedAgent(args: {
  id?: string;
  provider?: string;
  cwd: string;
  sessionId: string;
  nativeHandle?: string;
  title?: string | null;
}): ManagedAgent {
  const provider = args.provider ?? "codex";
  return {
    id: args.id ?? "00000000-0000-4000-8000-000000000632",
    provider,
    cwd: args.cwd,
    capabilities: TEST_CAPABILITIES,
    config: { provider, cwd: args.cwd, title: args.title },
    createdAt: new Date("2026-04-30T00:00:00.000Z"),
    updatedAt: new Date("2026-04-30T00:00:00.000Z"),
    availableModes: [],
    currentModeId: null,
    pendingPermissions: new Map(),
    bufferedPermissionResolutions: new Map(),
    inFlightPermissionResponses: new Set(),
    pendingReplacement: false,
    persistence: {
      provider,
      sessionId: args.sessionId,
      ...(args.nativeHandle ? { nativeHandle: args.nativeHandle } : {}),
      metadata: { provider, cwd: args.cwd },
    },
    lastUserMessageAt: null,
    attention: { requiresAttention: false },
    foregroundTurnWaiters: new Set(),
    finalizedForegroundTurnIds: new Set(),
    unsubscribeSession: null,
    internal: false,
    labels: {},
    lifecycle: "closed",
    session: null,
    activeForegroundTurnId: null,
  } satisfies ManagedAgent;
}

function createImportWorkspace(
  workspaceId: string,
): Pick<WorkspaceProvisioningService, "runInImportWorkspace"> {
  return {
    async runInImportWorkspace(input, operation) {
      const workspace = createPersistedWorkspaceRecord({
        workspaceId,
        projectId: `project-${workspaceId}`,
        cwd: input.cwd,
        kind: "directory",
        displayName: "imported",
        createdAt: "2026-04-30T00:00:00.000Z",
        updatedAt: "2026-04-30T00:00:00.000Z",
      });
      return {
        value: await operation(workspace),
        createdWorkspace: null,
      };
    },
  };
}

function makeRequest(
  overrides: Partial<FetchRecentProviderSessionsRequestMessage> = {},
): FetchRecentProviderSessionsRequestMessage {
  return {
    type: "fetch_recent_provider_sessions_request",
    requestId: "recent-provider-sessions",
    ...overrides,
  };
}

test("listImportableProviderSessions filters, sorts, limits, and projects importable sessions", async () => {
  const cwd = "/tmp/project";
  const sessions = [
    makeImportableSession({
      sessionId: "outside-cwd",
      nativeHandle: "outside-cwd-handle",
      cwd: "/tmp/elsewhere",
      title: "Outside cwd",
      lastActivityAt: "2026-04-30T12:05:00.000Z",
    }),
    makeImportableSession({
      sessionId: "stored-session",
      nativeHandle: "stored-handle",
      cwd,
      title: "Already stored",
      lastActivityAt: "2026-04-30T12:04:00.000Z",
      firstPrompt: "stored prompt",
    }),
    makeImportableSession({
      sessionId: "older-session",
      nativeHandle: "older-handle",
      cwd,
      title: "Older than since",
      lastActivityAt: "2026-04-29T23:59:59.000Z",
    }),
    makeImportableSession({
      sessionId: "newer-session",
      nativeHandle: "newer-handle",
      cwd,
      title: "Newer import",
      lastActivityAt: "2026-04-30T12:02:00.000Z",
      firstPrompt: "newer first prompt",
      lastPrompt: "newer last prompt",
    }),
    makeImportableSession({
      sessionId: "second-session",
      nativeHandle: "second-handle",
      cwd,
      title: "Second import",
      lastActivityAt: "2026-04-30T12:00:00.000Z",
      firstPrompt: "second prompt",
    }),
    makeImportableSession({
      sessionId: "third-session",
      nativeHandle: "third-handle",
      cwd,
      title: "Third import",
      lastActivityAt: "2026-04-30T11:59:00.000Z",
      firstPrompt: "third prompt",
    }),
    makeImportableSession({
      sessionId: "live-session",
      nativeHandle: "live-handle",
      cwd,
      title: "Already live",
      lastActivityAt: "2026-04-30T12:01:00.000Z",
      firstPrompt: "live prompt",
    }),
  ];
  const listImportableSessions = vi.fn(async () => makeImportableSessionsResult(sessions));
  const agentManager = {
    listAgents: () =>
      [
        {
          provider: "codex",
          persistence: {
            provider: "codex",
            sessionId: "live-session",
            nativeHandle: "live-handle",
          },
        },
      ] as ManagedAgent[],
    listImportableSessions,
  } satisfies Pick<AgentManager, "listAgents" | "listImportableSessions">;
  const agentStorage = {
    listAll: async () => [
      {
        provider: "codex",
        persistence: {
          provider: "codex",
          sessionId: "stored-session",
          nativeHandle: "stored-handle",
        },
      } as StoredAgentRecord,
    ],
  } satisfies Pick<AgentStorage, "listAll">;

  const result = await listImportableProviderSessions({
    request: makeRequest({
      cwd,
      providers: ["codex"],
      since: "2026-04-30T00:00:00.000Z",
      limit: 2,
    }),
    agentManager,
    agentStorage,
    providerSnapshotManager: { getProviderLabel: () => "Codex" },
  });

  expect(listImportableSessions).toHaveBeenCalledWith({
    limit: 4,
    providerFilter: new Set(["codex"]),
    cwd,
  });
  expect(result).toEqual({
    filteredAlreadyImportedCount: 2,
    providerErrors: [],
    entries: [
      {
        providerId: "codex",
        providerLabel: "Codex",
        providerHandleId: "newer-handle",
        cwd,
        title: "Newer import",
        firstPromptPreview: "newer first prompt",
        lastPromptPreview: "newer last prompt",
        lastActivityAt: "2026-04-30T12:02:00.000Z",
      },
      {
        providerId: "codex",
        providerLabel: "Codex",
        providerHandleId: "second-handle",
        cwd,
        title: "Second import",
        firstPromptPreview: "second prompt",
        lastPromptPreview: "second prompt",
        lastActivityAt: "2026-04-30T12:00:00.000Z",
      },
    ],
  });
});

test("listImportableProviderSessions excludes sessions recorded in active previousSessions", async () => {
  const cwd = "/tmp/project";
  const previousClaude = makeImportableSession({
    provider: "claude",
    sessionId: "claude-before-switch",
    cwd,
    lastActivityAt: "2026-04-30T12:02:00.000Z",
  });
  const freshClaude = makeImportableSession({
    provider: "claude",
    sessionId: "claude-unimported",
    cwd,
    lastActivityAt: "2026-04-30T12:01:00.000Z",
  });
  const listImportableSessions = vi.fn(async (options?: { limit?: number }) =>
    makeImportableSessionsResult([previousClaude, freshClaude].slice(0, options?.limit)),
  );

  const result = await listImportableProviderSessions({
    request: makeRequest({ cwd, providers: ["claude"], limit: 5 }),
    agentManager: {
      listAgents: () => [],
      listImportableSessions,
    },
    agentStorage: {
      listAll: async () => [
        {
          id: "agent-switched",
          provider: "codex",
          persistence: { provider: "codex", sessionId: "codex-after-switch" },
          previousSessions: [{ provider: "claude", sessionId: "claude-before-switch" }],
        } as StoredAgentRecord,
      ],
    },
    providerSnapshotManager: { getProviderLabel: () => "Claude" },
  });

  expect(result.filteredAlreadyImportedCount).toBe(1);
  expect(result.entries.map((entry) => entry.providerHandleId)).toEqual(["claude-unimported"]);
});

test("listImportableProviderSessions looks past already-imported rows to fill the requested limit", async () => {
  const cwd = "/tmp/project";
  const imported = makeImportableSession({
    provider: "claude",
    sessionId: "already-imported",
    cwd,
    lastActivityAt: "2026-04-30T12:02:00.000Z",
  });
  const available = makeImportableSession({
    provider: "claude",
    sessionId: "available",
    cwd,
    lastActivityAt: "2026-04-30T12:01:00.000Z",
  });
  const listImportableSessions = vi.fn(async (options?: { limit?: number }) =>
    makeImportableSessionsResult([imported, available].slice(0, options?.limit)),
  );

  const result = await listImportableProviderSessions({
    request: makeRequest({ cwd, providers: ["claude"], limit: 1 }),
    agentManager: {
      listAgents: () => [],
      listImportableSessions,
    },
    agentStorage: {
      listAll: async () => [
        {
          provider: "claude",
          persistence: { provider: "claude", sessionId: "already-imported" },
        } as StoredAgentRecord,
      ],
    },
    providerSnapshotManager: { getProviderLabel: () => "Claude Code" },
  });

  expect(listImportableSessions).toHaveBeenCalledWith({
    limit: 2,
    providerFilter: new Set(["claude"]),
    cwd,
  });
  expect(result.entries.map((entry) => entry.providerHandleId)).toEqual(["available"]);
  expect(result.filteredAlreadyImportedCount).toBe(1);
});

test("listImportableProviderSessions requests a bounded deep scan for search results", async () => {
  const matchingSessions = [
    makeImportableSession({
      provider: "claude",
      sessionId: "title-match",
      cwd: "/tmp/archive",
      title: "Invoice cleanup",
      lastActivityAt: "2026-04-01T04:00:00.000Z",
    }),
    makeImportableSession({
      provider: "codex",
      sessionId: "first-prompt-match",
      cwd: "/tmp/archive",
      title: "Unrelated",
      firstPrompt: "Investigate invoice totals",
      lastActivityAt: "2026-04-01T03:00:00.000Z",
    }),
    makeImportableSession({
      provider: "pi",
      sessionId: "last-prompt-match",
      cwd: "/tmp/archive",
      title: "Unrelated",
      lastPrompt: "Finish invoice export",
      lastActivityAt: "2026-04-01T02:00:00.000Z",
    }),
    makeImportableSession({
      provider: "omp",
      sessionId: "cwd-match",
      cwd: "/tmp/invoice-service",
      title: "Unrelated",
      lastActivityAt: "2026-04-01T01:00:00.000Z",
    }),
  ];
  const listImportableSessions = vi.fn(async () => makeImportableSessionsResult(matchingSessions));

  const result = await listImportableProviderSessions({
    request: makeRequest({ query: "INVOICE", limit: 10 }),
    agentManager: { listAgents: () => [], listImportableSessions },
    agentStorage: { listAll: async () => [] },
    providerSnapshotManager: { getProviderLabel: (provider) => provider },
  });

  expect(listImportableSessions).toHaveBeenCalledWith({
    limit: 500,
    query: "invoice",
    scanLimit: 500,
    providerFilter: undefined,
    cwd: undefined,
  });
  expect(result.entries.map((entry) => entry.providerHandleId)).toEqual([
    "title-match",
    "first-prompt-match",
    "last-prompt-match",
    "cwd-match",
  ]);
});

test("listImportableProviderSessions includes a provider session after its Paseo agent is archived", async () => {
  const cwd = "/tmp/project";
  const archivedSession = makeImportableSession({
    provider: "claude",
    sessionId: "archived-session",
    cwd,
    title: "Archived import",
    lastActivityAt: "2026-04-30T12:00:00.000Z",
    firstPrompt: "import me again",
  });

  const result = await listImportableProviderSessions({
    request: makeRequest({ cwd, providers: ["claude"] }),
    agentManager: {
      listAgents: () => [],
      listImportableSessions: async () => makeImportableSessionsResult([archivedSession]),
    },
    agentStorage: {
      listAll: async () => [
        {
          provider: "claude",
          archivedAt: "2026-04-30T12:01:00.000Z",
          persistence: {
            provider: "claude",
            sessionId: "archived-session",
          },
        } as StoredAgentRecord,
      ],
    },
    providerSnapshotManager: { getProviderLabel: () => "Claude" },
  });

  expect(result.entries.map((entry) => entry.providerHandleId)).toEqual(["archived-session"]);
  expect(result.filteredAlreadyImportedCount).toBe(0);
});

test("listImportableProviderSessions includes an archived provider session still loaded in memory", async () => {
  const cwd = "/tmp/project";
  const agentId = "00000000-0000-4000-8000-000000000633";
  const archivedSession = makeImportableSession({
    provider: "claude",
    sessionId: "archived-live-session",
    cwd,
    title: "Archived live import",
    lastActivityAt: "2026-04-30T12:00:00.000Z",
    firstPrompt: "import the loaded session again",
  });

  const result = await listImportableProviderSessions({
    request: makeRequest({ cwd, providers: ["claude"] }),
    agentManager: {
      listAgents: () => [
        makeManagedAgent({
          id: agentId,
          provider: "claude",
          cwd,
          sessionId: "archived-live-session",
        }),
      ],
      listImportableSessions: async () => makeImportableSessionsResult([archivedSession]),
    },
    agentStorage: {
      listAll: async () => [
        {
          id: agentId,
          provider: "claude",
          archivedAt: "2026-04-30T12:01:00.000Z",
          persistence: {
            provider: "claude",
            sessionId: "archived-live-session",
          },
        } as StoredAgentRecord,
      ],
    },
    providerSnapshotManager: { getProviderLabel: () => "Claude" },
  });

  expect(result.entries.map((entry) => entry.providerHandleId)).toEqual(["archived-live-session"]);
  expect(result.filteredAlreadyImportedCount).toBe(0);
});

test("listImportableProviderSessions excludes archived background and internal agent sessions", async () => {
  const cwd = "/tmp/project";
  const archivedBackgroundSession = makeImportableSession({
    provider: "claude",
    sessionId: "archived-background-session",
    cwd,
    title: "Background plugin session",
    lastActivityAt: "2026-04-30T12:02:00.000Z",
  });
  const archivedInternalSession = makeImportableSession({
    provider: "claude",
    sessionId: "archived-internal-session",
    cwd,
    title: "Internal helper session",
    lastActivityAt: "2026-04-30T12:01:00.000Z",
  });
  const archivedForegroundSession = makeImportableSession({
    provider: "claude",
    sessionId: "archived-foreground-session",
    cwd,
    title: "Archived foreground session",
    lastActivityAt: "2026-04-30T12:00:00.000Z",
  });

  const result = await listImportableProviderSessions({
    request: makeRequest({ cwd, providers: ["claude"] }),
    agentManager: {
      listAgents: () => [],
      listImportableSessions: async () =>
        makeImportableSessionsResult([
          archivedBackgroundSession,
          archivedInternalSession,
          archivedForegroundSession,
        ]),
    },
    agentStorage: {
      listAll: async () => [
        {
          id: "00000000-0000-4000-8000-000000000634",
          provider: "claude",
          background: true,
          archivedAt: "2026-04-30T12:03:00.000Z",
          persistence: {
            provider: "claude",
            sessionId: "archived-background-session",
          },
        } as StoredAgentRecord,
        {
          id: "00000000-0000-4000-8000-000000000635",
          provider: "claude",
          internal: true,
          archivedAt: "2026-04-30T12:03:00.000Z",
          persistence: {
            provider: "claude",
            sessionId: "archived-internal-session",
          },
        } as StoredAgentRecord,
        {
          id: "00000000-0000-4000-8000-000000000636",
          provider: "claude",
          archivedAt: "2026-04-30T12:03:00.000Z",
          persistence: {
            provider: "claude",
            sessionId: "archived-foreground-session",
          },
        } as StoredAgentRecord,
      ],
    },
    providerSnapshotManager: { getProviderLabel: () => "Claude" },
  });

  expect(result.entries.map((entry) => entry.providerHandleId)).toEqual([
    "archived-foreground-session",
  ]);
  expect(result.filteredAlreadyImportedCount).toBe(2);
});

test("listImportableProviderSessions excludes an archived background agent still loaded in memory", async () => {
  const cwd = "/tmp/project";
  const agentId = "00000000-0000-4000-8000-000000000637";
  const archivedBackgroundSession = makeImportableSession({
    provider: "claude",
    sessionId: "archived-live-background-session",
    cwd,
    title: "Background live session",
    lastActivityAt: "2026-04-30T12:00:00.000Z",
  });

  const result = await listImportableProviderSessions({
    request: makeRequest({ cwd, providers: ["claude"] }),
    agentManager: {
      listAgents: () => [
        {
          ...makeManagedAgent({
            id: agentId,
            provider: "claude",
            cwd,
            sessionId: "archived-live-background-session",
          }),
          background: true,
        },
      ],
      listImportableSessions: async () => makeImportableSessionsResult([archivedBackgroundSession]),
    },
    agentStorage: {
      listAll: async () => [
        {
          id: agentId,
          provider: "claude",
          background: true,
          archivedAt: "2026-04-30T12:01:00.000Z",
          persistence: {
            provider: "claude",
            sessionId: "archived-live-background-session",
          },
        } as StoredAgentRecord,
      ],
    },
    providerSnapshotManager: { getProviderLabel: () => "Claude" },
  });

  expect(result.entries).toEqual([]);
  expect(result.filteredAlreadyImportedCount).toBe(1);
});

test("listImportableProviderSessions filters out metadata generation sessions", async () => {
  const cwd = "/tmp/project";
  const sessions = [
    makeImportableSession({
      sessionId: "metadata-session",
      nativeHandle: "metadata-handle",
      cwd,
      title: "Generate metadata for a coding agent based on the user prom...",
      lastActivityAt: "2026-04-30T12:05:00.000Z",
      firstPrompt:
        "Generate metadata for a coding agent based on the user prompt.\nTitle: short descriptive label (<= 40 chars).",
    }),
    makeImportableSession({
      sessionId: "real-session",
      nativeHandle: "real-handle",
      cwd,
      title: "Real session",
      lastActivityAt: "2026-04-30T12:00:00.000Z",
      firstPrompt: "hey hey",
    }),
  ];

  const result = await listImportableProviderSessions({
    request: makeRequest({ cwd, providers: ["codex"] }),
    agentManager: {
      listAgents: () => [],
      listImportableSessions: async () => makeImportableSessionsResult(sessions),
    } satisfies Pick<AgentManager, "listAgents" | "listImportableSessions">,
    agentStorage: {
      listAll: async () => [],
    } satisfies Pick<AgentStorage, "listAll">,
    providerSnapshotManager: { getProviderLabel: () => "Codex" },
  });

  expect(result.entries).toHaveLength(1);
  expect(result.entries[0].providerHandleId).toBe("real-handle");
  expect(result.filteredAlreadyImportedCount).toBe(0);
});

test("listImportableProviderSessions keeps realpath-equivalent cwd matches", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "paseo-import-cwd-"));
  const realCwd = path.join(root, "real-project");
  const linkedCwd = path.join(root, "linked-project");
  mkdirSync(realCwd, { recursive: true });
  symlinkSync(realCwd, linkedCwd, directorySymlinkType);
  const persistedCwd = realpathSync(linkedCwd);

  const result = await listImportableProviderSessions({
    request: makeRequest({ cwd: linkedCwd, providers: ["pi"] }),
    agentManager: {
      listAgents: () => [],
      listImportableSessions: async () =>
        makeImportableSessionsResult([
          makeImportableSession({
            provider: "pi",
            sessionId: "pi-session",
            nativeHandle: "pi-handle",
            cwd: persistedCwd,
            title: "Pi session",
            lastActivityAt: "2026-04-30T12:00:00.000Z",
            firstPrompt: "remember this",
          }),
        ]),
    } satisfies Pick<AgentManager, "listAgents" | "listImportableSessions">,
    agentStorage: {
      listAll: async () => [],
    } satisfies Pick<AgentStorage, "listAll">,
    providerSnapshotManager: { getProviderLabel: () => "Pi" },
  });

  expect(result.entries.map((entry) => entry.providerHandleId)).toEqual(["pi-handle"]);
});

test("listImportableProviderSessions rejects invalid since values", async () => {
  await expect(
    listImportableProviderSessions({
      request: makeRequest({ since: "not-a-date" }),
      agentManager: {
        listAgents: () => [],
        listImportableSessions: async () => makeImportableSessionsResult([]),
      } satisfies Pick<AgentManager, "listAgents" | "listImportableSessions">,
      agentStorage: {
        listAll: async () => [],
      } satisfies Pick<AgentStorage, "listAll">,
      providerSnapshotManager: { getProviderLabel: () => "" },
    }),
  ).rejects.toMatchObject(
    new ImportSessionsRequestError("invalid_since", "Invalid recent provider sessions since"),
  );
});

test("normalizeImportAgentRequest accepts new and legacy import handle shapes", () => {
  expect(
    normalizeImportAgentRequest({
      type: "import_agent_request",
      requestId: "new-shape",
      providerId: "custom-codex",
      providerHandleId: "thread-1",
    }),
  ).toEqual({
    requestId: "new-shape",
    provider: "custom-codex",
    providerHandleId: "thread-1",
  });

  expect(
    normalizeImportAgentRequest({
      type: "import_agent_request",
      requestId: "legacy-shape",
      provider: "codex",
      sessionId: "thread-2",
    }),
  ).toEqual({
    requestId: "legacy-shape",
    provider: "codex",
    providerHandleId: "thread-2",
  });
});

test("normalizeImportAgentRequest carries a request for a new workspace", () => {
  expect(
    normalizeImportAgentRequest({
      type: "import_agent_request",
      requestId: "new-workspace",
      providerId: "codex",
      providerHandleId: "thread-1",
      cwd: "/tmp/repo",
      newWorkspace: true,
    }),
  ).toEqual({
    requestId: "new-workspace",
    provider: "codex",
    providerHandleId: "thread-1",
    cwd: "/tmp/repo",
    newWorkspace: true,
  });
});

test("normalizeImportAgentRequest rejects a request for both an existing and a new workspace", () => {
  expect(
    normalizeImportAgentRequest({
      type: "import_agent_request",
      requestId: "conflicting-placement",
      providerId: "codex",
      providerHandleId: "thread-1",
      cwd: "/tmp/repo",
      workspaceId: "wks_0000000000000001",
      newWorkspace: true,
    }),
  ).toEqual({ error: "Import targets either workspaceId or a new workspace, not both" });
});

function makeStoredProviderSession(input: {
  id: string;
  cwd: string;
  sessionId: string;
  nativeHandle?: string;
  workspaceId?: string;
  labels?: Record<string, string>;
  archivedAt?: string | null;
}): StoredAgentRecord {
  return {
    id: input.id,
    provider: "codex",
    cwd: input.cwd,
    workspaceId: input.workspaceId ?? "ws-archived",
    createdAt: "2026-04-30T10:00:00.000Z",
    updatedAt: "2026-04-30T11:00:00.000Z",
    lastActivityAt: "2026-04-30T10:30:00.000Z",
    lastUserMessageAt: null,
    labels: input.labels ?? {},
    config: { provider: "codex", cwd: input.cwd },
    persistence: {
      provider: "codex",
      sessionId: input.sessionId,
      nativeHandle: input.nativeHandle ?? input.sessionId,
      metadata: { provider: "codex", cwd: input.cwd },
    },
    archivedAt: input.archivedAt === undefined ? "2026-04-30T12:00:00.000Z" : input.archivedAt,
  };
}

class ProviderImportHarness {
  readonly storage: AgentStorage;
  readonly manager: ImportSessionAgentManager;
  readonly snapshot: ManagedAgent;
  readonly freshImports: unknown[] = [];
  readonly closedAgentIds: string[] = [];
  timeline: AgentTimelineItem[] = [];
  activeAgent: ManagedAgent | null = null;
  resumeError: Error | null = null;
  resumeAttempts = 0;
  private unarchiveWait: Promise<void> | null = null;
  private releaseUnarchive: (() => void) | null = null;

  private constructor(input: { storage: AgentStorage; snapshot: ManagedAgent }) {
    this.storage = input.storage;
    this.snapshot = input.snapshot;
    this.manager = {
      importProviderSession: async (request: unknown) => {
        this.freshImports.push(request);
        this.activeAgent = this.snapshot;
        return this.snapshot;
      },
      unarchiveSnapshot: async (
        agentId: string,
        updates?: { workspaceId?: string; labels?: Record<string, string | null> },
      ) => {
        if (this.unarchiveWait) {
          await this.unarchiveWait;
        }
        const record = await this.storage.get(agentId);
        if (!record?.archivedAt) {
          return false;
        }
        const labels = { ...record.labels };
        for (const [key, value] of Object.entries(updates?.labels ?? {})) {
          if (value === null) {
            delete labels[key];
          } else {
            labels[key] = value;
          }
        }
        await this.storage.upsert({
          ...record,
          workspaceId: updates?.workspaceId ?? record.workspaceId,
          labels,
          archivedAt: null,
        });
        return true;
      },
      notifyAgentState: () => {},
      getAgent: () => this.activeAgent,
      getRegisteredProviderIds: () => ["codex"],
      createAgentFromRecord: async () => {
        throw new Error("Stored provider imports must resume their persisted session");
      },
      resumeAgentFromPersistence: async (
        _handle: unknown,
        _overrides: unknown,
        _agentId?: string,
        _options?: unknown,
      ) => {
        this.resumeAttempts += 1;
        if (this.resumeError) {
          this.activeAgent = this.snapshot;
          throw this.resumeError;
        }
        this.activeAgent = this.snapshot;
        return this.snapshot;
      },
      getTimeline: async () => this.timeline,
      closeAgent: async (agentId: string) => {
        this.closedAgentIds.push(agentId);
        this.activeAgent = null;
      },
      archiveSnapshot: async (agentId: string, archivedAt: string) => {
        const record = await this.storage.get(agentId);
        if (!record) {
          throw new Error("Agent not found: " + agentId);
        }
        const archived = { ...record, archivedAt };
        await this.storage.upsert(archived);
        return archived;
      },
    } satisfies ImportSessionAgentManager;
  }

  static async create(
    input: {
      id?: string;
      cwd?: string;
      sessionId?: string;
      nativeHandle?: string;
    } = {},
  ): Promise<ProviderImportHarness> {
    const directory = mkdtempSync(path.join(tmpdir(), "provider-import-"));
    importTestDirectories.push(directory);
    const storage = new AgentStorage(path.join(directory, "agents"), createTestLogger());
    await storage.initialize();
    const cwd = input.cwd ?? "/tmp/imported-agent";
    const sessionId = input.sessionId ?? "thread-imported";
    const snapshot = makeManagedAgent({
      id: input.id,
      provider: "codex",
      cwd,
      sessionId,
      nativeHandle: input.nativeHandle,
    });
    return new ProviderImportHarness({ storage, snapshot });
  }

  async seed(record: StoredAgentRecord): Promise<void> {
    await this.storage.upsert(record);
  }

  blockUnarchive(): () => void {
    this.unarchiveWait = new Promise<void>((resolve) => {
      this.releaseUnarchive = resolve;
    });
    return () => {
      this.releaseUnarchive?.();
      this.unarchiveWait = null;
      this.releaseUnarchive = null;
    };
  }

  import(input: {
    onlyNew?: boolean;
    providerHandleId: string;
    cwd?: string;
    labels?: Record<string, string>;
  }) {
    return importProviderSession({
      onlyNew: input.onlyNew,
      request: {
        requestId: "import-thread",
        provider: "codex",
        providerHandleId: input.providerHandleId,
        cwd: input.cwd,
        labels: input.labels,
      },
      workspaceProvisioning: createImportWorkspace("ws-restored"),
      agentManager: this.manager,
      agentStorage: this.storage,
      logger: createTestLogger(),
    });
  }
}

test("importProviderSession uses the provider import path with the requested labels", async () => {
  const harness = await ProviderImportHarness.create();
  harness.timeline = [
    { type: "user_message", text: "Trace recent provider sessions" },
    { type: "assistant_message", text: "I will inspect the provider listing." },
  ];

  const result = await harness.import({
    providerHandleId: "thread-imported",
    cwd: "/tmp/imported-agent",
    labels: { source: "import" },
  });

  expect(harness.freshImports).toEqual([
    {
      provider: "codex",
      providerHandleId: "thread-imported",
      cwd: "/tmp/imported-agent",
      workspaceId: "ws-restored",
      labels: { source: "import" },
    },
  ]);
  expect(result).toEqual({
    snapshot: harness.snapshot,
    timelineSize: 2,
    createdWorkspace: null,
  });
});

test("importProviderSession rejects a provider session with an active stored owner", async () => {
  const harness = await ProviderImportHarness.create({ sessionId: "thread-active" });
  await harness.seed(
    makeStoredProviderSession({
      id: harness.snapshot.id,
      cwd: harness.snapshot.cwd,
      sessionId: "thread-active",
      archivedAt: null,
    }),
  );

  await expect(
    harness.import({ providerHandleId: "thread-active", cwd: harness.snapshot.cwd }),
  ).rejects.toThrow("Provider session is already imported: thread-active");
  expect(harness.freshImports).toEqual([]);
});

test("importProviderSession restores an archived session as the same standalone agent", async () => {
  const harness = await ProviderImportHarness.create({ sessionId: "thread-archived" });
  harness.timeline = [{ type: "user_message", text: "restored" }];
  const archived = makeStoredProviderSession({
    id: harness.snapshot.id,
    cwd: harness.snapshot.cwd,
    sessionId: "thread-archived",
    labels: { existing: "label", [PARENT_AGENT_ID_LABEL]: "archived-parent" },
  });
  await harness.seed(archived);

  const result = await harness.import({
    providerHandleId: "thread-archived",
    cwd: harness.snapshot.cwd,
    labels: { source: "reimport" },
  });

  expect(result).toEqual({
    snapshot: harness.snapshot,
    timelineSize: 1,
    createdWorkspace: null,
  });
  expect(await harness.storage.get(harness.snapshot.id)).toMatchObject({
    id: harness.snapshot.id,
    workspaceId: "ws-restored",
    labels: { existing: "label", source: "reimport" },
    archivedAt: null,
  });
  expect((await harness.storage.get(harness.snapshot.id))?.labels).not.toHaveProperty(
    PARENT_AGENT_ID_LABEL,
  );
  expect(harness.resumeAttempts).toBe(1);
  expect(harness.freshImports).toEqual([]);
});

test("importProviderSession rejects an archived session from a different cwd before restoring", async () => {
  const harness = await ProviderImportHarness.create({ sessionId: "thread-other-cwd" });
  const archived = makeStoredProviderSession({
    id: harness.snapshot.id,
    cwd: "/tmp/other-agent",
    sessionId: "thread-other-cwd",
  });
  await harness.seed(archived);

  await expect(
    harness.import({ providerHandleId: "thread-other-cwd", cwd: "/tmp/target-agent" }),
  ).rejects.toThrow("Provider session cwd does not match import cwd: thread-other-cwd");
  expect(await harness.storage.get(harness.snapshot.id)).toEqual(archived);
  expect(harness.resumeAttempts).toBe(0);
});

test("importProviderSession restores storage and closes a partial runtime when loading fails", async () => {
  const harness = await ProviderImportHarness.create({ sessionId: "thread-stale" });
  const archived = makeStoredProviderSession({
    id: harness.snapshot.id,
    cwd: harness.snapshot.cwd,
    sessionId: "thread-stale",
  });
  await harness.seed(archived);
  harness.resumeError = new Error("provider session is unavailable");

  await expect(
    harness.import({ providerHandleId: "thread-stale", cwd: harness.snapshot.cwd }),
  ).rejects.toThrow("provider session is unavailable");

  expect(await harness.storage.get(harness.snapshot.id)).toEqual(archived);
  expect(harness.activeAgent).toBeNull();
  expect(harness.closedAgentIds).toEqual([harness.snapshot.id]);
});

test("importProviderSession serializes legacy and native aliases for one archived session", async () => {
  const harness = await ProviderImportHarness.create({
    sessionId: "legacy-thread",
    nativeHandle: "native-thread",
  });
  await harness.seed(
    makeStoredProviderSession({
      id: harness.snapshot.id,
      cwd: harness.snapshot.cwd,
      sessionId: "legacy-thread",
      nativeHandle: "native-thread",
    }),
  );
  const releaseUnarchive = harness.blockUnarchive();

  const winningRestore = harness.import({
    providerHandleId: "native-thread",
    cwd: harness.snapshot.cwd,
  });
  const duplicateRestore = harness.import({
    providerHandleId: "legacy-thread",
    cwd: harness.snapshot.cwd,
  });
  releaseUnarchive();

  await expect(winningRestore).resolves.toMatchObject({
    snapshot: { id: harness.snapshot.id },
    timelineSize: 0,
  });
  await expect(duplicateRestore).rejects.toThrow(
    "Provider session is already imported: legacy-thread",
  );
  expect(harness.resumeAttempts).toBe(1);
  expect(harness.closedAgentIds).toEqual([]);
});

test("importProviderSession requires cwd from the selected provider row", async () => {
  const harness = await ProviderImportHarness.create();

  await expect(harness.import({ providerHandleId: "thread-imported" })).rejects.toThrow(
    "Import requires cwd from the selected provider session",
  );
});

test("manual sync reports archived and updated chats and isolates history failures", async () => {
  const importer = new CodexSessionImport();
  importer.start({
    list: async (onArchived) => {
      onArchived({ sessionId: "gone", agentId: "gone", title: "Gone", cwd: "/repo" });
      return ["changed", "conflict", "same", "restored"].map((id) => {
        return { providerHandleId: id, title: id, cwd: "/repo", firstPromptPreview: null };
      });
    },
    find: async (id) => {
      return { agentId: id, archived: id === "restored", canRestore: true };
    },
    sync: async (id) => {
      if (id === "conflict") {
        throw new Error("History mismatch");
      }
      return id === "changed" || id === "restored";
    },
    import: vi.fn(),
  });
  await vi.waitFor(() => {
    expect(importer.get()?.status).toBe("completed");
  });
  expect(importer.get()).toMatchObject({
    total: 5,
    skipped: 4,
    results: [
      { change: "archived" },
      { change: "updated" },
      { sessionId: "same" },
      { agentId: "restored", status: "existing", change: "updated" },
    ],
    failures: [{ sessionId: "conflict", error: "History mismatch" }],
  });
});

test("bulk Codex import skips existing sessions, continues after failure, and retries remaining sessions", async () => {
  const importer = new CodexSessionImport();
  const sessions = ["existing", "first", "broken", "last"].map((id) => ({
    providerHandleId: id,
    cwd: "/tmp/project",
    title: id,
    firstPromptPreview: null,
  }));
  const imported = new Set(["existing"]);
  let fail = true;
  const visited: string[] = [];
  const deps = {
    list: async () => [...sessions, sessions[1]!],
    sync: vi.fn(),
    find: async (id: string) => {
      return imported.has(id) ? { agentId: id, archived: true } : undefined;
    },
    import: async (session: { providerHandleId: string }) => {
      visited.push(session.providerHandleId);
      if (session.providerHandleId === "broken" && fail) throw new Error("Missing directory");
      imported.add(session.providerHandleId);
      return { agentId: session.providerHandleId, createdWorkspace: false };
    },
  };
  expect(importer.start(deps).status).toBe("running");
  await vi.waitFor(() => expect(importer.get()?.status).toBe("completed"));
  expect(importer.get()).toMatchObject({
    status: "completed",
    total: 4,
    imported: 2,
    skipped: 1,
    currentTitle: null,
    failures: [{ sessionId: "broken", title: "broken", error: "Missing directory" }],
    error: null,
  });
  expect(importer.get()?.results).toMatchObject([
    { status: "archived" },
    { agentId: "first" },
    { agentId: "last" },
  ]);
  fail = false;
  importer.start(deps, ["broken"]);
  await vi.waitFor(() => expect(importer.get()?.status).toBe("completed"));
  expect(importer.get()).toMatchObject({
    status: "completed",
    total: 4,
    imported: 3,
    skipped: 1,
    currentTitle: null,
    failures: [],
    error: null,
  });
  expect(visited).toEqual(["first", "broken", "last", "broken"]);
});

test("repeated starts share one running host import and listing errors stay visible", async () => {
  const importer = new CodexSessionImport();
  let rejectListing!: (error: Error) => void;
  const list = vi.fn(
    () =>
      new Promise<never>((_, reject) => {
        rejectListing = reject;
      }),
  );
  const deps = {
    list,
    sync: vi.fn(),
    find: async () => {
      return undefined;
    },
    import: async () => {
      throw new Error("unexpected import");
    },
  };
  expect(importer.start(deps)).toEqual(importer.start(deps));
  expect(list).toHaveBeenCalledTimes(1);
  rejectListing(new Error("Codex unavailable"));
  await vi.waitFor(() => expect(importer.get()?.status).toBe("completed"));
  expect(importer.get()?.error).toBe("Codex unavailable");
});

test("manual import can restore the current archived Codex thread but cannot recreate a retired one", async () => {
  const harness = await ProviderImportHarness.create({ sessionId: "edited" });
  const cwd = harness.snapshot.cwd;
  const record = {
    ...makeStoredProviderSession({ id: harness.snapshot.id, cwd, sessionId: "edited" }),
    previousSessions: [{ provider: "codex", sessionId: "original" }],
  };
  await harness.seed(record);
  const result = await listImportableProviderSessions({
    request: makeRequest({ cwd, providers: ["codex"] }),
    agentManager: {
      listAgents: () => {
        return [];
      },
      listImportableSessions: async () => {
        return makeImportableSessionsResult(
          ["original", "edited"].map((sessionId) => {
            return makeImportableSession({
              provider: "codex",
              sessionId,
              cwd,
              lastActivityAt: "2026-04-30T12:02:00.000Z",
            });
          }),
        );
      },
    },
    agentStorage: {
      listAll: async () => {
        return [record];
      },
    },
    providerSnapshotManager: {
      getProviderLabel: () => {
        return "Codex";
      },
    },
  });
  expect(
    result.entries.map((entry) => {
      return entry.providerHandleId;
    }),
  ).toEqual(["edited"]);
  await expect(harness.import({ providerHandleId: "original", cwd })).rejects.toThrow(
    "already imported",
  );
  await harness.import({ providerHandleId: "edited", cwd });
  expect(harness.resumeAttempts).toBe(1);
});

test("a delayed Codex handoff cannot restore an archived import", async () => {
  const harness = await ProviderImportHarness.create({ sessionId: "archived" });
  await harness.seed(
    makeStoredProviderSession({
      id: harness.snapshot.id,
      cwd: harness.snapshot.cwd,
      sessionId: "archived",
    }),
  );
  await expect(
    harness.import({ providerHandleId: "archived", cwd: harness.snapshot.cwd, onlyNew: true }),
  ).rejects.toThrow("already imported");
  expect(harness.resumeAttempts).toBe(0);
});

test.skipIf(process.platform === "win32")("归档时释放空闲桌面端，不中断排队任务", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "ho-"));
  const dir = path.join(home, ".paseo", "codex-handoff");
  mkdirSync(dir, { recursive: true });
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.method + " " + req.url);
    res.end(req.url === "/idle" ? "released" : "waiting");
  });
  server.listen(path.join(dir, "1.sock"));
  await once(server, "listening");
  vi.stubEnv("HOME", home);
  try {
    const owner = {};
    await assertCodexArchiveAllowed(owner, "idle");
    await expect(assertCodexArchiveAllowed(owner, "busy")).rejects.toThrow("稍后重试归档");
    expect(requests).toEqual(["POST /idle", "POST /busy"]);
  } finally {
    vi.unstubAllEnvs();
    server.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")(
  "Codex handoff rechecks ownership before release and shares requests across clients",
  async () => {
    const home = mkdtempSync(path.join(tmpdir(), "ho-"));
    const dir = path.join(home, ".paseo", "codex-handoff");
    mkdirSync(dir, { recursive: true });
    const methods: string[] = [];
    const server = createServer((req, res) => {
      methods.push(req.method!);
      if (req.url === "/new") {
        res.writeHead(500).end("thread not loaded: new");
        return;
      }
      res.end(req.method === "GET" ? "owned" : "waiting");
    });
    server.listen(path.join(dir, "1.sock"));
    await once(server, "listening");
    vi.stubEnv("HOME", home);
    try {
      const owner = {};
      const validate = vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValue(new Error("archived"));
      const acquire = vi.fn();
      const call = (start: boolean) => {
        return codexHandoff(owner, "thread", start, "agent", validate, acquire, createTestLogger());
      };
      expect(await call(false)).toEqual({ status: "owned" });
      await expect(assertCodexArchiveAllowed(owner, "thread")).rejects.toThrow("稍后重试归档");
      await assertCodexArchiveAllowed(owner, "new");
      expect(await call(true)).toEqual({ status: "waiting" });
      await expect(assertCodexArchiveAllowed(owner, "thread")).rejects.toThrow("正在接手");
      expect(await call(true)).toEqual({ status: "waiting" });
      await vi.waitFor(
        async () => {
          expect(await call(false)).toEqual({ status: "failed", error: "archived" });
        },
        { timeout: 3000 },
      );
      expect(methods).toEqual(["GET", "POST", "POST", "POST"]);
      expect(acquire).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      server.close();
      rmSync(home, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32")(
  "Codex 关闭通知超时后按实际占用决定是否接手",
  async () => {
    const home = mkdtempSync(path.join(tmpdir(), "ho-"));
    const dir = path.join(home, ".paseo", "codex-handoff");
    mkdirSync(dir, { recursive: true });
    const server = createServer((req, res) => {
      if (req.method === "POST") {
        res.writeHead(500).end("Timed out waiting for Codex to close the thread");
        return;
      }
      res.end(req.url === "/busy" ? "owned" : "absent");
    });
    server.listen(path.join(dir, "1.sock"));
    await once(server, "listening");
    vi.stubEnv("HOME", home);
    try {
      const owner = {};
      const acquire = vi.fn().mockResolvedValue(undefined);
      const validate = vi.fn().mockResolvedValue(undefined);
      for (const id of ["busy", "free"]) {
        const job = await codexHandoff(
          owner,
          id,
          true,
          "agent",
          validate,
          acquire,
          createTestLogger(),
        );
        await vi.waitFor(() => {
          expect(job.status).toBe(id === "busy" ? "failed" : "ready");
        });
      }
      expect(acquire).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
      server.close();
      rmSync(home, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === "win32")(
  "bulk import releases idle desktop threads immediately and does not wait for busy threads",
  async () => {
    const home = mkdtempSync(path.join(tmpdir(), "ho-"));
    const dir = path.join(home, ".paseo", "codex-handoff");
    mkdirSync(dir, { recursive: true });
    const requests: string[] = [];
    const imported = new Set(["existing"]);
    const released = new Set<string>();
    const server = createServer((req, res) => {
      requests.push(req.url!);
      if (req.url === "/busy") {
        res.end("waiting");
        return;
      }
      if (req.url === "/other") {
        imported.add("other");
      }
      released.add(req.url!.slice(1));
      res.end("released");
    });
    server.listen(path.join(dir, "1.sock"));
    await once(server, "listening");
    vi.stubEnv("HOME", home);
    try {
      const importer = new CodexSessionImport();
      importer.start({
        list: async () => {
          return ["busy", "idle", "existing", "other", "free"].map((id) => {
            return { providerHandleId: id, cwd: home, title: id, firstPromptPreview: null };
          });
        },
        sync: vi.fn(),
        find: async (id) => {
          return imported.has(id) ? { agentId: id, archived: false } : undefined;
        },
        import: async ({ providerHandleId: id }) => {
          if (id !== "free" && !released.has(id)) {
            throw new Error("thread already has an active writer");
          }
          imported.add(id);
          return { agentId: id, createdWorkspace: false };
        },
      });
      await vi.waitFor(() => {
        expect(importer.get()).toMatchObject({
          status: "completed",
          imported: 2,
          skipped: 2,
          failures: [
            {
              sessionId: "busy",
              title: "busy",
              cwd: home,
              error: "thread already has an active writer",
            },
          ],
          error: null,
        });
      });
      expect(importer.get()?.waiting).toBeUndefined();
      expect(requests).toEqual(["/busy", "/idle", "/other"]);
    } finally {
      vi.unstubAllEnvs();
      server.close();
      rmSync(home, { recursive: true, force: true });
    }
  },
);

test("one Codex handoff protects only its thread through writer and history retries", async ({
  onTestFinished,
}) => {
  const home = mkdtempSync(path.join(tmpdir(), "ho-"));
  vi.stubEnv("HOME", home);
  onTestFinished(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });
  const owner = {};
  const acquire = vi
    .fn()
    .mockRejectedValueOnce(new Error("thread already has an active writer"))
    .mockResolvedValue(undefined);
  const sync = vi
    .fn()
    .mockRejectedValueOnce(new Error("Codex app-server request timed out for thread/read"))
    .mockResolvedValue(undefined);
  const validate = vi.fn().mockResolvedValue(undefined);
  const call = (start: boolean, syncOnly = false) => {
    return codexHandoff(
      owner,
      "test-thread",
      start,
      "agent",
      validate,
      acquire,
      createTestLogger(),
      sync,
      syncOnly,
    );
  };
  const job = await call(true);
  await vi.waitFor(() => {
    expect(job.phase).toBe("acquiring");
  });
  expect(isCodexHandoffPending(owner, "test-thread")).toBe(true);
  expect(isCodexHandoffPending(owner, "other")).toBe(false);
  await vi.waitFor(
    () => {
      expect(job.phase).toBe("syncing");
    },
    { timeout: 2500 },
  );
  expect(await call(true)).toBe(job);
  await vi.waitFor(
    () => {
      expect(job).toEqual({ status: "ready" });
    },
    { timeout: 3500 },
  );
  expect(isCodexHandoffPending(owner, "test-thread")).toBe(false);
  expect(acquire).toHaveBeenCalledTimes(3);
  expect(sync).toHaveBeenCalledTimes(2);
  sync.mockRejectedValue(new Error("history diverged"));
  const failed = await call(true);
  await vi.waitFor(() => {
    expect(failed).toEqual({ status: "failed", phase: "syncing", error: "history diverged" });
  });
  expect(sync).toHaveBeenCalledTimes(3);
  expect(await call(false)).toBe(failed);
  sync.mockResolvedValueOnce(undefined);
  const retried = await call(true, true);
  await vi.waitFor(() => {
    expect(retried).toEqual({ status: "ready" });
  });
  sync.mockRejectedValue(new Error("thread already has an active writer"));
  const occupied = await call(true, true);
  await vi.waitFor(
    () => {
      expect(occupied).toEqual({ status: "owned" });
    },
    { timeout: 4500 },
  );
  expect(isCodexHandoffPending(owner, "test-thread")).toBe(false);
  const syncOccupied = await call(true);
  await vi.waitFor(
    () => {
      expect(syncOccupied).toEqual({ status: "owned" });
    },
    { timeout: 4500 },
  );
  expect(isCodexHandoffPending(owner, "test-thread")).toBe(false);
  acquire.mockRejectedValue(new Error("thread already has an active writer"));
  const unavailable = await call(true);
  await vi.waitFor(
    () => {
      expect(unavailable).toEqual({
        status: "failed",
        error: "thread already has an active writer",
      });
    },
    { timeout: 4500 },
  );
  expect(isCodexHandoffPending(owner, "test-thread")).toBe(false);
  expect(await call(false)).toBe(unavailable);
});

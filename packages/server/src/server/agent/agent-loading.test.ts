import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test, vi } from "vitest";

import { createTestLogger } from "../../test-utils/test-logger.js";
import { AgentManager } from "./agent-manager.js";
import { AgentNotFoundError, ensureAgentLoaded, loadAgentHistory } from "./agent-loading.js";
import { startAgentRun } from "./agent-prompt.js";
import { AgentStorage } from "./agent-storage.js";
import type {
  AgentClient,
  AgentLaunchContext,
  AgentPersistenceHandle,
  AgentResumeSessionOptions,
  AgentSession,
  AgentSessionConfig,
} from "./agent-sdk-types.js";
import { createTestAgentClient, createTestAgentClients } from "../test-utils/fake-agent-client.js";
import { createDaemonTestContext } from "../test-utils/daemon-test-context.js";

test("loads archived records for history and active records with the interactive default", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "agent-loading-purpose-"));
  const logger = createTestLogger();
  const storage = new AgentStorage(path.join(root, "agents"), logger);
  const baseClient = createTestAgentClient("pi");

  const resumeOptions: Array<AgentResumeSessionOptions | undefined> = [];
  const launchContexts: AgentLaunchContext[] = [];
  const resolvedWorkspaceIds: string[] = [];
  const client: AgentClient = {
    provider: baseClient.provider,
    capabilities: baseClient.capabilities,
    createSession: async (
      config: AgentSessionConfig,
      launchContext?: AgentLaunchContext,
    ): Promise<AgentSession> => {
      launchContexts.push(launchContext ?? {});
      return await baseClient.createSession(config, launchContext);
    },
    resumeSession: async (
      handle: AgentPersistenceHandle,
      overrides?: Partial<AgentSessionConfig>,
      launchContext?: AgentLaunchContext,
      options?: AgentResumeSessionOptions,
    ): Promise<AgentSession> => {
      resumeOptions.push(options);
      launchContexts.push(launchContext ?? {});
      return await baseClient.resumeSession(handle, overrides, launchContext);
    },
    fetchCatalog: async (options) => await baseClient.fetchCatalog(options),
    isAvailable: async () => await baseClient.isAvailable(),
  };
  const manager = new AgentManager({
    clients: { pi: client },
    registry: storage,
    resolveWorkspaceProjectResourceApproval: async (workspaceId) => {
      resolvedWorkspaceIds.push(workspaceId);
      return workspaceId === "workspace-active";
    },
    logger,
  });

  const archivedId = "00000000-0000-4000-8000-000000000301";
  const activeId = "00000000-0000-4000-8000-000000000302";

  try {
    const archived = await manager.createAgent({ provider: "pi", cwd: root }, archivedId, {
      workspaceId: "workspace-archived",
    });
    await manager.archiveAgent(archived.id);

    const active = await manager.createAgent({ provider: "pi", cwd: root }, activeId, {
      workspaceId: "workspace-active",
    });
    await manager.closeAgent(active.id);

    await ensureAgentLoaded(archived.id, { agentManager: manager, agentStorage: storage, logger });
    await ensureAgentLoaded(active.id, { agentManager: manager, agentStorage: storage, logger });

    expect(resumeOptions).toEqual([{ purpose: "history" }, { purpose: "interactive" }]);
    expect(resolvedWorkspaceIds).toEqual(["workspace-active"]);
    expect(launchContexts[2]?.approveProjectResources).toBeUndefined();
    expect(launchContexts[3]?.approveProjectResources).toBe(true);
  } finally {
    await Promise.all([
      manager.closeAgent(archivedId).catch(() => undefined),
      manager.closeAgent(activeId).catch(() => undefined),
    ]);
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("resuming a stored agent keeps its unread flag and its last-activity time", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "agent-loading-resume-"));
  const logger = createTestLogger();
  const storage = new AgentStorage(path.join(root, "agents"), logger);
  const manager = new AgentManager({
    clients: createTestAgentClients(),
    registry: storage,
    logger,
  });

  const agentId = "00000000-0000-4000-8000-000000000401";
  const lastActive = "2026-01-02T03:04:05.000Z";
  const markedUnread = "2026-01-09T03:04:05.000Z";

  try {
    const agent = await manager.createAgent({ provider: "codex", cwd: root }, agentId, {
      workspaceId: "workspace-a",
    });
    await manager.closeAgent(agent.id);
    await manager.flush();
    await storage.flush();

    const stored = await storage.get(agentId);
    if (!stored) {
      throw new Error("expected a stored agent");
    }
    // The agent finished days ago, and was marked unread later without being opened, which
    // moves `updatedAt` on its own. Clients already hold that newer time, and
    // `acceptAgentDirectoryUpdate` drops anything older, so the resumed agent must not come
    // back carrying only `lastActivityAt`.
    await storage.upsert({
      ...stored,
      updatedAt: markedUnread,
      lastActivityAt: lastActive,
      requiresAttention: true,
      attentionReason: "finished",
      attentionTimestamp: lastActive,
    });

    await ensureAgentLoaded(agentId, { agentManager: manager, agentStorage: storage, logger });
    await manager.flush();
    await storage.flush();

    // Loading the runtime is neither the agent working nor the user reading the chat.
    // Forging either rewrites the workspace's "last used" and drops it out of Ready to review.
    const resumed = await storage.get(agentId);
    expect(resumed?.requiresAttention).toBe(true);
    expect(resumed?.attentionReason).toBe("finished");
    expect(resumed?.updatedAt).toBe(markedUnread);
    expect(resumed?.lastActivityAt).toBe(markedUnread);
    expect(manager.getAgent(agentId)?.attention.requiresAttention).toBe(true);
    expect(manager.getAgent(agentId)?.updatedAt.toISOString()).toBe(markedUnread);
  } finally {
    await manager.closeAgent(agentId).catch(() => undefined);
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("reopening an agent with no resumable session keeps a metadata write that overlaps it", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "agent-loading-handleless-metadata-"));
  const logger = createTestLogger();
  const storage = new AgentStorage(path.join(root, "agents"), logger);
  const base = createTestAgentClients().codex!;
  // A provider whose sessions leave nothing to resume (Codex before its first prompt).
  const client: AgentClient = {
    provider: base.provider,
    capabilities: base.capabilities,
    createSession: async (config, context) => {
      const session = await base.createSession(config, context);
      session.describePersistence = () => null;
      const runtimeInfo = session.getRuntimeInfo.bind(session);
      session.getRuntimeInfo = async () => {
        const { sessionId: _sessionId, ...rest } = await runtimeInfo();
        return rest;
      };
      return session;
    },
    resumeSession: (handle, overrides, context, options) =>
      base.resumeSession(handle, overrides, context, options),
    fetchCatalog: (options) => base.fetchCatalog(options),
    isAvailable: () => base.isAvailable(),
  };
  let holdCreate: Promise<void> | null = null;
  let createEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    createEntered = resolve;
  });
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
    pluginLifecycle: {
      emit: () => {},
      before: async (name, request) => {
        if (name === "agent.create.before" && holdCreate) {
          createEntered();
          await holdCreate;
        }
        return request;
      },
    },
  });
  const agentId = "00000000-0000-4000-8000-000000000701";

  try {
    await manager.createAgent({ provider: "codex", cwd: root }, agentId, {
      workspaceId: "workspace-a",
      metadata: { first: 1 },
    });
    await manager.closeAgent(agentId);
    await manager.flush();
    await storage.flush();
    expect((await storage.get(agentId))?.persistence ?? null).toBeNull();

    // The reopen is held in its create hook while a plugin writes metadata to the same agent.
    let release!: () => void;
    holdCreate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reopened = ensureAgentLoaded(agentId, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    });
    await entered;
    const saved = manager.setMetadata(agentId, { second: 2 });
    release();

    expect(await saved).toEqual({ first: 1, second: 2 });
    await reopened;
    expect(manager.getAgent(agentId)?.metadata).toEqual({ first: 1, second: 2 });
    await manager.flush();
    await storage.flush();
    expect((await storage.get(agentId))?.metadata).toEqual({ first: 1, second: 2 });
  } finally {
    await manager.closeAgent(agentId).catch(() => undefined);
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test("reads stored history without starting or requiring the provider, and imports history that is not stored", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "agent-loading-history-"));
  const logger = createTestLogger();
  const storage = new AgentStorage(path.join(root, "agents"), logger);
  const baseClient = createTestAgentClients().codex;
  if (!baseClient) {
    throw new Error("expected Codex test client");
  }
  const purposes: Array<AgentResumeSessionOptions | undefined> = [];
  const client: AgentClient = {
    provider: baseClient.provider,
    capabilities: baseClient.capabilities,
    createSession: async (config: AgentSessionConfig, launchContext?: AgentLaunchContext) =>
      await baseClient.createSession(config, launchContext),
    resumeSession: async (
      handle: AgentPersistenceHandle,
      overrides?: Partial<AgentSessionConfig>,
      launchContext?: AgentLaunchContext,
      options?: AgentResumeSessionOptions,
    ) => {
      purposes.push(options);
      return await baseClient.resumeSession(handle, overrides, launchContext, options);
    },
    fetchCatalog: async (options) => await baseClient.fetchCatalog(options),
    isAvailable: async () => await baseClient.isAvailable(),
  };
  const agentId = "00000000-0000-4000-8000-000000000601";
  const managers: AgentManager[] = [];
  function startDaemon(): AgentManager {
    const manager = new AgentManager({ clients: { codex: client }, registry: storage, logger });
    managers.push(manager);
    return manager;
  }

  try {
    const manager = startDaemon();
    const agent = await manager.createAgent({ provider: "codex", cwd: root }, agentId, {
      workspaceId: "workspace-a",
    });
    await manager.runAgent(agent.id, "hello");
    const transcript = await manager.getTimeline(agent.id);
    expect(transcript.map((item) => item.type)).toContain("assistant_message");
    await manager.closeAgent(agent.id);
    await manager.flush();
    await storage.flush();

    const stored = await loadAgentHistory(agentId, {
      agentManager: manager,
      agentStorage: storage,
      logger,
    });
    expect(stored).toMatchObject({ kind: "stored", record: { id: agentId } });
    expect(await manager.getTimeline(agentId)).toEqual(transcript);
    expect(manager.getAgent(agentId)).toBeNull();
    // Stored history needs no provider, so it still reads once the provider is removed.
    await expect(
      loadAgentHistory(agentId, {
        agentManager: manager,
        agentStorage: storage,
        logger,
        validProviders: [],
      }),
    ).resolves.toMatchObject({ kind: "stored", record: { id: agentId } });
    expect(purposes).toEqual([]);

    // A restarted daemon has no history in memory; the provider's own history is imported,
    // which needs the provider.
    const restarted = startDaemon();
    await expect(
      loadAgentHistory(agentId, {
        agentManager: restarted,
        agentStorage: storage,
        logger,
        validProviders: [],
      }),
    ).rejects.toThrow("references unavailable provider 'codex'");
    const loaded = await loadAgentHistory(agentId, {
      agentManager: restarted,
      agentStorage: storage,
      logger,
    });
    expect(loaded).toMatchObject({ kind: "live", agent: { id: agentId } });
    expect(purposes).toEqual([{ purpose: "history" }]);
    expect((await restarted.getTimeline(agentId)).map((item) => item.type)).toEqual(
      transcript.map((item) => item.type),
    );

    await restarted.listCodexCommands((await storage.get(agentId))!);
    expect(purposes).toEqual([{ purpose: "history" }]);
    await restarted.ensureInteractiveSession(agentId);
    expect(purposes).toEqual([{ purpose: "history" }, undefined]);

    await expect(
      loadAgentHistory("00000000-0000-4000-8000-000000000602", {
        agentManager: restarted,
        agentStorage: storage,
        logger,
      }),
    ).rejects.toBeInstanceOf(AgentNotFoundError);
  } finally {
    for (const manager of managers) {
      await manager.closeAgent(agentId).catch(() => undefined);
      await manager.flush().catch(() => undefined);
    }
    await storage.flush().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

test.each([false, true])(
  "loads history after its working directory is removed (archived: %s)",
  async (archived) => {
    const root = await mkdtemp(path.join(tmpdir(), "agent-loading-missing-cwd-"));
    const worktree = path.join(root, "managed-worktree");
    await mkdir(worktree, { recursive: true });
    const logger = createTestLogger();
    const storage = new AgentStorage(path.join(root, "agents"), logger);
    const manager = new AgentManager({
      clients: createTestAgentClients(),
      registry: storage,
      logger,
    });

    const agentId = "00000000-0000-4000-8000-000000000501";

    try {
      const agent = await manager.createAgent({ provider: "codex", cwd: worktree }, agentId, {
        workspaceId: "workspace-worktree",
      });
      await startAgentRun(manager, agent.id, "what did you change", logger, {});
      // Dispatching a run does not finish it: the provider appends the reply to its
      // history afterwards, and the turn is finalized only once that append lands.
      // Archive after the turn is finalized so the transcript this test reads back is
      // already on disk when the worktree goes away.
      const finished = await manager.waitForAgentEvent(agent.id);
      expect(finished.status).toBe("idle");
      if (archived) await manager.archiveAgent(agent.id);
      await manager.closeAgent(agent.id);
      await manager.flush();
      await storage.flush();

      // Archiving the workspace removes the worktree it owned. The agent's history is
      // persisted and reading it must not depend on that directory still being there.
      await rm(worktree, { recursive: true, force: true });

      const loaded = await ensureAgentLoaded(agentId, {
        agentManager: manager,
        agentStorage: storage,
        logger,
        purpose: "history",
      });

      expect(loaded.id).toBe(agentId);
      // The manager kept the transcript when the agent closed, so the reply the agent gave
      // before the worktree went away is still readable.
      const replies = (await manager.getTimeline(agentId)).filter(
        (item) => item.type === "assistant_message",
      );
      expect(replies.length).toBeGreaterThan(0);
      expect(
        replies.every((item) => item.type === "assistant_message" && item.text.length > 0),
      ).toBe(true);
    } finally {
      await manager.closeAgent(agentId).catch(() => undefined);
      await manager.flush().catch(() => undefined);
      await storage.flush().catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("timeline requests read unarchived stored history with a deleted cwd", async () => {
  const ctx = await createDaemonTestContext();
  const cwd = await mkdtemp(path.join(tmpdir(), "timeline-deleted-cwd-"));
  try {
    const agent = await ctx.client.createAgent({ provider: "codex", cwd });
    await ctx.client.sendMessage(agent.id, "remember this conversation");
    await ctx.client.waitForFinish(agent.id, 15000);
    const before = await ctx.client.fetchAgentTimeline(agent.id);
    await ctx.daemon.daemon.agentManager.closeAgent(agent.id);
    await ctx.daemon.daemon.agentManager.flush();
    await rm(cwd, { recursive: true, force: true });
    const after = await ctx.client.fetchAgentTimeline(agent.id);
    expect(after.entries).toEqual(before.entries);
    expect(after.entries.length).toBeGreaterThan(0);
    await expect(ctx.client.sendMessage(agent.id, "continue")).rejects.toThrow(
      "Working directory does not exist",
    );
    await expect(ctx.client.createAgent({ provider: "codex", cwd })).rejects.toThrow(
      "Working directory does not exist",
    );
    await mkdir(cwd);
    await ctx.client.sendMessage(agent.id, "continue after restoring directory");
    expect((await ctx.client.waitForFinish(agent.id, 15000)).status).toBe("idle");
  } finally {
    await ctx.cleanup();
    await rm(cwd, { recursive: true, force: true });
  }
}, 30000);

test("timeline reads of stored history leave the provider closed until a prompt resumes it interactively", async () => {
  const clients = createTestAgentClients();
  const base = clients.codex!;
  const purposes: Array<AgentResumeSessionOptions | undefined> = [];
  const client: AgentClient = {
    provider: base.provider,
    capabilities: base.capabilities,
    createSession: (config, context) => base.createSession(config, context),
    resumeSession: (handle, overrides, context, options) => {
      purposes.push(options);
      return base.resumeSession(handle, overrides, context, options);
    },
    fetchCatalog: (options) => base.fetchCatalog(options),
    isAvailable: () => base.isAvailable(),
  };
  const ctx = await createDaemonTestContext({ agentClients: { codex: client } });
  const cwd = await mkdtemp(path.join(tmpdir(), "timeline-interactive-"));
  try {
    const agent = await ctx.client.createAgent({ provider: "codex", cwd });
    await ctx.daemon.daemon.agentManager.closeAgent(agent.id);
    await ctx.client.listCommands(agent.id);
    expect(ctx.daemon.daemon.agentManager.getAgent(agent.id)).toBeNull();
    await ctx.client.fetchAgentTimeline(agent.id);
    // The manager serves the stored timeline itself, so the read resumes no provider session.
    expect(purposes).toEqual([]);
    await ctx.client.sendMessage(agent.id, "continue after opening history");
    expect((await ctx.client.waitForFinish(agent.id, 15000)).status).toBe("idle");
    const timeline = await ctx.client.fetchAgentTimeline(agent.id);
    expect(timeline.entries.length).toBeGreaterThan(0);
    await ctx.daemon.daemon.agentManager.closeAgent(agent.id);
    await rm(cwd, { recursive: true, force: true });
    await ctx.client.fetchAgentTimeline(agent.id);
    await mkdir(cwd);
    const manager = ctx.daemon.daemon.agentManager;
    await Promise.all([
      manager.tryRunOutOfBand(agent.id, "first prompt"),
      manager.tryRunOutOfBand(agent.id, "second prompt"),
    ]);
    // The prompt resumed once, and the concurrent prompts after the removed-cwd read share one
    // resume. Every resume is interactive, so no history session needs replacing.
    expect(purposes).toEqual([{ purpose: "interactive" }, { purpose: "interactive" }]);
  } finally {
    await ctx.cleanup();
    await rm(cwd, { recursive: true, force: true });
  }
}, 30000);

test.each(["mode", "thinking", "rewind"])(
  "restored OMP history accepts %s before starting an interactive turn",
  async (setting) => {
    const { OmpAgentClient } = await import("./providers/omp/agent.js");
    const { FakeOmp } = await import("./providers/omp/test-utils/fake-omp.js");
    const { sendPreparedPromptToAgent } = await import("./agent-prompt.js");
    const root = await mkdtemp(path.join(tmpdir(), "history-mode-"));
    const cwd = path.join(root, "removed-worktree");
    const sessionFile = path.join(root, "session.jsonl");
    await writeFile(
      sessionFile,
      [
        { type: "session", id: "root", parentId: null },
        {
          type: "message",
          id: "user-1",
          parentId: "root",
          message: { role: "user", content: "saved question" },
        },
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n") + "\n",
    );
    const logger = createTestLogger();
    const storage = new AgentStorage(path.join(root, "agents"), logger);
    const runtime = new FakeOmp();
    const manager = new AgentManager({
      clients: {
        omp: new OmpAgentClient({
          logger,
          runtime,
          runtimeSettings: { command: { mode: "replace", argv: [process.execPath] } },
        }),
      },
      registry: storage,
      logger,
    });
    const agentId = "00000000-0000-4000-8000-000000000601";
    const now = new Date().toISOString();
    try {
      await storage.upsert({
        id: agentId,
        provider: "omp",
        cwd,
        createdAt: now,
        updatedAt: now,
        labels: {},
        lastStatus: "closed",
        archivedAt: null,
        persistence: {
          provider: "omp",
          sessionId: "history-mode",
          nativeHandle: sessionFile,
          metadata: { cwd },
        },
      });
      await ensureAgentLoaded(agentId, {
        agentManager: manager,
        agentStorage: storage,
        logger,
        purpose: "history",
      });
      expect(
        runtime.recordedLaunches.filter((launch) => launch.session === sessionFile),
      ).toHaveLength(0);
      await mkdir(cwd);
      if (setting === "rewind") {
        await manager.rewind(agentId, "user-1", "conversation");
        expect(runtime.latestSession().branchRequests).toEqual(["user-1"]);
      }
      if (setting === "thinking") {
        await manager.setAgentThinkingOption(agentId, "high");
        expect(manager.getAgent(agentId)?.config.thinkingOptionId).toBe("high");
        expect(runtime.latestSession().setThinkingLevelRequests).toContain("high");
      }
      await sendPreparedPromptToAgent({
        agentManager: manager,
        agentStorage: storage,
        agentId,
        logger,
        prompt: "continue",
        sessionMode: "full",
      });
      expect(
        runtime.recordedLaunches.filter((launch) => launch.session === sessionFile),
      ).toHaveLength(1);
      expect(manager.getAgent(agentId)?.currentModeId).toBe("full");
      // The run reads its timeline before the provider starts the turn.
      await vi.waitFor(() =>
        expect(runtime.latestSession().prompts).toEqual([
          expect.objectContaining({ message: "continue" }),
        ]),
      );
      runtime.latestSession().beginTurn();
      runtime.latestSession().finishTurn();
      await manager.waitForAgentEvent(agentId);
      await manager.archiveAgent(agentId);
      await manager.closeAgent(agentId);
      await ensureAgentLoaded(agentId, { agentManager: manager, agentStorage: storage, logger });
      const launchesBeforeModeChange = runtime.recordedLaunches.length;
      await expect(manager.setAgentMode(agentId, "full")).rejects.toThrow("Agent is archived");
      expect(runtime.recordedLaunches).toHaveLength(launchesBeforeModeChange);
    } finally {
      await manager.closeAgent(agentId).catch(() => undefined);
      await manager.flush();
      await storage.flush();
      await rm(root, { recursive: true, force: true });
    }
  },
  30000,
);

test.each(["live", "closed"])(
  "syncs a %s Codex title with a temporary read-only session",
  async (residency) => {
    const root = await mkdtemp(path.join(tmpdir(), "codex-sync-"));
    const logger = createTestLogger();
    const storage = new AgentStorage(path.join(root, "agents"), logger);
    const clients = createTestAgentClients();
    const client = clients.codex!;
    const manager = new AgentManager({ clients, registry: storage, logger });
    try {
      const agent = await manager.createAgent({ provider: "codex", cwd: root }, undefined, {
        workspaceId: "workspace-native",
      });
      const id = agent.persistence!.sessionId;
      if (residency === "closed") {
        await manager.closeAgent(agent.id);
      }
      const started = Date.now();
      const resume = vi.spyOn(client, "resumeSession");
      expect(await manager.syncCodexConversation(agent.id, "previous", "Wrong", started)).toBe(
        false,
      );
      expect(resume).not.toHaveBeenCalled();
      expect(await manager.syncCodexConversation(agent.id, id, "Renamed", started)).toBe(true);
      expect(resume.mock.calls[0]?.[3]).toEqual({
        purpose: "history",
        requireCompleteHistory: true,
      });
      expect((await storage.get(agent.id))?.title).toBe("Renamed");
      expect(await manager.syncCodexConversation(agent.id, id, null, started)).toBe(false);
      expect(Boolean(manager.getAgent(agent.id))).toBe(residency === "live");
      await manager.archiveSnapshot(agent.id, new Date(started).toISOString());
      expect(await manager.syncCodexConversation(agent.id, id, null, started)).toBe(false);
      expect(await manager.syncCodexConversation(agent.id, id, null, started + 1)).toBe(true);
      expect(await storage.get(agent.id)).toMatchObject({ archivedAt: null, title: "Renamed" });
    } finally {
      for (const agent of manager.listAgents()) {
        await manager.closeAgent(agent.id);
      }
      await manager.flush();
      await storage.flush();
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.each(["live", "closed"])(
  "synchronizes confirmed native archives for %s agents without archiving Codex again",
  async (residency) => {
    const root = await mkdtemp(path.join(tmpdir(), "native-archive-sync-"));
    const logger = createTestLogger();
    const storage = new AgentStorage(path.join(root, "agents"), logger);
    const clients = createTestAgentClients();
    const archivedIds: string[] = [];
    clients.codex!.listArchivedSessionIds = async () => archivedIds;
    const nativeArchive = vi.fn(async () => {});
    clients.codex!.archiveNativeSession = nativeArchive;
    const manager = new AgentManager({ clients, registry: storage, logger });
    try {
      const archived = await manager.createAgent({ provider: "codex", cwd: root }, undefined, {
        workspaceId: "workspace-native",
      });
      const active = await manager.createAgent({ provider: "codex", cwd: root }, undefined, {
        workspaceId: "workspace-native",
      });
      expect(archived.persistence?.sessionId).toBeTruthy();
      await manager.refreshNativeArchives();
      archivedIds.push(archived.persistence!.sessionId);
      if (residency === "closed") await manager.closeAgent(archived.id);
      const onCodexArchived = vi.fn();
      await manager.refreshNativeArchives({ onCodexArchived });
      expect(onCodexArchived).toHaveBeenCalledWith(expect.objectContaining({ id: archived.id }));
      expect(nativeArchive).not.toHaveBeenCalled();
      expect((await storage.get(archived.id))?.archivedAt).toEqual(expect.any(String));
      expect((await storage.get(active.id))?.archivedAt).toBeFalsy();
    } finally {
      for (const agent of manager.listAgents()) await manager.closeAgent(agent.id);
      await manager.flush();
      await storage.flush();
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.each(["live", "closed"])(
  "opening a %s Codex agent checks native archives again inside the refresh interval",
  async (residency) => {
    const clients = createTestAgentClients();
    const archivedIds: string[] = [];
    clients.codex!.listArchivedSessionIds = async () => archivedIds;
    const nativeUnarchive = vi.fn(async () => {});
    clients.codex!.unarchiveNativeSession = nativeUnarchive;
    const ctx = await createDaemonTestContext({ agentClients: clients });
    const cwd = await mkdtemp(path.join(tmpdir(), "open-native-archive-"));
    try {
      const agent = await ctx.client.createAgent({ provider: "codex", cwd });
      const manager = ctx.daemon.daemon.agentManager;
      if (residency === "closed") await manager.closeAgent(agent.id);
      const opened = await ctx.client.fetchAgentTimeline(agent.id);
      expect(opened.agent?.archivedAt).toBeNull();
      const stored = await ctx.daemon.daemon.agentStorage.get(agent.id);
      archivedIds.push(stored!.persistence!.sessionId);
      if (residency === "closed") await manager.closeAgent(agent.id);
      const reopened = await ctx.client.fetchAgentTimeline(agent.id);
      expect(reopened.agent?.archivedAt).toEqual(expect.any(String));
      expect(
        (await ctx.client.fetchAgents({})).entries.map((entry) => entry.agent.id),
      ).not.toContain(agent.id);
      expect(nativeUnarchive).not.toHaveBeenCalled();
    } finally {
      await ctx.cleanup();
      await rm(cwd, { recursive: true, force: true });
    }
  },
);

test("a current timeline cursor does not hide a Codex archive", async () => {
  const clients = createTestAgentClients();
  const archivedIds: string[] = [];
  clients.codex!.listArchivedSessionIds = async () => archivedIds;
  const ctx = await createDaemonTestContext({ agentClients: clients });
  const cwd = await mkdtemp(path.join(tmpdir(), "current-timeline-native-archive-"));
  try {
    const agent = await ctx.client.createAgent({ provider: "codex", cwd });
    const { agentManager, agentStorage } = ctx.daemon.daemon;
    const { epoch, seq } = (await agentManager.getLoadedTimelineHead(agent.id))!;
    const options = { cursors: { [agent.id]: { epoch, seq } } };
    const initial = ctx.client.observeTimeline([agent.id], options);
    expect((await initial.ready)?.timelines?.[agent.id]).toBe("current");
    await initial.release();

    const stored = await agentStorage.get(agent.id);
    archivedIds.push(stored!.persistence!.sessionId);
    const reopened = ctx.client.observeTimeline([agent.id], options);
    expect((await reopened.ready)?.timelines?.[agent.id]).toBe("behind");
    expect((await agentStorage.get(agent.id))?.archivedAt).toEqual(expect.any(String));
    await reopened.release();
  } finally {
    await ctx.cleanup();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("an archive check failure blocks reading history until a successful retry", async () => {
  const clients = createTestAgentClients();
  const scan = vi.fn(async (): Promise<string[]> => []);
  clients.codex!.listArchivedSessionIds = scan;
  const ctx = await createDaemonTestContext({ agentClients: clients });
  const cwd = await mkdtemp(path.join(tmpdir(), "open-native-archive-failure-"));
  try {
    const agent = await ctx.client.createAgent({ provider: "codex", cwd });
    const manager = ctx.daemon.daemon.agentManager;
    await manager.closeAgent(agent.id);
    scan.mockRejectedValue(new Error("Codex archive check failed"));
    await expect(ctx.client.fetchAgentTimeline(agent.id)).rejects.toThrow(
      "Codex archive check failed",
    );
    expect(manager.getAgent(agent.id)).toBeNull();
    scan.mockResolvedValue([]);
    const retried = await ctx.client.fetchAgentTimeline(agent.id);
    expect(retried.agent?.archivedAt).toBeNull();
    expect(retried.agent?.status).toBe("closed");
  } finally {
    await ctx.cleanup();
    await rm(cwd, { recursive: true, force: true });
  }
});

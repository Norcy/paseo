import type { CodexSection } from "@getpaseo/protocol/messages";
import type { SidebarProjectEntry } from "@/hooks/use-sidebar-workspaces-list";
import type { Agent } from "@/stores/session-store";

interface ProjectGroup {
  project: SidebarProjectEntry;
  entries: Agent[];
}

interface ConversationGroup {
  key: string;
  name: string;
  project?: SidebarProjectEntry;
  entries: Agent[];
}

export function indexCodexThreads(projects: ProjectGroup[]) {
  // 同一线程在不同主机上可能分别导入。只从当前可见项目里找对话，不能把别的主机上的同名分区混进来。
  const hosts = new Map<string, Map<string, Agent>>();
  for (const { entries } of projects) {
    for (const agent of entries) {
      if (agent.provider === "codex" && agent.persistence) {
        const threads = hosts.get(agent.serverId) ?? new Map<string, Agent>();
        threads.set(agent.persistence.sessionId, agent);
        hosts.set(agent.serverId, threads);
      }
    }
  }
  return hosts;
}

export function groupConversations(
  projects: ProjectGroup[],
  hosts: { serverId: string; threads: Map<string, Agent>; sections: CodexSection[] }[],
): ConversationGroup[] {
  const groups: ConversationGroup[] = [];
  const placed = new Set<Agent>();
  for (const { serverId, threads, sections } of hosts) {
    for (const section of sections) {
      const entries: Agent[] = [];
      for (const id of section.threadIds) {
        const agent = threads.get(id);
        if (agent) {
          entries.push(agent);
          placed.add(agent);
        }
      }
      if (entries.length) {
        groups.push({ key: `codex:${serverId}:${section.id}`, name: section.name, entries });
      }
    }
  }
  for (const { project, entries } of projects) {
    const remaining = entries.filter((agent) => {
      return !placed.has(agent);
    });
    // 独立任务目录的对话全移入分区后不留空标题。仓库和原本就空的项目仍保留新建入口。
    if (project.projectKind === "non_git" && entries.length && !remaining.length) {
      continue;
    }
    groups.push({ key: project.viewKey, name: project.projectName, project, entries: remaining });
  }
  return groups;
}

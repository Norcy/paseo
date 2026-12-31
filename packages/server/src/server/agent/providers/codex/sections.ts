import { access } from "node:fs/promises";
import path from "node:path";
import type { CodexSection } from "@getpaseo/protocol/messages";
import type { Logger } from "pino";
import { z } from "zod";
import type { CodexAppServerClient } from "./app-server-transport.js";

export const CODEX_CONVERSATION_SOURCES = ["cli", "vscode", "appServer", "unknown"];

async function readScheduledThreads(home: string, logger: Logger): Promise<Set<string>> {
  const file = path.join(home, "sqlite", "codex.db");
  const ids = new Set<string>();
  // thread/list 不含定时任务归属。桌面端在原对话执行的任务绑定目标线程，独立运行的任务则记录每次运行的线程。
  // 只读这两种 ID，不能按目录或标题推断，否则普通对话也会被归入「定时」。
  try {
    await access(file);
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const rows = db.prepare(`
        SELECT target_thread_id AS id FROM automations WHERE status IN ('ACTIVE', 'PAUSED')
        UNION ALL SELECT thread_id FROM automation_runs
      `);
      for (const row of rows.iterate()) {
        if (typeof row.id === "string") {
          ids.add(row.id);
        }
      }
    } finally {
      db.close();
    }
  } catch (err) {
    // 桌面端任务库与分区接口独立，任务库不可读时仍可展示用户手动分好的对话。
    if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) {
      logger.warn({ err }, "Failed to read Codex scheduled threads");
    }
  }
  return ids;
}

export async function readCodexSections(
  client: CodexAppServerClient,
  threadIds: ReadonlySet<string>,
  home: string,
  logger: Logger,
): Promise<CodexSection[]> {
  async function list<T>(method: string, params: Record<string, unknown>, item: z.ZodType<T>) {
    const page = z.object({ data: z.array(item), nextCursor: z.string().nullish() });
    const cursors = new Set<string>();
    const items: T[] = [];
    let cursor: string | undefined;
    do {
      const result = page.parse(
        await client.request(method, { ...params, limit: 100, cursor }, 15_000),
      );
      items.push(...result.data);
      cursor = result.nextCursor ?? undefined;
      if (cursor) {
        if (cursors.has(cursor)) {
          throw new Error(`Codex ${method} cursor repeated`);
        }
        cursors.add(cursor);
      }
    } while (cursor);
    return items;
  }

  const sections = await list(
    "threadSection/list",
    {},
    z.object({ id: z.string(), name: z.string() }),
  );
  const remaining = new Set(threadIds);
  const groups: CodexSection[] = [];
  for (const section of sections) {
    const threads = await list(
      "thread/list",
      {
        sectionId: section.id,
        sortKey: "section_position",
        sourceKinds: CODEX_CONVERSATION_SOURCES,
        modelProviders: [],
        useStateDbOnly: true,
      },
      z.object({ id: z.string() }),
    );
    const ids: string[] = [];
    for (const thread of threads) {
      if (remaining.delete(thread.id)) {
        ids.push(thread.id);
      }
    }
    groups.push({ ...section, threadIds: ids });
  }
  // 手动分区和拖动顺序优先。已有「定时」时只在末尾补入未分区的任务，避免出现两个同名分区。
  let scheduled = groups.find((group) => {
    return group.name === "定时";
  });
  for (const id of await readScheduledThreads(home, logger)) {
    if (!remaining.has(id)) {
      continue;
    }
    if (!scheduled) {
      scheduled = { id: "scheduled", name: "定时", threadIds: [] };
      groups.push(scheduled);
    }
    scheduled.threadIds.push(id);
  }
  return groups.filter((group) => {
    return group.threadIds.length > 0;
  });
}

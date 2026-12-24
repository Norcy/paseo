import type { Logger } from "pino";
import { readdir } from "node:fs/promises";
import { request } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";

type Result = Omit<
  Extract<SessionOutboundMessage, { type: "agent.codex.handoff.response" }>["payload"],
  "requestId"
>;
// 工作区可以忽略终端清理失败，但不能在 Codex 归档失败后继续移除项目目录。
export class CodexArchiveError extends Error {}

const jobs = new WeakMap<object, Map<string, Result>>();

export function clearCodexSyncFailure(owner: object, threadId: string): void {
  const active = jobs.get(owner);
  const job = active?.get(threadId);
  if (job?.status === "failed" && job.phase === "syncing") {
    active?.delete(threadId);
  }
}

export function isCodexHandoffPending(owner: object, threadId: string): boolean {
  return jobs.get(owner)?.get(threadId)?.status === "waiting";
}

export async function assertCodexArchiveAllowed(owner: object, threadId: string): Promise<void> {
  if (isCodexHandoffPending(owner, threadId)) {
    throw new Error("正在接手这条对话，请在接手完成后归档");
  }
  // 归档是一次请求，不能像后台接手任务那样无限等待，否则客户端超时后仍可能归档。
  const state = await requestIdleRelease(threadId);
  if ((state !== "absent" && state !== "released") || isCodexHandoffPending(owner, threadId)) {
    throw new Error("Codex 正在处理任务或等待审批，请稍后重试归档");
  }
}

async function desktop(threadId: string, release: boolean): Promise<string> {
  const dir = join(homedir(), ".paseo", "codex-handoff");
  const sockets = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") {
      return [];
    }
    throw error;
  });
  for (const name of sockets) {
    if (!/^\d+\.sock$/.test(name)) {
      continue;
    }
    const result = await new Promise<string>((resolve, reject) => {
      const req = request(
        {
          socketPath: join(dir, name),
          path: "/" + threadId,
          method: release ? "POST" : "GET",
          signal: AbortSignal.timeout(40000),
        },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => {
            body += chunk;
          });
          res.on("error", reject);
          res.on("end", () => {
            if (res.statusCode === 200) {
              resolve(body);
            } else if (res.statusCode === 500 && body === `thread not loaded: ${threadId}`) {
              // 桌面端还没读过的新对话可能没有落盘，thread/read 会直接报未加载，此时该进程没有占用。
              resolve("absent");
            } else {
              reject(new Error(body || "Codex handoff failed"));
            }
          });
        },
      );
      req.on("error", (error: NodeJS.ErrnoException) => {
        // 桌面端异常退出可能留下失效的套接字，不能因此跳过后面的活动进程。
        if (error.code === "ECONNREFUSED" || error.code === "ENOENT") {
          resolve("absent");
          return;
        }
        reject(error);
      });
      req.end();
    });
    if (result !== "absent") {
      return result;
    }
  }
  return "absent";
}

export async function requestIdleRelease(threadId: string): Promise<string> {
  // 桌面端已接受释放请求，但关闭通知可能迟到。只复查占用，不能再次释放或把仍在占用的对话当作成功。
  return await desktop(threadId, true).catch(async (error: unknown) => {
    if (
      error instanceof Error &&
      error.message === "Timed out waiting for Codex to close the thread" &&
      (await desktop(threadId, false)) === "absent"
    ) {
      return "absent";
    }
    throw error;
  });
}

export async function releaseIdleCodexThread(
  threadId: string,
  validate: () => Promise<void>,
): Promise<void> {
  for (;;) {
    // 等待期间原对话可能已归档或切换提供商，先核对再让桌面端放手。
    await validate();
    const state = await requestIdleRelease(threadId);
    if (state !== "waiting") {
      break;
    }
    await delay(1000);
  }
  await validate();
}

// 任务归主机所有，断开手机连接不会取消任务。查询不触发释放，重复点击共享同一任务。
export async function codexHandoff(
  owner: object,
  threadId: string,
  start: boolean,
  target: "import" | "agent",
  validate: () => Promise<void>,
  acquire: () => Promise<void>,
  logger: Logger,
  syncHistory?: () => Promise<void>,
  syncOnly = false,
): Promise<Result> {
  const active = jobs.get(owner) ?? new Map<string, Result>();
  jobs.set(owner, active);
  const previous = active.get(threadId);
  if (previous?.status === "waiting") {
    return previous;
  }
  if (!start) {
    if (previous?.status === "failed" && previous.phase !== "syncing") {
      return previous;
    }
    if (target === "import") {
      return previous ?? { status: "absent" };
    }
    const state = await desktop(threadId, false);
    if (state === "owned") {
      return { status: "owned" };
    }
    return active.get(threadId) ?? { status: "absent" };
  }
  const job: Result = { status: "waiting" };
  active.set(threadId, job);
  async function run(): Promise<void> {
    logger.info({ threadId, target }, "codex.handoff.waiting");
    // 手机可能在任务过期后才重试同步。桌面端如果已重新占用，必须由用户重新申请释放。
    if (syncOnly) {
      await validate();
      if ((await desktop(threadId, false)) !== "absent") {
        job.status = "owned";
        return;
      }
    } else {
      await releaseIdleCodexThread(threadId, validate);
    }
    // 桌面端已放手，但并发的命令查询可能仍在恢复旧连接。只重试接手和读取历史，不再释放或发送消息。
    for (let attempt = 1; ; attempt++) {
      job.phase = "acquiring";
      logger.info({ threadId, attempt }, "codex.handoff.acquiring");
      try {
        await acquire();
        if (syncHistory) {
          await validate();
          job.phase = "syncing";
          logger.info({ threadId, attempt }, "codex.handoff.syncing");
          await syncHistory();
          await validate();
        }
        break;
      } catch (error) {
        if (
          target !== "agent" ||
          attempt >= 3 ||
          !(error instanceof Error) ||
          !/already has an active writer|Codex app-server (?:request timed out|exited|client is closed|session is closed)|ECONNRESET|ETIMEDOUT|EPIPE/i.test(
            error.message,
          )
        ) {
          throw error;
        }
        logger.warn({ threadId, attempt, phase: job.phase, err: error }, "codex.handoff.retry");
        await delay(attempt * 1000);
        await validate();
      }
    }
    delete job.phase;
    logger.info({ threadId, target }, "codex.handoff.ready");
    job.status = "ready";
  }
  void run()
    .catch((error: unknown) => {
      logger.warn({ threadId, phase: job.phase ?? "waiting", err: error }, "codex.handoff.failed");
      // 仅重试同步或进入同步后重新被占用才退回 owned；首次接手在获取写入权时仍报占用须返回失败。
      if (
        target === "agent" &&
        (syncOnly || job.phase === "syncing") &&
        error instanceof Error &&
        error.message.includes("already has an active writer")
      ) {
        delete job.phase;
        job.status = "owned";
        return;
      }
      if (syncOnly) {
        job.phase = "syncing";
      } else if (job.phase !== "syncing") {
        delete job.phase;
      }
      job.status = "failed";
      job.error = error instanceof Error ? error.message : String(error);
    })
    .finally(() => {
      // 给重新连接的手机留出查询结果的时间，不永久保留历史申请。
      setTimeout(() => {
        if (active.get(threadId) === job) {
          active.delete(threadId);
        }
      }, 300000).unref();
    });
  return job;
}

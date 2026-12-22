import { releaseIdleCodexThread } from "./codex-handoff.js";
import type { CodexImportJob } from "@getpaseo/protocol/messages";

export interface CodexImportCandidate {
  providerHandleId: string;
  cwd: string;
  title: string | null;
  firstPromptPreview: string | null;
}

interface CodexImportDependencies {
  list: (
    onArchived: (result: {
      agentId: string;
      sessionId: string;
      title: string;
      cwd: string;
    }) => void,
  ) => Promise<CodexImportCandidate[]>;
  sync: (agentId: string, session: CodexImportCandidate) => Promise<boolean>;
  find: (sessionId: string) => Promise<{ agentId: string; archived: boolean } | undefined>;
  import: (
    session: CodexImportCandidate,
  ) => Promise<{ agentId: string; createdWorkspace: boolean }>;
}

/** One host-owned job survives the requesting socket and deduplicates repeated starts. */
export class CodexSessionImport {
  private job: CodexImportJob | null = null;

  get(): CodexImportJob | null {
    return this.job ? structuredClone(this.job) : null;
  }

  finishHandoff(sessionId: string, agentId: string, cwd: string, createdWorkspace: boolean) {
    const job = this.job;
    const failure = job?.failures.find((item) => {
      return item.sessionId === sessionId;
    });
    if (job && failure) {
      job.failures.splice(job.failures.indexOf(failure), 1);
      job.imported++;
      job.results?.push({
        sessionId,
        title: failure.title,
        cwd,
        agentId,
        createdWorkspace,
        status: "imported",
      });
    }
  }

  start(deps: CodexImportDependencies, retryIds?: string[]): CodexImportJob {
    if (this.job?.status === "running") {
      return this.get()!;
    }
    if (retryIds && !this.job) {
      return {
        status: "completed",
        total: 0,
        imported: 0,
        skipped: 0,
        currentTitle: null,
        failures: [],
        error: "Codex import task expired",
      };
    }
    const job: CodexImportJob =
      retryIds && this.job
        ? this.job
        : {
            status: "running",
            total: 0,
            imported: 0,
            skipped: 0,
            currentTitle: null,
            failures: [],
            results: [],
            error: null,
          };
    job.status = "running";
    job.error = null;
    this.job = job;
    void this.run(job, deps, retryIds);
    return this.get()!;
  }

  private async run(
    job: CodexImportJob,
    deps: CodexImportDependencies,
    retryIds?: string[],
  ): Promise<void> {
    const results = job.results!;
    function linked(
      session: CodexImportCandidate,
      title: string,
      existing: { agentId: string; archived: boolean },
      updated = false,
    ) {
      const sessionId = session.providerHandleId;
      results.push({
        sessionId,
        title,
        cwd: session.cwd,
        agentId: existing.agentId,
        status: existing.archived ? "archived" : "existing",
        ...(updated ? { change: "updated" as const } : {}),
      });
      job.skipped++;
    }
    async function add(session: CodexImportCandidate, title: string) {
      const imported = await deps.import(session);
      results.push({
        sessionId: session.providerHandleId,
        title,
        cwd: session.cwd,
        status: "imported",
        ...imported,
      });
      job.imported++;
    }
    const pending: Promise<void>[] = [];
    const waiting: NonNullable<CodexImportJob["waiting"]> = [];
    function reportError(error: unknown): void {
      job.error = error instanceof Error ? error.message : String(error);
    }
    async function fail(
      session: CodexImportCandidate,
      title: string,
      error: unknown,
    ): Promise<void> {
      const existing = await deps.find(session.providerHandleId);
      if (existing) {
        linked(session, title, existing);
        return;
      }
      job.failures.push({
        sessionId: session.providerHandleId,
        cwd: session.cwd,
        title,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    async function handoff(session: CodexImportCandidate, title: string): Promise<void> {
      const sessionId = session.providerHandleId;
      const entry = { sessionId, title, cwd: session.cwd };
      waiting.push(entry);
      job.waiting = waiting;
      try {
        await releaseIdleCodexThread(sessionId, async () => {
          if (await deps.find(sessionId)) {
            throw new Error("Codex session already imported");
          }
        });
        await add(session, title);
      } catch (error) {
        await fail(session, title, error);
      } finally {
        waiting.splice(waiting.indexOf(entry), 1);
      }
    }
    try {
      const sessions = await deps.list((record) => {
        results.push({ ...record, status: "archived", change: "archived" });
        job.skipped++;
        job.total++;
      });
      const unique = new Map(
        sessions.map((session) => {
          return [session.providerHandleId, session];
        }),
      );
      // 重试时沿用上次的成功和跳过记录，只重新处理选中的失败项。
      const ids = new Set(retryIds ?? unique.keys());
      if (!retryIds) {
        job.total += unique.size;
      }
      for (const id of ids) {
        const session = unique.get(id);
        if (retryIds) {
          const index = job.failures.findIndex((item) => {
            return item.sessionId === id;
          });
          if (index < 0) {
            continue;
          }
          if (!session) {
            job.failures[index]!.error = "Codex session is no longer available";
            continue;
          }
          job.failures.splice(index, 1);
        }
        if (!session) {
          continue;
        }
        const title = session.title || session.firstPromptPreview || session.providerHandleId;
        job.currentTitle = title;
        const existing = await deps.find(id);
        if (existing) {
          try {
            const updated = !existing.archived && (await deps.sync(existing.agentId, session));
            linked(session, title, existing, updated);
          } catch (error) {
            job.failures.push({
              sessionId: id,
              cwd: session.cwd,
              title,
              error: error instanceof Error ? error.message : String(error),
            });
          }
          continue;
        }
        try {
          await add(session, title);
        } catch (error) {
          // 只有占用冲突才交接。单独等待这条对话，不让审批或长任务堵住后续导入。
          if (error instanceof Error && error.message.includes("already has an active writer")) {
            pending.push(handoff(session, title).catch(reportError));
          } else {
            await fail(session, title, error);
          }
        }
      }
    } catch (error) {
      reportError(error);
    } finally {
      job.currentTitle = null;
      await Promise.all(pending);
      delete job.waiting;
      job.status = "completed";
    }
  }
}

const imports = new WeakMap<object, CodexSessionImport>();
export function codexSessionImportForHost(owner: object): CodexSessionImport {
  let job = imports.get(owner);
  if (!job) {
    job = new CodexSessionImport();
    imports.set(owner, job);
  }
  return job;
}

import { releaseIdleCodexThread } from "./codex-handoff.js";
import type { CodexImportJob } from "@getpaseo/protocol/messages";

export interface CodexImportCandidate {
  providerHandleId: string;
  cwd: string;
  title: string | null;
  firstPromptPreview: string | null;
}

interface CodexImportDependencies {
  list: () => Promise<CodexImportCandidate[]>;
  isImported: (sessionId: string) => Promise<boolean>;
  import: (session: CodexImportCandidate) => Promise<void>;
}

/** One host-owned job survives the requesting socket and deduplicates repeated starts. */
export class CodexSessionImport {
  private job: CodexImportJob | null = null;

  get(): CodexImportJob | null {
    return this.job ? structuredClone(this.job) : null;
  }

  start(deps: CodexImportDependencies): CodexImportJob {
    if (this.job?.status === "running") return this.get()!;
    const job: CodexImportJob = {
      status: "running",
      total: 0,
      imported: 0,
      skipped: 0,
      currentTitle: null,
      failures: [],
      error: null,
    };
    this.job = job;
    void this.run(job, deps);
    return this.get()!;
  }

  private async run(job: CodexImportJob, deps: CodexImportDependencies): Promise<void> {
    const pending: Promise<void>[] = [];
    const waiting: NonNullable<CodexImportJob["waiting"]> = [];
    function reportError(error: unknown): void {
      job.error = error instanceof Error ? error.message : String(error);
    }
    async function fail(sessionId: string, title: string, error: unknown): Promise<void> {
      if (await deps.isImported(sessionId)) {
        job.skipped++;
        return;
      }
      job.failures.push({
        sessionId,
        title,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    async function handoff(session: CodexImportCandidate, title: string): Promise<void> {
      const sessionId = session.providerHandleId;
      const entry = { sessionId, title };
      waiting.push(entry);
      job.waiting = waiting;
      try {
        await releaseIdleCodexThread(sessionId, async () => {
          if (await deps.isImported(sessionId)) {
            throw new Error("Codex session already imported");
          }
        });
        await deps.import(session);
        job.imported++;
      } catch (error) {
        await fail(sessionId, title, error);
      } finally {
        waiting.splice(waiting.indexOf(entry), 1);
      }
    }
    try {
      const sessions = await deps.list();
      const unique = [
        ...new Map(sessions.map((session) => [session.providerHandleId, session])).values(),
      ];
      job.total = unique.length;
      for (const session of unique) {
        const title = session.title || session.firstPromptPreview || session.providerHandleId;
        job.currentTitle = title;
        try {
          if (await deps.isImported(session.providerHandleId)) {
            job.skipped++;
            continue;
          }
          await deps.import(session);
          job.imported++;
        } catch (error) {
          // 只有占用冲突才交接。单独等待这条对话，不让审批或长任务堵住后续导入。
          if (error instanceof Error && error.message.includes("already has an active writer")) {
            pending.push(handoff(session, title).catch(reportError));
          } else {
            await fail(session.providerHandleId, title, error);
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

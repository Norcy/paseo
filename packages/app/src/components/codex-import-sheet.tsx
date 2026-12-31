import type { Theme } from "@/styles/theme";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { CodexImportJob } from "@getpaseo/protocol/messages";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { PressHighlight } from "@/components/ui/press-highlight";
import { StatusBadge, type StatusBadgeVariant } from "@/components/ui/status-badge";
import { useHostProjects } from "@/projects/host-projects";
import { queryClient } from "@/data/query-client";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { CodexHandoff } from "./codex-handoff";

const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const mutedColor = (theme: Theme) => {
  return { color: theme.colors.foregroundMuted };
};
const warningColor = (theme: Theme) => {
  return { color: theme.colors.statusWarning };
};
const WAITING_SPINNER = <ThemedLoadingSpinner size={12} uniProps={warningColor} />;

const DETAILS_SNAP_POINTS = ["70%", "90%"];

type ImportResultItem = NonNullable<CodexImportJob["results"]>[number];
type WaitingItem = NonNullable<CodexImportJob["waiting"]>[number];
type FailureItem = CodexImportJob["failures"][number];

type SyncListItem =
  | { kind: "failure"; item: FailureItem }
  | { kind: "waiting"; item: WaitingItem }
  | { kind: "result"; item: ImportResultItem; status: "imported" | "updated" | "archived" };

interface ProjectDirectory {
  rootPath: string;
  name: string;
}

export function CodexImportSheet({ serverId, onClose }: { serverId: string; onClose: () => void }) {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const supported = useHostFeature(serverId, "codexSync");
  const lastRetry = useRef<string[] | undefined>(undefined);
  const started = useRef(false);
  const [job, setJob] = useState<CodexImportJob | null>(null);
  useEffect(() => {
    if (job?.status === "completed") {
      void queryClient.invalidateQueries({ queryKey: ["codexSections", serverId] });
    }
  }, [job?.status, serverId]);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const start = useCallback(
    async (resume: boolean, retryIds?: string[]) => {
      if (!client) return;
      setStarting(true);
      setError(null);
      try {
        const previous = resume ? (await client.getCodexImport()).job : null;
        if (!previous) {
          lastRetry.current = retryIds;
        }
        const next = previous ?? (await client.startCodexImport(retryIds));
        if (mounted.current) setJob(next);
      } catch (cause) {
        if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        if (mounted.current) setStarting(false);
      }
    },
    [client],
  );

  useEffect(() => {
    if (!client || !connected || !supported || started.current) return;
    started.current = true;
    void start(false);
  }, [client, connected, supported, start]);

  useEffect(() => {
    if (starting || !client || !connected || job?.status !== "running") return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const result = await client.getCodexImport();
        if (cancelled) return;
        if (!result.job) throw new Error(t("importSession.bulk.interrupted"));
        setJob(result.job);
        setError(null);
        if (result.job.status === "running") timer = setTimeout(poll, 1000);
      } catch (cause) {
        if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
      }
    };
    timer = setTimeout(poll, 1000);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [client, connected, job?.status, starting, t]);

  const header = useMemo(() => {
    return { title: t("importSession.bulk.title") };
  }, [t]);
  const refresh = useCallback(() => {
    void start(true);
  }, [start]);
  const failed =
    error ??
    (job?.error === "Codex import task expired" ? t("importSession.bulk.interrupted") : job?.error);
  const scan = useCallback(() => {
    void start(false);
  }, [start]);
  const retry = useCallback(() => {
    if (error) {
      void start(false, lastRetry.current);
      return;
    }
    void start(
      false,
      job?.failures.map((item) => {
        return item.sessionId;
      }),
    );
  }, [error, job, start]);
  const footer = useMemo(() => {
    return connected && supported && !starting && (failed || job?.status === "completed") ? (
      <ImportActions job={job} failed={Boolean(failed)} scan={scan} retry={retry} />
    ) : null;
  }, [connected, supported, starting, job, failed, scan, retry]);
  return (
    <AdaptiveModalSheet
      visible
      onClose={onClose}
      header={header}
      footer={footer}
      footerContainerStyle={styles.footer}
      snapPoints={DETAILS_SNAP_POINTS}
      contentStyle={styles.content}
      testID="codex-import-sheet"
    >
      {!connected ? (
        <Alert variant="error" description={t("workspace.terminal.hostDisconnected")} />
      ) : null}
      {connected && !supported ? (
        <Alert variant="info" description={t("importSession.bulk.updateHost")} />
      ) : null}
      {connected && supported ? (
        <>
          {failed ? <Alert variant="error" description={failed} /> : null}
          {job && !starting ? (
            <ImportResults
              job={job}
              serverId={serverId}
              onClose={onClose}
              start={start}
              refresh={refresh}
            />
          ) : null}
          {(!job || starting) && !failed ? (
            <View style={styles.progressRow}>
              <ThemedLoadingSpinner size="small" uniProps={mutedColor} />
              <Text style={styles.hint}>{t("importSession.bulk.scanning")}</Text>
            </View>
          ) : null}
        </>
      ) : null}
    </AdaptiveModalSheet>
  );
}

function ImportActions({
  job,
  failed,
  scan,
  retry,
}: {
  job: CodexImportJob | null;
  failed: boolean;
  scan: () => void;
  retry: () => void;
}) {
  const { t } = useTranslation();
  const count = job?.failures.length ?? 0;
  if (job?.error) {
    return <Button onPress={scan}>{t("importSession.bulk.scanAgain")}</Button>;
  }
  if (failed) {
    return <Button onPress={retry}>{t("importSession.bulk.retry")}</Button>;
  }

  return (
    <>
      <Button variant="ghost" onPress={scan}>
        {t("importSession.bulk.scanAgain")}
      </Button>
      {count > 1 ? (
        <Button onPress={retry}>{t("importSession.bulk.retryFailed", { count })}</Button>
      ) : null}
    </>
  );
}

function ImportResults({
  job,
  serverId,
  onClose,
  start,
  refresh,
}: {
  job: CodexImportJob;
  serverId: string;
  onClose: () => void;
  start: (resume: boolean, ids?: string[]) => Promise<void>;
  refresh: () => void;
}) {
  const { t } = useTranslation();
  const finished = job.status === "completed";
  const handoff = useHostFeature(serverId, "codexHandoff");
  const serverIds = useMemo(() => [serverId], [serverId]);
  const hostProjects = useHostProjects(serverIds);
  const projects = useMemo<ProjectDirectory[]>(
    () =>
      hostProjects.map((item) => ({
        rootPath: item.iconWorkingDir,
        name: item.projectName,
      })),
    [hostProjects],
  );
  const done = job.imported + job.skipped + job.failures.length;

  const items = useMemo<SyncListItem[]>(() => {
    const list: SyncListItem[] = [];
    for (const item of job.failures) {
      list.push({ kind: "failure", item });
    }
    for (const item of job.waiting ?? []) {
      list.push({ kind: "waiting", item });
    }
    const results = job.results ?? [];
    for (const status of ["imported", "updated", "archived"] as const) {
      for (const item of results) {
        const matches = status === "imported" ? item.status === "imported" : item.change === status;
        if (matches) {
          list.push({ kind: "result", item, status });
        }
      }
    }
    return list;
  }, [job.failures, job.results, job.waiting]);

  const retryOne = useCallback(
    (id: string) => {
      return () => {
        void start(false, [id]);
      };
    },
    [start],
  );
  const openChat = useCallback(
    (agentId: string) => {
      return () => {
        onClose();
        navigateToAgent({ serverId, agentId });
      };
    },
    [onClose, serverId],
  );

  let emptyMessage: string | null = null;
  if (finished && !job.error && items.length === 0) {
    if (!job.total) {
      emptyMessage = t("importSession.bulk.empty");
    } else if (job.imported > 0 && !job.results) {
      emptyMessage = `${t("importSession.bulk.imported")} ${job.imported}`;
    } else {
      emptyMessage = t("importSession.bulk.upToDate");
    }
  }

  return (
    <>
      {!finished ? (
        <View style={styles.progressRow}>
          <ThemedLoadingSpinner size="small" uniProps={mutedColor} />
          <Text style={styles.hint}>
            {job.total
              ? t("importSession.bulk.progress", { done, total: job.total })
              : t("importSession.bulk.scanning")}
          </Text>
        </View>
      ) : null}
      {emptyMessage ? <Text style={styles.hint}>{emptyMessage}</Text> : null}
      {items.length > 0 ? (
        <View style={styles.list}>
          {items.map((entry, index) => {
            const divider = index > 0 ? styles.rowDivider : undefined;
            if (entry.kind === "failure") {
              return (
                <FailureRow
                  key={`failure:${entry.item.sessionId}`}
                  item={entry.item}
                  projectName={resolveProjectName(entry.item.cwd, projects)}
                  serverId={serverId}
                  handoff={handoff}
                  finished={finished}
                  divider={index > 0}
                  onRetry={retryOne(entry.item.sessionId)}
                  onRefresh={refresh}
                />
              );
            }
            if (entry.kind === "waiting") {
              const { sessionId, title, cwd } = entry.item;
              const projectName = resolveProjectName(cwd, projects);
              return (
                <View key={`waiting:${sessionId}`} style={[styles.row, divider]}>
                  <View style={styles.rowText}>
                    <Text style={styles.title} numberOfLines={1}>
                      {title}
                    </Text>
                    {projectName ? (
                      <Text style={styles.subtitle} numberOfLines={1}>
                        {projectName}
                      </Text>
                    ) : null}
                  </View>
                  <View style={styles.rowStatus}>
                    <StatusBadge
                      label={t("importSession.bulk.occupied")}
                      variant="warning"
                      leading={WAITING_SPINNER}
                    />
                  </View>
                </View>
              );
            }
            const { sessionId, title, cwd, agentId } = entry.item;
            const projectName = resolveProjectName(cwd, projects);
            const variant: StatusBadgeVariant = entry.status === "archived" ? "muted" : "success";
            return (
              <PressHighlight
                key={`result:${sessionId}`}
                style={[styles.row, divider]}
                highlightStyle={styles.rowPressed}
                onPress={openChat(agentId)}
              >
                <View style={styles.rowText}>
                  <Text style={styles.title} numberOfLines={1}>
                    {title}
                  </Text>
                  {projectName ? (
                    <Text style={styles.subtitle} numberOfLines={1}>
                      {projectName}
                    </Text>
                  ) : null}
                </View>
                <View style={styles.rowStatus}>
                  <StatusBadge label={t(`importSession.bulk.${entry.status}`)} variant={variant} />
                </View>
              </PressHighlight>
            );
          })}
        </View>
      ) : null}
    </>
  );
}

function FailureRow({
  item,
  projectName,
  serverId,
  handoff,
  finished,
  divider,
  onRetry,
  onRefresh,
}: {
  item: FailureItem;
  projectName: string | undefined;
  serverId: string;
  handoff: boolean;
  finished: boolean;
  divider: boolean;
  onRetry: () => void;
  onRefresh: () => void;
}) {
  const { t } = useTranslation();
  const [handoffError, setHandoffError] = useState("");
  const { sessionId, title, error: raw } = item;
  const busy = raw.includes("already has an active writer");
  const showHandoff = busy && handoff && finished;
  const reason = translateFailureReason(raw, busy, t);

  let trailing = <StatusBadge label={t("importSession.bulk.failed")} variant="error" />;
  if (showHandoff) {
    trailing = (
      <CodexHandoff
        serverId={serverId}
        target="import"
        id={sessionId}
        onReady={onRefresh}
        onError={setHandoffError}
        occupied
      />
    );
  } else if (finished) {
    trailing = (
      <Button size="sm" variant="secondary" onPress={onRetry}>
        {t("importSession.bulk.retry")}
      </Button>
    );
  }

  let details = null;
  if (showHandoff) {
    if (handoffError) {
      details = <Text style={styles.failureError}>{handoffError}</Text>;
    }
  } else {
    details = (
      <View style={styles.failureDetails}>
        <Text style={styles.hint}>{reason}</Text>
        {reason !== raw ? <ErrorDetails error={raw} /> : null}
      </View>
    );
  }

  return (
    <View style={[styles.failureRow, divider ? styles.rowDivider : undefined]}>
      <View style={styles.rowHeader}>
        <View style={styles.rowText}>
          <Text style={styles.title} numberOfLines={1}>
            {title}
          </Text>
          {projectName ? (
            <Text style={styles.subtitle} numberOfLines={1}>
              {projectName}
            </Text>
          ) : null}
        </View>
        <View style={styles.rowStatus}>{trailing}</View>
      </View>
      {details}
    </View>
  );
}

function translateFailureReason(
  raw: string,
  busy: boolean,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  if (raw === "Codex session is no longer available") {
    return t("importSession.bulk.missing");
  }
  if (raw === "Codex turn is incomplete") {
    return t("importSession.bulk.incomplete");
  }
  if (busy) {
    return t("importSession.bulk.occupied");
  }
  if (/ENOENT|Not a directory/.test(raw)) {
    return t("importSession.bulk.directoryUnavailable");
  }
  if (/timeout|timed out/i.test(raw)) {
    return t("importSession.bulk.timeout");
  }
  return raw;
}

function resolveProjectName(
  cwd: string | undefined,
  projects: ReadonlyArray<ProjectDirectory>,
): string | undefined {
  if (!cwd) return undefined;
  const normalized = cwd.length > 1 ? cwd.replace(/[\\/]+$/, "") : cwd;
  let bestRoot: string | null = null;
  let bestName: string | null = null;
  for (const item of projects) {
    const root = item.rootPath.length > 1 ? item.rootPath.replace(/[\\/]+$/, "") : item.rootPath;
    if (!root) continue;
    if (bestRoot !== null && root.length <= bestRoot.length) continue;
    if (
      normalized !== root &&
      !normalized.startsWith(`${root}/`) &&
      !normalized.startsWith(`${root}\\`)
    ) {
      continue;
    }
    bestRoot = root;
    bestName = item.name;
  }
  return bestName ?? (normalized.split(/[\\/]/).findLast(Boolean) || cwd);
}

function ErrorDetails({ error }: { error: string }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const toggle = useCallback(() => {
    setOpen((current) => {
      return !current;
    });
  }, []);
  return (
    <View style={styles.errorDetails}>
      <PressHighlight onPress={toggle}>
        <Text style={styles.hint}>
          {open ? t("importSession.bulk.hideDetails") : t("importSession.bulk.showDetails")}
        </Text>
      </PressHighlight>
      {open ? (
        <Text selectable style={styles.hint}>
          {error}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => {
  return {
    content: { gap: theme.spacing[3] },
    footer: { justifyContent: "flex-end", gap: theme.spacing[2] },
    progressRow: {
      flexDirection: "row",
      alignItems: "center",
      gap: theme.spacing[2],
      flexWrap: "wrap",
    },
    list: {
      backgroundColor: theme.colors.surface1,
      borderRadius: theme.borderRadius.lg,
      borderWidth: 1,
      borderColor: theme.colors.border,
      overflow: "hidden",
    },
    row: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      gap: theme.spacing[3],
      paddingVertical: theme.spacing[3],
      paddingHorizontal: theme.spacing[4],
    },
    rowPressed: {
      backgroundColor: theme.colors.interactionHighlight,
    },
    rowDivider: {
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: theme.colors.border,
    },
    rowHeader: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      gap: theme.spacing[3],
    },
    rowText: {
      flex: 1,
      minWidth: 0,
      gap: theme.spacing[1],
    },
    rowStatus: {
      flexShrink: 0,
    },
    title: {
      color: theme.colors.foreground,
      fontSize: theme.fontSize.base,
      fontWeight: theme.fontWeight.normal,
    },
    subtitle: {
      color: theme.colors.foregroundMuted,
      fontSize: theme.fontSize.sm,
      fontWeight: theme.fontWeight.normal,
    },
    failureRow: {
      gap: theme.spacing[2],
      paddingVertical: theme.spacing[3],
      paddingHorizontal: theme.spacing[4],
    },
    failureDetails: {
      gap: theme.spacing[1],
    },
    failureError: {
      color: theme.colors.statusDanger,
      fontSize: theme.fontSize.sm,
    },
    errorDetails: {
      gap: theme.spacing[1],
    },
    hint: {
      color: theme.colors.foregroundMuted,
      fontSize: theme.fontSize.sm,
    },
  };
});

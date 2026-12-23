import ChevronDown from "lucide-react-native/icons/chevron-down";
import ChevronUp from "lucide-react-native/icons/chevron-up";
import type { Theme } from "@/styles/theme";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import { PressHighlight } from "@/components/ui/press-highlight";
import { navigateToAgent } from "@/utils/navigate-to-agent";

import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { CodexImportJob } from "@getpaseo/protocol/messages";
import { CodexHandoff } from "./codex-handoff";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { LoadingSpinner } from "@/components/ui/loading-spinner";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";

const Down = withUnistyles(ChevronDown);
const Up = withUnistyles(ChevronUp);
const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const mutedColor = (theme: Theme) => {
  return { color: theme.colors.foregroundMuted };
};

const DETAILS_SNAP_POINTS = ["70%", "90%"];

export function CodexImportSheet({ serverId, onClose }: { serverId: string; onClose: () => void }) {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const supported = useHostFeature(serverId, "codexSync");
  const lastRetry = useRef<string[] | undefined>(undefined);
  const started = useRef(false);
  const [job, setJob] = useState<CodexImportJob | null>(null);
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
            <Text style={styles.hint}>{t("importSession.bulk.scanning")}</Text>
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
  const [expanded, setExpanded] = useState(false);
  const toggle = useCallback(() => {
    setExpanded((value) => {
      return !value;
    });
  }, []);
  const waiting = job.waiting ?? [];
  const failures = job.failures;
  const done = job.imported + job.skipped + failures.length;
  const handoff = useHostFeature(serverId, "codexHandoff");
  const skipped =
    job.results?.filter((item) => {
      return item.status !== "imported" && !item.change;
    }) ?? [];
  const archived = skipped.filter((item) => {
    return item.status === "archived";
  }).length;
  let commonReason = "";
  if (!archived) {
    commonReason = t("importSession.bulk.allExisting");
  } else if (archived === skipped.length) {
    commonReason = t("importSession.bulk.allArchived");
  }
  const retryOne = (id: string) => {
    return () => {
      void start(false, [id]);
    };
  };
  const openChat = (agentId: string) => {
    return () => {
      onClose();
      navigateToAgent({ serverId, agentId });
    };
  };
  function resultRow({
    sessionId,
    title,
    cwd,
    agentId,
    status,
    createdWorkspace,
    change,
  }: NonNullable<CodexImportJob["results"]>[number]) {
    let reason = "";
    if (createdWorkspace) {
      reason = t("importSession.bulk.created");
    } else if (!change && !commonReason && status !== "imported") {
      reason =
        status === "archived" ? t("importSession.bulk.archived") : t("importSession.bulk.existing");
    }
    return (
      <PressHighlight key={sessionId} style={styles.row} onPress={openChat(agentId)}>
        <Text style={styles.title} numberOfLines={2}>
          {title}
        </Text>
        <Text style={styles.project} numberOfLines={2}>
          {[project(cwd), reason].filter(Boolean).join(" · ")}
        </Text>
      </PressHighlight>
    );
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
      {finished && !job.error && !job.total ? (
        <Text style={styles.hint}>{t("importSession.bulk.empty")}</Text>
      ) : null}
      {failures.length > 0 ? (
        <View style={styles.group}>
          <Text style={styles.failed}>
            {t("importSession.bulk.failed")} {failures.length}
          </Text>
          {failures.map(({ sessionId, title, error: raw, cwd }) => {
            const busy = raw.includes("already has an active writer");
            let reason = raw;
            if (raw === "Codex session is no longer available") {
              reason = t("importSession.bulk.missing");
            } else if (raw === "Codex turn is incomplete") {
              reason = t("importSession.bulk.incomplete");
            } else if (busy) {
              reason = t("importSession.bulk.occupied");
            } else if (/ENOENT|Not a directory/.test(raw)) {
              reason = t("importSession.bulk.directoryUnavailable");
            } else if (/timeout|timed out/i.test(raw)) {
              reason = t("importSession.bulk.timeout");
            }
            return (
              <View key={sessionId} style={styles.row}>
                <View style={styles.info}>
                  <Text style={styles.status}>{title}</Text>
                  <Text style={styles.hint}>
                    {[project(cwd), reason].filter(Boolean).join(" · ")}
                  </Text>
                  {reason !== raw ? <ErrorDetails error={raw} /> : null}
                  {busy && handoff && finished ? (
                    <CodexHandoff
                      serverId={serverId}
                      target="import"
                      id={sessionId}
                      onReady={refresh}
                      occupied
                    />
                  ) : null}
                </View>
                {finished ? (
                  <Button size="sm" variant="secondary" onPress={retryOne(sessionId)}>
                    {t("importSession.bulk.retry")}
                  </Button>
                ) : null}
              </View>
            );
          })}
        </View>
      ) : null}
      {waiting.length > 0 ? (
        <View style={styles.group}>
          <Text style={styles.hint}>
            {t("importSession.bulk.pending")} {waiting.length}
          </Text>
          {waiting.map(({ sessionId, title, cwd }) => {
            return (
              <View key={sessionId}>
                <Text style={styles.status}>{title}</Text>
                <Text style={styles.hint}>
                  {[project(cwd), t("importSession.bulk.occupied")].filter(Boolean).join(" · ")}
                </Text>
              </View>
            );
          })}
        </View>
      ) : null}
      {(["imported", "updated", "archived"] as const).map((group) => {
        const rows = job.results?.filter((item) => {
          return group === "imported" ? item.status === "imported" : item.change === group;
        });
        const count = group === "imported" ? job.imported : rows?.length;
        if (!count) {
          return null;
        }
        return (
          <View key={group} style={styles.group}>
            <Text style={styles.hint}>
              {t(`importSession.bulk.${group}`)} {count}
            </Text>
            {rows?.map(resultRow)}
          </View>
        );
      })}
      {skipped.length > 0 ? (
        <View style={styles.group}>
          <PressHighlight style={styles.row} onPress={toggle}>
            <Text style={styles.hint}>
              {t("importSession.bulk.skipped")} {skipped.length}
              {commonReason && " · " + commonReason}
            </Text>
            {expanded ? (
              <Up size={16} uniProps={mutedColor} />
            ) : (
              <Down size={16} uniProps={mutedColor} />
            )}
          </PressHighlight>
          {expanded ? skipped.map(resultRow) : null}
        </View>
      ) : null}
    </>
  );
}

function project(cwd?: string) {
  return cwd?.split(/[\\/]/).findLast(Boolean) || cwd;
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
    <>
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
    </>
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
    row: {
      flexDirection: "row",
      alignItems: "center",
      gap: theme.spacing[2],
      justifyContent: "space-between",
      minHeight: theme.spacing[12],
    },
    title: { flex: 1, color: theme.colors.foreground, fontSize: theme.fontSize.base },
    project: { maxWidth: "45%", color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
    group: {
      gap: theme.spacing[1],
      paddingBottom: theme.spacing[2],
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.colors.border,
    },
    info: { flex: 1, gap: theme.spacing[1] },
    status: {
      color: theme.colors.foreground,
      fontSize: theme.fontSize.base,
      fontWeight: theme.fontWeight.semibold,
    },
    hint: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
    failed: { color: theme.colors.destructive, fontSize: theme.fontSize.sm },
  };
});

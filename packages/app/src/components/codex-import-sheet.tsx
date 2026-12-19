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
import { useHosts, useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";

const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const spinnerColor = (theme: Theme) => {
  return { color: theme.colors.foregroundMuted };
};

const DETAILS_SNAP_POINTS = ["70%", "90%"];

export function CodexImportSheet({ serverId, onClose }: { serverId: string; onClose: () => void }) {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const supported = useHostFeature(serverId, "codexImportResults");
  const lastRetry = useRef<string[] | undefined>(undefined);
  const started = useRef(false);
  const [job, setJob] = useState<CodexImportJob | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [filter, setFilter] = useState("all");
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
      setFilter("all");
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
    void start(true);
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
    if (error && !lastRetry.current) {
      void start(true);
      return;
    }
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
        <Alert variant="info" description={t("importSession.status.updateHost")} />
      ) : null}
      {connected && supported ? (
        <>
          {failed ? <Alert variant="error" description={failed} /> : null}
          {job && !starting ? (
            <ImportResults
              job={job}
              filter={filter}
              setFilter={setFilter}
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
  const count = job?.failures.length;
  if (job?.error) {
    return <Button onPress={scan}>{t("importSession.bulk.scanAgain")}</Button>;
  }
  if (failed) {
    return <Button onPress={retry}>{t("importSession.bulk.retry")}</Button>;
  }

  return (
    <>
      <Button variant={count ? "ghost" : "default"} onPress={scan}>
        {t("importSession.bulk.scanAgain")}
      </Button>
      {count ? (
        <Button onPress={retry}>{t("importSession.bulk.retryFailed", { count })}</Button>
      ) : null}
    </>
  );
}

function ImportResults({
  job,
  filter,
  setFilter,
  serverId,
  onClose,
  start,
  refresh,
}: {
  job: CodexImportJob;
  filter: string;
  setFilter: (key: string) => void;
  serverId: string;
  onClose: () => void;
  start: (resume: boolean, ids?: string[]) => Promise<void>;
  refresh: () => void;
}) {
  const { t } = useTranslation();
  const finished = job.status === "completed";
  const host = useHosts().find((item) => {
    return item.serverId === serverId;
  });
  const waiting = job.waiting ?? [];
  const failures = job.failures ?? [];
  const done = job.imported + job.skipped + failures.length;
  const tabs = [
    { key: "all", label: t("importSession.bulk.all"), count: done + waiting.length },
    { key: "imported", label: t("importSession.bulk.imported"), count: job.imported },
    { key: "skipped", label: t("importSession.bulk.skipped"), count: job.skipped },
    { key: "failed", label: t("importSession.bulk.failed"), count: failures.length },
    { key: "pending", label: t("importSession.bulk.pending"), count: waiting.length },
  ];
  const selected = tabs.some((tab) => {
    return tab.key === filter && tab.count;
  })
    ? filter
    : "all";
  const handoff = useHostFeature(serverId, "codexHandoff");

  let progress = t("importSession.bulk.scanning");
  if (finished) {
    progress = t("importSession.bulk.completed");
  } else if (job.total) {
    progress = t("importSession.bulk.progress", { done, total: job.total });
  }
  const select = (key: string) => {
    return () => {
      setFilter(key);
    };
  };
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
  return (
    <>
      <View style={styles.progressRow}>
        {!finished ? <ThemedLoadingSpinner size="small" uniProps={spinnerColor} /> : null}
        {host ? <Text style={styles.hint}>{host.label} ·</Text> : null}
        <Text style={styles.hint}>{progress}</Text>
      </View>
      {!finished ? <Text style={styles.hint}>{t("importSession.bulk.background")}</Text> : null}
      <View style={styles.tabs}>
        {tabs.map(({ key, label, count }) => {
          if (!count && key !== "all") {
            return null;
          }
          return (
            <Button
              key={key}
              size="sm"
              variant={selected === key ? "secondary" : "ghost"}
              onPress={select(key)}
            >
              {label} {count}
            </Button>
          );
        })}
      </View>
      {failures.map(({ sessionId, title, error: raw, cwd }) => {
        const busy = raw.includes("already has an active writer");
        let reason = raw;
        if (raw === "Codex session is no longer available") {
          reason = t("importSession.bulk.missing");
        } else if (busy) {
          reason = t("importSession.bulk.occupied");
        } else if (/ENOENT|Not a directory/.test(raw)) {
          reason = t("importSession.bulk.directoryUnavailable");
        } else if (/timeout|timed out/i.test(raw)) {
          reason = t("importSession.bulk.timeout");
        }
        return (
          <View
            key={sessionId}
            style={selected === "all" || selected === "failed" ? styles.row : styles.hidden}
          >
            <View style={styles.info}>
              <Text style={styles.status}>{title}</Text>
              <Text style={styles.hint}>{[project(cwd), reason].filter(Boolean).join(" · ")}</Text>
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
            <View>
              <Text style={styles.failed}>{t("importSession.bulk.failed")}</Text>
              {finished && failures.length > 1 ? (
                <Button size="sm" variant="ghost" onPress={retryOne(sessionId)}>
                  {t("importSession.bulk.retry")}
                </Button>
              ) : null}
            </View>
          </View>
        );
      })}
      {selected === "all" || selected === "pending"
        ? waiting.map(({ sessionId, title, cwd }) => {
            return (
              <View key={sessionId} style={styles.row}>
                <View style={styles.info}>
                  <Text style={styles.status}>{title}</Text>
                  <Text style={styles.hint}>
                    {[project(cwd), t("importSession.bulk.occupied")].filter(Boolean).join(" · ")}
                  </Text>
                </View>
                <Text style={styles.hint}>{t("importSession.bulk.pending")}</Text>
              </View>
            );
          })
        : null}
      {job.results?.map(({ sessionId, title, cwd, status, agentId, createdWorkspace }) => {
        const imported = status === "imported";
        if (selected !== "all" && selected !== (imported ? "imported" : "skipped")) {
          return null;
        }
        let reason = "";
        if (status === "archived") {
          reason = t("importSession.bulk.archived");
        } else if (status === "existing") {
          reason = t("importSession.bulk.existing");
        } else if (createdWorkspace) {
          reason = t("importSession.bulk.created");
        }
        return (
          <PressHighlight key={sessionId} style={styles.row} onPress={openChat(agentId)}>
            <View style={styles.info}>
              <Text style={styles.status}>{title}</Text>
              <Text style={styles.hint}>{[project(cwd), reason].filter(Boolean).join(" · ")}</Text>
            </View>
            <Text style={imported ? styles.success : styles.hint}>
              {imported ? t("importSession.bulk.imported") : t("importSession.bulk.skipped")}
            </Text>
          </PressHighlight>
        );
      })}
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
    tabs: { flexDirection: "row", flexWrap: "wrap" },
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
      paddingTop: theme.spacing[3],
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: theme.colors.border,
    },
    info: { flex: 1, gap: theme.spacing[1] },
    hidden: { display: "none" },
    status: {
      color: theme.colors.foreground,
      fontSize: theme.fontSize.base,
      fontWeight: theme.fontWeight.semibold,
    },
    hint: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
    success: { color: theme.colors.success, fontSize: theme.fontSize.sm },
    failed: { color: theme.colors.destructive, fontSize: theme.fontSize.sm },
  };
});

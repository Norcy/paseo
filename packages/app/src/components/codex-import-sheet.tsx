import type { Theme } from "@/styles/theme";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import ChevronDown from "lucide-react-native/icons/chevron-down";
import ChevronUp from "lucide-react-native/icons/chevron-up";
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

const ThemedLoadingSpinner = withUnistyles(LoadingSpinner);
const spinnerColor = (theme: Theme) => {
  return { color: theme.colors.foregroundMuted };
};
const SUMMARY_SNAP_POINTS = ["43%", "72%"];
const DETAILS_SNAP_POINTS = ["70%", "90%"];

export function CodexImportSheet({ serverId, onClose }: { serverId: string; onClose: () => void }) {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const supported = useHostFeature(serverId, "codexBulkImport");
  const started = useRef(false);
  const [job, setJob] = useState<CodexImportJob | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [showFailures, setShowFailures] = useState<boolean | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const start = useCallback(async () => {
    if (!client) return;
    setStarting(true);
    setShowFailures(null);
    setError(null);
    try {
      const next = await client.startCodexImport();
      if (mounted.current) setJob(next);
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (mounted.current) setStarting(false);
    }
  }, [client]);

  useEffect(() => {
    if (!client || !connected || !supported || started.current) return;
    started.current = true;
    void start();
  }, [client, connected, supported, start]);

  useEffect(() => {
    if (!client || !connected || job?.status !== "running") return;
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
  const toggleFailures = useCallback(() => {
    setShowFailures((visible) => {
      return !visible;
    });
  }, []);
  const markImported = useCallback((id: string) => {
    setJob((current) => {
      if (!current) {
        return current;
      }
      const failures = current.failures.filter((entry) => {
        return entry.sessionId !== id;
      });
      if (failures.length === current.failures.length) {
        return current;
      }
      return { ...current, imported: current.imported + 1, failures };
    });
  }, []);
  const failed = error ?? job?.error;
  const canRetry =
    connected &&
    supported &&
    !starting &&
    Boolean(failed || (job?.status === "completed" && job.failures.length));
  const footer = useMemo(() => {
    if (!canRetry) {
      return null;
    }
    return (
      <Button onPress={start} variant="default">
        {t("importSession.bulk.retry")}
      </Button>
    );
  }, [canRetry, start, t]);

  return (
    <AdaptiveModalSheet
      visible
      onClose={onClose}
      header={header}
      footer={footer}
      footerContainerStyle={styles.footer}
      snapPoints={showFailures ? DETAILS_SNAP_POINTS : SUMMARY_SNAP_POINTS}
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
        <CodexImportProgress
          serverId={serverId}
          onImported={markImported}
          job={starting ? null : job}
          error={starting ? null : failed}
          showFailures={showFailures}
          onToggleFailures={toggleFailures}
        />
      ) : null}
    </AdaptiveModalSheet>
  );
}

function CodexImportProgress({
  serverId,
  onImported,
  job,
  error,
  showFailures,
  onToggleFailures,
}: {
  serverId: string;
  onImported: (id: string) => void;
  job: CodexImportJob | null;
  error?: string | null;
  showFailures: boolean | null;
  onToggleFailures: () => void;
}) {
  const { t } = useTranslation();
  if (error) {
    return <Alert variant="error" description={error} />;
  }
  if (job?.status === "completed") {
    return (
      <CodexImportSummary
        serverId={serverId}
        onImported={onImported}
        job={job}
        showFailures={showFailures}
        onToggleFailures={onToggleFailures}
      />
    );
  }
  const total = job?.total ?? 0;
  const done = job ? job.imported + job.skipped + job.failures.length : 0;

  return (
    <>
      <View style={styles.progressRow}>
        <ThemedLoadingSpinner size="small" uniProps={spinnerColor} />
        <Text style={styles.status}>
          {total > 0
            ? t("importSession.bulk.progress", { done, total })
            : t("importSession.bulk.scanning")}
        </Text>
      </View>
      {total > 0 ? (
        <View style={styles.progressTrack}>
          <View style={[styles.progressFill, { width: `${(done / total) * 100}%` }]} />
        </View>
      ) : null}
      {job?.waiting?.length ? (
        <>
          <Text style={styles.status}>{t("importSession.bulk.waiting")}</Text>
          {job.waiting.map(({ sessionId, title }) => {
            return (
              <Text key={sessionId} style={styles.hint} numberOfLines={2}>
                {title}
              </Text>
            );
          })}
        </>
      ) : null}
      <Text style={styles.hint}>{t("importSession.bulk.background")}</Text>
    </>
  );
}

function CodexImportSummary({
  serverId,
  onImported,
  job,
  showFailures,
  onToggleFailures,
}: {
  serverId: string;
  onImported: (id: string) => void;
  job: CodexImportJob;
  showFailures: boolean | null;
  onToggleFailures: () => void;
}) {
  const { t } = useTranslation();
  const { failures } = job;
  const supported = useHostFeature(serverId, "codexHandoff");

  return (
    <>
      <Text style={styles.status}>
        {failures.length > 0
          ? t("importSession.bulk.incomplete")
          : t("importSession.bulk.completed")}
      </Text>
      <View style={styles.summary}>
        {[
          { label: t("importSession.bulk.imported"), count: job.imported },
          { label: t("importSession.bulk.skipped"), count: job.skipped },
          { label: t("importSession.bulk.failed"), count: failures.length },
        ].map(({ label, count }) => {
          return (
            <View key={label} style={styles.stat}>
              <Text style={styles.count}>{count}</Text>
              <Text style={styles.hint}>{label}</Text>
            </View>
          );
        })}
      </View>
      {failures.length > 0 ? (
        <Button
          style={styles.detailsButton}
          variant="ghost"
          leftIcon={showFailures ? ChevronUp : ChevronDown}
          onPress={onToggleFailures}
        >
          {showFailures ? t("importSession.bulk.hideDetails") : t("importSession.bulk.showDetails")}
        </Button>
      ) : null}
      {/* 收起详情时保留交接查询，成功后仍需更新统计和重试按钮。 */}
      {showFailures || (supported && showFailures === false) ? (
        <View style={showFailures ? styles.details : styles.hidden}>
          {failures.map((failure, index) => {
            let reason = failure.error;
            if (reason.includes("already has an active writer")) {
              reason = t("importSession.bulk.activeWriter");
            } else if (reason.startsWith("ENOENT:") || reason.startsWith("Not a directory:")) {
              reason = t("importSession.bulk.directoryUnavailable");
            }
            return (
              <View
                key={failure.sessionId}
                style={[styles.failure, index > 0 && styles.failureDivider]}
              >
                <Text style={styles.failureTitle} numberOfLines={2}>
                  {failure.title}
                </Text>
                {supported && failure.error.includes("already has an active writer") ? (
                  <CodexHandoff
                    serverId={serverId}
                    target="import"
                    id={failure.sessionId}
                    onReady={onImported}
                    occupied
                  />
                ) : (
                  <Text style={styles.hint}>{reason}</Text>
                )}
              </View>
            );
          })}
        </View>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  content: { gap: theme.spacing[3] },
  footer: { justifyContent: "flex-end" },
  progressRow: { flexDirection: "row", alignItems: "center", gap: theme.spacing[2] },
  progressTrack: {
    height: theme.spacing[1],
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface3,
    overflow: "hidden",
  },
  progressFill: {
    height: "100%",
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.accent,
  },
  status: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.semibold,
  },
  summary: {
    flexDirection: "row",
    gap: theme.spacing[3],
    backgroundColor: theme.colors.surface1,
    borderRadius: theme.borderRadius.xl,
    padding: theme.spacing[4],
  },
  stat: { flex: 1, gap: theme.spacing[1] },
  count: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize["2xl"],
    fontWeight: theme.fontWeight.semibold,
    fontVariant: ["tabular-nums"],
  },
  hint: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  detailsButton: { alignSelf: "flex-start", marginLeft: -theme.spacing[2] },
  hidden: { display: "none" },
  details: { gap: theme.spacing[3] },
  failure: { gap: theme.spacing[1] },
  failureDivider: {
    paddingTop: theme.spacing[3],
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: theme.colors.border,
  },
  failureTitle: { color: theme.colors.foreground, fontSize: theme.fontSize.base },
}));

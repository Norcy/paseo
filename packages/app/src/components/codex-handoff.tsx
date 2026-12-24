import {
  createContext,
  useContext,
  type ReactNode,
  useEffect,
  useState,
  useRef,
  useCallback,
} from "react";
import { useStableEvent } from "@/hooks/use-stable-event";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Alert } from "@/components/ui/alert";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";

export const CodexHandoffContext = createContext<{
  serverId: string;
  id: string;
  occupied: boolean;
  running: boolean;
  onReady: () => void;
} | null>(null);

export function ComposerCodexHandoff({
  sendError,
  clearError,
  children,
}: {
  sendError: string | null;
  clearError: () => void;
  children: ReactNode;
}) {
  const chat = useContext(CodexHandoffContext);
  const writerError = sendError?.includes("already has an active writer") === true;
  const onReady = useStableEvent(() => {
    if (writerError) {
      clearError();
    }
    chat?.onReady();
  });
  if (!chat) {
    return children;
  }
  // 发送失败只更新输入框，页面可能早已加载完。两处共用一个交接入口，保留草稿让用户自己重发。
  return (
    <>
      <CodexHandoff
        key={JSON.stringify([chat.serverId, chat.id])}
        serverId={chat.serverId}
        id={chat.id}
        target="agent"
        running={chat.running}
        occupied={chat.occupied || writerError}
        onReady={onReady}
        sendFailure={writerError ? children : null}
      />
      {writerError ? null : children}
    </>
  );
}

export function CodexHandoff({
  serverId,
  id,
  target,
  occupied,
  running,
  onReady,
  onError,
  sendFailure,
}: {
  serverId: string;
  id: string;
  target: "agent" | "import";
  occupied: boolean;
  running?: boolean;
  onReady: (id: string) => void;
  onError?: (error: string) => void;
  sendFailure?: ReactNode;
}) {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const supported = useHostFeature(serverId, "codexHandoff");
  // 重连会取消原轮询。主机已进入同步后，查询超时也不能让下一次点击重新释放对话。
  const syncing = useRef(false);
  const available = connected && supported;
  const generation = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [status, setStatus] = useState("absent");
  const [error, setError] = useState("");
  const check = useCallback(
    async function poll(submit: boolean) {
      if (!client || !available) {
        return;
      }
      function failed(cause?: unknown) {
        if (cause !== undefined) {
          setError(cause instanceof Error ? cause.message : String(cause));
        }
        if (syncing.current) {
          setStatus("syncFailed");
          return;
        }
        setStatus((previous) => {
          return previous === "absent" ? "absent" : "failed";
        });
      }
      const attempt = ++generation.current;
      clearTimeout(timer.current);
      if (submit) {
        setError("");
        setStatus("waiting");
      }
      try {
        const result = syncing.current
          ? await client.codexHandoff(target, id, submit, true)
          : await client.codexHandoff(target, id, submit);
        if (attempt !== generation.current) {
          return;
        }
        if (result.phase === "syncing") {
          syncing.current = true;
        }
        if (["ready", "owned", "absent"].includes(result.status)) {
          syncing.current = false;
        }
        // 普通对话首次查询失败不代表被占用，只有已知占用或申请过才显示解除按钮。
        if (result.status === "failed" && syncing.current) {
          setStatus("syncFailed");
          setError(t("importSession.bulk.syncFailed"));
          return;
        }
        if (result.status === "failed" && !submit) {
          failed();
        } else {
          setStatus(result.phase ?? result.status);
        }
        setError(
          result.error?.includes("already has an active writer")
            ? t("importSession.bulk.unavailable")
            : (result.error ?? ""),
        );
        if (result.status === "waiting") {
          timer.current = setTimeout(() => {
            void poll(false);
          }, 1000);
        } else if (result.status === "ready") {
          onReady(id);
        }
      } catch (cause) {
        if (attempt === generation.current) {
          failed(cause);
        }
      }
    },
    [client, available, target, id, onReady, t],
  );
  // 打开对话时可能还没有恢复可写连接。首次发送触发恢复后再查一次，让历史冲突在当前页面可见。
  const wasRunning = useRef(running);
  useEffect(() => {
    const started = running && !wasRunning.current;
    wasRunning.current = running;
    if (started && status === "absent" && !occupied) {
      void check(false);
    }
  }, [running, status, occupied, check]);
  const start = useCallback(() => {
    void check(true);
  }, [check]);
  const stop = useCallback(() => {
    generation.current++;
    clearTimeout(timer.current);
  }, []);
  useEffect(() => {
    void check(false);
    return stop;
  }, [check, stop]);
  useEffect(() => {
    // 关闭通知超时后，桌面端可能稍后才放手。Paseo 已开始新一轮时清掉旧占用，保留交接进度和新的发送冲突。
    if (
      running &&
      !sendFailure &&
      (status === "failed" || status === "owned" || (status === "absent" && occupied))
    ) {
      setError("");
      setStatus("ready");
    }
  }, [running, sendFailure, status, occupied]);
  useEffect(() => {
    onError?.(error);
  }, [error, onError]);
  if (!available || !client) {
    return sendFailure ?? null;
  }
  // 上次交接成功后桌面端可能再次占用。新发送失败时仍应允许重新申请。
  if (status === "ready" && !sendFailure) {
    return null;
  }
  if (!occupied && status === "absent") {
    return null;
  }
  const waiting = status === "waiting" || status === "acquiring" || status === "syncing";
  const label = handoffButtonLabel(status, t);
  if (target === "import") {
    return (
      <Button size="sm" variant="secondary" disabled={waiting} onPress={start}>
        {label}
      </Button>
    );
  }
  return (
    <>
      {!waiting && !error ? (
        <Alert variant="info" description={t("importSession.bulk.occupied")} />
      ) : null}
      {error ? <Alert variant="error" description={error} /> : null}
      <Button
        variant="secondary"
        disabled={waiting || (status === "syncFailed" && running)}
        onPress={start}
      >
        {label}
      </Button>
    </>
  );
}

function handoffButtonLabel(status: string, t: ReturnType<typeof useTranslation>["t"]): string {
  if (status === "syncFailed") {
    return t("importSession.bulk.retrySync");
  }
  if (status === "waiting") {
    return t("importSession.bulk.waiting");
  }
  if (status === "acquiring") {
    return t("importSession.bulk.acquiring");
  }
  if (status === "syncing") {
    return t("importSession.bulk.syncing");
  }
  return t("importSession.bulk.handoff");
}

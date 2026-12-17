import { useEffect, useState, useRef, useCallback } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Alert } from "@/components/ui/alert";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";

export function CodexHandoff({
  serverId,
  id,
  target,
  occupied,
  onReady,
}: {
  serverId: string;
  id: string;
  target: "agent" | "import";
  occupied: boolean;
  onReady: (id: string) => void;
}) {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const supported = useHostFeature(serverId, "codexHandoff");
  const generation = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [status, setStatus] = useState("absent");
  const [error, setError] = useState("");
  const check = useCallback(
    async function poll(submit: boolean) {
      if (!client || !connected || !supported) {
        return;
      }
      const attempt = ++generation.current;
      clearTimeout(timer.current);
      if (submit) {
        setError("");
        setStatus("waiting");
      }
      try {
        const result = await client.codexHandoff(target, id, submit);
        if (attempt !== generation.current) {
          return;
        }
        // 普通对话首次查询失败不代表被占用，只有已知占用或申请过才显示解除按钮。
        if (result.status === "failed" && !submit && !occupied) {
          setStatus((previous) => {
            return previous === "absent" ? "absent" : "failed";
          });
        } else {
          setStatus(result.status);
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
          setError(cause instanceof Error ? cause.message : String(cause));
          setStatus((previous) => {
            return previous === "absent" ? "absent" : "failed";
          });
        }
      }
    },
    [client, connected, supported, target, id, onReady, t, occupied],
  );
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
  if (!supported || !connected || !client) {
    return null;
  }
  if (status === "ready") {
    return null;
  }
  if (!occupied && status === "absent") {
    return null;
  }
  const waiting = status === "waiting";
  return (
    <>
      {!waiting && !error ? (
        <Alert variant="info" description={t("importSession.bulk.occupied")} />
      ) : null}
      {error ? <Alert variant="error" description={error} /> : null}
      <Button variant="secondary" disabled={waiting} onPress={start}>
        {waiting ? t("importSession.bulk.waiting") : t("importSession.bulk.handoff")}
      </Button>
    </>
  );
}

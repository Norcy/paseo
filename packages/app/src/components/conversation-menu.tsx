import { useCallback, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import Archive from "lucide-react-native/icons/archive";
import Pencil from "lucide-react-native/icons/pencil";
import { useTranslation } from "react-i18next";
import { AdaptiveRenameModal } from "@/components/rename-modal";
import { DensityIcon } from "@/components/ui/density-icon";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { useToast } from "@/contexts/toast-context";
import { useArchiveAgent } from "@/hooks/use-archive-agent";
import { useSessionStore, type Agent } from "@/stores/session-store";
import { confirmDialog } from "@/utils/confirm-dialog";

const archiveIcon = <DensityIcon icon={Archive} size="xs" color="foregroundMuted" />;
const renameIcon = <DensityIcon icon={Pencil} size="xs" color="foregroundMuted" />;

export function ArchiveConversationMenuItem({ agent }: { agent: Agent | undefined }) {
  const { t } = useTranslation();
  const toast = useToast();
  const client = useSessionStore((state) => {
    return agent ? state.sessions[agent.serverId]?.client : undefined;
  });
  const { archiveAgent, isArchivingAgent } = useArchiveAgent();
  const handleArchive = useCallback(() => {
    if (!agent) {
      return;
    }
    void (async () => {
      if (
        agent.status === "running" &&
        !(await confirmDialog({
          title: t("workspace.tabs.confirmations.archiveRunningAgentTitle"),
          message: t("workspace.tabs.confirmations.archiveRunningAgentMessage"),
          confirmLabel: t("workspace.tabs.confirmations.archive"),
          cancelLabel: t("workspace.tabs.confirmations.cancel"),
          destructive: true,
        }))
      ) {
        return;
      }
      await archiveAgent({ serverId: agent.serverId, agentId: agent.id });
    })().catch((error: unknown) => {
      toast.error(String(error));
    });
  }, [agent, archiveAgent, t, toast]);

  return (
    <DropdownMenuItem
      leading={archiveIcon}
      onSelect={handleArchive}
      disabled={
        !client ||
        !agent ||
        !!agent.archivedAt ||
        isArchivingAgent({ serverId: agent.serverId, agentId: agent.id })
      }
    >
      {t("agentList.archiveSheet.archive")}
    </DropdownMenuItem>
  );
}

export function ConversationMenu({ agent, children }: { agent?: Agent; children: ReactNode }) {
  const { t } = useTranslation();
  const [renaming, setRenaming] = useState(false);
  const client = useSessionStore((state) =>
    agent ? (state.sessions[agent.serverId]?.client ?? null) : null,
  );
  const queryClient = useQueryClient();
  const { isArchivingAgent } = useArchiveAgent();
  const archiving = agent
    ? isArchivingAgent({ serverId: agent.serverId, agentId: agent.id })
    : false;
  const handleRename = useCallback(() => setRenaming(true), []);
  const handleRenameClose = useCallback(() => setRenaming(false), []);
  const handleRenameSubmit = useCallback(
    async (title: string) => {
      if (!client || !agent) throw new Error(t("workspace.terminal.hostDisconnected"));
      await client.updateAgent(agent.id, { name: title.trim() });
      void queryClient.invalidateQueries({ queryKey: ["sidebarAgentsList", agent.serverId] });
      void queryClient.invalidateQueries({ queryKey: ["allAgents", agent.serverId] });
      setRenaming(false);
    },
    [agent, client, queryClient, t],
  );

  return (
    <>
      <DropdownMenu compactMode="sheet">
        {children}
        <DropdownMenuContent align="end" width={210} testID="conversation-menu">
          {agent ? (
            <>
              <DropdownMenuItem
                leading={renameIcon}
                onSelect={handleRename}
                disabled={!client || archiving}
              >
                {t("workspace.tabs.menu.rename")}
              </DropdownMenuItem>
              <ArchiveConversationMenuItem agent={agent} />
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      {agent ? (
        <AdaptiveRenameModal
          visible={renaming}
          title={t("workspace.tabs.menu.renameAgent")}
          initialValue={agent.title || ""}
          submitLabel={t("workspace.tabs.menu.rename")}
          maxLength={200}
          onClose={handleRenameClose}
          onSubmit={handleRenameSubmit}
        />
      ) : null}
    </>
  );
}

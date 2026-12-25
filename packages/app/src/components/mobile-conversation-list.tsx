import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { subscribeToRelativeTimeTick } from "@/utils/relative-time-ticker";
import { useToast } from "@/contexts/toast-context";
import { prepareProjectConversation } from "@/projects/prepare-project-conversation";
import CircleAlert from "lucide-react-native/icons/circle-alert";
import ListFilter from "lucide-react-native/icons/list-filter";
import MoreVertical from "lucide-react-native/icons/ellipsis-vertical";
import MessageCircle from "lucide-react-native/icons/message-circle";
import { useAgentDescriptor } from "@/agent-presentation";
import { StatusRing } from "@/components/status-ring";
import { density, densityIconBox } from "@/styles/density";
import type { SidebarStateBucket } from "@/utils/sidebar-agent-state";
import { getStatusDotColor } from "@/utils/status-dot-color";
import { STATUS_INDICATOR_FILLED_DOT_SIZE } from "@/utils/status-indicator-geometry";
import {
  SidebarProjectHeader,
  SidebarProjectCreateButton,
} from "@/components/sidebar-workspace-list";
import { SidebarSectionHeader } from "@/components/sidebar/sidebar-section-header";
import {
  useSidebarWorkspacesList,
  type SidebarProjectEntry,
} from "@/hooks/use-sidebar-workspaces-list";
import { ScrollView, Text, View, type PressableStateCallbackType } from "react-native";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { DensityIcon } from "@/components/ui/density-icon";
import { ConversationMenu } from "@/components/conversation-menu";
import { DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import {
  navigateToWorkspace,
  useActiveWorkspaceSelection,
} from "@/stores/navigation-active-workspace-store";
import { selectAgentTurnPresentation, useSessionStore, type Agent } from "@/stores/session-store";
import { useSidebarCollapsedSectionsStore } from "@/stores/sidebar-collapsed-sections-store";
import {
  resolveConversationActivityTime,
  selectActivityConversations,
} from "./mobile-conversation-activity";

interface ConversationGroup {
  project: SidebarProjectEntry;
  entries: Agent[];
}

export function MobileConversationList({ onSelect }: { onSelect: () => void }) {
  const { t } = useTranslation();
  const [activityOnly, setActivityOnly] = useState(false);
  const [activityNow, setActivityNow] = useState(Date.now);
  const toggleActivity = useCallback(() => {
    setActivityNow(Date.now());
    setActivityOnly((prev) => {
      return !prev;
    });
  }, []);
  const toggleStyle = useCallback(
    ({ hovered = false, pressed }: PressableStateCallbackType & { hovered?: boolean }) => {
      if (hovered && !pressed) {
        return [styles.filterTrigger, styles.filterTriggerActive];
      }
      return styles.filterTrigger;
    },
    [],
  );
  const toggleAccessibilityState = useMemo(() => {
    return { selected: activityOnly };
  }, [activityOnly]);
  const selection = useActiveWorkspaceSelection();
  const activeAgentId = useSessionStore((state) => {
    if (!selection) {
      return null;
    }
    return state.sessions[selection.serverId]?.focusedAgentId;
  });
  const sessions = useSessionStore((state) => {
    return state.sessions;
  });
  const agentLastActivity = useSessionStore((state) => {
    return state.agentLastActivity;
  });
  const { projects } = useSidebarWorkspacesList();
  const collapsedProjectKeys = useSidebarCollapsedSectionsStore((state) => {
    return state.collapsedProjectKeys;
  });
  const toggleProjectCollapsed = useSidebarCollapsedSectionsStore((state) => {
    return state.toggleProjectCollapsed;
  });
  const groups = useMemo(() => {
    return projects.map((project): ConversationGroup => {
      const entries: Agent[] = [];
      for (const host of project.hosts) {
        const session = sessions[host.serverId];
        if (!session) {
          continue;
        }
        for (const agent of session.agents.values()) {
          if (agent.archivedAt || !agent.workspaceId) {
            continue;
          }
          const workspace = session.workspaces.get(agent.workspaceId);
          if (workspace?.projectId === host.projectId) {
            entries.push(agent);
          }
        }
      }
      entries.sort((a, b) => {
        return (
          resolveConversationActivityTime(b, agentLastActivity.get(b.id)) -
          resolveConversationActivityTime(a, agentLastActivity.get(a.id))
        );
      });
      return { project, entries };
    });
  }, [agentLastActivity, projects, sessions]);
  useEffect(() => {
    if (activityOnly) {
      return subscribeToRelativeTimeTick("minute", () => {
        setActivityNow(Date.now());
      });
    }
  }, [activityOnly]);
  const activityEntries = useMemo(() => {
    if (!activityOnly) {
      return [];
    }
    const entries = groups.flatMap((group) => {
      return group.entries;
    });
    return selectActivityConversations({
      entries,
      isTurnActive: (agent) => {
        return selectAgentTurnPresentation(sessions[agent.serverId], agent.id).isActive;
      },
      now: activityNow,
    });
  }, [activityOnly, activityNow, groups, sessions]);
  const emptyLabel = t("sidebar.empty.noConversations", "No conversations yet");
  const newLabel = t("sidebar.actions.newConversation", "New conversation");
  const headerTitle = activityOnly
    ? t("sidebar.conversations.activityTitle")
    : t("sidebar.conversations.title");

  let listContent: ReactNode;
  if (activityOnly) {
    if (activityEntries.length === 0) {
      listContent = <Text style={styles.empty}>{emptyLabel}</Text>;
    } else {
      listContent = activityEntries.map((agent) => {
        const active = selection?.serverId === agent.serverId && activeAgentId === agent.id;
        return (
          <ConversationRow
            key={`${agent.serverId}:${agent.id}`}
            agent={agent}
            selected={active}
            fallbackTitle={newLabel}
            onSelect={onSelect}
          />
        );
      });
    }
  } else if (groups.length === 0) {
    listContent = <Text style={styles.empty}>{emptyLabel}</Text>;
  } else {
    listContent = groups.map((group) => {
      return (
        <View key={group.project.viewKey} style={styles.group}>
          <ProjectGroupHeader
            project={group.project}
            newLabel={newLabel}
            onSelect={onSelect}
            collapsed={collapsedProjectKeys.has(group.project.viewKey)}
            onToggleCollapsed={toggleProjectCollapsed}
          />
          {!collapsedProjectKeys.has(group.project.viewKey) &&
            group.entries.map((agent) => {
              const active = selection?.serverId === agent.serverId && activeAgentId === agent.id;
              return (
                <ConversationRow
                  key={`${agent.serverId}:${agent.id}`}
                  agent={agent}
                  selected={active}
                  fallbackTitle={newLabel}
                  onSelect={onSelect}
                />
              );
            })}
        </View>
      );
    });
  }

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <SidebarSectionHeader title={headerTitle} testID="conversation-list-header">
          <PressHighlight
            onPress={toggleActivity}
            style={toggleStyle}
            highlightStyle={styles.filterTriggerActive}
            accessibilityRole="button"
            accessibilityLabel={t("sidebar.conversations.filterTrigger")}
            accessibilityState={toggleAccessibilityState}
            testID="conversation-view-toggle"
          >
            {({ hovered }) => {
              let color: "accent" | "foreground" | "foregroundMuted" = "foregroundMuted";
              if (activityOnly) {
                color = "accent";
              } else if (hovered) {
                color = "foreground";
              }
              return <DensityIcon icon={ListFilter} size="sm" color={color} />;
            }}
          </PressHighlight>
        </SidebarSectionHeader>
      </View>
      <ScrollView style={styles.scroll} contentContainerStyle={styles.scrollContent}>
        {listContent}
      </ScrollView>
    </View>
  );
}

function ProjectGroupHeader({
  project,
  newLabel,
  onSelect,
  collapsed,
  onToggleCollapsed,
}: {
  project: SidebarProjectEntry;
  newLabel: string;
  onSelect: () => void;
  collapsed: boolean;
  onToggleCollapsed: (projectViewKey: string) => void;
}) {
  const toast = useToast();
  const [isCreating, setIsCreating] = useState(false);
  const target = project.hosts[0];
  const handleAdd = useCallback(async () => {
    if (isCreating || !target) return;
    setIsCreating(true);
    try {
      const conversation = await prepareProjectConversation(target.serverId, {
        projectId: target.projectId,
        projectRootPath: target.iconWorkingDir,
      });
      navigateToWorkspace(conversation);
      onSelect();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Unable to create conversation");
    } finally {
      setIsCreating(false);
    }
  }, [target, isCreating, onSelect, toast]);

  const createAction = useMemo(
    () => (
      <SidebarProjectCreateButton
        displayName={project.projectName}
        label={newLabel}
        onPress={handleAdd}
        visible={Boolean(target)}
        loading={isCreating}
        testID={`sidebar-project-new-conversation-${project.viewKey}`}
      />
    ),
    [handleAdd, isCreating, newLabel, project.projectName, project.viewKey, target],
  );

  return (
    <SidebarProjectHeader
      project={project}
      collapsed={collapsed}
      onToggleCollapsed={onToggleCollapsed}
      createAction={createAction}
    />
  );
}

function ConversationRow({
  agent,
  selected,
  fallbackTitle,
  onSelect,
}: {
  agent: Agent;
  selected: boolean;
  fallbackTitle: string;
  onSelect: () => void;
}) {
  const { t } = useTranslation();
  const descriptor = useAgentDescriptor(
    { kind: "agent", agentId: agent.id },
    { serverId: agent.serverId },
  );
  const handlePress = useCallback(() => {
    if (agent.workspaceId) {
      navigateToWorkspace({
        serverId: agent.serverId,
        workspaceId: agent.workspaceId,
        target: { kind: "agent", agentId: agent.id },
      });
    }
    onSelect();
  }, [agent, onSelect]);

  return (
    <View style={selected ? [styles.row, styles.rowSelected] : styles.row}>
      <PressHighlight
        onPress={handlePress}
        accessibilityRole="button"
        accessibilityLabel={agent.title || fallbackTitle}
        style={styles.rowMain}
        highlightStyle={styles.rowPressed}
      >
        <View style={styles.conversationIcon}>
          <ConversationIcon bucket={descriptor.statusBucket} />
        </View>
        <Text
          numberOfLines={1}
          style={[styles.conversationTitle, selected && styles.conversationTitleSelected]}
        >
          {agent.title || fallbackTitle}
        </Text>
      </PressHighlight>
      <ConversationMenu agent={agent}>
        <DropdownMenuTrigger
          hitSlop={8}
          style={styles.moreButton}
          accessibilityRole="button"
          accessibilityLabel={t("sidebar.project.actions.menu")}
        >
          <DensityIcon icon={MoreVertical} size="xs" color="foregroundMuted" />
        </DropdownMenuTrigger>
      </ConversationMenu>
    </View>
  );
}

function ConversationIcon({ bucket }: { bucket: SidebarStateBucket | null }) {
  switch (bucket) {
    case "running":
      return <StatusRing />;
    case "needs_input":
      return <DensityIcon icon={CircleAlert} size="xs" color="statusDotWarning" />;
    case "failed":
      return <View style={[styles.statusDot, styles.statusFailed]} />;
    case "attention":
      return <View style={[styles.statusDot, styles.statusAttention]} />;
    default:
      return <DensityIcon icon={MessageCircle} size="xs" color="foregroundMuted" />;
  }
}

const styles = StyleSheet.create((theme) => ({
  container: { flex: 1 },
  header: {
    paddingHorizontal: theme.spacing[3],
    paddingTop: theme.spacing[2],
  },
  filterTrigger: {
    width: density.iconButton,
    height: density.iconButton,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: theme.borderRadius.md,
  },
  filterTriggerActive: {
    backgroundColor: theme.colors.surfaceSidebarHover,
  },
  scroll: { flex: 1 },
  scrollContent: {
    paddingHorizontal: theme.spacing[3],
    paddingTop: theme.spacing[1],
    paddingBottom: theme.spacing[3],
  },
  empty: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    padding: theme.spacing[2],
  },
  group: { marginBottom: theme.spacing[4] },
  row: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 42,
    paddingLeft: theme.spacing[2],
    paddingRight: theme.spacing[1],
    borderRadius: 8,
  },
  rowMain: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    minHeight: 42,
  },
  conversationIcon: {
    width: densityIconBox("md"),
    height: densityIconBox("md"),
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  statusDot: {
    width: STATUS_INDICATOR_FILLED_DOT_SIZE,
    height: STATUS_INDICATOR_FILLED_DOT_SIZE,
    borderRadius: theme.borderRadius.full,
  },
  statusFailed: {
    backgroundColor: getStatusDotColor({ theme, bucket: "failed" }) ?? undefined,
  },
  statusAttention: {
    backgroundColor: getStatusDotColor({ theme, bucket: "attention" }) ?? undefined,
  },
  moreButton: {
    marginRight: -6,
    width: 32,
    height: 32,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: theme.borderRadius.full,
  },
  rowSelected: { backgroundColor: theme.colors.surfaceSidebarSelected },
  rowPressed: { backgroundColor: theme.colors.surfaceSidebarHover },
  conversationTitleSelected: { fontWeight: "600" },
  conversationTitle: {
    flex: 1,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
}));

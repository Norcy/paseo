import AsyncStorage from "@react-native-async-storage/async-storage";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { z } from "zod";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";

export type ConversationListViewMode = "project" | "activity";

const PersistedConversationListViewSchema = z.strictObject({
  viewMode: z.enum(["project", "activity"]),
});

interface ConversationListViewState {
  viewMode: ConversationListViewMode;
  setViewMode: (viewMode: ConversationListViewMode) => void;
}

// 独立于上游 sidebar-view-store 保存定制对话列表视图，减少同步上游时的冲突。
export const useConversationListViewStore = create<ConversationListViewState>()(
  persist(
    (set) => {
      return {
        viewMode: "project",
        setViewMode: (viewMode) => {
          set({ viewMode });
        },
      };
    },
    {
      name: "conversation-list-view",
      storage: createValidatedPersistStorage(AsyncStorage, PersistedConversationListViewSchema),
      partialize: (state) => {
        return { viewMode: state.viewMode };
      },
    },
  ),
);

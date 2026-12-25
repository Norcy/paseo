import type { ConversationRewindCut } from "../../agent-sdk-types.js";
import type { CodexThreadHistoryMode } from "./thread-history.js";

export function planCodexRewind(input: {
  threadId: string;
  historyMode: CodexThreadHistoryMode;
  threadRollbackAvailable: boolean;
  messages: readonly { messageId: string; turnId: string | null; isPrompt: boolean }[];
  messageId: string;
}) {
  const { threadId, messages, messageId } = input;
  const index = messages.findIndex((message) => {
    return message.messageId === messageId;
  });
  if (index < 0) {
    throw new Error(`Codex could not find user message ${messageId} in the current thread`);
  }

  // 运行中追加的消息与首条提问属于同一轮。Codex 只能整轮回退，Paseo 也要从该轮开头移除消息。
  const turnId = messages[index]!.turnId;
  if (!turnId) {
    throw new Error(`Codex could not find the turn containing user message ${messageId}`);
  }
  let first = index;
  while (first > 0 && messages[first - 1]!.turnId === turnId) {
    first -= 1;
  }
  // 定时任务启动的轮次以工具记录开头。仅按用户消息回退会留下该轮已被 Codex 移除的任务和回复。
  if (!messages[first]!.isPrompt) {
    throw new Error("Cannot rewind a Codex turn started by a task or agent notification.");
  }
  let cut: ConversationRewindCut = { kind: "at_target" };
  if (first !== index) {
    // 定时任务等输入在 Paseo 里是工具记录。向前找最后一条用户消息，才能定位保留范围。
    const retained = messages.findLast((message, position) => {
      return position < first && message.isPrompt;
    });
    cut = { kind: "after", retainedMessageId: retained?.messageId ?? null };
  }

  if (input.historyMode === "paginated") {
    return { method: "thread/revert", params: { threadId, beforeTurnId: turnId }, cut };
  }

  // 旧格式只支持按轮数回退。逐条计数会把同一轮的追加消息算成多轮，误删更早的对话。
  if (!input.threadRollbackAvailable) {
    throw new Error(
      "Codex cannot rewind this legacy thread in place. Use Fork to start a separate conversation.",
    );
  }
  let numTurns = 1;
  for (let i = first + 1; i < messages.length; i += 1) {
    const id = messages[i]!.turnId;
    if (!id) {
      throw new Error("Codex could not identify every turn to roll back");
    }
    if (id !== messages[i - 1]!.turnId) {
      numTurns += 1;
    }
  }
  return { method: "thread/rollback", params: { threadId, numTurns }, cut };
}

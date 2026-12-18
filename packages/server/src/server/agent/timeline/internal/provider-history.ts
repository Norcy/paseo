import type { ProjectedTimelineRow } from "../../timeline-projection.js";
import type { TimelineEntry, TimelinePrompt } from "./backend.js";

export type ProviderHistoryPlan =
  | { kind: "unchanged" }
  | { kind: "backfill"; gaps: { before: number; entries: TimelineEntry[] }[] }
  | { kind: "append"; entries: TimelineEntry[] }
  | { kind: "diverged"; reason: string };

interface Prompt {
  id: string | undefined;
  text: string;
}

interface ProviderPrompt extends Prompt {
  start: number;
  clientMessageId?: string;
}

// 只按用户消息判断轮次。实时输出和回放的分块不同，不能用回复正文覆盖已有记录。
export function planProviderHistory(input: {
  rows: readonly ProjectedTimelineRow[];
  prompts: readonly TimelinePrompt[];
  provider: readonly TimelineEntry[];
  activeSegmentStartSeq?: number;
  codex?: boolean;
  retiredIds?: Set<string>;
}): ProviderHistoryPlan {
  const segmentStart = input.activeSegmentStartSeq ?? 0;
  const segmentRows =
    segmentStart > 0 ? input.rows.filter((row) => row.seqStart > segmentStart) : input.rows;
  const segmentPrompts =
    segmentStart > 0
      ? input.prompts.filter((prompt) => prompt.seqStart > segmentStart)
      : input.prompts;
  const owned = ownedPrompts(segmentRows, segmentPrompts, input.codex);
  const provider = providerPrompts(input.provider);
  if (input.codex && ambiguousCodexPrompts(input.provider)) {
    return { kind: "diverged", reason: "Ambiguous Codex prompt ids" };
  }
  if ([...owned.prompts, ...provider].some((prompt) => prompt.id === undefined)) {
    return { kind: "diverged", reason: "A prompt has no provider id" };
  }
  if (
    provider.some((prompt) => {
      return prompt.id && input.retiredIds?.has(prompt.id);
    })
  ) {
    return { kind: "diverged", reason: "Codex replay includes a retired prompt" };
  }
  if (owned.prompts.length > provider.length) {
    return { kind: "diverged", reason: "The provider history is missing turns Paseo shows" };
  }
  // Adjacent prompts from one bundled batch share a provider ID across distinct `clientMessageId`s.
  if (
    provider.some(
      (prompt, index) =>
        index > 0 &&
        prompt.id === provider[index - 1].id &&
        prompt.clientMessageId === provider[index - 1].clientMessageId,
    )
  ) {
    return { kind: "diverged", reason: "The provider history has two prompts with one id" };
  }
  if (
    owned.prompts.some((prompt, index) => {
      return !samePrompt(prompt, provider[index]);
    })
  ) {
    // 交接超时后用户可能已经在手机继续发送。只在每个已有提问都有唯一锚点时补齐中间缺失的整轮。
    if (input.codex && segmentStart === 0) {
      return planCodexRepair(owned, provider, input.provider);
    }
    return { kind: "diverged", reason: "The provider history has different prompts" };
  }

  const next = provider[owned.prompts.length];
  if (input.codex && next && next.id === provider[owned.prompts.length - 1]?.id) {
    return { kind: "diverged", reason: "Incomplete Codex prompt batch" };
  }
  if (!next) return { kind: "unchanged" };
  if (owned.trailingUndeliveredPrompt) {
    return { kind: "diverged", reason: "A prompt the provider did not receive is last" };
  }
  return { kind: "append", entries: input.provider.slice(next.start) };
}

// 同一批发送的消息共用 Codex ID，只有相邻且客户端 ID 各不相同才允许按原样追加。
function ambiguousCodexPrompts(entries: readonly TimelineEntry[]): boolean {
  const seen = new Map<string, Set<string>>();
  let previous: string | undefined;
  for (const entry of entries) {
    const { item } = entry;
    if (item.type !== "user_message") {
      continue;
    }
    const id = entry.providerMessageId ?? item.messageId;
    if (!id) {
      return true;
    }
    const clients = seen.get(id);
    if (clients) {
      if (
        id !== previous ||
        !item.clientMessageId ||
        clients.has("") ||
        clients.has(item.clientMessageId)
      ) {
        return true;
      }
      clients.add(item.clientMessageId);
    } else {
      seen.set(id, new Set([item.clientMessageId ?? ""]));
    }
    previous = id;
  }
  return false;
}

function planCodexRepair(
  owned: ReturnType<typeof ownedPrompts>,
  provider: ProviderPrompt[],
  entries: readonly TimelineEntry[],
): ProviderHistoryPlan {
  // 一次批量发送在回放中拆成多个提问。只允许跳过完整批次，不能在同一批里插入或补出半条消息。
  const gaps = [];
  let cursor = 0;
  for (const prompt of owned.prompts) {
    let index = cursor;
    while (index < provider.length && provider[index].id !== prompt.id) {
      index++;
    }
    if (
      index === provider.length ||
      !samePrompt(prompt, provider[index]) ||
      (index > cursor && cursor > 0 && provider[cursor].id === provider[cursor - 1].id)
    ) {
      return { kind: "diverged", reason: "The provider history has different prompts" };
    }
    if (index > cursor) {
      gaps.push({
        before: prompt.seqStart,
        entries: entries.slice(provider[cursor].start, provider[index].start),
      });
    }
    cursor = index + 1;
  }

  if (owned.hasUndeliveredPrompt) {
    return { kind: "diverged", reason: "Unconfirmed prompts prevent Codex history repair" };
  }
  if (cursor < provider.length) {
    if (provider[cursor].id === provider[cursor - 1]?.id) {
      return { kind: "diverged", reason: "Incomplete Codex prompt batch" };
    }
    gaps.push({ before: Infinity, entries: entries.slice(provider[cursor].start) });
  }
  return { kind: "backfill", gaps };
}
function ownedPrompts(
  rows: readonly ProjectedTimelineRow[],
  prompts: readonly TimelinePrompt[],
  codex = false,
): {
  hasUndeliveredPrompt: boolean;
  prompts: (Prompt & { seqStart: number })[];
  trailingUndeliveredPrompt: boolean;
} {
  const promptsBySeq = new Map(prompts.map((prompt) => [prompt.seqStart, prompt]));
  const acknowledged: (Prompt & { seqStart: number })[] = [];
  let hasUndeliveredPrompt = false;
  let trailingUndeliveredPrompt = false;
  for (const row of rows) {
    if (row.item.type !== "user_message") continue;
    const prompt = promptsBySeq.get(row.seqStart);
    if (!prompt) continue;
    // 写入冲突时手机保留被拒发的草稿。它没有到达 Codex，核对时跳过，显示时仍保留原行。
    if (codex && row.rejected && !prompt.providerMessageId) {
      continue;
    }
    trailingUndeliveredPrompt = prompt.submitted && !prompt.providerMessageId;
    hasUndeliveredPrompt ||= trailingUndeliveredPrompt;
    if (!trailingUndeliveredPrompt) {
      acknowledged.push({
        seqStart: row.seqStart,
        id: prompt.providerMessageId ?? prompt.messageId,
        text: row.providerPromptText ?? row.item.text,
      });
    }
  }
  return { prompts: acknowledged, trailingUndeliveredPrompt, hasUndeliveredPrompt };
}

function providerPrompts(entries: readonly TimelineEntry[]): ProviderPrompt[] {
  const prompts: ProviderPrompt[] = [];
  entries.forEach((entry, start) => {
    const { item } = entry;
    if (item.type !== "user_message") return;
    const prompt: ProviderPrompt = {
      id: entry.providerMessageId ?? item.messageId,
      text: item.text,
      start,
      clientMessageId: item.clientMessageId,
    };
    const previous = prompts.at(-1);
    // Some providers replay a prompt twice. Reusing an ID for different text (or a second
    // bundled row with its own clientMessageId) is kept distinct so validation can judge it.
    if (
      previous &&
      prompt.id !== undefined &&
      prompt.clientMessageId === previous.clientMessageId &&
      samePrompt(prompt, previous)
    ) {
      return;
    }
    prompts.push(prompt);
  });
  return prompts;
}

function samePrompt(a: Prompt, b: Prompt): boolean {
  return a.id === b.id && a.text === b.text;
}

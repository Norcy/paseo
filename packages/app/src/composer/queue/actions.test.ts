import type { PaseoAgentQueueItem } from "@getpaseo/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentQueueModel } from "@/agent-queue/model";
import { startAgentQueueDaemon, type AgentQueueDaemon } from "@/test/agent-queue-daemon";
import {
  cancelQueuedMessage,
  editLatestQueuedMessage,
  editQueuedMessage,
  sendQueuedMessageNow,
} from "./actions";

const upload = {
  type: "uploaded_file" as const,
  id: "upload-1",
  fileName: "photo.png",
  mimeType: "image/png",
  size: 1,
  path: "/tmp/photo.png",
  role: "image" as const,
};

const queued: PaseoAgentQueueItem = {
  id: "a",
  seq: 1,
  enqueuedAt: "2026-11-30T00:00:00.000Z",
  text: "look at this",
  attachments: [upload],
  sender: { kind: "user" },
  held: false,
  state: "queued",
};

it("edits the last queued user message once and falls back to history only without one", () => {
  const edit = vi.fn();
  const busy = new Set<string>();
  const items: PaseoAgentQueueItem[] = [
    queued,
    { ...queued, id: "b" },
    { ...queued, id: "c", sender: { kind: "agent_message", agentId: "child" } },
  ];
  const queue = { items, busy, held: false, status: "ready" as const };
  expect(editLatestQueuedMessage(queue, edit)).toBe(true);
  expect(edit).toHaveBeenCalledWith("b");
  busy.add("b");
  expect(editLatestQueuedMessage(queue, edit)).toBe(true);
  expect(editLatestQueuedMessage({ ...queue, items: items.slice(2) }, edit)).toBe(false);
  expect(edit).toHaveBeenCalledTimes(1);
});

const daemons: AgentQueueDaemon[] = [];

afterEach(async () => {
  await Promise.all(daemons.splice(0).map((daemon) => daemon.close()));
});

/** A real queue model over a host that already holds one message. */
async function queueHolding(
  message: PaseoAgentQueueItem,
  options: { refuse?: "already_dispatching" } = {},
) {
  const daemon = await startAgentQueueDaemon();
  daemons.push(daemon);
  await daemon.publish("agent", { held: false, items: [message] });
  if (options.refuse) daemon.refuseWithdrawals(options.refuse);
  const model = createAgentQueueModel({ serverId: "host", agentId: "agent", host: daemon.host });
  model.subscribe(() => {});
  await daemon.settle();

  const restored: Array<{ text: string; attachments: unknown[] }> = [];
  let alreadySending = 0;
  return {
    model,
    promoted: () =>
      daemon.commands().map((command) => `${command.messageId}:${command.activeTurnBehavior}`),
    restored,
    alreadySendingCount: () => alreadySending,
    composer: {
      restore: (value: { text: string; attachments: unknown[] }) => restored.push(value),
      alreadySending: () => {
        alreadySending += 1;
      },
    },
  };
}

describe("editQueuedMessage", () => {
  it("puts the withdrawn text and attachments back in the composer", async () => {
    const queue = await queueHolding(queued);

    await editQueuedMessage({ model: queue.model, messageId: "a", ...queue.composer });

    expect(queue.restored).toEqual([
      {
        text: "look at this",
        attachments: [{ kind: "agent_attachment", attachment: upload }],
        providerSwitch: null,
      },
    ]);
    expect(queue.alreadySendingCount()).toBe(0);
    expect(queue.model.getSnapshot().items).toEqual([]);
  });

  it("gives back the provider switch the message was queued with", async () => {
    const queue = await queueHolding({
      ...queued,
      providerSwitch: { provider: "codex", model: "gpt-5.4" },
    });

    await editQueuedMessage({ model: queue.model, messageId: "a", ...queue.composer });

    expect(queue.restored).toMatchObject([
      {
        providerSwitch: {
          provider: "codex",
          model: "gpt-5.4",
          modeId: null,
          thinkingOptionId: null,
          providerOptions: {},
        },
      },
    ]);
  });

  it("leaves the composer alone when the message already started sending", async () => {
    const queue = await queueHolding(queued, { refuse: "already_dispatching" });

    await editQueuedMessage({ model: queue.model, messageId: "a", ...queue.composer });

    expect(queue.restored).toEqual([]);
    expect(queue.alreadySendingCount()).toBe(1);
  });
});

describe("cancelQueuedMessage", () => {
  it("withdraws the message without touching the composer", async () => {
    const queue = await queueHolding(queued);

    await cancelQueuedMessage({ model: queue.model, messageId: "a", ...queue.composer });

    expect(queue.model.getSnapshot().items).toEqual([]);
    expect(queue.restored).toEqual([]);
    expect(queue.alreadySendingCount()).toBe(0);
  });

  it("says so when the message already started sending", async () => {
    const queue = await queueHolding(queued, { refuse: "already_dispatching" });

    await cancelQueuedMessage({ model: queue.model, messageId: "a", ...queue.composer });

    expect(queue.alreadySendingCount()).toBe(1);
  });
});

describe("sendQueuedMessageNow", () => {
  it.each([
    ["steer", "a:steer"],
    ["interrupt", "a:interrupt"],
    ["queue", "a:steer"],
  ] as const)("with the %s send behavior promotes as %s", async (sendBehavior, expected) => {
    const queue = await queueHolding(queued);

    await sendQueuedMessageNow({ model: queue.model, messageId: "a", sendBehavior });

    expect(queue.promoted()).toEqual([expected]);
  });
});

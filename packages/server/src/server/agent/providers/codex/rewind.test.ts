import { describe, expect, test } from "vitest";
import { planCodexRewind } from "./rewind.js";

const input = {
  threadId: "original",
  historyMode: "paginated" as const,
  threadRollbackAvailable: false,
  messageId: "second",
  messages: [
    { isPrompt: true, messageId: "first", turnId: "turn-1" },
    { isPrompt: true, messageId: "second", turnId: "turn-2" },
    { isPrompt: true, messageId: "steer", turnId: "turn-2" },
    { isPrompt: true, messageId: "last", turnId: "turn-3" },
  ],
};

describe("Codex Rewind", () => {
  test("paginated history targets the original thread before the selected turn", () => {
    expect(planCodexRewind(input)).toEqual({
      method: "thread/revert",
      params: { threadId: "original", beforeTurnId: "turn-2" },
      cut: { kind: "at_target" },
    });
  });

  test("a steer removes its whole turn, including the initial prompt", () => {
    expect(planCodexRewind({ ...input, messageId: "steer" })).toMatchObject({
      params: { beforeTurnId: "turn-2" },
      cut: { kind: "after", retainedMessageId: "first" },
    });
  });

  test("anchors a steer after the last visible prompt, skipping scheduled inputs", () => {
    const messages = [
      input.messages[0]!,
      { isPrompt: false, messageId: "schedule", turnId: "schedule-turn" },
      ...input.messages.slice(1),
    ];
    expect(planCodexRewind({ ...input, messages, messageId: "steer" }).cut).toEqual({
      kind: "after",
      retainedMessageId: "first",
    });
  });

  test("refuses a steer when a scheduled task started its turn", () => {
    const messages = [
      { isPrompt: false, messageId: "schedule", turnId: "turn-2" },
      ...input.messages.slice(1),
    ];
    expect(() => {
      planCodexRewind({ ...input, messages });
    }).toThrow("started by a task");
  });

  test("legacy rollback counts native turns only once", () => {
    expect(
      planCodexRewind({ ...input, historyMode: "legacy", threadRollbackAvailable: true }),
    ).toEqual({
      method: "thread/rollback",
      params: { threadId: "original", numTurns: 2 },
      cut: { kind: "at_target" },
    });
  });

  test("refuses unsupported history instead of starting another thread", () => {
    expect(() => {
      planCodexRewind({ ...input, historyMode: "legacy" });
    }).toThrow("legacy");
  });

  test("refuses a target without a native turn id", () => {
    expect(() => {
      planCodexRewind({
        ...input,
        messages: [{ isPrompt: true, messageId: "second", turnId: null }],
      });
    }).toThrow("could not find the turn");
  });

  test("refuses a message absent from the thread", () => {
    expect(() => {
      planCodexRewind({ ...input, messageId: "missing" });
    }).toThrow("could not find user message missing");
  });
});

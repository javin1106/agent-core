import { describe, expect, it, vi } from "vitest";
import { shouldCompact, splitHistoryForCompaction, summarizeHistory } from "../src/agent/compaction.js";
import type { Message } from "../src/ai/types.js";
import { ScriptedProvider } from "./helpers/scripted-provider.js";
import { runAgent } from "../src/agent/agent.js";
import type { AgentEvent } from "../src/agent/events.js";

const systemPrompt = { role: "system", content: "You are a coding agent." } as const;
const userMessage = { role: "user", content: "What changed?" } as const;
const answer = { role: "assistant", content: "The tests changed." } as const;

describe("automatic compaction in runAgent", () => {
  const oldRequest = { role: "user", content: "x".repeat(3000) } as const;
  const shortSummary = { role: "assistant", content: "Older work." } as const;
  const options = { contextWindowTokens: 1000 };

  it("keeps the transcript, reuses the summary and rolls it into the next summary", async () => {
    const history: Message[] = [systemPrompt, oldRequest, answer, userMessage, answer, userMessage];
    const original = structuredClone(history);
    const provider = new ScriptedProvider([shortSummary, answer, answer, shortSummary, answer]);
    const events: AgentEvent[] = [];
    for await (const event of runAgent(provider, history, [], options)) events.push(event);

    expect(history).toEqual([...original, answer]);
    expect(events.map((event) => event.type)).toEqual(["usage", "compacted", "text", "usage", "done"]);
    expect(events[1]).toMatchObject({ estimatedTokensSaved: expect.any(Number) });
    const summary = { role: "assistant", content: "[Earlier conversation summary]\nOlder work." };
    expect(provider.received[1]).toEqual([systemPrompt, summary, userMessage, answer, userMessage]);

    history.push(userMessage);
    for await (const event of runAgent(provider, history, [], options)) events.push(event);
    expect(provider.received[2]).toEqual([systemPrompt, summary, userMessage, answer, userMessage, answer, userMessage]);

    history.push(oldRequest);
    for await (const event of runAgent(provider, history, [], options)) events.push(event);
    expect(JSON.parse(provider.received[3]![1]!.content)).toEqual([summary, userMessage, answer, userMessage, answer]);
    expect(provider.received[4]).toEqual([systemPrompt, summary, userMessage, answer, oldRequest]);
  });

  it("checks again after a tool step and preserves the call and result", async () => {
    const history: Message[] = [systemPrompt, userMessage, answer, userMessage, answer, userMessage];
    const provider = new ScriptedProvider([
      { role: "assistant", content: "", toolCalls: [{ id: "a", name: "missing", arguments: "x".repeat(3000) }] },
      shortSummary, answer,
    ]);
    const events: AgentEvent[] = [];
    for await (const event of runAgent(provider, history, [], options)) events.push(event);
    expect(events.map((event) => event.type)).toContain("compacted");
    expect(provider.received[2]!.slice(-2)).toEqual(history.slice(-3, -1));
  });

  it("uses the original messages when the summary fails", async () => {
    const history: Message[] = [systemPrompt, oldRequest, answer, userMessage, answer, userMessage];
    const provider = new ScriptedProvider([{ role: "assistant", content: "" }, answer]);
    const events: AgentEvent[] = [];
    for await (const event of runAgent(provider, history, [], options)) events.push(event);
    expect(events.map((event) => event.type)).toContain("compaction_skipped");
    expect(provider.received[1]).toEqual(history.slice(0, -1));
  });
});

describe("summarizeHistory", () => {
  const olderTurns = [userMessage, answer];

  it("reports usage and returns the summary privately with tools disabled", async () => {
    const provider = new ScriptedProvider([{ role: "assistant", content: "  Tests changed.  " }]);
    const stream = vi.spyOn(provider, "stream");
    const signal = new AbortController().signal;
    const summary = summarizeHistory(provider, olderTurns, signal);

    expect(await summary.next()).toMatchObject({ done: false, value: { type: "usage" } });
    expect(await summary.next()).toEqual({ done: true, value: "Tests changed." });
    expect(stream).toHaveBeenCalledWith([
      { role: "system", content: expect.stringContaining("Summarize") },
      { role: "user", content: JSON.stringify(olderTurns) },
    ], [], signal);
  });

  it("rejects blank replies and tool requests", async () => {
    const provider = new ScriptedProvider([
      { role: "assistant", content: "  " },
      {
        role: "assistant",
        content: "Checking files",
        toolCalls: [{ id: "1", name: "read", arguments: "{}" }],
      },
    ]);
    for (let attempt = 0; attempt < 2; attempt++) {
      const summary = summarizeHistory(provider, olderTurns);
      expect(await summary.next()).toMatchObject({ value: { type: "usage" } });
      await expect(summary.next()).rejects.toThrow("complete text summary");
    }
  });

  it("skips the model for empty input or cancellation", async () => {
    const provider = new ScriptedProvider([]);
    await expect(summarizeHistory(provider, []).next()).rejects.toThrow("No older messages");
    const cancelled = summarizeHistory(provider, olderTurns, AbortSignal.abort());
    await expect(cancelled.next()).rejects.toMatchObject({ name: "AbortError" });
    expect(provider.received).toHaveLength(0);
  });

  it("discards a reply when cancelled before the summary is returned", async () => {
    const provider = new ScriptedProvider([answer]);
    const controller = new AbortController();
    const summary = summarizeHistory(provider, olderTurns, controller.signal);
    expect(await summary.next()).toMatchObject({ value: { type: "usage" } });
    controller.abort();
    await expect(summary.next()).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("shouldCompact", () => {
  it.each([
    { tokens: 69, expected: false },
    { tokens: 70, expected: true },
    { tokens: 71, expected: true },
  ])("checks $tokens estimated tokens against a 100-token window", ({ tokens, expected }) => {
    const message = { role: "user" as const, content: "" };
    // Include the JSON wrapper in the target size of four characters per token.
    message.content = "x".repeat(tokens * 4 - JSON.stringify(message).length);
    expect(shouldCompact([message], [], 100)).toBe(expected);
  });

  it("counts tool schemas and respects the configured window", () => {
    const tools = [{ name: "read", description: "Read a file", parameters: { description: "x".repeat(300) } }];
    expect(shouldCompact([userMessage], [], 100)).toBe(false);
    expect(shouldCompact([userMessage], tools, 100)).toBe(true);
    expect(shouldCompact([userMessage], tools, 1000)).toBe(false);
  });

  it.each([0, -1, 1.5, NaN, Infinity])("rejects an invalid window of %s", (windowSize) => {
    expect(() => shouldCompact([], [], windowSize)).toThrow(RangeError);
  });
});

describe("splitHistoryForCompaction", () => {
  it("keeps the preamble and splits at the start of the previous turn", () => {
    const olderTurns: Message[] = [
      { role: "user", content: "Read package.json and tsconfig.json." },
      {
        role: "assistant",
        content: "",
        toolCalls: [
          { id: "package", name: "read", arguments: '{"path":"package.json"}' },
          { id: "tsconfig", name: "read", arguments: '{"path":"tsconfig.json"}' },
        ],
      },
      { role: "tool", toolCallId: "package", content: '{"version":"0.1.0"}' },
      { role: "tool", toolCallId: "tsconfig", content: '{"compilerOptions":{"strict":true}}' },
      { role: "assistant", content: "Version 0.1.0 uses strict TypeScript." },
      userMessage,
      answer,
    ];
    const recentTurns: Message[] = [
      { role: "user", content: "What runs the tests?" },
      { role: "assistant", content: "Vitest." },
      { role: "user", content: "Show me a test." },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "test", name: "read", arguments: '{"path":"tests/agents-md.test.ts"}' }],
      },
      { role: "tool", toolCallId: "test", content: "One test checks that AGENTS.md is loaded." },
    ];
    const history = Object.freeze([systemPrompt, ...olderTurns, ...recentTurns]);

    expect(splitHistoryForCompaction(history)).toEqual({
      preamble: [systemPrompt],
      toSummarize: olderTurns,
      recent: recentTurns,
    });
  });

  it.each([
    { turns: 0, history: [systemPrompt] },
    { turns: 1, history: [systemPrompt, userMessage] },
    { turns: 2, history: [systemPrompt, userMessage, answer, userMessage] },
  ])("returns no split with $turns turns", ({ history }) => {
    expect(splitHistoryForCompaction(history)).toBeUndefined();
  });
});

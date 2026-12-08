import { afterEach, describe, expect, it } from "vitest";
import { assistantConfigured, assistantProvider, toOpenAIMessages } from "@/modules/assistant/providers";

const env = { ...process.env };
afterEach(() => { process.env = { ...env }; });

describe("assistant provider choice", () => {
  it("defaults to Claude and needs its key", () => {
    delete process.env.ASSISTANT_PROVIDER;
    delete process.env.ANTHROPIC_API_KEY;
    expect(assistantProvider()).toBe("anthropic");
    expect(assistantConfigured()).toBe(false);
    process.env.ANTHROPIC_API_KEY = "x";
    expect(assistantConfigured()).toBe(true);
  });

  it("uses an OpenAI-compatible service only when all three settings are there", () => {
    process.env.ASSISTANT_PROVIDER = "openai-compatible";
    process.env.ANTHROPIC_API_KEY = "x";
    process.env.ASSISTANT_BASE_URL = "https://api.groq.com/openai/v1";
    process.env.ASSISTANT_API_KEY = "k";
    delete process.env.ASSISTANT_MODEL;
    expect(assistantProvider()).toBe("openai-compatible");
    expect(assistantConfigured()).toBe(false);
    process.env.ASSISTANT_MODEL = "openai/gpt-oss-120b";
    expect(assistantConfigured()).toBe(true);
  });
});

describe("toOpenAIMessages", () => {
  it("turns tool calls and results into chat-completions shape", () => {
    const out = toOpenAIMessages("sys", [
      { role: "user", content: "How did we do?" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "hmm", signature: "s" },
          { type: "text", text: "Checking." },
          { type: "tool_use", id: "t1", name: "get_daily_sales", input: { days: 7 } },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "t1", content: "[{\"net\":100}]" },
          { type: "tool_result", tool_use_id: "t2", content: [{ type: "text", text: "nope" }], is_error: true },
          { type: "text", text: "[App note] Confirmed" },
        ],
      },
    ]);
    expect(out).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: "How did we do?" },
      { role: "assistant", content: "Checking.", tool_calls: [{ id: "t1", type: "function", function: { name: "get_daily_sales", arguments: "{\"days\":7}" } }] },
      { role: "tool", tool_call_id: "t1", content: "[{\"net\":100}]" },
      { role: "tool", tool_call_id: "t2", content: "Error: nope" },
      { role: "user", content: "[App note] Confirmed" },
    ]);
  });
});

describe("free-plan limits", () => {
  it("reads how long a 429 asks us to wait", async () => {
    const { retryAfterSeconds } = await import("@/modules/assistant/providers");
    expect(retryAfterSeconds("3", "")).toBe(3);
    expect(retryAfterSeconds(null, "Please try again in 7.1325s. Need more")).toBeCloseTo(7.1325);
    expect(retryAfterSeconds(null, "try again in 1m2.5s")).toBeCloseTo(62.5);
    expect(retryAfterSeconds(null, "nothing")).toBeNull();
  });

  it("trims lookups from earlier questions, not the current one", () => {
    const big = "x".repeat(2000);
    const out = toOpenAIMessages("sys", [
      { role: "user", content: "first" },
      { role: "assistant", content: [{ type: "tool_use", id: "a", name: "query_data", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: big }] },
      { role: "assistant", content: "done" },
      { role: "user", content: "second" },
      { role: "assistant", content: [{ type: "tool_use", id: "b", name: "query_data", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "b", content: big }] },
    ]);
    const tools = out.filter((m) => m.role === "tool") as { content: string }[];
    expect(tools[0].content.length).toBeLessThan(700);
    expect(tools[1].content).toBe(big);
  });
});

describe("Claude model setting", () => {
  it("is Haiku 5.5 unless Sonnet is asked for", async () => {
    const { claudeModel } = await import("@/modules/assistant/providers");
    delete process.env.ASSISTANT_CLAUDE_MODEL;
    expect(claudeModel()).toBe("claude-haiku-5-5");
    process.env.ASSISTANT_CLAUDE_MODEL = "Sonnet";
    expect(claudeModel()).toBe("claude-sonnet-5-5");
    process.env.ASSISTANT_CLAUDE_MODEL = "something-else";
    expect(claudeModel()).toBe("claude-haiku-5-5");
  });
});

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
    process.env.ASSISTANT_MODEL = "llama-3.3-70b-versatile";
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

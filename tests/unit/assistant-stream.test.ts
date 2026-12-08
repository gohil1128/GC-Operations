import { describe, expect, it } from "vitest";
import { readTurn } from "@/modules/assistant/stream";

function streamOf(chunks: string[]) {
  const enc = new TextEncoder();
  return new ReadableStream<Uint8Array>({ start(c) { chunks.forEach((x) => c.enqueue(enc.encode(x))); c.close(); } });
}

describe("readTurn", () => {
  it("passes words, statuses and steps on, even when a line is split across chunks", async () => {
    const seen: string[] = [];
    const done = { type: "done", messages: [{ role: "assistant", content: "Hi" }], pending: [], files: [], stop: "end_turn" };
    const body = [
      '{"type":"text","text":"Let me "}\n{"type":"te', 'xt","text":"check."}\n',
      '{"type":"status","text":"Looking up sales…"}\n{"type":"step"}\n',
      `${JSON.stringify(done).slice(0, 10)}`, `${JSON.stringify(done).slice(10)}\n`,
    ];
    const out = await readTurn(streamOf(body), { text: (t) => seen.push(`t:${t}`), status: (t) => seen.push(`s:${t}`), step: () => seen.push("step") });
    expect(seen).toEqual(["t:Let me ", "t:check.", "s:Looking up sales…", "step"]);
    expect(out.stop).toBe("end_turn");
    expect(out.messages).toHaveLength(1);
  });

  it("throws the route's error, and says so when the answer is cut off", async () => {
    const on = { text: () => {}, status: () => {}, step: () => {} };
    await expect(readTurn(streamOf(['{"type":"error","error":"Limit reached","status":429}\n']), on)).rejects.toThrow("Limit reached");
    await expect(readTurn(streamOf(['{"type":"text","text":"Hal']), on)).rejects.toThrow("cut off");
  });
});

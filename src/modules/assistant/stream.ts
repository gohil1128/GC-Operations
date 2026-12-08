/*
  Reads the assistant route's answer in the browser: one JSON object per line
  (see src/app/api/assistant/route.ts), ending with "done" or "error".
*/

type Msg = { role: "user" | "assistant"; content: unknown };
type Pending = { token: string; summary: string; kind: string };
type FileOut = { name: string; mime: string; data: string };
export type TurnResult<M = Msg> = { messages: M[]; pending?: Pending[]; files?: FileOut[]; stop?: string | null };

/** Read the route's stream: one JSON object per line, ending with "done" (or "error"). */
export async function readTurn<M = Msg>(
  body: ReadableStream<Uint8Array>,
  on: { text: (t: string) => void; status: (t: string) => void; step: () => void },
): Promise<TurnResult<M>> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    buf += decoder.decode(value, { stream: !done });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const ev = JSON.parse(line) as { type: string; text?: string; error?: string } & Partial<TurnResult<M>>;
      if (ev.type === "text" && ev.text) on.text(ev.text);
      else if (ev.type === "status" && ev.text) on.status(ev.text);
      else if (ev.type === "step") on.step();
      else if (ev.type === "error") throw new Error(ev.error ?? "The assistant could not answer just now.");
      else if (ev.type === "done" && Array.isArray(ev.messages)) return ev as TurnResult<M>;
    }
    if (done) throw new Error("The answer was cut off. Send it again.");
  }
}

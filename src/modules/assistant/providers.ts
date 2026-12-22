import Anthropic from "@anthropic-ai/sdk";

/*
  Which model answers the assistant.

  Default: Claude through the Anthropic API (ANTHROPIC_API_KEY) — Haiku 5.5,
  the fastest, unless ASSISTANT_CLAUDE_MODEL=sonnet picks Sonnet 5.5 (slower,
  more careful).
  Optional: any OpenAI-compatible chat-completions service — Groq's free plan,
  OpenRouter, Gemini's compatible endpoint, a self-hosted model — chosen with

    ASSISTANT_PROVIDER=openai-compatible
    ASSISTANT_BASE_URL=https://api.groq.com/openai/v1
    ASSISTANT_API_KEY=...
    ASSISTANT_MODEL=openai/gpt-oss-120b

  The conversation is kept in one shape (Anthropic's content blocks) whatever
  answers it, and translated on the way to and from the other service, so the
  chat panel, the tools and the confirm step are the same either way. Writes
  still only happen after the person taps Confirm, so a weaker model can
  prepare a wrong change but cannot make one.
*/

type Msg = Anthropic.Beta.BetaMessageParam;
type Tool = Anthropic.Beta.BetaTool;
export type Turn = {
  content: Anthropic.Beta.BetaContentBlock[] | Anthropic.Beta.BetaContentBlockParam[];
  stop: string | null;
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number };
  model: string;
};

export const CLAUDE_MODELS = { haiku: "claude-haiku-5-5", sonnet: "claude-sonnet-5-5" } as const;

/** The Claude model chosen with ASSISTANT_CLAUDE_MODEL ("haiku", the default, or "sonnet"). */
export function claudeModel(): string {
  const v = (process.env.ASSISTANT_CLAUDE_MODEL ?? "").trim().toLowerCase();
  return v === "sonnet" || v === CLAUDE_MODELS.sonnet ? CLAUDE_MODELS.sonnet : CLAUDE_MODELS.haiku;
}

/** Text as it is written, so the chat can show the answer word by word. */
export type OnText = (delta: string) => void;

export function assistantProvider(): "anthropic" | "openai-compatible" {
  return process.env.ASSISTANT_PROVIDER === "openai-compatible" ? "openai-compatible" : "anthropic";
}

/** True when the chosen provider has what it needs to run. */
export function assistantConfigured(): boolean {
  return assistantProvider() === "anthropic"
    ? Boolean(process.env.ANTHROPIC_API_KEY)
    : Boolean(process.env.ASSISTANT_BASE_URL && process.env.ASSISTANT_API_KEY && process.env.ASSISTANT_MODEL);
}

/** `answerNow` forbids further tool calls, so the model has to reply with what it already has. */
export async function runTurn(system: string, tools: Tool[], messages: Msg[], onText: OnText = () => {}, opts: { answerNow?: boolean } = {}): Promise<Turn> {
  return assistantProvider() === "anthropic" ? anthropicTurn(system, tools, messages, onText, opts) : openaiTurn(system, tools, messages, onText, opts);
}

/* ── Claude ── */

async function anthropicTurn(system: string, tools: Tool[], messages: Msg[], onText: OnText, opts: { answerNow?: boolean }): Promise<Turn> {
  const client = new Anthropic({ timeout: 50_000, maxRetries: 1 });
  const model = claudeModel();
  const stream = client.beta.messages.stream({
    model,
    max_tokens: 16000,
    // Sonnet: a request the safety classifiers decline is re-run on another
    // model inside the same call rather than failing the turn. Haiku has no
    // such fallback; a decline shows as "The assistant declined that one."
    ...(model === CLAUDE_MODELS.sonnet ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const } : {}),
    cache_control: { type: "ephemeral" },
    // Look-up-and-fill-in work: low effort is plenty and keeps it quick.
    output_config: { effort: "low" },
    system,
    tools,
    ...(opts.answerNow ? { tool_choice: { type: "none" as const } } : {}),
    messages,
  });
  stream.on("text", (delta) => onText(delta));
  const res = await stream.finalMessage();
  return {
    content: res.content,
    stop: res.stop_reason,
    model: res.model,
    usage: {
      input: res.usage.input_tokens,
      output: res.usage.output_tokens,
      cacheRead: res.usage.cache_read_input_tokens ?? 0,
      cacheWrite: res.usage.cache_creation_input_tokens ?? 0,
    },
  };
}

/* ── any OpenAI-compatible service ── */

type OAIMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[] }
  | { role: "tool"; tool_call_id: string; content: string };

const OLD_RESULT_CHARS = 600;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Seconds a 429 asks us to wait, from the Retry-After header or Groq's "try again in 7.1s". */
export function retryAfterSeconds(header: string | null, body: string): number | null {
  const h = header ? Number(header) : NaN;
  if (Number.isFinite(h)) return h;
  const m = /try again in (?:(\d+)m)?([\d.]+)s/i.exec(body);
  return m ? Number(m[1] ?? 0) * 60 + Number(m[2]) : null;
}

const blocksOf = (m: Msg) => (typeof m.content === "string" ? [{ type: "text", text: m.content } as const] : m.content);

/** Anthropic-shaped history → chat-completions messages. Thinking and other Claude-only blocks are left out. */
export function toOpenAIMessages(system: string, messages: Msg[]): OAIMessage[] {
  const out: OAIMessage[] = [{ role: "system", content: system }];
  // Lookups from earlier questions are cut short: the answer already given
  // carries what mattered, and free services limit tokens per minute.
  const current = messages.findLastIndex((m) => m.role === "user" && (blocksOf(m) as Array<{ type: string }>).some((b) => b.type === "text"));
  messages.forEach((m, idx) => {
    const blocks = blocksOf(m) as Array<{ type: string; [k: string]: unknown }>;
    const text = blocks.filter((b) => b.type === "text").map((b) => String(b.text ?? "")).join("\n").trim();
    if (m.role === "assistant") {
      const calls = blocks.filter((b) => b.type === "tool_use").map((b) => ({
        id: String(b.id), type: "function" as const, function: { name: String(b.name), arguments: JSON.stringify(b.input ?? {}) },
      }));
      if (text || calls.length) out.push({ role: "assistant", content: text || null, ...(calls.length ? { tool_calls: calls } : {}) });
    } else {
      for (const b of blocks.filter((b) => b.type === "tool_result")) {
        const c = b.content;
        const body = typeof c === "string" ? c : Array.isArray(c) ? c.map((x: { text?: string }) => x.text ?? "").join("\n") : "";
        const short = idx < current && body.length > OLD_RESULT_CHARS ? `${body.slice(0, OLD_RESULT_CHARS)}… (trimmed)` : body;
        out.push({ role: "tool", tool_call_id: String(b.tool_use_id), content: b.is_error ? `Error: ${short}` : short });
      }
      if (text) out.push({ role: "user", content: text });
    }
  });
  return out;
}

async function openaiTurn(system: string, tools: Tool[], messages: Msg[], onText: OnText, opts: { answerNow?: boolean }): Promise<Turn> {
  const base = String(process.env.ASSISTANT_BASE_URL).replace(/\/+$/, "");
  const model = String(process.env.ASSISTANT_MODEL);
  const payload = JSON.stringify({
    model,
    messages: toOpenAIMessages(system, messages),
    tools: tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.input_schema } })),
    tool_choice: opts.answerNow ? "none" : "auto",
    max_tokens: 2048,
  });
  let res: Response;
  // A free plan's per-minute limit clears within seconds: wait it out
  // (twice at most, inside the route's time limit) rather than fail the turn.
  for (let attempt = 0; ; attempt++) {
    res = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${process.env.ASSISTANT_API_KEY}` },
      body: payload,
      signal: AbortSignal.timeout(30_000),
    });
    if (res.ok) break;
    const detail = (await res.text().catch(() => "")).slice(0, 300);
    const wait = res.status === 429 ? retryAfterSeconds(res.headers.get("retry-after"), detail) : null;
    if (wait !== null && wait <= 20 && attempt < 2) { await sleep((wait + 0.5) * 1000); continue; }
    throw new ProviderError(res.status, `The assistant service returned ${res.status}. ${detail}`);
  }
  const data = (await res.json()) as {
    choices?: { message?: { content?: string | null; tool_calls?: { id: string; function: { name: string; arguments: string } }[] }; finish_reason?: string }[];
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  };
  const msg = data.choices?.[0]?.message ?? {};
  const content: Anthropic.Beta.BetaContentBlockParam[] = [];
  // Not streamed: the reply shows when the step is done.
  if (msg.content) { content.push({ type: "text", text: msg.content }); onText(msg.content); }
  for (const c of msg.tool_calls ?? []) {
    let input: Record<string, unknown> = {};
    try { input = JSON.parse(c.function.arguments || "{}"); } catch { input = {}; }
    content.push({ type: "tool_use", id: c.id || `call_${Math.random().toString(36).slice(2, 10)}`, name: c.function.name, input });
  }
  if (content.length === 0) content.push({ type: "text", text: "Sorry, I could not answer that." });
  return {
    content,
    stop: msg.tool_calls?.length ? "tool_use" : "end_turn",
    model,
    usage: { input: data.usage?.prompt_tokens ?? 0, output: data.usage?.completion_tokens ?? 0, cacheRead: 0, cacheWrite: 0 },
  };
}

export class ProviderError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

import Anthropic from "@anthropic-ai/sdk";
import { NextResponse, type NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { getScope } from "@/lib/scope";
import { writeAudit } from "@/lib/audit";
import { todayIsoIn } from "@/lib/date";
import { runTool, toolsFor, type ToolOutcome } from "@/modules/assistant/tools";

/*
  One turn of the in-app assistant.

  The conversation is held by the browser and sent whole each turn; the model
  reads it, may look things up with the read tools (run here, as the signed-in
  person), and may prepare changes with the write tools — which come back as
  pending cards for the person to confirm. Nothing is written in this route.

  Model: claude-opus-5-5 at effort "low" (this is look-up-and-fill-in work, not
  deep reasoning), the system prompt and tools cached, and refusals routed to
  a fallback model rather than failing the turn.
*/

export const maxDuration = 60;
export const dynamic = "force-dynamic";

const MODEL = "claude-opus-5-5";
const MAX_STEPS = 6;
const MAX_MESSAGES = 80;

function systemPrompt(name: string, business: string, location: string, today: string, role: string) {
  return `You are the assistant inside God's Chai Operations, the back-office app for ${business}, a chai business that trades at markets and events. You are talking to ${name} (${role}) at the location "${location}". Today is ${today}. Money is in Canadian dollars.

You can look things up and prepare changes with your tools. Rules:
- Look up ids with the list/find tools; never invent an id, a supplier or an event.
- A write tool only prepares a change. The person confirms it in the app with a button. After preparing one, say in one short line what you prepared and that it needs their confirmation. Never say it is done.
- If something they ask for is missing information (a supplier, an amount, a date), ask for it in one short question instead of guessing.
- If they ask for something no tool can do, say so plainly and tell them where in the app to do it.
- Keep replies short: a sentence or two, or a short list. Plain text, no headings.`;
}

export async function POST(req: NextRequest) {
  const scope = await getScope();
  const business = await prisma.business.findUnique({ where: { id: scope.businessId }, select: { name: true, timezone: true, aiScanningEnabled: true } });
  if (!process.env.ANTHROPIC_API_KEY) return NextResponse.json({ error: "The assistant is not set up yet (no Anthropic API key)." }, { status: 503 });
  if (!business?.aiScanningEnabled) return NextResponse.json({ error: "AI is turned off for this business. Turn it on in Settings → AI." }, { status: 403 });

  const body = (await req.json().catch(() => null)) as { messages?: Anthropic.Beta.BetaMessageParam[] } | null;
  const messages = Array.isArray(body?.messages) ? [...body.messages] : [];
  if (messages.length === 0 || messages.length > MAX_MESSAGES) {
    return NextResponse.json({ error: messages.length ? "This chat is long — start a new one." : "Say something first." }, { status: 400 });
  }

  const user = await prisma.user.findUnique({ where: { id: scope.userId }, select: { name: true } });
  const system = systemPrompt(user?.name ?? "the user", business.name, scope.locationName, todayIsoIn(business.timezone ?? "UTC"), scope.role.toLowerCase());
  const tools = toolsFor(scope);
  const client = new Anthropic({ timeout: 50_000, maxRetries: 1 });

  const pending: NonNullable<ToolOutcome["pending"]>[] = [];
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0 };
  let stop: string | null = null;

  try {
    for (let step = 0; step < MAX_STEPS; step++) {
      const res = await client.beta.messages.create({
        model: MODEL,
        max_tokens: 16000,
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        cache_control: { type: "ephemeral" },
        output_config: { effort: "low" },
        system,
        tools,
        messages,
      });
      usage.calls++;
      usage.input += res.usage.input_tokens;
      usage.output += res.usage.output_tokens;
      usage.cacheRead += res.usage.cache_read_input_tokens ?? 0;
      usage.cacheWrite += res.usage.cache_creation_input_tokens ?? 0;
      // Appended whole and never edited: thinking blocks must come back exactly as sent.
      messages.push({ role: "assistant", content: res.content });
      stop = res.stop_reason;

      if (res.stop_reason === "pause_turn") continue;
      if (res.stop_reason !== "tool_use") break;

      const calls = res.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use");
      const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
      for (const c of calls) {
        const out = await runTool(c.name, c.input, scope);
        if (out.pending) pending.push(out.pending);
        results.push({ type: "tool_result", tool_use_id: c.id, content: out.content, ...(out.isError ? { is_error: true } : {}) });
      }
      messages.push({ role: "user", content: results });
    }
  } catch (e) {
    const status = e instanceof Anthropic.RateLimitError ? 429 : e instanceof Anthropic.APIError ? 502 : 500;
    console.error("[assistant] turn failed:", e instanceof Error ? e.message : e);
    return NextResponse.json({ error: status === 429 ? "The assistant is busy — try again in a moment." : "The assistant could not answer just now." }, { status });
  }

  // What each turn used, so the real monthly cost can be read off the audit log.
  await writeAudit({ businessId: scope.businessId, userId: scope.userId, action: "assistant.turn", entityType: "Assistant", diff: { model: MODEL, ...usage, stop } }).catch(() => {});

  return NextResponse.json({ messages, pending, stop, usage });
}

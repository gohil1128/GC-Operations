import Anthropic from "@anthropic-ai/sdk";
import { NextResponse, type NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { getScope } from "@/lib/scope";
import { writeAudit } from "@/lib/audit";
import { todayIsoIn } from "@/lib/date";
import { runTool, toolsFor, type ToolOutcome } from "@/modules/assistant/tools";
import { assistantConfigured, assistantProvider, claudeModel, ProviderError, runTurn } from "@/modules/assistant/providers";
import { toolStatus } from "@/modules/assistant/status";
import { findExport } from "@/modules/exports/registry";

/*
  One turn of the in-app assistant.

  The conversation is held by the browser and sent whole each turn; the model
  reads it, may look things up with the read tools (run here, as the signed-in
  person), and may prepare changes with the write tools — which come back as
  pending cards for the person to confirm. Nothing is written in this route.

  Which model answers is set in providers.ts: Claude (Haiku 5.5 by default),
  or any OpenAI-compatible service (a free one, such as Groq's) by env vars.

  The answer is streamed as one JSON object per line, so the chat can show it
  word by word:
    {"type":"text","text":"…"}      words as they are written
    {"type":"status","text":"…"}    what it is doing ("Looking up sales…")
    {"type":"step"}                 a new model step starts (after a lookup)
    {"type":"done",messages,pending,files,stop,usage}
    {"type":"error","error":"…","status":429}
  Problems found before anything runs (not set up, AI off, empty chat) still
  answer with a plain JSON error and status code.
*/

export const maxDuration = 60;
export const dynamic = "force-dynamic";

const MAX_STEPS = 10;
const MAX_MESSAGES = 80;

function systemPrompt(name: string, business: string, location: string, today: string, role: string) {
  return `You are the assistant inside the back-office app for ${business}, a business that trades at markets and events. You are talking to ${name} (${role}) at the location "${location}". Today is ${today}. Money is in Canadian dollars.

You can look things up and prepare changes with your tools. Rules:
- Look up ids with the list/find tools; never invent an id, a supplier or an event.
- A write tool only prepares a change. The person confirms it in the app with a button. After preparing one, say in one short line what you prepared and that it needs their confirmation. Never say it is done.
- If something they ask for is missing information (a supplier, an amount, a date), ask for it in one short question instead of guessing.
- If they ask for something no tool can do, say so plainly and tell them where in the app to do it.
- For any question about the business's data (sales by item or event, premix, invoices, spending, cash, inventory, labour, expenses, profit), use query_data — every table in the app is there. Filter, group and total with it rather than adding numbers up yourself, and quote the totals it returns.
- When asked for a report, a file, a download or an analysis to keep, look the data up first, then call create_report with your written analysis and the tables. The person gets a download button.
- Keep chat replies short: a sentence or two, or a short list. You may use **bold** and "- " bullet lists; no tables or headings.`;
}

export async function POST(req: NextRequest) {
  const scope = await getScope();
  const business = await prisma.business.findUnique({ where: { id: scope.businessId }, select: { name: true, timezone: true, aiScanningEnabled: true } });
  if (!assistantConfigured()) return NextResponse.json({ error: "The assistant is not set up yet (no model provider configured)." }, { status: 503 });
  if (!business?.aiScanningEnabled) return NextResponse.json({ error: "AI is turned off for this business. Turn it on in Settings → AI." }, { status: 403 });

  const body = (await req.json().catch(() => null)) as { messages?: Anthropic.Beta.BetaMessageParam[] } | null;
  const messages = Array.isArray(body?.messages) ? [...body.messages] : [];
  if (messages.length === 0 || messages.length > MAX_MESSAGES) {
    return NextResponse.json({ error: messages.length ? "This chat is long — start a new one." : "Say something first." }, { status: 400 });
  }

  const user = await prisma.user.findUnique({ where: { id: scope.userId }, select: { name: true } });
  const system = systemPrompt(user?.name ?? "the user", business.name, scope.locationName, todayIsoIn(business.timezone ?? "UTC"), scope.role.toLowerCase());
  const tools = toolsFor(scope);

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      // If the person closes the chat mid-answer the stream is gone; finish quietly.
      const send = (event: Record<string, unknown>) => {
        try { controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`)); } catch { /* reader went away */ }
      };
      const close = () => { try { controller.close(); } catch { /* already closed */ } };
      const pending: NonNullable<ToolOutcome["pending"]>[] = [];
      const files: NonNullable<ToolOutcome["files"]> = [];
      const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0 };
      let stop: string | null = null;
      let model = assistantProvider() === "anthropic" ? claudeModel() : "";

      try {
        const started = Date.now();
        const take = (turn: Awaited<ReturnType<typeof runTurn>>) => {
          usage.calls++;
          usage.input += turn.usage.input;
          usage.output += turn.usage.output;
          usage.cacheRead += turn.usage.cacheRead;
          usage.cacheWrite += turn.usage.cacheWrite;
          model = turn.model;
          // Appended whole and never edited: thinking blocks must come back exactly as sent.
          messages.push({ role: "assistant", content: turn.content as Anthropic.Beta.BetaContentBlockParam[] });
          stop = turn.stop;
        };
        for (let step = 0; step < MAX_STEPS; step++) {
          // Leave room inside the 60 s limit for the closing answer.
          if (step > 0 && Date.now() - started > 30_000) break;
          if (step > 0) send({ type: "step" });
          const turn = await runTurn(system, tools, messages, (text) => send({ type: "text", text }));
          take(turn);

          if (turn.stop === "pause_turn") continue;
          if (turn.stop !== "tool_use") break;

          const calls = (turn.content as Array<{ type: string }>).filter(
            (b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use",
          );
          const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
          for (const c of calls) {
            send({ type: "status", text: toolStatus(c.name, c.input, (k) => findExport(k)?.label) });
            const out = await runTool(c.name, c.input, scope);
            if (out.pending) pending.push(out.pending);
            if (out.files) files.push(...out.files);
            results.push({ type: "tool_result", tool_use_id: c.id, content: out.content, ...(out.isError ? { is_error: true } : {}) });
          }
          messages.push({ role: "user", content: results });
        }
        // Out of steps or time while still looking things up: never end on a
        // lookup with no reply. One last call, tools off, answers from what it has.
        if (messages[messages.length - 1]?.role === "user") {
          send({ type: "step" });
          take(await runTurn(system, tools, messages, (text) => send({ type: "text", text }), { answerNow: true }));
        }
      } catch (e) {
        const status =
          e instanceof Anthropic.RateLimitError || (e instanceof ProviderError && e.status === 429) ? 429
          : e instanceof Anthropic.APIError || e instanceof ProviderError ? 502
          : 500;
        console.error("[assistant] turn failed:", e instanceof Error ? e.message : e);
        // Say which setting is wrong when it is one, so the fix is obvious.
        const code = e instanceof Anthropic.APIError || e instanceof ProviderError ? e.status : 0;
        const error =
          status === 429 ? "The AI service's per-minute limit was reached. Wait a minute and send again."
          : code === 401 || code === 403 ? "The AI service rejected the API key saved in Vercel. Check the key and redeploy."
          : code === 404 ? "The AI service does not recognise the model set in Vercel."
          : "The assistant could not answer just now.";
        send({ type: "error", status, error });
        close();
        return;
      }

      // What each turn used, so the real monthly cost can be read off the audit log.
      await writeAudit({ businessId: scope.businessId, userId: scope.userId, action: "assistant.turn", entityType: "Assistant", diff: { provider: assistantProvider(), model, ...usage, stop } }).catch(() => {});

      send({ type: "done", messages, pending, files, stop, usage });
      close();
    },
  });

  return new Response(stream, {
    headers: { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-cache, no-transform", "x-accel-buffering": "no" },
  });
}

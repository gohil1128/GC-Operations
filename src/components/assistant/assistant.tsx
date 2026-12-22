"use client";
import * as React from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowUp, Check, Copy, Download, FileText, Loader2, RotateCcw, Sparkles, Square, SquarePen, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { readTurn } from "@/modules/assistant/stream";

/*
  The in-app assistant: a chat that can look things up and prepare changes.

  The conversation lives in this tab (sessionStorage) and is sent whole each
  turn. The answer streams back word by word, with a line saying what it is
  looking up while it works. Anything that would change data comes back as a card; nothing happens
  until the person taps Confirm, which runs the change as them.
*/

type Block = { type: string; text?: string; [k: string]: unknown };
type Msg = { role: "user" | "assistant"; content: string | Block[] };
type Pending = { token: string; summary: string; kind: string };
type FileOut = { name: string; mime: string; data: string };
type Report = { files: FileOut[]; after: number };
type CardState = Pending & { status: "waiting" | "running" | "done" | "failed" | "dismissed"; message?: string; href?: string; secret?: string; after: number };

const STORE = "assistant:v1";
const APP_NOTE = "[App note] ";

function textOf(m: Msg): string {
  if (typeof m.content === "string") return m.content;
  return m.content.filter((b) => b.type === "text" && typeof b.text === "string").map((b) => b.text as string).join("\n").trim();
}

export function AssistantButton() {
  const [open, setOpen] = React.useState(false);
  // The assistant takes a history entry, so the phone's back gesture and the
  // browser's back button close it instead of leaving the page underneath.
  React.useEffect(() => {
    if (!open) return;
    const onPop = () => setOpen(false);
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [open]);
  const show = () => {
    window.history.pushState({ ...(window.history.state ?? {}), assistant: true }, "");
    setOpen(true);
  };
  const close = React.useCallback(() => {
    if (window.history.state?.assistant) window.history.back(); // popstate closes it
    else setOpen(false);
  }, []);
  return (
    <>
      <button
        type="button"
        onClick={show}
        aria-label="Open the assistant"
        title="Assistant"
        className="lg-press grid h-10 w-10 place-items-center rounded-full text-foreground hover:bg-foreground/[0.06]"
      >
        <Sparkles className="h-[18px] w-[18px]" aria-hidden />
      </button>
      {open && <AssistantSheet onClose={close} />}
    </>
  );
}

function AssistantSheet({ onClose }: { onClose: () => void }) {
  const router = useRouter();
  const [messages, setMessages] = React.useState<Msg[]>([]);
  const [cards, setCards] = React.useState<CardState[]>([]);
  const [notes, setNotes] = React.useState<string[]>([]);
  const [reports, setReports] = React.useState<Report[]>([]);
  const [input, setInput] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [retry, setRetry] = React.useState<string | null>(null);
  const [thinkingIdx, setThinkingIdx] = React.useState(0);
  const abortRef = React.useRef<AbortController | null>(null);
  // The answer as it is written, and what it is doing meanwhile; both clear when the turn ends.
  const [draft, setDraft] = React.useState("");
  const [status, setStatus] = React.useState<string | null>(null);
  const endRef = React.useRef<HTMLDivElement>(null);
  const inputRef = React.useRef<HTMLTextAreaElement>(null);
  const [mounted, setMounted] = React.useState(false);

  React.useEffect(() => {
    setMounted(true);
    try {
      const s = JSON.parse(sessionStorage.getItem(STORE) ?? "null");
      if (s) { setMessages(s.messages ?? []); setCards(s.cards ?? []); setNotes(s.notes ?? []); setReports(s.reports ?? []); }
    } catch { /* a fresh chat */ }
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { window.removeEventListener("keydown", onKey); document.body.style.overflow = prev; };
  }, [onClose]);
  React.useEffect(() => {
    try { sessionStorage.setItem(STORE, JSON.stringify({ messages, cards, notes, reports })); }
    catch { try { sessionStorage.setItem(STORE, JSON.stringify({ messages, cards, notes })); } catch { /* storage full or blocked */ } }
    endRef.current?.scrollIntoView({ block: "end" });
  }, [messages, cards, notes, reports]);

  React.useEffect(() => {
    if (busy) endRef.current?.scrollIntoView({ block: "end" });
  }, [busy, draft, status]);
  // Until a status line arrives, the line under the spark changes now and then.
  React.useEffect(() => {
    if (!busy) { setThinkingIdx(0); return; }
    const t = setInterval(() => setThinkingIdx((i) => i + 1), 2400);
    return () => clearInterval(t);
  }, [busy]);
  // Leaving mid-answer stops the request rather than leaving it running.
  React.useEffect(() => () => abortRef.current?.abort(), []);

  // The box grows with what is typed, up to its max height, like a chat app.
  React.useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [input]);

  const send = async (preset?: string) => {
    const text = (preset ?? input).trim();
    if (!text || busy) return;
    // Results of confirmed changes ride along with the next message, so the
    // assistant knows what actually happened without anyone rewriting history.
    const content: Block[] = [...notes.map((n) => ({ type: "text", text: APP_NOTE + n })), { type: "text", text }];
    const next: Msg[] = [...messages, { role: "user", content }];
    setMessages(next);
    setNotes([]);
    setInput("");
    setBusy(true);
    setError(null);
    setRetry(null);
    const ac = new AbortController();
    abortRef.current = ac;
    try {
      const res = await fetch("/api/assistant", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages: next }), signal: ac.signal });
      if (!res.ok || !res.body) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error ?? "The assistant could not answer just now.");
      }
      const data = await readTurn<Msg>(res.body, {
        text: (t) => { setDraft((d) => d + t); setStatus(null); },
        status: (t) => setStatus(t),
        step: () => setDraft((d) => (d && !d.endsWith("\n\n") ? `${d}\n\n` : d)),
      });
      const after = data.messages.length;
      const pending = data.pending ?? [];
      const files = data.files ?? [];
      const replied = data.messages.slice(next.length).some((m) => m.role === "assistant" && textOf(m));
      if (!replied && !pending.length && !files.length) throw new Error("No answer came back.");
      setMessages(data.messages);
      if (pending.length) setCards((c) => [...c, ...pending.map((p) => ({ ...p, status: "waiting" as const, after }))]);
      if (files.length) setReports((r) => [...r, { files, after }]);
      if (data.stop === "refusal") setError("The assistant declined that one.");
    } catch (e) {
      // Take the question back off the screen. Stopped: it goes back in the
      // box. Failed: the reason shows, with Retry to send it again.
      setMessages(messages);
      setNotes(notes);
      if ((e as Error).name === "AbortError") setInput(text);
      else {
        setError(e instanceof Error ? e.message : "Something went wrong.");
        setRetry(text);
      }
    } finally {
      abortRef.current = null;
      setBusy(false);
      setDraft("");
      setStatus(null);
    }
  };

  const confirm = async (token: string) => {
    setCards((cs) => cs.map((c) => (c.token === token ? { ...c, status: "running" } : c)));
    try {
      const res = await fetch("/api/assistant/confirm", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }) });
      const data = await res.json().catch(() => ({}));
      const ok = res.ok && data.ok;
      setCards((cs) => cs.map((c) => (c.token === token ? { ...c, status: ok ? "done" : "failed", message: data.message, href: data.href, secret: data.secret } : c)));
      const card = cards.find((c) => c.token === token);
      setNotes((n) => [...n, `${ok ? "Confirmed and done" : "Confirmed but it failed"}: ${card?.summary ?? ""}. ${ok ? "" : data.message ?? ""}`.trim()]);
      if (ok) router.refresh();
    } catch {
      setCards((cs) => cs.map((c) => (c.token === token ? { ...c, status: "failed", message: "That did not go through." } : c)));
    }
  };
  const dismiss = (token: string) => {
    const card = cards.find((c) => c.token === token);
    setCards((cs) => cs.map((c) => (c.token === token ? { ...c, status: "dismissed" } : c)));
    setNotes((n) => [...n, `Not confirmed (cancelled by the user): ${card?.summary ?? ""}`]);
  };
  const stop = () => abortRef.current?.abort();
  const reset = () => { abortRef.current?.abort(); setMessages([]); setCards([]); setNotes([]); setReports([]); setError(null); setRetry(null); };

  // What to show: the person's words and the assistant's replies, with each
  // prepared change or report placed after the reply that made it.
  const rows: React.ReactNode[] = [];
  messages.forEach((m, i) => {
    const t = textOf(m);
    if (t) {
      const parts = m.role === "user" ? t.split("\n").filter((l) => !l.startsWith(APP_NOTE)).join("\n").trim() : t;
      if (parts) {
        rows.push(
          m.role === "user" ? (
            <div key={`m${i}`} className="assistant-in max-w-[85%] self-end whitespace-pre-wrap rounded-3xl bg-muted px-4 py-3 text-[15px] leading-relaxed">
              {parts}
            </div>
          ) : (
            <div key={`m${i}`} className="self-stretch text-[15px] leading-relaxed">
              <Rich text={parts} />
            </div>
          ),
        );
      }
    }
    for (const c of cards.filter((c) => c.after === i + 1)) rows.push(<Card key={c.token} c={c} onConfirm={confirm} onDismiss={dismiss} />);
    reports.forEach((r, j) => { if (r.after === i + 1) rows.push(<ReportCard key={`r${j}`} r={r} />); });
  });
  const empty = rows.length === 0 && !busy;
  const last = messages[messages.length - 1];
  const lastIsReply = !!last && last.role === "assistant" && !!textOf(last);

  const composer = (
    <form
      onSubmit={(e) => { e.preventDefault(); void send(); }}
      className="flex items-end gap-2 rounded-3xl bg-elevated p-3 shadow-depth-2"
    >
      <textarea
        ref={inputRef}
        value={input}
        onChange={(e) => setInput(e.target.value)}
        onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void send(); } }}
        rows={1}
        placeholder={empty ? "Ask about your sales, stock or staff" : "Reply…"}
        aria-label="Message the assistant"
        className="max-h-40 min-h-10 flex-1 resize-none border-0 bg-transparent px-2 py-2 text-[15px] leading-6 outline-none placeholder:text-muted-foreground"
      />
      {busy ? (
        // Its own key, and the tap's default cancelled: otherwise React reuses
        // this button as the Send button the moment the answer is cancelled,
        // and the same tap submits the question straight back.
        <button
          key="stop" type="button" onClick={(e) => { e.preventDefault(); stop(); }} aria-label="Stop"
          className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-foreground text-background"
        >
          <Square className="h-3.5 w-3.5 fill-current" />
        </button>
      ) : (
        <button
          key="send"
          type="submit"
          disabled={!input.trim()}
          aria-label="Send"
          className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-highlight text-highlight-foreground transition-opacity disabled:opacity-30"
        >
          <ArrowUp className="h-5 w-5" />
        </button>
      )}
    </form>
  );

  if (!mounted) return null;
  return createPortal(
    <div role="dialog" aria-modal="true" aria-label="Assistant" className="fixed inset-0 z-[90] flex flex-col bg-background">
      <header className="flex items-center gap-2 px-2 pb-2 pt-[calc(env(safe-area-inset-top)+8px)] lg:px-4">
        <button type="button" onClick={onClose} aria-label="Close the assistant" className="grid h-10 w-10 place-items-center rounded-full text-muted-foreground hover:bg-muted">
          <X className="h-5 w-5" />
        </button>
        <h2 className="flex-1 text-center text-[15px] font-semibold">Assistant</h2>
        <button
          type="button" onClick={reset} aria-label="Start a new chat" disabled={empty}
          className="grid h-10 w-10 place-items-center rounded-full text-muted-foreground hover:bg-muted disabled:invisible"
        >
          <SquarePen className="h-[18px] w-[18px]" />
        </button>
      </header>

      {/* The chat (or, before the first message, the greeting) fills the screen; the box to type in sits at the
          bottom either way, with the suggestions just above it, like a chat app. */}
      <div className="flex-1 overflow-y-auto overscroll-contain px-4">
        {empty ? (
          <div className="mx-auto flex h-full w-full max-w-2xl items-center justify-center gap-3 py-8">
            <Sparkles className="h-7 w-7 text-brand-ink" aria-hidden />
            <h3 className="font-display text-[28px] font-semibold leading-tight">What can I help with?</h3>
          </div>
        ) : (
          <div className="mx-auto flex w-full max-w-2xl flex-col gap-6 pb-8 pt-4">
            {rows}
            {busy && draft && (
              <div className="self-stretch text-[15px] leading-relaxed">
                <Rich text={draft} />
              </div>
            )}
            {busy && (!draft || status) && (
              <div className="assistant-in flex items-center gap-3" role="status" aria-live="polite">
                <Spark spinning />
                <span className="assistant-shimmer text-[15px]">{status ?? THINKING[thinkingIdx % THINKING.length]}</span>
              </div>
            )}
            {busy && draft && !status && <Spark spinning />}
            {!busy && lastIsReply && !error && <Spark />}
            {error && (
              <div className="assistant-in flex flex-wrap items-center gap-3 text-sm">
                <span className="text-destructive">{error}</span>
                {retry && (
                  <button type="button" onClick={() => { setError(null); void send(retry); }} className="inline-flex h-9 items-center gap-2 rounded-full bg-muted px-4 font-medium text-foreground hover:bg-muted/70">
                    <RotateCcw className="h-3.5 w-3.5" /> Retry
                  </button>
                )}
              </div>
            )}
            <div ref={endRef} />
          </div>
        )}
      </div>
      <div className="px-4 pb-[calc(env(safe-area-inset-bottom)+12px)] pt-2">
        <div className="mx-auto w-full max-w-2xl">
          {empty && (
            <div className="mb-4 flex flex-wrap justify-center gap-2">
              {SUGGESTIONS.map((s) => (
                <button
                  key={s} type="button" onClick={() => void send(s)}
                  className="rounded-full bg-card px-4 py-2 text-[13px] text-muted-foreground shadow-depth-1 hover:text-foreground"
                >
                  {s}
                </button>
              ))}
            </div>
          )}
          {empty && error && (
            <div className="mb-2 flex flex-wrap items-center justify-center gap-3 text-sm">
              <span className="text-destructive">{error}</span>
              {retry && (
                <button type="button" onClick={() => { setError(null); void send(retry); }} className="inline-flex h-9 items-center gap-2 rounded-full bg-muted px-4 font-medium text-foreground hover:bg-muted/70">
                  <RotateCcw className="h-3.5 w-3.5" /> Retry
                </button>
              )}
            </div>
          )}
          {composer}
        </div>
        <p className="mx-auto mt-2 max-w-2xl text-center text-2xs text-muted-foreground">
          {empty ? "Nothing is changed until you tap Confirm." : "The assistant can make mistakes. Check the numbers that matter."}
        </p>
      </div>
    </div>,
    document.body,
  );
}

const THINKING = ["Thinking…", "Looking through your data…", "Adding it up…", "Checking the numbers…", "Almost there…"];

/*
  The assistant's mark: eight soft rays. At rest it sits under the last reply;
  while waiting it turns and breathes, ray by ray. Still for anyone who has
  asked their device for less motion.
*/
function Spark({ spinning = false }: { spinning?: boolean }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden className={cn("h-6 w-6 shrink-0 text-highlight", spinning && "assistant-spark")}>
      {Array.from({ length: 8 }, (_, k) => (
        <rect
          key={k} x="10.75" y="1.5" width="2.5" height="8" rx="1.25" fill="currentColor"
          transform={`rotate(${k * 45} 12 12)`}
          className={spinning ? "assistant-ray" : undefined}
          style={spinning ? { animationDelay: `${k * 0.12}s` } : undefined}
        />
      ))}
    </svg>
  );
}

const SUGGESTIONS = ["Premix sold at the last event", "Report of last month's sales by item", "Add a $240 Walmart invoice for today"];

/*
  Light formatting for replies: paragraphs, bullet and numbered lists,
  **bold** and `code`. Built as elements, never as HTML, so nothing the model
  writes can inject markup.
*/
function Rich({ text }: { text: string }) {
  const blocks: React.ReactNode[] = [];
  const lines = text.replace(/\r/g, "").split("\n");
  let list: { ordered: boolean; items: string[] } | null = null;
  let para: string[] = [];
  const flushPara = () => {
    if (para.length) blocks.push(<p key={blocks.length}>{inline(para.join("\n"))}</p>);
    para = [];
  };
  const flushList = () => {
    if (!list) return;
    const Tag = list.ordered ? "ol" : "ul";
    blocks.push(
      <Tag key={blocks.length} className={cn("space-y-1 pl-6", list.ordered ? "list-decimal" : "list-disc")}>
        {list.items.map((it, k) => <li key={k} className="pl-1">{inline(it)}</li>)}
      </Tag>,
    );
    list = null;
  };
  for (const raw of lines) {
    const line = raw.trimEnd();
    const bullet = /^\s*[-*•]\s+(.*)$/.exec(line);
    const num = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (bullet || num) {
      flushPara();
      const ordered = Boolean(num);
      if (!list || list.ordered !== ordered) { flushList(); list = { ordered, items: [] }; }
      list.items.push((bullet ?? num)![1]);
    } else if (!line.trim()) {
      flushPara(); flushList();
    } else {
      flushList();
      const h = /^#{1,6}\s+(.*)$/.exec(line);
      if (h) { flushPara(); blocks.push(<p key={blocks.length} className="font-semibold">{inline(h[1])}</p>); }
      else para.push(line);
    }
  }
  flushPara(); flushList();
  return <div className="space-y-3 whitespace-pre-wrap">{blocks}</div>;
}

function inline(s: string): React.ReactNode[] {
  return s.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).filter(Boolean).map((part, k) =>
    part.startsWith("**") && part.endsWith("**") ? <strong key={k} className="font-semibold">{part.slice(2, -2)}</strong>
    : part.startsWith("`") && part.endsWith("`") ? <code key={k} className="rounded-md bg-muted px-1 font-mono text-[13px]">{part.slice(1, -1)}</code>
    : part,
  );
}

function Card({ c, onConfirm, onDismiss }: { c: CardState; onConfirm: (t: string) => void; onDismiss: (t: string) => void }) {
  const [copied, setCopied] = React.useState(false);
  return (
    <div className="self-stretch rounded-3xl bg-card p-4 shadow-depth-1">
      <div className="text-[11px] font-medium tracking-[0.04em] text-muted-foreground">{c.status === "done" ? "Done" : c.status === "dismissed" ? "Cancelled" : c.status === "failed" ? "Not done" : "Needs your confirmation"}</div>
      <div className="mt-1 text-[15px] font-medium leading-snug">{c.summary}</div>
      {c.message && <p className={cn("mt-2 text-sm", c.status === "failed" ? "text-destructive" : "text-muted-foreground")}>{c.message}</p>}
      {c.secret && (
        <button type="button" onClick={() => { void navigator.clipboard?.writeText(c.secret!).then(() => setCopied(true)); }} className="mt-2 inline-flex items-center gap-2 rounded-full bg-muted/60 px-4 py-2 font-mono text-sm">
          {c.secret} {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
        </button>
      )}
      {c.href && c.status === "done" && <Link href={c.href} className="mt-2 inline-block text-sm font-medium text-brand-ink">Open →</Link>}
      {(c.status === "waiting" || c.status === "running") && (
        <div className="mt-3 flex gap-2">
          <button type="button" disabled={c.status === "running"} onClick={() => onConfirm(c.token)} className="inline-flex h-11 flex-1 items-center justify-center gap-2 rounded-full bg-highlight px-4 text-sm font-semibold text-highlight-foreground disabled:opacity-60">
            {c.status === "running" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />} Confirm
          </button>
          <button type="button" disabled={c.status === "running"} onClick={() => onDismiss(c.token)} className="inline-flex h-11 items-center justify-center rounded-full px-4 text-sm text-muted-foreground hover:bg-muted">
            Cancel
          </button>
        </div>
      )}
    </div>
  );
}

// A report comes back as a printable page and a CSV. The page opens in a new
// tab (where it can be printed or saved as PDF); either can be saved as a file.
// On a phone the file goes to the share sheet, which is where Save to Files is.
async function saveFile(f: FileOut) {
  const file = new File([f.data], f.name, { type: f.mime });
  const touch = typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)").matches;
  try {
    if (touch && navigator.canShare?.({ files: [file] })) { await navigator.share({ files: [file], title: f.name }); return; }
  } catch (e) {
    if ((e as Error).name === "AbortError") return;
  }
  const url = URL.createObjectURL(file);
  const a = Object.assign(document.createElement("a"), { href: url, download: f.name });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function openPage(f: FileOut) {
  const url = URL.createObjectURL(new Blob([f.data], { type: "text/html" }));
  window.open(url, "_blank", "noopener");
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function ReportCard({ r }: { r: Report }) {
  const page = r.files.find((f) => f.mime === "text/html");
  const csv = r.files.find((f) => f.mime === "text/csv");
  const title = page?.name.replace(/-\d{4}-\d{2}-\d{2}\.html$/, "").replace(/-/g, " ").replace(/^./, (c) => c.toUpperCase()) ?? "Report";
  return (
    <div className="self-stretch rounded-3xl bg-card p-4 shadow-depth-1">
      <div className="text-[11px] font-medium tracking-[0.04em] text-muted-foreground">Report ready</div>
      <div className="mt-1 text-[15px] font-medium leading-snug">{title}</div>
      <div className="mt-3 flex flex-wrap gap-2">
        {page && (
          <button type="button" onClick={() => openPage(page)} className="inline-flex h-11 items-center gap-2 rounded-full bg-highlight px-4 text-sm font-semibold text-highlight-foreground">
            <FileText className="h-4 w-4" /> Open report
          </button>
        )}
        {page && (
          <button type="button" onClick={() => void saveFile(page)} className="inline-flex h-11 items-center gap-2 rounded-full bg-muted/60 px-4 text-sm font-medium hover:bg-muted">
            <Download className="h-4 w-4" /> Save page
          </button>
        )}
        {csv && (
          <button type="button" onClick={() => void saveFile(csv)} className="inline-flex h-11 items-center gap-2 rounded-full bg-muted/60 px-4 text-sm font-medium hover:bg-muted">
            <Download className="h-4 w-4" /> CSV
          </button>
        )}
      </div>
    </div>
  );
}

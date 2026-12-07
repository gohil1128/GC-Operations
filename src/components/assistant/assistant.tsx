"use client";
import * as React from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowUp, Check, Copy, Loader2, RotateCcw, Sparkles, X } from "lucide-react";
import { cn } from "@/lib/utils";

/*
  The in-app assistant: a chat that can look things up and prepare changes.

  The conversation lives in this tab (sessionStorage) and is sent whole each
  turn. Anything that would change data comes back as a card; nothing happens
  until the person taps Confirm, which runs the change as them.
*/

type Block = { type: string; text?: string; [k: string]: unknown };
type Msg = { role: "user" | "assistant"; content: string | Block[] };
type Pending = { token: string; summary: string; kind: string };
type CardState = Pending & { status: "waiting" | "running" | "done" | "failed" | "dismissed"; message?: string; href?: string; secret?: string; after: number };

const STORE = "assistant:v1";
const APP_NOTE = "[App note] ";

function textOf(m: Msg): string {
  if (typeof m.content === "string") return m.content;
  return m.content.filter((b) => b.type === "text" && typeof b.text === "string").map((b) => b.text as string).join("\n").trim();
}

export function AssistantButton() {
  const [open, setOpen] = React.useState(false);
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label="Open the assistant"
        title="Assistant"
        className="lg-press grid h-10 w-10 place-items-center rounded-full text-foreground hover:bg-foreground/[0.06]"
      >
        <Sparkles className="h-[18px] w-[18px]" aria-hidden />
      </button>
      {open && <AssistantSheet onClose={() => setOpen(false)} />}
    </>
  );
}

function AssistantSheet({ onClose }: { onClose: () => void }) {
  const router = useRouter();
  const [messages, setMessages] = React.useState<Msg[]>([]);
  const [cards, setCards] = React.useState<CardState[]>([]);
  const [notes, setNotes] = React.useState<string[]>([]);
  const [input, setInput] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const endRef = React.useRef<HTMLDivElement>(null);
  const [mounted, setMounted] = React.useState(false);

  React.useEffect(() => {
    setMounted(true);
    try {
      const s = JSON.parse(sessionStorage.getItem(STORE) ?? "null");
      if (s) { setMessages(s.messages ?? []); setCards(s.cards ?? []); setNotes(s.notes ?? []); }
    } catch { /* a fresh chat */ }
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { window.removeEventListener("keydown", onKey); document.body.style.overflow = prev; };
  }, [onClose]);
  React.useEffect(() => {
    try { sessionStorage.setItem(STORE, JSON.stringify({ messages, cards, notes })); } catch { /* storage full or blocked */ }
    endRef.current?.scrollIntoView({ block: "end" });
  }, [messages, cards, notes]);

  const send = async () => {
    const text = input.trim();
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
    try {
      const res = await fetch("/api/assistant", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages: next }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? "The assistant could not answer just now.");
      setMessages(data.messages);
      if (Array.isArray(data.pending) && data.pending.length) {
        setCards((c) => [...c, ...data.pending.map((p: Pending) => ({ ...p, status: "waiting" as const, after: data.messages.length }))]);
      }
      if (data.stop === "refusal") setError("The assistant declined that one.");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Something went wrong.");
      setMessages(messages);
      setNotes(notes);
      setInput(text);
    } finally {
      setBusy(false);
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
  const reset = () => { setMessages([]); setCards([]); setNotes([]); setError(null); };

  // What to show: the person's words and the assistant's replies, with each
  // prepared change placed after the reply that prepared it.
  const rows: React.ReactNode[] = [];
  messages.forEach((m, i) => {
    const t = textOf(m);
    if (t) {
      const parts = m.role === "user" ? t.split("\n").filter((l) => !l.startsWith(APP_NOTE)).join("\n").trim() : t;
      if (parts) {
        rows.push(
          <div key={`m${i}`} className={cn("max-w-[85%] whitespace-pre-wrap rounded-3xl px-4 py-3 text-[15px] leading-snug", m.role === "user" ? "self-end bg-foreground text-background" : "self-start bg-elevated shadow-depth-1")}>
            {parts}
          </div>,
        );
      }
    }
    for (const c of cards.filter((c) => c.after === i + 1)) rows.push(<Card key={c.token} c={c} onConfirm={confirm} onDismiss={dismiss} />);
  });

  if (!mounted) return null;
  return createPortal(
    <div role="dialog" aria-modal="true" aria-label="Assistant" className="fixed inset-0 z-[90] flex flex-col bg-background">
      <div className="flex items-center gap-2 px-4 pb-2 pt-[calc(env(safe-area-inset-top)+12px)]">
        <Sparkles className="h-5 w-5 text-foreground" aria-hidden />
        <h2 className="flex-1 font-display text-xl font-bold">Assistant</h2>
        {messages.length > 0 && (
          <button type="button" onClick={reset} aria-label="Start a new chat" className="grid h-10 w-10 place-items-center rounded-full text-muted-foreground hover:bg-muted">
            <RotateCcw className="h-4 w-4" />
          </button>
        )}
        <button type="button" onClick={onClose} aria-label="Close the assistant" className="grid h-10 w-10 place-items-center rounded-full text-muted-foreground hover:bg-muted">
          <X className="h-5 w-5" />
        </button>
      </div>

      <div className="flex-1 overflow-y-auto overscroll-contain px-4 pb-4">
        {rows.length === 0 ? (
          <div className="mx-auto mt-12 max-w-sm text-center text-sm text-muted-foreground">
            <p>Ask about sales and profit, or have it prepare an invoice, a sales day, a staff member or a team login.</p>
            <p className="mt-2">Nothing is changed until you tap Confirm.</p>
            <div className="mt-6 flex flex-col gap-2">
              {["How did last weekend's events do?", "Add a $240 invoice from Walmart for today", "Add Priya as a barista at $17/hr"].map((s) => (
                <button key={s} type="button" onClick={() => setInput(s)} className="rounded-full bg-muted/60 px-4 py-3 text-left text-[14px] text-foreground hover:bg-muted">
                  {s}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-3 pt-2">{rows}</div>
        )}
        {busy && <div className="mt-3 flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Thinking…</div>}
        {error && <p className="mt-3 text-sm text-destructive">{error}</p>}
        <div ref={endRef} />
      </div>

      <form
        onSubmit={(e) => { e.preventDefault(); void send(); }}
        className="flex items-end gap-2 px-4 pb-[calc(env(safe-area-inset-bottom)+12px)] pt-2"
      >
        <textarea
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void send(); } }}
          rows={1}
          placeholder="Ask or tell it what to do"
          aria-label="Message the assistant"
          className="max-h-32 min-h-12 flex-1 resize-none rounded-3xl border-0 bg-muted/60 px-4 py-3 text-[15px] outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
        />
        <button type="submit" disabled={busy || !input.trim()} aria-label="Send" className="grid h-12 w-12 shrink-0 place-items-center rounded-full bg-highlight text-highlight-foreground disabled:opacity-40">
          <ArrowUp className="h-5 w-5" />
        </button>
      </form>
    </div>,
    document.body,
  );
}

function Card({ c, onConfirm, onDismiss }: { c: CardState; onConfirm: (t: string) => void; onDismiss: (t: string) => void }) {
  const [copied, setCopied] = React.useState(false);
  return (
    <div className="self-stretch rounded-3xl bg-elevated p-4 shadow-depth-1">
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

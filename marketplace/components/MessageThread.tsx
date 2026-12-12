import { useEffect, useRef, useState } from "react";
import { marketplaceApi } from "@/marketplace/lib/api";
import { formatRequestDate, resolveParticipantName, type ParticipantNames } from "./RequestTimeline";
import type { MarketplaceMessage } from "@/marketplace/types";

const POLL_MS = 10000;
const MAX_BODY = 4000;

type PendingMessage = { clientMessageId: string; idempotencyKey: string; body: string };

export function MessageThread({ requestId, userId, closed = false, blocked = false, names = {} }: {
  requestId: string;
  userId: string;
  closed?: boolean;
  blocked?: boolean;
  names?: ParticipantNames;
}) {
  const [messages, setMessages] = useState<MarketplaceMessage[]>([]);
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const listRef = useRef<HTMLDivElement | null>(null);
  const pending = useRef<PendingMessage | null>(null);
  // The thread is one component instance across request switches, so both the polling loads and a send
  // that is still in flight can land on whichever conversation the member opened next. Every write
  // below is stamped, and retiring the thread — switch or unmount — bumps the counter.
  const generation = useRef(0);

  useEffect(() => {
    const mine = ++generation.current;
    const current = () => mine === generation.current;
    // A queued idempotency key belongs to the conversation that created it; reusing it on another
    // request makes the server answer with the old stored response and the new message never appears.
    pending.current = null;
    setMessages([]);
    setBody("");
    setError("");
    setBusy(false);
    const load = async () => {
      try {
        const result = await marketplaceApi<{ messages: MarketplaceMessage[] }>(`message.list&request_id=${requestId}`);
        if (current()) setMessages(result.messages);
      } catch {
        if (current()) setError("Messages could not be loaded. Try again.");
      }
    };
    void load();
    if (closed) return () => { generation.current += 1; };
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, POLL_MS);
    return () => {
      window.clearInterval(timer);
      generation.current += 1;
    };
  }, [requestId, closed]);

  useEffect(() => {
    const list = listRef.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [messages]);

  const send = async () => {
    const text = body.trim();
    if (!text || text.length > MAX_BODY || busy) return;
    if (!pending.current || pending.current.body !== text) {
      pending.current = { clientMessageId: crypto.randomUUID(), idempotencyKey: crypto.randomUUID(), body: text };
    }
    const mine = generation.current;
    const current = () => mine === generation.current;
    setBusy(true);
    setError("");
    try {
      await marketplaceApi("message.send", {
        method: "POST",
        idempotencyKey: pending.current.idempotencyKey,
        body: { requestId, body: text, clientMessageId: pending.current.clientMessageId },
      });
      if (!current()) return;
      pending.current = null;
      setBody("");
      const result = await marketplaceApi<{ messages: MarketplaceMessage[] }>(`message.list&request_id=${requestId}`);
      if (current()) setMessages(result.messages);
    } catch {
      if (current()) setError("Message was not sent. Your draft is kept; press Send to retry.");
    } finally {
      if (current()) setBusy(false);
    }
  };

  return (
    <section className="plate p-[var(--space-3)]">
      <h2 className="section-title">Messages</h2>
      <div ref={listRef} className="my-[var(--space-2)] flex max-h-96 flex-col gap-2 overflow-y-auto" aria-live="polite">
        {messages.length === 0 ? (
          <div className="flex flex-col gap-1 rounded-md border border-dashed border-hairline p-[var(--space-2)]">
            <p className="field-label">Nothing said yet</p>
            <p className="text-sm">The first note on this request lands here.</p>
          </div>
        ) : null}
        {messages.map((message) => (
          <div key={message.id} className={`rounded-md p-2 text-sm ${message.senderId === userId ? "plate ticket" : "border border-hairline"}`}>
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span className="field-label min-w-0 break-words">{resolveParticipantName(message.senderId, userId, names)}</span>
              <span className="text-xs text-muted-foreground">{formatRequestDate(message.createdAt)}</span>
            </div>
            <p className="mt-1 whitespace-pre-wrap break-words">{message.body}</p>
          </div>
        ))}
      </div>
      {error ? <p role="alert" className="mb-2 text-sm text-muted-foreground">{error}</p> : null}
      {closed ? (
        <p className="text-sm text-muted-foreground">This conversation is closed. No new messages can be sent.</p>
      ) : blocked ? (
        <p role="status" className="text-sm text-muted-foreground">Messaging is paused because one of you blocked the other. You can ask support to remove a block.</p>
      ) : (
        <div className="flex flex-wrap items-end gap-2">
          <label className="field-row min-w-0 flex-1">
            <span className="field-label">Message</span>
            <textarea
              className="field-input field-textarea"
              rows={2}
              maxLength={MAX_BODY}
              value={body}
              disabled={busy}
              onChange={(event) => setBody(event.target.value)}
            />
          </label>
          <button type="button" className="pill" disabled={!body.trim() || body.trim().length > MAX_BODY || busy} onClick={send}>
            {busy ? "Sending…" : "Send"}
          </button>
        </div>
      )}
    </section>
  );
}

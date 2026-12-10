import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { marketplaceApi } from "@/marketplace/lib/api";
import { useAuth } from "@/marketplace/lib/auth";
import { StatusPill } from "@/marketplace/components/StatusPill";
import { Kicker } from "@/components/bits";
import type { ReportSubjectType, RequestStatus } from "@/marketplace/types";

const inputClass = "rounded-md border border-hairline bg-plate p-2 text-sm";

type QueueName = "verification" | "portfolio" | "reports" | "disputes" | "corrections" | "jobs";

type QueueItem = {
  id: string | number;
  status: string;
  moderationStatus?: string;
  title?: string;
  version?: number;
  type?: string;
  attempts?: number;
  errorType?: string | null;
  createdAt?: string;
  storagePath?: string | null;
  subjectType?: ReportSubjectType;
  subjectId?: string;
  proposedRating?: number;
};

const TAKEDOWN_SUBJECTS: ReportSubjectType[] = ["profile", "portfolio_item", "brief", "message", "review"];

const subjectLabels: Record<ReportSubjectType, string> = {
  profile: "Profile",
  portfolio_item: "Portfolio item",
  brief: "Brief",
  message: "Message",
  request: "Collaboration",
  review: "Review",
};

function shortId(id: string | number): string {
  return String(id).slice(0, 8);
}

function itemLabel(queue: QueueName, item: QueueItem): string {
  if (queue === "portfolio") return `${item.title ?? "Portfolio item"} — ${item.moderationStatus ?? item.status}`;
  if (queue === "verification") return `Verification case ${shortId(item.id)} — ${item.status}`;
  if (queue === "reports") return `${subjectLabels[item.subjectType ?? "profile"]} case ${shortId(item.id)} — ${item.status}`;
  if (queue === "disputes") return `Collaboration ${shortId(item.id)}`;
  if (queue === "corrections") return `Correction ${shortId(item.id)} — proposed rating ${item.proposedRating ?? "?"}`;
  return `Job ${item.type ?? shortId(item.id)} — ${item.status} (attempt ${item.attempts ?? 0})`;
}

export function AdminPage() {
  const { user } = useAuth();
  const isModerator = user?.role === "moderator" || user?.role === "admin";
  const isAdmin = user?.role === "admin";
  const [queue, setQueue] = useState<QueueName>("verification");
  const [items, setItems] = useState<QueueItem[]>([]);
  const [selected, setSelected] = useState<QueueItem | null>(null);
  const [reason, setReason] = useState("");
  const [version, setVersion] = useState("1");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);
  // Every refusal below is an action the moderator asked for and did not get, so it has to announce
  // as an alert; the success notes stay a polite status. One live region carries both.
  const note = (text: string, isFailure = false) => { setFailed(isFailure); setMessage(text); };
  // A queue switch replaces the list, so a response for the queue the moderator left must not land
  // afterwards. React's dev-mode double mount fires this fetch twice, and the slower first response
  // used to overwrite the new queue's rows, detaching the button a panel was about to open.
  const generation = useRef(0);
  const load = useCallback(async () => {
    const mine = ++generation.current;
    const result = await marketplaceApi<{ items: QueueItem[] }>(`admin.queue.list&queue=${queue}`);
    return mine === generation.current ? result.items : null;
  }, [queue]);
  useEffect(() => {
    if (!isModerator) return;
    setItems([]); setSelected(null); setReason("");
    load().then((items) => { if (items) setItems(items); })
      .catch(() => note("The queue could not be loaded.", true));
  }, [load, isModerator]);
  if (!user || !isModerator) {
    return (
      <div className="plate p-[var(--space-4)]">
        <h1 className="text-2xl font-bold">Moderation queues</h1>
        <p className="mt-2 text-sm text-muted-foreground">Moderator access is required. This page is not available to your account.</p>
      </div>
    );
  }
  // The success copy arrives as a parameter, so it is named ok: `note` is the announcement helper.
  const act = async (action: string, body: Record<string, unknown>, ok: string) => {
    if (busy) return;
    setBusy(true); note("");
    try {
      await marketplaceApi(action, { method: "POST", idempotencyKey: crypto.randomUUID(), body });
      note(ok);
      // The decision is accepted from here on, so the reload is caught on its own. It used to share the
      // mutation's try, so a failed refresh rewrote "Report closed." as a red failure alert while
      // the decided row stayed in the queue — the one state that invites a second privileged write
      // under a fresh idempotency key. A null here is a superseded queue switch, not a failure.
      let refreshFailed = false;
      const fresh = await load().catch(() => { refreshFailed = true; return null; });
      if (fresh) { setItems(fresh); setSelected(null); setReason(""); }
      else if (refreshFailed) note(`${ok} The queue could not be refreshed. Reload it before deciding again.`);
    } catch (cause) { note(cause instanceof Error ? cause.message : "The action failed.", true); }
    finally { setBusy(false); }
  };
  const submitDecision = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!selected) return;
    const form = new FormData(event.currentTarget);
    const decision = String(form.get("decision"));
    if (queue === "verification") void act("admin.verification.decide", { caseId: selected.id, decision, reason }, "Verification case updated.");
    if (queue === "portfolio") void act("admin.portfolio.decide", { itemId: selected.id, decision, reason }, "Portfolio item updated.");
    if (queue === "reports") void act("admin.report.resolve", { caseId: selected.id, status: decision, resolution: reason }, "Report closed.");
    if (queue === "corrections") void act("admin.correction.decide", { correctionId: selected.id, decision, reason }, "Correction decided.");
    if (queue === "disputes") void act("admin.dispute.resolve", { requestId: selected.id, outcome: decision, resolution: reason, expectedVersion: Number(version) }, "Dispute resolved.");
    if (queue === "jobs") void act("admin.job.requeue", { jobId: Number(selected.id) }, "Failed job requeued.");
  };
  const rejectedVerification = queue === "verification" && selected?.status === "rejected";
  return (
    <div className="grid gap-[var(--space-4)]">
      <header>
        <Kicker>marketplace operations</Kicker>
        <h1 className="mt-1 text-3xl font-bold">Moderation queues</h1>
        <p className="mt-2 text-sm text-muted-foreground">Every decision is recorded in the audit log. Members are notified when their content or access changes.</p>
      </header>
      <nav aria-label="Moderation queues" className="flex flex-wrap gap-2">
        {(["verification", "portfolio", "reports", "disputes", "corrections", ...(isAdmin ? ["jobs" as const] : [])] as QueueName[]).map((name) => (
          <button key={name} className="pill" type="button" aria-pressed={queue === name} onClick={() => setQueue(name)}>{name}</button>
        ))}
      </nav>
      <section className="plate p-[var(--space-3)]">
        <h2 className="text-xl font-semibold">{queue}</h2>
        <ul className="mt-[var(--space-2)] flex flex-col gap-2">
          {items.map((item) => (
            <li key={String(item.id)}>
              <button className="pill" type="button" onClick={() => { setSelected(item); setVersion(String(item.version ?? 1)); }}>
                {itemLabel(queue, item)}
                {queue === "disputes" ? <StatusPill status={item.status as RequestStatus} /> : null}
              </button>
            </li>
          ))}
        </ul>
        {!items.length ? <p className="mt-[var(--space-2)] text-sm text-muted-foreground">No items in this queue.</p> : null}
      </section>
      {selected ? (
        <section className="plate grid gap-[var(--space-3)] p-[var(--space-3)]">
          <h2 className="text-xl font-semibold">Review {shortId(selected.id)}</h2>
          {queue === "verification" && selected.storagePath ? <MediaPreview bucket="verification-private" path={selected.storagePath} /> : null}
          {queue === "portfolio" && selected.storagePath ? <MediaPreview bucket="portfolio-private" path={selected.storagePath} /> : null}
          {queue === "disputes" ? (
            <label className="flex flex-col gap-1 text-sm">Expected version
              <input className={inputClass} type="number" min={1} value={version} onChange={(event) => setVersion(event.target.value)} />
            </label>
          ) : null}
          {queue === "disputes" ? <DeliverablePreviews requestId={String(selected.id)} /> : null}
          <form onSubmit={submitDecision} className="grid gap-[var(--space-3)]">
            {queue !== "jobs" ? (
              <label className="flex flex-col gap-1 text-sm">Reason or resolution
                <textarea className={inputClass} required minLength={3} maxLength={2000} rows={3} value={reason} onChange={(event) => setReason(event.target.value)} />
              </label>
            ) : null}
            {!rejectedVerification && queue !== "jobs" ? (
              <label className="flex flex-col gap-1 text-sm">Decision
                <select name="decision" className={inputClass}>
                  {queue === "reports"
                    ? <><option value="resolved">Resolved</option><option value="dismissed">Dismissed</option></>
                    : queue === "disputes"
                      ? <><option value="resume">Resume collaboration</option><option value="cancel">Cancel collaboration</option></>
                      : <><option value="approved">Approved</option><option value="rejected">Rejected</option></>}
                </select>
              </label>
            ) : null}
            {rejectedVerification ? <p className="text-sm text-muted-foreground">A rejected case is locked. Use “Reset for new evidence” so the member can submit new proof.</p> : null}
            <button className="pill self-start" type="submit" disabled={busy || rejectedVerification}>
              {busy ? "Saving…" : queue === "jobs" ? "Requeue failed job" : "Apply decision"}
            </button>
          </form>
          {queue === "verification" && selected.status === "rejected" ? (
            <button className="pill self-start" type="button" disabled={busy || reason.trim().length < 3} onClick={() => void act("admin.verification.reset", { caseId: selected.id, reason }, "Verification case reset for new evidence.")}>
              Reset for new evidence
            </button>
          ) : null}
          {queue === "reports" && selected.subjectType && TAKEDOWN_SUBJECTS.includes(selected.subjectType) ? (
            <TakedownControl subjectType={selected.subjectType} subjectId={String(selected.subjectId)} onDone={(text) => note(text)} />
          ) : null}
          {queue === "reports" && isAdmin && selected.subjectType === "request" ? (
            <GrantAccess caseId={String(selected.id)} onDone={(text) => note(text)} />
          ) : null}
        </section>
      ) : null}
      {message ? <p role={failed ? "alert" : "status"} className={`text-sm ${failed ? "text-[color:var(--hotline)]" : "text-muted-foreground"}`}>{message}</p> : null}
    </div>
  );
}

type SignedMedia = { url: string; mimeType: string; mediaKind: "image" | "video" | "pdf" | "file" };

function MediaPreview({ bucket, path }: { bucket: string; path: string }) {
  const [media, setMedia] = useState<SignedMedia | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    setMedia(null); setFailed(false);
    marketplaceApi<SignedMedia>("media.signDownload", { method: "POST", body: { bucket, path } })
      .then((result) => { if (active) setMedia(result); })
      .catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [bucket, path]);
  if (failed) return <p role="alert" className="text-sm text-[color:var(--hotline)]">Private preview unavailable.</p>;
  if (!media) return <p role="status" className="text-sm text-muted-foreground">Loading private preview…</p>;
  if (media.mediaKind === "image") return <img src={media.url} alt="Private moderation preview" className="max-h-96 w-auto rounded-md" />;
  if (media.mediaKind === "video") return <video src={media.url} controls preload="metadata" aria-label="Private moderation video" className="max-h-96 w-full rounded-md" />;
  if (media.mediaKind === "pdf") return <iframe src={media.url} title="Private moderation document" className="h-96 w-full rounded-md" />;
  return <a href={media.url} target="_blank" rel="noreferrer" className="pill self-start">Download private file</a>;
}

type Deliverable = { version: number; files: Array<{ id: string; storagePath: string; filename: string }> };

function DeliverablePreviews({ requestId }: { requestId: string }) {
  const [submissions, setSubmissions] = useState<Deliverable[] | null>(null);
  useEffect(() => {
    let active = true;
    setSubmissions(null);
    marketplaceApi<{ submissions: Deliverable[] }>(`submission.list&request_id=${encodeURIComponent(requestId)}`)
      .then((result) => { if (active) setSubmissions(result.submissions); })
      .catch(() => { if (active) setSubmissions([]); });
    return () => { active = false; };
  }, [requestId]);
  if (!submissions) return <p role="status" className="text-sm text-muted-foreground">Checking deliverable access…</p>;
  if (!submissions.length) return <p className="text-sm text-muted-foreground">No submitted deliverables, or no active deliverable grant.</p>;
  return (
    <section className="grid gap-[var(--space-2)]">
      <h3 className="text-lg font-semibold">Submitted deliverables</h3>
      {submissions.map((submission) => (
        <div key={submission.version} className="grid gap-[var(--space-2)]">
          <p className="text-sm text-muted-foreground">Version {submission.version}</p>
          {submission.files.map((file) => <MediaPreview key={file.id} bucket="deliverables-private" path={file.storagePath} />)}
        </div>
      ))}
    </section>
  );
}

type AccessGrant = { id: string; expiresAt: string };

function GrantAccess({ caseId, onDone }: { caseId: string; onDone: (note: string) => void }) {
  const [reason, setReason] = useState("");
  const [moderatorId, setModeratorId] = useState("");
  const [scope, setScope] = useState<"message" | "deliverable">("message");
  const [grant, setGrant] = useState<AccessGrant | null>(null);
  const [revokeReason, setRevokeReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return (
    <div className="grid gap-[var(--space-2)] border-t border-hairline pt-[var(--space-3)]">
      <h3 className="text-lg font-semibold">Time-limited moderator access</h3>
      <p className="text-sm text-muted-foreground">Grants one moderator read access to this collaboration for 30 minutes. Both participants are told that a moderator received access.</p>
      <form className="grid gap-[var(--space-2)]" onSubmit={async (event) => {
        event.preventDefault(); setBusy(true); setError("");
        try {
          const result = await marketplaceApi<{ grant: AccessGrant }>("admin.message.grant", { method: "POST", idempotencyKey: crypto.randomUUID(), body: { caseId, moderatorId, scope, reason, expiresInMinutes: 30 } });
          setGrant(result.grant);
          onDone("Time-limited access granted and both participants notified.");
        } catch (cause) { setError(cause instanceof Error ? cause.message : "Access could not be granted."); }
        finally { setBusy(false); }
      }}>
        <label className="flex flex-col gap-1 text-sm">Moderator user ID
          <input className={inputClass} required pattern="[0-9a-fA-F-]{36}" value={moderatorId} onChange={(event) => setModeratorId(event.target.value)} />
        </label>
        <label className="flex flex-col gap-1 text-sm">Access scope
          <select className={inputClass} value={scope} onChange={(event) => setScope(event.target.value as "message" | "deliverable")}>
            <option value="message">Messages</option>
            <option value="deliverable">Deliverables</option>
          </select>
        </label>
        <label className="flex flex-col gap-1 text-sm">Access reason
          <input className={inputClass} required minLength={3} maxLength={2000} value={reason} onChange={(event) => setReason(event.target.value)} />
        </label>
        <button className="pill self-start" type="submit" disabled={busy}>Grant 30-minute access</button>
      </form>
      {grant ? (
        <form className="grid gap-[var(--space-2)]" onSubmit={async (event) => {
          event.preventDefault(); setBusy(true); setError("");
          try {
            await marketplaceApi("admin.message.grantRevoke", { method: "POST", idempotencyKey: crypto.randomUUID(), body: { grantId: grant.id, reason: revokeReason } });
            setGrant(null); setRevokeReason("");
            onDone("Access revoked.");
          } catch (cause) { setError(cause instanceof Error ? cause.message : "Access could not be revoked."); }
          finally { setBusy(false); }
        }}>
          <p className="text-sm text-muted-foreground">Active grant expires {new Date(grant.expiresAt).toLocaleString()}.</p>
          <label className="flex flex-col gap-1 text-sm">Revocation reason
            <input className={inputClass} required minLength={3} value={revokeReason} onChange={(event) => setRevokeReason(event.target.value)} />
          </label>
          <button className="pill self-start" type="submit" disabled={busy}>Revoke access</button>
        </form>
      ) : null}
      {error ? <p role="alert" className="text-sm text-[color:var(--hotline)]">{error}</p> : null}
    </div>
  );
}

function TakedownControl({ subjectType, subjectId, onDone }: { subjectType: ReportSubjectType; subjectId: string; onDone: (note: string) => void }) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirming, setConfirming] = useState<"hide" | "restore" | null>(null);
  const action = subjectType === "message" ? "redact" : "hide";
  const copy = subjectType === "message"
    ? "Redacting replaces the message text for every reader with a removal notice. Restore puts the original text back."
    : `Hiding removes this ${subjectLabels[subjectType].toLowerCase()} from members right away and tells the owner. Restore returns it to its previous visibility.`;
  const run = async (takedownAction: "hide" | "redact" | "restore") => {
    if (busy) return;
    setBusy(true); setError("");
    try {
      await marketplaceApi("admin.content.takedown", { method: "POST", idempotencyKey: crypto.randomUUID(), body: { subjectType, subjectId, action: takedownAction, reason } });
      setConfirming(null);
      onDone(takedownAction === "restore" ? "Content restored." : "Content removed from members.");
    } catch (cause) { setError(cause instanceof Error ? cause.message : "The takedown could not be applied."); }
    finally { setBusy(false); }
  };
  return (
    <div className="grid gap-[var(--space-2)] border-t border-hairline pt-[var(--space-3)]">
      <h3 className="text-lg font-semibold">Content takedown</h3>
      <p className="text-sm text-muted-foreground">{copy}</p>
      <label className="flex flex-col gap-1 text-sm">Reason
        <textarea className={inputClass} required minLength={3} maxLength={2000} rows={3} value={reason} onChange={(event) => setReason(event.target.value)} />
      </label>
      {confirming ? (
        <div className="grid gap-[var(--space-2)] rounded-md border border-hairline p-[var(--space-2)]">
          <p className="text-sm text-muted-foreground">
            {confirming === "hide" ? "Confirm: hide this content now." : "Confirm: restore this content."}
          </p>
          <div className="flex gap-2">
            <button className="pill" type="button" disabled={busy} onClick={() => void run(confirming === "hide" ? action : "restore")}>Confirm</button>
            <button className="pill" type="button" onClick={() => setConfirming(null)}>Not now</button>
          </div>
        </div>
      ) : (
        <div className="flex gap-2">
          <button className="pill" type="button" disabled={busy || reason.trim().length < 3} onClick={() => setConfirming("hide")}>Hide content</button>
          <button className="pill" type="button" disabled={busy || reason.trim().length < 3} onClick={() => setConfirming("restore")}>Restore content</button>
        </div>
      )}
      {error ? <p role="alert" className="text-sm text-[color:var(--hotline)]">{error}</p> : null}
    </div>
  );
}

export default AdminPage;

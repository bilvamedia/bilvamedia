import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { marketplaceApi } from "@/marketplace/lib/api";
import { useAuth } from "@/marketplace/lib/auth";
import { StatusPill } from "@/marketplace/components/StatusPill";
import { InkEmpty, PageHead } from "@/marketplace/components/Illustrations";
import type { ReportSubjectType, RequestStatus } from "@/marketplace/types";

const inputClass = "field-input";
const selectClass = "field-input field-select";
const textareaClass = "field-input field-textarea";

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
        <h1 className="page-title">Moderation queues</h1>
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
      <PageHead
        kicker="marketplace operations"
        title="Moderation queues"
        lede="Every decision is recorded in the audit log. Members are notified when their content or access changes."
      />
      <MarketplaceStats isAdmin={isAdmin} />
      <nav aria-label="Moderation queues" className="flex flex-wrap gap-2">
        {(["verification", "portfolio", "reports", "disputes", "corrections", ...(isAdmin ? ["jobs" as const] : [])] as QueueName[]).map((name) => (
          <button key={name} className="pill" type="button" aria-pressed={queue === name} onClick={() => setQueue(name)}>{name}</button>
        ))}
      </nav>
      <section className="plate p-[var(--space-3)]">
        <h2 className="section-title">{queue}</h2>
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
        {!items.length ? (
          <InkEmpty
            className="mt-[var(--space-2)]"
            title={`Nothing in the ${queue} queue`}
            body="A case appears here the moment it needs a decision. Switch queues, or come back after the next submission."
          />
        ) : null}
      </section>
      {selected ? (
        <section className="plate grid gap-[var(--space-3)] p-[var(--space-3)]">
          <h2 className="section-title">Review {shortId(selected.id)}</h2>
          {queue === "verification" && selected.storagePath ? <MediaPreview bucket="verification-private" path={selected.storagePath} /> : null}
          {queue === "portfolio" && selected.storagePath ? <MediaPreview bucket="portfolio-private" path={selected.storagePath} /> : null}
          {queue === "disputes" ? (
            <label className="field-row"><span className="field-label">Expected version</span>
              <input className={inputClass} type="number" min={1} value={version} onChange={(event) => setVersion(event.target.value)} />
            </label>
          ) : null}
          {queue === "disputes" ? <DeliverablePreviews requestId={String(selected.id)} /> : null}
          <form onSubmit={submitDecision} className="grid gap-[var(--space-3)]">
            {queue !== "jobs" ? (
              <label className="field-row"><span className="field-label">Reason or resolution</span>
                <textarea className={textareaClass} required minLength={3} maxLength={2000} rows={3} value={reason} onChange={(event) => setReason(event.target.value)} />
              </label>
            ) : null}
            {!rejectedVerification && queue !== "jobs" ? (
              <label className="field-row"><span className="field-label">Decision</span>
                <select name="decision" className={selectClass}>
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
      {message ? <p role={failed ? "alert" : "status"} className={`text-sm ${failed ? "text-[color:var(--hotline-text)]" : "text-muted-foreground"}`}>{message}</p> : null}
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
  if (failed) return <p role="alert" className="text-sm text-[color:var(--hotline-text)]">Private preview unavailable.</p>;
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
      <h3 className="card-title">Submitted deliverables</h3>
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
      <h3 className="card-title">Time-limited moderator access</h3>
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
        <label className="field-row"><span className="field-label">Moderator user ID</span>
          <input className={inputClass} required pattern="[0-9a-fA-F-]{36}" value={moderatorId} onChange={(event) => setModeratorId(event.target.value)} />
        </label>
        <label className="field-row"><span className="field-label">Access scope</span>
          <select className={selectClass} value={scope} onChange={(event) => setScope(event.target.value as "message" | "deliverable")}>
            <option value="message">Messages</option>
            <option value="deliverable">Deliverables</option>
          </select>
        </label>
        <label className="field-row"><span className="field-label">Access reason</span>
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
          <label className="field-row"><span className="field-label">Revocation reason</span>
            <input className={inputClass} required minLength={3} value={revokeReason} onChange={(event) => setRevokeReason(event.target.value)} />
          </label>
          <button className="pill self-start" type="submit" disabled={busy}>Revoke access</button>
        </form>
      ) : null}
      {error ? <p role="alert" className="text-sm text-[color:var(--hotline-text)]">{error}</p> : null}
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
      <h3 className="card-title">Content takedown</h3>
      <p className="text-sm text-muted-foreground">{copy}</p>
      <label className="field-row"><span className="field-label">Reason</span>
        <textarea className={textareaClass} required minLength={3} maxLength={2000} rows={3} value={reason} onChange={(event) => setReason(event.target.value)} />
      </label>
      {confirming ? (
        <div className="plate ticket grid gap-[var(--space-2)] p-[var(--space-2)]">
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
      {error ? <p role="alert" className="text-sm text-[color:var(--hotline-text)]">{error}</p> : null}
    </div>
  );
}

type Stats = {
  generatedAt: string;
  members: {
    total: number; attested: number; suspended: number; deletionRequested: number;
    byVerificationStatus: { pending: number; approved: number; rejected: number };
    byRole: { member: number; moderator: number; admin: number };
  };
  growth: { last7: number; last30: number; last90: number; approvedLast30: number };
  profiles: {
    total: number; published: number; pending: number; private: number; suspended: number; available: number;
    byMode: { skillExchange: number; barter: number; paid: number };
    byRole: Array<{ role: string; count: number }>;
    byCity: Array<{ city: string; count: number }>;
  };
  verification: { total: number; pending: number; awaitingEvidence: number; approved: number; rejected: number; oldestPendingSeconds: number | null };
  briefs: {
    total: number; open: number; draft: number; closed: number; inviteOnly: number; dueWithin7Days: number;
    paidWithBudget: number; byMode: { skillExchange: number; barter: number; paid: number };
  };
  requests: {
    total: number; active: number; submitted: number; completed: number; disputed: number; awaitingSignature: number;
    byStatus: Record<string, number>;
  };
  portfolio: {
    total: number; pending: number; approved: number; rejected: number; hidden: number;
    byKind: { image: number; video: number; link: number }; profilesWithApprovedWork: number;
  };
  moderation: {
    openCases: number; reviewingCases: number; resolvedCases: number; dismissedCases: number;
    correctionsPending: number; activeMessageGrants: number; contentTakedownsActive: number;
  };
  jobs: { pending: number; running: number; failed: number; done: number; exhausted: number; byType: Record<string, number> };
  reviews: { published: number; hidden: number; averageRating: number | null; last30: number };
};

function Figure({ label, value, hint }: { label: string; value: number | string; hint?: string }) {
  return (
    <div className="grid gap-0.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-xl font-bold tabular-nums leading-none">
        {value}
        {/* A <p> anywhere inside a <dl>'s group is a definition-list violation, so the qualifier rides
            inside the <dd> where the content model allows it. */}
        {hint ? <span className="mt-1 block text-xs font-normal text-muted-foreground">{hint}</span> : null}
      </dd>
    </div>
  );
}

function StatsGroup({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="grid gap-[var(--space-2)]">
      <h3 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">{title}</h3>
      <dl className="grid grid-cols-2 gap-[var(--space-3)] sm:grid-cols-3">{children}</dl>
    </section>
  );
}

function TopList({ rows, keyName }: { rows: Array<Record<string, string | number>>; keyName: "role" | "city" }) {
  if (!rows.length) return <p className="text-sm text-muted-foreground">Nothing published yet.</p>;
  return (
    <ol className="flex flex-wrap gap-2">
      {rows.map((row) => (
        <li key={String(row[keyName])} className="pill">
          {String(row[keyName])} <span className="tabular-nums font-semibold">{String(row.count)}</span>
        </li>
      ))}
    </ol>
  );
}

// One round trip, so every figure on the panel is measured at the same instant and the tallies cannot
// disagree with each other. A failed load is announced and offers a retry rather than showing zeros,
// because a zero here reads as "no members", not as "the read failed".
function MarketplaceStats({ isAdmin }: { isAdmin: boolean }) {
  const [stats, setStats] = useState<Stats | null>(null);
  const [error, setError] = useState("");
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    let active = true;
    setError("");
    marketplaceApi<Stats>("admin.stats")
      .then((result) => { if (active) setStats(result); })
      .catch((cause) => { if (active) { setStats(null); setError(cause instanceof Error ? cause.message : "The statistics could not be loaded."); } });
    return () => { active = false; };
  }, [nonce]);
  if (error) {
    return (
      <section className="plate grid gap-[var(--space-2)] p-[var(--space-3)]">
        <h2 className="section-title">Marketplace stats</h2>
        <p role="alert" className="text-sm text-[color:var(--hotline-text)]">{error}</p>
        <button className="pill self-start" type="button" onClick={() => setNonce((n) => n + 1)}>Try again</button>
      </section>
    );
  }
  if (!stats) return <p role="status" className="plate p-[var(--space-3)] text-sm text-muted-foreground">Loading marketplace stats…</p>;
  const oldestPending = stats.verification.oldestPendingSeconds === null
    ? "nothing waiting"
    : `${Math.floor(stats.verification.oldestPendingSeconds / 3600)}h ${Math.floor((stats.verification.oldestPendingSeconds % 3600) / 60)}m`;
  return (
    <section className="plate grid gap-[var(--space-4)] p-[var(--space-3)]" aria-labelledby="marketplace-stats-heading">
      <header className="grid gap-1">
        <h2 id="marketplace-stats-heading" className="section-title">Marketplace stats</h2>
        <p className="text-sm text-muted-foreground">
          Counted {new Date(stats.generatedAt).toLocaleString()}. Refresh the page for newer numbers.
        </p>
      </header>
      <StatsGroup title="Talent">
        <Figure label="Members" value={stats.members.total} hint={`${stats.members.attested} have attested adulthood`} />
        <Figure label="Verified" value={stats.members.byVerificationStatus.approved} hint={`${stats.members.byVerificationStatus.pending} still pending`} />
        <Figure label="New in 7 days" value={stats.growth.last7} hint={`${stats.growth.last30} in 30 days`} />
        <Figure label="Suspended" value={stats.members.suspended} />
        <Figure label="Closing accounts" value={stats.members.deletionRequested} hint="Requested, not yet erased" />
        <Figure label="Moderators" value={stats.members.byRole.moderator + stats.members.byRole.admin} />
      </StatsGroup>
      <StatsGroup title="Listings">
        <Figure label="Published profiles" value={stats.profiles.published} hint={`${stats.profiles.total} created`} />
        <Figure label="Waiting on approval" value={stats.profiles.pending} hint="Needs an approved work sample" />
        <Figure label="Open to work" value={stats.profiles.available} hint="Published and available" />
        <Figure label="Work samples" value={stats.portfolio.total} hint={`${stats.portfolio.approved} approved`} />
        <Figure label="Samples to review" value={stats.portfolio.pending} />
        <Figure label="Members with approved work" value={stats.portfolio.profilesWithApprovedWork} />
      </StatsGroup>
      <div className="grid gap-[var(--space-2)]">
        <h3 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">Published talent by role</h3>
        <TopList rows={stats.profiles.byRole} keyName="role" />
        <h3 className="mt-1 text-sm font-semibold uppercase tracking-wide text-muted-foreground">Published talent by city</h3>
        <TopList rows={stats.profiles.byCity} keyName="city" />
      </div>
      <StatsGroup title="Verification queue">
        <Figure label="Cases" value={stats.verification.total} />
        <Figure label="Awaiting your decision" value={stats.verification.pending} hint={`Oldest ${oldestPending}`} />
        <Figure label="No evidence uploaded" value={stats.verification.awaitingEvidence} hint="Member started but never attached proof" />
        <Figure label="Rejected" value={stats.verification.rejected} />
      </StatsGroup>
      <StatsGroup title="Work flowing">
        <Figure label="Open briefs" value={stats.briefs.open} hint={`${stats.briefs.dueWithin7Days} due within 7 days`} />
        <Figure label="Paid briefs" value={stats.briefs.byMode.paid} hint={`${stats.briefs.paidWithBudget} with a budget set`} />
        <Figure label="Barter briefs" value={stats.briefs.byMode.barter} />
        <Figure label="Skill swaps" value={stats.briefs.byMode.skillExchange} />
        <Figure label="Active collaborations" value={stats.requests.active} hint={`${stats.requests.awaitingSignature} awaiting signature`} />
        <Figure label="Completed" value={stats.requests.completed} hint={`${stats.requests.disputed} disputed`} />
      </StatsGroup>
      <StatsGroup title="Reputation">
        <Figure label="Published reviews" value={stats.reviews.published} hint={`${stats.reviews.last30} in 30 days`} />
        <Figure label="Average rating" value={stats.reviews.averageRating ?? "—"} hint="Out of 5" />
        <Figure label="Corrections to decide" value={stats.moderation.correctionsPending} />
      </StatsGroup>
      <StatsGroup title="Safety load">
        <Figure label="Open reports" value={stats.moderation.openCases} hint={`${stats.moderation.reviewingCases} under review`} />
        <Figure label="Active takedowns" value={stats.moderation.contentTakedownsActive} />
        <Figure label="Live access grants" value={stats.moderation.activeMessageGrants} hint="Expire within 24 hours" />
      </StatsGroup>
      {isAdmin ? (
        <StatsGroup title="Background jobs">
          <Figure label="Queued" value={stats.jobs.pending} />
          <Figure label="Running" value={stats.jobs.running} />
          <Figure label="Failed" value={stats.jobs.failed} hint={`${stats.jobs.exhausted} out of retries`} />
          <Figure label="Done" value={stats.jobs.done} />
        </StatsGroup>
      ) : null}
    </section>
  );
}

export default AdminPage;

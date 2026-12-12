import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { navigate, useRoute } from "@/lib/router";
import { Kicker } from "@/components/bits";
import { InkEmpty } from "@/marketplace/components/Illustrations";
import { AgreementForm } from "@/marketplace/components/AgreementForm";
import { MessageThread } from "@/marketplace/components/MessageThread";
import { RequestTimeline, resolveParticipantName, type ParticipantNames } from "@/marketplace/components/RequestTimeline";
import { ReviewForm } from "@/marketplace/components/ReviewForm";
import { SubmissionForm } from "@/marketplace/components/SubmissionForm";
import { ApiError, marketplaceApi } from "@/marketplace/lib/api";
import { useAuth } from "@/marketplace/lib/auth";
import { formatInr, modeLabels, requestLabels } from "@/marketplace/lib/format";
import { transitionRequest, type RequestAction } from "@/marketplace/domain/requests";
import type {
  Agreement, Brief, CollaborationMode, MarketplaceRequest, Review, SessionUser, Submission, SubmissionFile, TalentProfile,
} from "@/marketplace/types";

const LIST_PATH = "/talent/requests";
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PARTICIPANT_ACTIONS: RequestAction[] = ["accept", "decline", "withdraw", "cancel", "confirm_cancel", "open_dispute"];
const CLOSED_STATUSES = new Set<MarketplaceRequest["status"]>(["completed", "declined", "withdrawn", "cancelled"]);
const buttonClass = "pill disabled:opacity-60";

function apiMessage(cause: unknown): string {
  return cause instanceof ApiError ? cause.message : "This action could not be completed. Try again.";
}

// Probes the authoritative state machine in domain/requests.ts instead of re-deriving its rules here.
function allowedActions(request: MarketplaceRequest, actor: SessionUser): RequestAction[] {
  return PARTICIPANT_ACTIONS.filter((action) => {
    try {
      transitionRequest(request, actor, action);
      return true;
    } catch {
      return false;
    }
  });
}

function modeFromAgreement(terms: Agreement["terms"] | null): CollaborationMode | null {
  if (!terms) return null;
  if (terms.skillExchange) return "skill_exchange";
  if (terms.barter) return "barter";
  if (terms.paid) return "paid";
  return null;
}

function transitionNotice(action: RequestAction, status: MarketplaceRequest["status"], cancellationPending?: boolean): string {
  if (action === "cancel" && cancellationPending) return "Cancellation requested. Your collaborator must confirm it.";
  if (action === "open_dispute") return "Dispute opened. A moderator will review the collaboration.";
  return requestLabels[status];
}

function AgreementSummary({ agreement }: { agreement: Agreement }) {
  const { terms } = agreement;
  return (
    <section className="plate p-[var(--space-3)] text-sm">
      <h2 className="card-title">Agreement version {agreement.version}</h2>
      <p className="mt-1 text-muted-foreground">
        {agreement.status === "signed" ? "Signed by both participants." : agreement.status === "superseded" ? "Superseded by newer terms." : "Awaiting both signatures."}
      </p>
      {terms.deliverables.length > 0 ? (
        <div className="mt-2">
          <h3 className="text-muted-foreground">Deliverables</h3>
          <ul className="ml-4 list-disc">{terms.deliverables.map((item) => <li key={item}>{item}</li>)}</ul>
        </div>
      ) : null}
      <div className="mt-2">
        <h3 className="text-muted-foreground">Deadlines</h3>
        <ul className="ml-4 list-disc">{terms.deadlines.map((item) => <li key={item}>{item}</li>)}</ul>
      </div>
      <p className="mt-2"><span className="text-muted-foreground">Revisions allowed:</span> {terms.revisionLimit}</p>
      <p className="mt-1"><span className="text-muted-foreground">Usage rights:</span> {terms.usageRights}</p>
      <p className="mt-1"><span className="text-muted-foreground">Attribution:</span> {terms.attribution}</p>
      <p className="mt-1"><span className="text-muted-foreground">Cancellation terms:</span> {terms.cancellationTerms}</p>
      {terms.paid ? (
        <div className="mt-2">
          <p><span className="text-muted-foreground">Agreed amount:</span> {formatInr(terms.paid.amount)}</p>
          <p><span className="text-muted-foreground">Payment channel:</span> {terms.paid.paymentChannel}</p>
          <ul className="ml-4 list-disc">{terms.paid.milestones.map((item) => <li key={item}>{item}</li>)}</ul>
          <p className="text-muted-foreground">Settlement happens outside Takeok.</p>
        </div>
      ) : null}
      {terms.barter ? (
        <div className="mt-2">
          <p className="text-muted-foreground">Reciprocal deliverables</p>
          <p>{terms.barter.senderDeliverable}</p>
          <p>{terms.barter.recipientDeliverable}</p>
        </div>
      ) : null}
      {terms.skillExchange ? (
        <div className="mt-2">
          <p><span className="text-muted-foreground">Learning objective:</span> {terms.skillExchange.learningObjective}</p>
          <p><span className="text-muted-foreground">Time commitment:</span> {terms.skillExchange.timeCommitment}</p>
          <p><span className="text-muted-foreground">Feedback format:</span> {terms.skillExchange.feedbackFormat}</p>
        </div>
      ) : null}
    </section>
  );
}

export default function Requests() {
  const { user } = useAuth();
  const route = useRoute();
  const [requests, setRequests] = useState<MarketplaceRequest[]>([]);
  const [tab, setTab] = useState<"received" | "sent">("received");
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState("");
  const [names, setNames] = useState<ParticipantNames>({});
  const [detail, setDetail] = useState<MarketplaceRequest | null>(null);
  const [brief, setBrief] = useState<Brief | null>(null);
  const [agreement, setAgreement] = useState<Agreement | null>(null);
  const [submissions, setSubmissions] = useState<Submission[]>([]);
  const [myReview, setMyReview] = useState<Review | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [amending, setAmending] = useState(false);
  const [revision, setRevision] = useState(0);

  const selectedId = route.path.startsWith(`${LIST_PATH}/`) ? route.path.slice(LIST_PATH.length + 1) : "";
  const activeId = uuidPattern.test(selectedId) ? selectedId : "";

  useEffect(() => {
    let active = true;
    setListLoading(true);
    marketplaceApi<{ requests: MarketplaceRequest[] }>("request.list")
      .then((result) => { if (active) { setRequests(result.requests); setListError(""); } })
      .catch((cause) => { if (active) setListError(apiMessage(cause)); })
      .finally(() => { if (active) setListLoading(false); });
    return () => { active = false; };
  }, [revision]);

  useEffect(() => {
    let active = true;
    const map: ParticipantNames = {};
    // Profile data is the only source of a collaborator label, so unresolved ids keep a role label
    // rather than a UUID.
    void Promise.allSettled([
      marketplaceApi<{ profile: TalentProfile | null }>("profile.me"),
      marketplaceApi<{ profiles: TalentProfile[] }>("profile.list"),
    ]).then(([mine, listed]) => {
      if (mine.status === "fulfilled" && mine.value.profile) map[mine.value.profile.userId] = mine.value.profile.headline;
      if (listed.status === "fulfilled") for (const profile of listed.value.profiles) map[profile.userId] = profile.headline;
      if (active) setNames((current) => ({ ...map, ...current }));
    });
    return () => { active = false; };
  }, []);

  // Opening another request replaces six pieces of detail state at once, so a response for the request
  // the member left has to be dropped whole: a late brief.get used to repaint the panel with the
  // previous collaboration's title, terms and submissions. Same monotonic counter as Admin.tsx:70.
  const detailGeneration = useRef(0);

  const loadDetail = useCallback(async (id: string) => {
    const mine = ++detailGeneration.current;
    const fresh = () => mine === detailGeneration.current;
    setDetailLoading(true);
    setDetailError("");
    setAmending(false);
    setAgreement(null);
    setSubmissions([]);
    setMyReview(null);
    setBrief(null);
    try {
      const loaded = (await marketplaceApi<{ request: MarketplaceRequest }>(`request.get&request_id=${id}`)).request;
      if (!fresh()) return;
      setDetail(loaded);
      const [agreementResult, submissionResult, briefResult, reviewResult] = await Promise.allSettled([
        marketplaceApi<{ agreement: Agreement | null }>(`agreement.get&request_id=${id}`),
        marketplaceApi<{ submissions: Submission[] }>(`submission.list&request_id=${id}`),
        marketplaceApi<{ brief: Brief }>(`brief.get&brief_id=${loaded.briefId}`),
        marketplaceApi<{ reviews: Review[] }>("review.mine"),
      ]);
      if (!fresh()) return;
      setAgreement(agreementResult.status === "fulfilled" ? agreementResult.value.agreement : null);
      setSubmissions(submissionResult.status === "fulfilled" ? submissionResult.value.submissions : []);
      setBrief(briefResult.status === "fulfilled" ? briefResult.value.brief : null);
      setMyReview(reviewResult.status === "fulfilled"
        ? reviewResult.value.reviews.find((item) => item.requestId === id) ?? null
        : null);
    } catch (cause) {
      if (!fresh()) return;
      setDetail(null);
      setDetailError(apiMessage(cause));
    } finally {
      if (fresh()) setDetailLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!activeId) {
      // Returning to the inbox has to retire the in-flight load too, or its response repaints the
      // detail column that the route just removed.
      detailGeneration.current += 1;
      setDetail(null);
      return;
    }
    void loadDetail(activeId);
  }, [activeId, loadDetail, revision]);

  // A notice reports the action just taken, so it must outlive the refresh that action triggers and
  // clear only when a different request is opened.
  useEffect(() => {
    setNotice("");
  }, [activeId]);

  const inbox = useMemo(() => {
    if (!user) return [];
    return requests.filter((item) => (tab === "received" ? item.recipientUserId === user.id : item.senderId === user.id));
  }, [requests, tab, user]);

  const onAgreementSettled = useCallback((agreementValue: Agreement, requestVersion: number) => {
    setAgreement(agreementValue);
    setDetail((current) => (current ? { ...current, version: requestVersion } : current));
    setNotice(agreementValue.status === "signed" ? "Both signatures are in. The collaboration is active." : "Recorded. Your collaborator still needs to sign.");
    setAmending(false);
    setRevision((value) => value + 1);
  }, []);

  const onSubmitted = useCallback((submission: Submission, requestVersion: number) => {
    setSubmissions((current) => [submission, ...current.filter((item) => item.id !== submission.id)]);
    setDetail((current) => (current ? { ...current, version: requestVersion } : current));
    setNotice("Submission recorded.");
    setRevision((value) => value + 1);
  }, []);

  const runTransition = async (action: RequestAction) => {
    if (!detail) return;
    setBusy(action);
    setDetailError("");
    setNotice("");
    try {
      const result = await marketplaceApi<{ request: MarketplaceRequest; cancellationPending?: boolean }>("request.transition", {
        method: "POST",
        idempotencyKey: crypto.randomUUID(),
        body: { requestId: detail.id, action, expectedVersion: detail.version },
      });
      setDetail(result.request);
      setNotice(transitionNotice(action, result.request.status, result.cancellationPending));
      setRevision((value) => value + 1);
    } catch (cause) {
      setDetailError(apiMessage(cause));
      if (cause instanceof ApiError && cause.code === "version_conflict") void loadDetail(detail.id);
    } finally {
      setBusy(null);
    }
  };

  const runComplete = async () => {
    if (!detail) return;
    setBusy("complete");
    setDetailError("");
    setNotice("");
    try {
      const result = await marketplaceApi<{ request: MarketplaceRequest; awaitingOwnerConfirmation?: boolean }>("request.complete", {
        method: "POST",
        idempotencyKey: crypto.randomUUID(),
        body: { requestId: detail.id, expectedVersion: detail.version },
      });
      setDetail(result.request);
      setNotice(result.awaitingOwnerConfirmation ? "You confirmed the final work. The brief owner confirms completion." : "Collaboration completed.");
      setRevision((value) => value + 1);
    } catch (cause) {
      setDetailError(apiMessage(cause));
      if (cause instanceof ApiError && cause.code === "version_conflict") void loadDetail(detail.id);
    } finally {
      setBusy(null);
    }
  };

  const downloadFile = async (file: SubmissionFile) => {
    setBusy(`download-${file.id}`);
    setDetailError("");
    try {
      const result = await marketplaceApi<{ url: string }>("media.signDownload", {
        method: "POST",
        body: { bucket: "deliverables-private", path: file.storagePath },
      });
      window.open(result.url, "_blank", "noopener,noreferrer");
    } catch (cause) {
      setDetailError(apiMessage(cause));
    } finally {
      setBusy(null);
    }
  };

  if (!user) return <p className="plate p-[var(--space-4)]">Sign in to see your requests.</p>;

  const isSender = detail ? detail.senderId === user.id : false;
  const mode = detail ? (brief?.collaborationMode ?? modeFromAgreement(agreement?.terms ?? null)) : null;
  const mySignature = detail && agreement
    ? (isSender ? agreement.senderSignedAt : agreement.recipientSignedAt)
    : null;
  const liveSubmission = submissions.find((item) => !item.replacedAt) ?? null;
  const revisionLimit = agreement?.terms.revisionLimit ?? 0;
  const canReplace = Boolean(
    detail && !isSender && detail.status === "submitted" && liveSubmission
    && liveSubmission.version <= revisionLimit && !detail.cancellationRequestedBy && !detail.completionConfirmedBy,
  );
  const providerConfirms = Boolean(detail && !isSender && detail.status === "submitted" && !detail.completionConfirmedBy && !detail.cancellationRequestedBy);
  const ownerConfirms = Boolean(detail && isSender && detail.status === "submitted" && detail.completionConfirmedBy === detail.recipientUserId);
  const actions = detail ? allowedActions(detail, user) : [];

  return (
    <div className="grid gap-[var(--space-4)] lg:grid-cols-[0.85fr_1.15fr]">
      <section className="plate p-[var(--space-3)]">
        <Kicker>collaborations</Kicker>
        <h1 className="mt-1 page-title">Requests</h1>
        <div className="mt-[var(--space-2)] flex gap-2" role="tablist" aria-label="Request inbox">
          <button type="button" role="tab" aria-selected={tab === "received"} className={buttonClass} onClick={() => setTab("received")}>Received</button>
          <button type="button" role="tab" aria-selected={tab === "sent"} className={buttonClass} onClick={() => setTab("sent")}>Sent</button>
        </div>
        {listLoading ? <p className="mt-3 text-sm text-muted-foreground">Loading your requests…</p> : null}
        {listError ? <p role="alert" className="mt-3 text-sm text-muted-foreground">{listError}</p> : null}
        {!listLoading && !listError && inbox.length === 0 ? (
          <p className="mt-3 text-sm text-muted-foreground">No {tab} requests yet.</p>
        ) : null}
        <ul className="mt-3 grid gap-2">
          {inbox.map((item) => {
            const counterpartId = tab === "received" ? item.senderId : item.recipientUserId;
            const counterpart = resolveParticipantName(
              counterpartId, user.id, names, tab === "received" ? "Brief owner" : "Provider",
            );
            return (
              <li key={item.id}>
                <button
                  type="button"
                  className="pill w-full justify-between"
                  aria-current={item.id === activeId ? "true" : undefined}
                  onClick={() => navigate(`${LIST_PATH}/${item.id}`)}
                >
                  <span className="truncate">{counterpart}</span>
                  <span className="text-xs text-muted-foreground">{requestLabels[item.status]}</span>
                </button>
              </li>
            );
          })}
        </ul>
      </section>

      <div className="grid gap-[var(--space-3)]">
        {!activeId ? (
          <InkEmpty
            title="Select a request"
            body="Nothing is open on the right yet. Pick one from your inbox to read the messages, sign the agreement, and move the work forward."
          />
        ) : null}
        {activeId && detailLoading ? <section className="plate p-[var(--space-3)] text-sm text-muted-foreground">Loading this request…</section> : null}
        {activeId && !detailLoading && !detail ? (
          <section className="plate p-[var(--space-3)]">
            <h2 className="card-title">Request unavailable</h2>
            {detailError ? <p role="alert" className="mt-1 text-sm text-muted-foreground">{detailError}</p> : null}
          </section>
        ) : null}
        {detail ? (
          <>
            <section className="plate p-[var(--space-3)]">
              <Kicker>{brief ? modeLabels[brief.collaborationMode] : mode ? modeLabels[mode] : "collaboration"}</Kicker>
              <h2 className="mt-1 section-title break-words">{brief ? brief.title : "Collaboration"}</h2>
              {brief && brief.budgetMin !== null ? (
                <p className="mt-1 text-sm">
                  {formatInr(brief.budgetMin)}
                  {brief.budgetMax !== null && brief.budgetMax !== brief.budgetMin ? ` – ${formatInr(brief.budgetMax)}` : ""}
                  <span className="text-muted-foreground"> · settled outside Takeok</span>
                </p>
              ) : null}
              {!brief ? <p className="mt-1 text-sm text-muted-foreground">The original brief is no longer readable; the signed terms below still apply.</p> : null}
            </section>
            <RequestTimeline request={detail} actorId={user.id} names={names} />
            {actions.length > 0 ? (
              <section className="plate flex flex-wrap gap-2 p-[var(--space-3)]">
                {actions.includes("accept") ? <button type="button" className={buttonClass} disabled={busy !== null} onClick={() => void runTransition("accept")}>Accept request</button> : null}
                {actions.includes("decline") ? <button type="button" className={buttonClass} disabled={busy !== null} onClick={() => void runTransition("decline")}>Decline request</button> : null}
                {actions.includes("withdraw") ? <button type="button" className={buttonClass} disabled={busy !== null} onClick={() => void runTransition("withdraw")}>Withdraw request</button> : null}
                {actions.includes("cancel") ? (
                  <button
                    type="button"
                    className={buttonClass}
                    disabled={busy !== null}
                    onClick={() => {
                      const twoStep = detail.status === "active";
                      if (window.confirm(twoStep ? "Ask your collaborator to confirm cancellation of this active collaboration?" : "Cancel this collaboration now? This cannot be undone.")) void runTransition("cancel");
                    }}
                  >
                    {detail.status === "active" ? "Request cancellation" : "Cancel collaboration"}
                  </button>
                ) : null}
                {actions.includes("confirm_cancel") ? (
                  <button
                    type="button"
                    className={buttonClass}
                    disabled={busy !== null}
                    onClick={() => {
                      if (window.confirm("Confirm cancellation and close this collaboration? This cannot be undone.")) void runTransition("confirm_cancel");
                    }}
                  >
                    Confirm cancellation
                  </button>
                ) : null}
                {actions.includes("open_dispute") ? (
                  <button
                    type="button"
                    className={buttonClass}
                    disabled={busy !== null}
                    onClick={() => {
                      if (window.confirm("Open a dispute? A moderator will be given access to this collaboration.")) void runTransition("open_dispute");
                    }}
                  >
                    Open dispute
                  </button>
                ) : null}
              </section>
            ) : null}
            {notice ? <p role="status" className="plate p-[var(--space-2)] text-sm">{notice}</p> : null}
            {detailError ? <p role="alert" className="plate p-[var(--space-2)] text-sm text-muted-foreground">{detailError}</p> : null}
            {detail.cancellationRequestedBy ? (
              <p className="plate p-[var(--space-2)] text-sm text-muted-foreground">
                Cancellation requested by {resolveParticipantName(detail.cancellationRequestedBy, user.id, names)}. The collaboration stays active until the other participant confirms.
              </p>
            ) : null}
            {agreement ? <AgreementSummary agreement={agreement} /> : null}
            {detail.status === "agreement_pending" && mode ? (
              mySignature ? (
                <p className="plate p-[var(--space-3)] text-sm">You signed agreement version {agreement?.version}. Waiting for your collaborator to sign.</p>
              ) : (
                <AgreementForm
                  requestId={detail.id}
                  requestVersion={detail.version}
                  mode={mode}
                  currentTerms={agreement?.terms}
                  revisionLimitHint={brief?.revisionLimit}
                  onSigned={onAgreementSettled}
                />
              )
            ) : null}
            {detail.status === "active" && mode && !detail.cancellationRequestedBy ? (
              amending ? (
                <AgreementForm
                  requestId={detail.id}
                  requestVersion={detail.version}
                  mode={mode}
                  currentTerms={agreement?.status === "signed" ? agreement.terms : undefined}
                  revisionLimitHint={brief?.revisionLimit}
                  amend
                  onSigned={onAgreementSettled}
                />
              ) : (
                <section className="plate flex flex-wrap items-center gap-2 p-[var(--space-3)]">
                  <p className="text-sm text-muted-foreground">Terms changed? Propose an amendment — both participants must sign the new version.</p>
                  <button type="button" className={buttonClass} onClick={() => setAmending(true)}>Propose amendment</button>
                </section>
              )
            ) : null}
            {detail.status === "active" && mode && !isSender ? (
              <SubmissionForm
                requestId={detail.id}
                requestVersion={detail.version}
                mode={mode}
                onSubmit={onSubmitted}
              />
            ) : null}
            {canReplace && mode ? (
              <SubmissionForm
                requestId={detail.id}
                requestVersion={detail.version}
                mode={mode}
                replace={liveSubmission ?? undefined}
                onSubmit={onSubmitted}
              />
            ) : null}
            {submissions.length > 0 ? (
              <section className="plate p-[var(--space-3)] text-sm">
                <h2 className="section-title">Submissions</h2>
                <ul className="mt-2 grid gap-2">
                  {submissions.map((item) => (
                    <li key={item.id} className="plate p-2">
                      <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <span className="font-semibold">Version {item.version}{item.replacedAt ? " · replaced" : " · current"}</span>
                        <span className="text-xs text-muted-foreground">Agreement v{item.agreementVersion}</span>
                      </div>
                      <p className="mt-1 whitespace-pre-wrap break-words">{item.note}</p>
                      {item.files.length > 0 ? (
                        <ul className="mt-2 grid gap-1">
                          {item.files.map((file) => (
                            <li key={file.id} className="flex flex-wrap items-center justify-between gap-2">
                              <span className="break-all">{file.filename}</span>
                              <button type="button" className={buttonClass} disabled={busy === `download-${file.id}`} onClick={() => void downloadFile(file)}>Download</button>
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <p className="mt-1 text-muted-foreground">No files attached.</p>
                      )}
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
            {providerConfirms ? (
              <section className="plate flex flex-wrap items-center gap-2 p-[var(--space-3)]">
                <p className="text-sm text-muted-foreground">Confirm the final submission once the delivered work matches the agreement.</p>
                <button type="button" className={buttonClass} disabled={busy !== null} onClick={() => void runComplete()}>Confirm final submission</button>
              </section>
            ) : null}
            {ownerConfirms ? (
              <section className="plate flex flex-wrap items-center gap-2 p-[var(--space-3)]">
                <p className="text-sm text-muted-foreground">The provider confirmed completion. Confirm to close the collaboration.</p>
                <button
                  type="button"
                  className={buttonClass}
                  disabled={busy !== null}
                  onClick={() => {
                    if (window.confirm("Confirm completion and close this collaboration? You can leave a review afterwards.")) void runComplete();
                  }}
                >
                  Confirm completion
                </button>
              </section>
            ) : null}
            {detail.status === "disputed" ? (
              <p className="plate p-[var(--space-3)] text-sm text-muted-foreground">A moderator is reviewing this dispute. Messaging stays open; agreements and submissions are paused.</p>
            ) : null}
            {detail.status === "completed" ? (
              <ReviewForm
                requestId={detail.id}
                review={myReview ?? undefined}
                onSaved={(review) => {
                  setMyReview(review);
                  setNotice("Review published.");
                  // Completing the collaboration starts a detail load whose review snapshot predates this
                  // one; if it lands last it clears the form back to "Leave a review". Re-reading the
                  // request retires that load and asks the server, which now has the review.
                  setRevision((value) => value + 1);
                }}
              />
            ) : null}
            <MessageThread requestId={detail.id} userId={user.id} closed={CLOSED_STATUSES.has(detail.status)} blocked={detail.messagingBlocked ?? false} names={names} />
          </>
        ) : null}
      </div>
    </div>
  );
}

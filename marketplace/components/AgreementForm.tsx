import { useRef, useState, type FormEvent } from "react";
import { ApiError, marketplaceApi } from "@/marketplace/lib/api";
import { agreementTermsForMode } from "@/marketplace/schemas";
import { formatInr } from "@/marketplace/lib/format";
import type { Agreement, AgreementTerms, CollaborationMode } from "@/marketplace/types";

type Draft = {
  deliverables: string; deadlines: string; revisionLimit: string; usageRights: string; attribution: string; cancellationTerms: string;
  learningObjective: string; timeCommitment: string; feedbackFormat: string;
  senderDeliverable: string; recipientDeliverable: string;
  amount: string; milestones: string; paymentChannel: string;
};

const draftFromTerms = (terms: AgreementTerms): Draft => ({
  deliverables: terms.deliverables.join("\n"), deadlines: terms.deadlines.join("\n"), revisionLimit: String(terms.revisionLimit),
  usageRights: terms.usageRights, attribution: terms.attribution, cancellationTerms: terms.cancellationTerms,
  learningObjective: terms.skillExchange?.learningObjective ?? "", timeCommitment: terms.skillExchange?.timeCommitment ?? "",
  feedbackFormat: terms.skillExchange?.feedbackFormat ?? "",
  senderDeliverable: terms.barter?.senderDeliverable ?? "", recipientDeliverable: terms.barter?.recipientDeliverable ?? "",
  amount: terms.paid ? String(terms.paid.amount) : "", milestones: terms.paid?.milestones.join("\n") ?? "", paymentChannel: terms.paid?.paymentChannel ?? "",
});

const lines = (value: string) => value.split("\n").map((item) => item.trim()).filter(Boolean);
const fieldClass = "field-input";
const areaClass = "field-input field-textarea";

export function AgreementForm({ requestId, requestVersion, mode, currentTerms, revisionLimitHint, amend = false, onSigned }: {
  requestId: string;
  requestVersion: number;
  mode: CollaborationMode;
  currentTerms?: AgreementTerms;
  revisionLimitHint?: number;
  amend?: boolean;
  onSigned: (agreement: Agreement, requestVersion: number) => void;
}) {
  const [draft, setDraft] = useState<Draft>(() => currentTerms
    ? draftFromTerms(currentTerms)
    : {
        deliverables: "", deadlines: "", revisionLimit: String(revisionLimitHint ?? 0), usageRights: "", attribution: "", cancellationTerms: "",
        learningObjective: "", timeCommitment: "", feedbackFormat: "", senderDeliverable: "", recipientDeliverable: "",
        amount: "", milestones: "", paymentChannel: "",
      });
  const canEdit = amend || !currentTerms;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pendingKey = useRef<string | null>(null);
  const set = (key: keyof Draft, value: string) => { setDraft((current) => ({ ...current, [key]: value })); pendingKey.current = null; };
  const amount = Number(draft.amount);
  const moneyPreview = mode === "paid" && draft.amount.trim() && Number.isFinite(amount) && amount > 0 ? formatInr(amount) : "";

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const terms = {
        deliverables: mode === "skill_exchange" ? [] : lines(draft.deliverables),
        deadlines: lines(draft.deadlines), revisionLimit: Number(draft.revisionLimit), usageRights: draft.usageRights,
        attribution: draft.attribution, cancellationTerms: draft.cancellationTerms,
        ...(mode === "skill_exchange" ? { skillExchange: { learningObjective: draft.learningObjective, timeCommitment: draft.timeCommitment, feedbackFormat: draft.feedbackFormat, noProductionDeliverable: true as const } } : {}),
        ...(mode === "barter" ? { barter: { senderDeliverable: draft.senderDeliverable, recipientDeliverable: draft.recipientDeliverable } } : {}),
        ...(mode === "paid" ? { paid: { amount: Number(draft.amount), currency: "INR" as const, milestones: lines(draft.milestones), paymentChannel: draft.paymentChannel, settlementIsExternal: true as const } } : {}),
      };
      const validated = agreementTermsForMode(mode).parse(terms) as AgreementTerms;
      pendingKey.current ??= crypto.randomUUID();
      const result = await marketplaceApi<{ agreement: Agreement; requestVersion: number }>(amend ? "agreement.amend" : "agreement.sign", {
        method: "POST",
        idempotencyKey: pendingKey.current,
        body: { requestId, expectedVersion: requestVersion, terms: validated },
      });
      pendingKey.current = null;
      onSigned(result.agreement, result.requestVersion);
    } catch (cause) {
      setError(cause instanceof ApiError
        ? cause.message
        : "Check the terms: deliverables and deadlines are required, deadlines must be future ISO date-times, and paid amounts need at most two decimals.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="plate ticket grid gap-[var(--space-3)] p-[var(--space-3)]">
      <h2 className="card-title">{amend ? "Propose amended terms" : currentTerms ? "Review current terms" : "Agree on terms"}</h2>
      <fieldset className="grid gap-[var(--space-3)]" disabled={!canEdit}>
        {mode !== "skill_exchange" ? (
          <label className="field-row">
            <span className="field-label">Production deliverables (one per line)</span>
            <textarea className={areaClass} value={draft.deliverables} onChange={(event) => set("deliverables", event.target.value)} required />
          </label>
        ) : null}
        <label className="field-row">
          <span className="field-label">Deadlines as ISO date-times (one per line)</span>
          <textarea className={areaClass} value={draft.deadlines} placeholder="2099-12-31T18:30:00.000Z" onChange={(event) => set("deadlines", event.target.value)} required />
        </label>
        <label className="field-row">
          <span className="field-label">Revision limit</span>
          <input className={fieldClass} type="number" min="0" max="20" value={draft.revisionLimit} onChange={(event) => set("revisionLimit", event.target.value)} />
          <span className="text-xs text-muted-foreground">0 means the submitted work cannot be replaced.</span>
        </label>
        <label className="field-row">
          <span className="field-label">Usage rights</span>
          <input className={fieldClass} value={draft.usageRights} onChange={(event) => set("usageRights", event.target.value)} required />
        </label>
        <label className="field-row">
          <span className="field-label">Attribution</span>
          <input className={fieldClass} value={draft.attribution} onChange={(event) => set("attribution", event.target.value)} required />
        </label>
        <label className="field-row">
          <span className="field-label">Cancellation terms</span>
          <textarea className={areaClass} value={draft.cancellationTerms} onChange={(event) => set("cancellationTerms", event.target.value)} required />
        </label>
        {mode === "skill_exchange" ? (
          <>
            <label className="field-row">
              <span className="field-label">Learning objective</span>
              <input className={fieldClass} value={draft.learningObjective} onChange={(event) => set("learningObjective", event.target.value)} required />
            </label>
            <label className="field-row">
              <span className="field-label">Time commitment</span>
              <input className={fieldClass} value={draft.timeCommitment} onChange={(event) => set("timeCommitment", event.target.value)} required />
            </label>
            <label className="field-row">
              <span className="field-label">Feedback format</span>
              <input className={fieldClass} value={draft.feedbackFormat} onChange={(event) => set("feedbackFormat", event.target.value)} required />
            </label>
            <p className="text-sm text-muted-foreground">No production deliverable is owed.</p>
          </>
        ) : null}
        {mode === "barter" ? (
          <>
            <label className="field-row">
              <span className="field-label">Brief owner’s reciprocal deliverable</span>
              <textarea className={areaClass} value={draft.senderDeliverable} onChange={(event) => set("senderDeliverable", event.target.value)} required />
            </label>
            <label className="field-row">
              <span className="field-label">Provider’s reciprocal deliverable</span>
              <textarea className={areaClass} value={draft.recipientDeliverable} onChange={(event) => set("recipientDeliverable", event.target.value)} required />
            </label>
          </>
        ) : null}
        {mode === "paid" ? (
          <>
            <label className="field-row">
              <span className="field-label">Amount in INR</span>
              <input className={fieldClass} type="number" min="1" step="0.01" value={draft.amount} onChange={(event) => set("amount", event.target.value)} required />
              {moneyPreview ? <span className="text-xs text-muted-foreground" role="status">{moneyPreview}</span> : null}
            </label>
            <label className="field-row">
              <span className="field-label">Milestones (one per line)</span>
              <textarea className={areaClass} value={draft.milestones} onChange={(event) => set("milestones", event.target.value)} required />
            </label>
            <label className="field-row">
              <span className="field-label">External payment channel</span>
              <input className={fieldClass} value={draft.paymentChannel} onChange={(event) => set("paymentChannel", event.target.value)} required />
            </label>
            <p className="text-sm text-muted-foreground">Settlement happens outside Takeok. Takeok does not hold funds or guarantee payment.</p>
          </>
        ) : null}
      </fieldset>
      {!canEdit ? <p className="text-sm text-muted-foreground">These terms are read-only. Signing accepts the current version exactly.</p> : null}
      {error ? <p role="alert" className="text-sm text-muted-foreground">{error}</p> : null}
      <button className="pill justify-self-start" type="submit" disabled={busy}>
        {busy ? "Saving…" : amend ? "Propose amendment" : currentTerms ? "Sign current terms" : "Sign agreement"}
      </button>
    </form>
  );
}

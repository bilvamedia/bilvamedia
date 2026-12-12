import { useRef, useState, type FormEvent } from "react";
import { marketplaceApi } from "@/marketplace/lib/api";
import type { ReportSubjectType } from "@/marketplace/types";

export function ReportDialog({ subjectType, subjectId, blockedUserId, onBlocked }: {
  subjectType: ReportSubjectType; subjectId: string; blockedUserId?: string; onBlocked?: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);
  const [filed, setFiled] = useState(false);
  const [confirmBlock, setConfirmBlock] = useState(false);
  // One live region carries both outcomes, so a refusal interrupts a screen reader the way the
  // confirmation does not.
  const note = (text: string, isFailure = false) => { setFailed(isFailure); setMessage(text); };
  const reset = () => { setMessage(""); setFailed(false); setFiled(false); setConfirmBlock(false); };
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || filed) return;
    const form = new FormData(event.currentTarget);
    setBusy(true); reset();
    try {
      await marketplaceApi("report.create", { method: "POST", idempotencyKey: crypto.randomUUID(), body: {
        subjectType, subjectId, reason: String(form.get("reason") ?? ""), details: String(form.get("details") ?? ""),
      } });
      // Closing the dialog used to be the only success signal, so a report the server refused looked
      // identical to one it accepted. The confirmation names the report and stays on screen.
      setFiled(true);
      note("Report filed. A moderator will review it.");
    } catch (cause) { note(cause instanceof Error ? cause.message : "The report could not be submitted.", true); }
    finally { setBusy(false); }
  };
  const block = async () => {
    if (!blockedUserId || busy) return;
    setBusy(true); setMessage(""); setFailed(false);
    try {
      await marketplaceApi("block.create", { method: "POST", idempotencyKey: crypto.randomUUID(), body: { blockedUserId, action: "create" } });
      setConfirmBlock(false);
      onBlocked?.();
      dialog.current?.close();
    } catch (cause) { note(cause instanceof Error ? cause.message : "The account could not be blocked.", true); }
    finally { setBusy(false); }
  };
  return (
    <>
      <button className="pill" type="button" onClick={() => { reset(); dialog.current?.showModal(); }}>Report or block</button>
      <dialog ref={dialog} aria-labelledby="report-dialog-title" className="plate ticket m-auto w-[min(92vw,32rem)] p-[var(--space-3)]" onClose={reset}>
        <h2 id="report-dialog-title" className="section-title">Report a concern</h2>
        <p className="mt-1 text-sm text-muted-foreground">A moderator reviews what you send. The member you report is not told who reported it.</p>
        <form onSubmit={submit} className="mt-3 grid gap-[var(--space-3)]">
          <label className="field-row">
            <span className="field-label">Reason</span>
            <select name="reason" className="field-input field-select" required>
              <option value="misrepresentation">Misrepresentation</option>
              <option value="unsafe_content">Unsafe content</option>
              <option value="harassment">Harassment</option>
              <option value="payment_scam">Payment scam</option>
              <option value="rights_violation">Rights violation</option>
              <option value="other">Other</option>
            </select>
          </label>
          <label className="field-row">
            <span className="field-label">Details</span>
            <textarea name="details" className="field-input field-textarea" rows={4} maxLength={4000} />
          </label>
          {message ? (
            <p role={failed ? "alert" : "status"} className={`text-sm ${failed ? "text-[color:var(--hotline-text)]" : "text-muted-foreground"}`}>{message}</p>
          ) : null}
          <button className="pill self-start" type="submit" disabled={busy || filed}>{busy ? "Submitting…" : filed ? "Report filed" : "Submit report"}</button>
        </form>
        {blockedUserId ? (
          confirmBlock ? (
            <div className="plate mt-[var(--space-3)] grid gap-2 p-[var(--space-2)]">
              <p className="text-sm text-muted-foreground">Blocking hides both profiles from each other and stops new messages and requests between you. You can ask support to remove a block.</p>
              <div className="flex gap-2">
                <button className="pill" type="button" disabled={busy} onClick={() => void block()}>Confirm block</button>
                <button className="pill" type="button" onClick={() => setConfirmBlock(false)}>Keep them visible</button>
              </div>
            </div>
          ) : (
            <button className="pill mt-[var(--space-3)]" type="button" disabled={busy} onClick={() => setConfirmBlock(true)}>Block user</button>
          )
        ) : null}
        <button className="pill mt-[var(--space-3)]" type="button" onClick={() => dialog.current?.close()}>Close</button>
      </dialog>
    </>
  );
}

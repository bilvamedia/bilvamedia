import { useCallback, useEffect, useState } from "react";
import { marketplaceApi } from "@/marketplace/lib/api";
import { useAuth } from "@/marketplace/lib/auth";
import { Kicker } from "@/components/bits";
import type { PrivacyExport, SessionUser } from "@/marketplace/types";

const inputClass = "rounded-md border border-hairline bg-plate p-2 text-sm";

const exportLabels: Record<PrivacyExport["status"], string> = {
  pending: "Preparing",
  running: "Preparing",
  ready: "Ready",
  failed: "Failed",
  expired: "Expired",
};

function graceEndsAt(deletionRequestedAt: string): string {
  return new Date(new Date(deletionRequestedAt).getTime() + 7 * 24 * 60 * 60 * 1000).toLocaleDateString();
}

export function PrivacyCenter() {
  const { user, refresh, signOut } = useAuth();
  const [account, setAccount] = useState<SessionUser | null>(user);
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);
  // One live region carries both outcomes, so the tone travels with the text: a refused export has to
  // reach a screen reader as an alert instead of quietly restyling a status paragraph.
  const note = (text: string, isFailure = false) => { setFailed(isFailure); setMessage(text); };
  const [exports, setExports] = useState<PrivacyExport[]>([]);
  useEffect(() => { if (user) setAccount(user); }, [user]);
  const refreshExports = useCallback(async () => {
    try {
      const result = await marketplaceApi<{ exports: PrivacyExport[] }>("privacy.exportStatus");
      setExports(result.exports);
    } catch { note("Export status is temporarily unavailable.", true); }
  }, []);
  useEffect(() => { void refreshExports(); }, [refreshExports]);
  if (!account) return null;
  const syncAccount = async () => {
    const privacy = await marketplaceApi<{ user: SessionUser }>("privacy.session");
    setAccount(privacy.user);
  };
  const run = async (action: "privacy.exportRequest" | "privacy.deletionRequest" | "privacy.deletionCancel") => {
    if (busy) return;
    setBusy(true); note("");
    try {
      await marketplaceApi(action, { method: "POST", idempotencyKey: crypto.randomUUID(), body: action === "privacy.deletionRequest" ? { confirmation } : {} });
      if (action === "privacy.deletionRequest") {
        await signOut();
        window.location.assign("/talent/auth?reason=deletion-requested");
        return;
      }
      note(action === "privacy.exportRequest" ? "Export requested. It will appear below when ready." : "Deletion cancelled. Your account stays open.");
      await syncAccount();
      await refresh().catch(() => {});
      await refreshExports();
    } catch (cause) { note(cause instanceof Error ? cause.message : "The privacy request failed.", true); }
    finally { setBusy(false); }
  };
  const download = async (exportId: string) => {
    if (busy) return;
    setBusy(true); note("");
    try {
      const result = await marketplaceApi<{ url: string }>(`privacy.exportDownload&export_id=${encodeURIComponent(exportId)}`);
      window.open(result.url, "_blank", "noopener,noreferrer");
      note("Export download opened in a new tab. The link expires in five minutes.");
    } catch (cause) { note(cause instanceof Error ? cause.message : "The export could not be downloaded.", true); }
    finally { setBusy(false); }
  };
  return (
    <div className="grid gap-[var(--space-4)]">
      <header>
        <Kicker>your account</Kicker>
        <h1 className="mt-1 text-3xl font-bold">Privacy and data</h1>
        <p className="mt-2 text-sm text-muted-foreground">Export your marketplace data or request account deletion. Open collaborations must be closed first.</p>
      </header>
      <section className="plate grid gap-[var(--space-2)] p-[var(--space-3)]">
        <h2 className="text-xl font-semibold">Account status</h2>
        {account.deletionCompletedAt ? (
          <p className="text-sm text-muted-foreground">This account is closed. Privacy controls remain available until the final data removal.</p>
        ) : account.deletionRequestedAt ? (
          <p className="text-sm text-muted-foreground">
            Deletion was requested. You can cancel from this page until {graceEndsAt(account.deletionRequestedAt)}; after that the account and its email address are closed for good.
          </p>
        ) : account.suspendedAt ? (
          <p className="text-sm text-muted-foreground">This account is suspended. Marketplace features are locked, but your privacy controls on this page stay available.</p>
        ) : (
          <p className="text-sm text-muted-foreground">Your account is active. Verification status: {account.verificationStatus}.</p>
        )}
      </section>
      <section className="plate grid gap-[var(--space-2)] p-[var(--space-3)]">
        <h2 className="text-xl font-semibold">Export data</h2>
        <p className="text-sm text-muted-foreground">The export is a JSON file with the marketplace records kept about you. Only you can download it, and the download link stops working after five minutes.</p>
        {account.deletionRequestedAt ? (
          <p className="text-sm text-muted-foreground">New exports are unavailable after deletion starts. Existing exports were expired and scheduled for removal.</p>
        ) : (
          <button className="pill self-start" type="button" disabled={busy} onClick={() => void run("privacy.exportRequest")}>Request export</button>
        )}
        {exports.map((item) => (
          <p key={item.id} className="text-sm">
            {exportLabels[item.status]} — requested {new Date(item.createdAt).toLocaleString()}
            {item.status === "ready" && item.expiresAt && new Date(item.expiresAt).getTime() > Date.now()
              ? <> <button className="pill" type="button" disabled={busy} onClick={() => void download(item.id)}>Download export</button></>
              : null}
          </p>
        ))}
        {!exports.length ? <p className="text-sm text-muted-foreground">No exports yet.</p> : null}
        <button className="pill self-start" type="button" onClick={() => void refreshExports()}>Refresh export status</button>
      </section>
      <section className="plate grid gap-[var(--space-2)] p-[var(--space-3)]">
        <h2 className="text-xl font-semibold">Delete account</h2>
        {account.deletionRequestedAt ? (
          <>
            <p className="text-sm text-muted-foreground">
              Deletion was requested on {new Date(account.deletionRequestedAt).toLocaleString()}. Nothing is removed during the seven-day window, and cancelling restores the account immediately.
            </p>
            <button className="pill self-start" type="button" disabled={busy} onClick={() => void run("privacy.deletionCancel")}>Cancel deletion</button>
          </>
        ) : account.deletionCompletedAt ? null : (
          <>
            <p className="text-sm text-muted-foreground">
              Deletion starts a seven-day cancellation window. Your profile and briefs are hidden right away, private media and exports are removed, and minimal collaboration records are kept. After the window, this cannot be undone.
            </p>
            <label className="flex flex-col gap-1 text-sm">Enter your account email to confirm
              <input className={inputClass} type="email" autoComplete="email" value={confirmation} onChange={(event) => setConfirmation(event.target.value)} />
            </label>
            <button className="pill self-start" type="button" disabled={busy || confirmation.trim().toLowerCase() !== account.email.trim().toLowerCase()} onClick={() => void run("privacy.deletionRequest")}>Request deletion</button>
          </>
        )}
      </section>
      {message ? <p role={failed ? "alert" : "status"} className={`text-sm ${failed ? "text-[color:var(--hotline-text)]" : "text-muted-foreground"}`}>{message}</p> : null}
    </div>
  );
}

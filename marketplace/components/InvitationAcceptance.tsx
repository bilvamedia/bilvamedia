import { useEffect, useState, type FormEvent } from "react";
import { Link } from "@/lib/router";
import { ApiError, marketplaceApi } from "@/marketplace/lib/api";
import { useAuth } from "@/marketplace/lib/auth";

type InvitationStatus = "issued" | "accepted" | "revoked" | "expired";
type InvitationState = {
  invited: boolean;
  invitation: { status: InvitationStatus; expiresAt: string; acceptedAt: string | null } | null;
};

const invitationLabels: Record<InvitationStatus, string> = {
  issued: "issued and waiting for you",
  accepted: "accepted",
  revoked: "revoked by the pilot team",
  expired: "expired",
};

// Marketplace failures reach the client as "code: human sentence"; only the sentence is shown.
function describeError(error: unknown, fallback: string): string {
  const message = error instanceof ApiError ? error.message.replace(/^[a-z0-9_]+:\s*/, "") : "";
  return message || fallback;
}

export function InvitationAcceptance() {
  const { user, refresh } = useAuth();
  const [token, setToken] = useState("");
  const [state, setState] = useState<InvitationState | null>(null);
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);
  const [sending, setSending] = useState(false);
  const [accepted, setAccepted] = useState(false);

  useEffect(() => {
    if (!user?.adultAttestedAt || user.invitedAt) return;
    let active = true;
    marketplaceApi<InvitationState>("invitation.status")
      .then((result) => { if (active) setState(result); })
      .catch((error: unknown) => {
        if (!active) return;
        setFailed(true);
        setMessage(describeError(error, "The invitation status could not be loaded."));
      });
    return () => { active = false; };
  }, [user?.adultAttestedAt, user?.id, user?.invitedAt]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setSending(true);
    setMessage("");
    setFailed(false);
    try {
      await marketplaceApi("invitation.accept", { method: "POST", body: { token }, idempotencyKey: crypto.randomUUID() });
      await refresh();
      setToken("");
      setAccepted(true);
    } catch (error) {
      setFailed(true);
      setMessage(describeError(error, "The invitation could not be accepted."));
    } finally {
      setSending(false);
    }
  };

  if (accepted) {
    return (
      <section className="mt-[var(--space-4)] border-t border-hairline pt-[var(--space-3)]">
        <h2 className="text-lg font-semibold">Invitation accepted</h2>
        <p className="mt-1 text-sm text-muted-foreground">You are in the pilot. The next step is adult verification.</p>
        <Link to="/talent/verify" className="pill mt-[var(--space-2)]">Continue to verification</Link>
      </section>
    );
  }

  if (!user?.adultAttestedAt || user.invitedAt) return null;

  return (
    <section className="mt-[var(--space-4)] border-t border-hairline pt-[var(--space-3)]">
      <h2 className="text-lg font-semibold">Invitation status: {state?.invitation ? invitationLabels[state.invitation.status] : "not accepted"}</h2>
      <p className="mt-1 text-sm text-muted-foreground">Enter the invitation token sent by the pilot team to unlock the exchange.</p>
      <form onSubmit={submit} className="mt-2 flex flex-wrap items-end gap-2">
        <label className="flex flex-1 flex-col gap-1 text-sm">
          Invitation token
          <input className="rounded-md border border-hairline bg-plate p-2" type="text" minLength={32} maxLength={128}
            pattern="[A-Za-z0-9_-]{32,128}" autoComplete="off" spellCheck={false}
            title="The token is 32 to 128 letters, numbers, dashes or underscores" required
            value={token} onChange={(event) => setToken(event.target.value)} />
        </label>
        <button className="pill" type="submit" disabled={sending}>{sending ? "Checking…" : "Accept invitation"}</button>
      </form>
      {message ? (
        <p role={failed ? "alert" : "status"} className={`mt-2 text-sm ${failed ? "text-[color:var(--hotline)]" : "text-muted-foreground"}`}>{message}</p>
      ) : null}
    </section>
  );
}

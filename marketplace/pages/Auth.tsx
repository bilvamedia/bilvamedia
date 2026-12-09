import { useState, type FormEvent } from "react";
import { navigate, useRoute } from "@/lib/router";
import { marketplaceApi } from "@/marketplace/lib/api";
import { useAuth } from "@/marketplace/lib/auth";
import { InvitationAcceptance } from "@/marketplace/components/InvitationAcceptance";
import { Kicker } from "@/components/bits";
import type { SessionUser } from "@/marketplace/types";

export default function Auth() {
  const { sendOtp, verifyOtp, attestAdult, user } = useAuth();
  const { params } = useRoute();
  const [email, setEmail] = useState("");
  const [token, setToken] = useState("");
  const [sent, setSent] = useState(false);
  const [adult, setAdult] = useState(false);
  const [failed, setFailed] = useState(false);
  const [message, setMessage] = useState(() =>
    params.get("reason") === "deletion-requested"
      ? "Deletion was requested. Sign in again to review or cancel it while the seven-day window is open."
      : "");

  // This paragraph is the page's only live region, so the tone travels with the text: a refusal needs
  // to interrupt a screen reader the way "Confirm that you are 18 or older" does, and a confirmation
  // must not.
  const note = (text: string, isFailure = false) => { setFailed(isFailure); setMessage(text); };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!adult) return note("Confirm that you are 18 or older to continue.", true);
    if (!sent) {
      try {
        await sendOtp(email);
      } catch (error) {
        return note(error instanceof Error ? error.message : "The code could not be sent. Try again.", true);
      }
      setSent(true);
      note("Check your email for the one-time code.");
      return;
    }
    // A rejected code and an unreachable privacy session both have to land in the same announcement:
    // unwrapping privacy.session here used to throw out of the handler and freeze the form.
    try {
      await verifyOtp(email, token);
      const privacy = await marketplaceApi<{ user: SessionUser }>("privacy.session");
      if (privacy.user.deletionRequestedAt) {
        note("Signed in with a fresh session. You can now review or cancel deletion.");
        navigate("/talent/privacy");
        return;
      }
      if (privacy.user.suspendedAt) {
        note("This account is suspended. Your privacy controls remain available.");
        navigate("/talent/privacy");
        return;
      }
      await attestAdult();
      note("Signed in. Your verification status is shown next.");
    } catch (error) {
      note(error instanceof Error ? error.message : "Sign-in could not be completed.", true);
    }
  };

  return (
    <section className="plate mx-auto max-w-xl p-[var(--space-4)]">
      <Kicker>adults only</Kicker>
      <h1 className="mt-1 text-3xl font-bold">Sign in to the exchange</h1>
      <form onSubmit={submit} className="mt-[var(--space-3)] flex flex-col gap-[var(--space-3)]">
        <label className="flex flex-col gap-1 text-sm">Email<input className="rounded-md border border-hairline bg-plate p-2" type="email" required value={email} onChange={(event) => setEmail(event.target.value)} /></label>
        {sent ? <label className="flex flex-col gap-1 text-sm">One-time code<input className="rounded-md border border-hairline bg-plate p-2" inputMode="numeric" required value={token} onChange={(event) => setToken(event.target.value)} /></label> : null}
        <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={adult} onChange={(event) => setAdult(event.target.checked)} />I confirm I am 18 or older and agree to the marketplace terms.</label>
        <button className="pill self-start" type="submit">{sent ? "Verify code" : "Email me a code"}</button>
      </form>
      {message ? <p role={failed ? "alert" : "status"} className={`mt-3 text-sm ${failed ? "text-[color:var(--hotline)]" : "text-muted-foreground"}`}>{message}</p> : null}
      {user ? <p className="mt-3 text-sm">Verification status: {user.verificationStatus}</p> : null}
      <InvitationAcceptance />
    </section>
  );
}

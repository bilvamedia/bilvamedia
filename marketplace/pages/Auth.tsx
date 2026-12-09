import { useState, type FormEvent } from "react";
import { useAuth } from "@/marketplace/lib/auth";
import { Kicker } from "@/components/bits";

export default function Auth() {
  const { sendOtp, verifyOtp, attestAdult, user } = useAuth();
  const [email, setEmail] = useState("");
  const [token, setToken] = useState("");
  const [sent, setSent] = useState(false);
  const [adult, setAdult] = useState(false);
  const [message, setMessage] = useState("");

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!adult) return setMessage("Confirm that you are 18 or older to continue.");
    if (!sent) {
      await sendOtp(email);
      setSent(true);
      setMessage("Check your email for the one-time code.");
    } else {
      await verifyOtp(email, token);
      try {
        await attestAdult();
        setMessage("Signed in. Your verification status is shown next.");
      } catch (error) {
        setMessage(error instanceof Error ? error.message : "Sign-in could not be completed.");
      }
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
      {message ? <p role="status" className="mt-3 text-sm text-muted-foreground">{message}</p> : null}
      {user ? <p className="mt-3 text-sm">Verification status: {user.verificationStatus}</p> : null}
    </section>
  );
}

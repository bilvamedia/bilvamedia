import { useState, type FormEvent } from "react";
import { ApiError, marketplacePublicApi } from "@/marketplace/lib/api";
import { Kicker } from "@/components/bits";

// Marketplace failures reach the client as "code: human sentence"; only the sentence is shown.
function describeError(error: unknown, fallback: string): string {
  const message = error instanceof ApiError ? error.message.replace(/^[a-z0-9_]+:\s*/, "") : "";
  return message || fallback;
}

export function AccessRequestForm() {
  const [email, setEmail] = useState("");
  const [role, setRole] = useState("");
  const [city, setCity] = useState("");
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);
  const [sending, setSending] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setSending(true);
    setMessage("");
    setFailed(false);
    try {
      await marketplacePublicApi<{ ok: true }>("access.request", {
        body: { requestKey: crypto.randomUUID(), email, role, city },
      });
      setMessage("Details received. We will follow up about your role.");
    } catch (error) {
      setFailed(true);
      setMessage(describeError(error, "The request could not be sent. Please try again."));
    } finally {
      setSending(false);
    }
  };

  return (
    <section className="plate p-[var(--space-4)]">
      <Kicker>join the talent list</Kicker>
      <h2 className="mt-1 text-2xl font-bold">Registration is open</h2>
      <p className="mt-2 text-sm text-muted-foreground">Sign in with your email, confirm you are 18 or older, and start your profile — no invitation needed. Send these details as well and we will follow up about your role.</p>
      <form onSubmit={submit} className="mt-[var(--space-3)] flex flex-col gap-[var(--space-3)]">
        <label className="flex flex-col gap-1 text-sm">
          Email
          <input className="rounded-md border border-hairline bg-plate p-2" type="email" maxLength={254} autoComplete="email" required
            value={email} onChange={(event) => setEmail(event.target.value)} />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          Primary role
          <input className="rounded-md border border-hairline bg-plate p-2" maxLength={80} required placeholder="Actor, script reader, filmmaker…"
            value={role} onChange={(event) => setRole(event.target.value)} />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          City
          <input className="rounded-md border border-hairline bg-plate p-2" maxLength={100} required placeholder="Mumbai"
            value={city} onChange={(event) => setCity(event.target.value)} />
        </label>
        <button className="pill self-start" type="submit" disabled={sending}>{sending ? "Sending…" : "Send my details"}</button>
      </form>
      {message ? (
        <p role={failed ? "alert" : "status"} className={`mt-3 text-sm ${failed ? "text-[color:var(--hotline-text)]" : "text-muted-foreground"}`}>{message}</p>
      ) : null}
    </section>
  );
}

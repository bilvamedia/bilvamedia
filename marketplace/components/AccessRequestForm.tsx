import { useState, type FormEvent } from "react";
import { ApiError, marketplacePublicApi } from "@/marketplace/lib/api";
import { Link } from "@/lib/router";
import { Kicker } from "@/components/bits";
import { CurtainArc, StepMark } from "@/marketplace/components/Illustrations";

// Marketplace failures reach the client as "code: human sentence"; only the sentence is shown.
function describeError(error: unknown, fallback: string): string {
  const message = error instanceof ApiError ? error.message.replace(/^[a-z0-9_]+:\s*/, "") : "";
  return message || fallback;
}

const WHY_THIS_FORM = [
  { kind: "door", text: "Signing up yourself is faster — you get a live page the same day." },
  { kind: "shield", text: "This form is only so we can follow up about your role." },
] as const;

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
    <section className="plate illo-grain ticket relative overflow-hidden p-[var(--space-4)] sm:p-[var(--space-5)]">
      <CurtainArc className="pointer-events-none absolute inset-x-0 top-0" />
      <div className="relative mt-[var(--space-3)] grid gap-x-[var(--space-5)] gap-y-[var(--space-3)] lg:grid-cols-[0.9fr_1.1fr]">
        <div>
          <Kicker>join the talent list</Kicker>
          <h2 className="mt-1 text-2xl font-bold">Registration is open</h2>
          <p className="mt-2 text-sm text-muted-foreground">
            You do not need an invitation and you do not need an agent. Create your profile, add your work,
            and a moderator puts it in search.
          </p>
          <ul className="mt-3 flex flex-col gap-2 text-sm">
            {WHY_THIS_FORM.map((line) => (
              <li key={line.text} className="illo-step">
                <StepMark kind={line.kind} />
                <span className="text-muted-foreground">{line.text}</span>
              </li>
            ))}
          </ul>
          <Link to="/talent/auth" className="pill mt-3" style={{ background: "var(--site-accent)", color: "var(--site-on-accent)" }}>
            Create your profile
          </Link>
        </div>
        <div className="ticket-stub flex flex-col gap-[var(--space-3)] pt-[var(--space-3)] lg:pt-0">
          <p className="illo-eyebrow-ink">or leave your details first</p>
          <form onSubmit={submit} className="flex flex-col gap-[var(--space-3)]">
            <label className="flex flex-col gap-1">
              <span className="field-label">Email</span>
              <input className="field-input" type="email" maxLength={254} autoComplete="email" required
                placeholder="you@example.com" value={email} onChange={(event) => setEmail(event.target.value)} />
            </label>
            <div className="grid gap-[var(--space-3)] sm:grid-cols-2">
              <label className="flex flex-col gap-1">
                <span className="field-label">Primary role</span>
                <input className="field-input" maxLength={80} required placeholder="Actor, script reader, filmmaker…"
                  value={role} onChange={(event) => setRole(event.target.value)} />
              </label>
              <label className="flex flex-col gap-1">
                <span className="field-label">City</span>
                <input className="field-input" maxLength={100} required placeholder="Mumbai"
                  value={city} onChange={(event) => setCity(event.target.value)} />
              </label>
            </div>
            <div className="flex flex-wrap items-center gap-[var(--space-3)]">
              <button className="pill" type="submit" disabled={sending}>{sending ? "Sending…" : "Send my details"}</button>
              {message ? (
                <p role={failed ? "alert" : "status"} className={`text-sm ${failed ? "text-[color:var(--hotline-text)]" : "text-muted-foreground"}`}>{message}</p>
              ) : null}
            </div>
          </form>
        </div>
      </div>
    </section>
  );
}

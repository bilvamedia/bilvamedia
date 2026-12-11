import { Link } from "@/lib/router";
import { Kicker } from "@/components/bits";
import { AccessRequestForm } from "@/marketplace/components/AccessRequestForm";

export default function Landing() {
  return (
    <div className="grid gap-[var(--space-4)] lg:grid-cols-[1.3fr_0.7fr]">
      <section className="plate p-[var(--space-5)]">
        <Kicker>verified professional exchange</Kicker>
        <h1 className="mt-2 text-4xl font-bold sm:text-5xl">Find the right creative collaborator for the work.</h1>
        <p className="mt-3 max-w-2xl text-muted-foreground">Verified actors, script readers, voice-over readers, filmmakers, and creative specialists. Start with a clear brief, compare relevant proof, and agree on the work directly.</p>
        <div className="mt-[var(--space-4)] flex flex-wrap gap-2">
          <Link to="/talent/auth" className="pill" style={{ background: "var(--site-accent)", color: "var(--site-on-accent)" }}>Create your profile</Link>
          <Link to="/talent/discover" className="pill">Browse verified talent</Link>
        </div>
      </section>
      <section className="plate p-[var(--space-4)]">
        <Kicker>how it works</Kicker>
        <ol className="mt-2 space-y-3 text-sm">
          <li>1. Verify your adult professional profile.</li>
          <li>2. Publish a structured brief or moderated work samples.</li>
          <li>3. Request, message, and sign a clear agreement.</li>
          <li>4. Submit, confirm, and leave a two-sided review.</li>
        </ol>
      </section>
      <AccessRequestForm />
    </div>
  );
}

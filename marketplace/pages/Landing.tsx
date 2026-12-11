import { Link } from "@/lib/router";
import { Kicker } from "@/components/bits";
import { AccessRequestForm } from "@/marketplace/components/AccessRequestForm";
import { SampleOneSheet } from "@/marketplace/components/Showcase";

// The nine roles the exchange is seeded with (supabase/seed.sql), so the strip names real disciplines
// rather than invented categories.
const DISCIPLINES = [
  "Actor",
  "Script reader / story analyst",
  "Voice-over reader / narrator",
  "Filmmaker",
  "Writer",
  "Director",
  "Editor",
  "Cinematographer",
  "Composer",
];

function DisciplineStrip() {
  const doubled = [...DISCIPLINES, ...DISCIPLINES];
  return (
    <section className="marquee border-y border-hairline bg-plate/70 py-[var(--space-2)]" role="region" aria-label="Disciplines on the exchange">
      <div className="marquee-track items-center">
        {doubled.map((label, index) => (
          <span key={`${label}-${index}`} className="flex items-center gap-[var(--space-3)] px-[var(--space-3)] whitespace-nowrap" aria-hidden={index >= DISCIPLINES.length}>
            <span className="font-display text-sm uppercase tracking-[0.12em]">{label}</span>
            <span className="text-[color:var(--cur-pink)]" aria-hidden>
              &#9670;
            </span>
          </span>
        ))}
      </div>
    </section>
  );
}

export default function Landing() {
  return (
    <div className="flex flex-col gap-[var(--space-4)]">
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
      </div>

      <DisciplineStrip />

      <section className="flex flex-col gap-[var(--space-2)]">
        <div className="flex flex-wrap items-end justify-between gap-2">
          <h2 className="text-2xl font-semibold">Your page, framed like the work</h2>
          <p className="max-w-xl text-sm text-muted-foreground">A one-sheet for the credits, and a frame shaped for each kind of sample: a clip, a still, a link out to the piece.</p>
        </div>
        <SampleOneSheet />
      </section>

      <AccessRequestForm />
    </div>
  );
}

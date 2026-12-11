import { Link } from "@/lib/router";
import { Kicker } from "@/components/bits";
import { AccessRequestForm } from "@/marketplace/components/AccessRequestForm";
import { SampleOneSheet } from "@/marketplace/components/Showcase";
import { CurtainArc, FrameTrio, MarqueeBoard, StarBurst, StepMark } from "@/marketplace/components/Illustrations";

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

// Every claim here is a shipped behaviour: the role count comes from the seed, moderation is the
// portfolio_items gate, and reviews are written by both sides of an agreement. Nothing invented.
const PROOF_CHIPS = [
  { kind: "star", label: "Nine disciplines" },
  { kind: "shield", label: "Samples moderated" },
  { kind: "clip", label: "Reviews both ways" },
] as const;

const STEPS = [
  { kind: "door", title: "Register with an email code", body: "No password to invent. Confirm you are 18 or older on the way in." },
  { kind: "clip", title: "Post the work", body: "Clips, stills, or a link out to the piece, with the credit line under each." },
  { kind: "shield", title: "A moderator approves it", body: "Nothing is discoverable until a person signs off on the sample and the rights." },
  { kind: "star", title: "Get requested, then review", body: "Briefs and requests arrive here. Agreements get signed, submissions confirmed, both sides rate." },
] as const;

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
      <div className="grid items-stretch gap-[var(--space-3)] lg:grid-cols-[1.12fr_0.88fr]">
        <section className="plate illo-grain relative flex flex-col justify-between gap-[var(--space-4)] overflow-hidden p-[var(--space-5)]">
          <CurtainArc className="pointer-events-none absolute inset-x-0 top-0" />
          <div className="relative mt-[var(--space-4)]">
            <Kicker>takeok talent exchange</Kicker>
            <h1 className="mt-2 text-4xl font-bold sm:text-5xl">Your reel, your credits, your next call.</h1>
            <p className="mt-3 max-w-2xl text-muted-foreground">
              Actors, voice-over readers, cinematographers, editors and composers post the work itself. Cast a
              brief from proof rather than a pitch, or put your page in front of the people booking.
            </p>
            <div className="mt-[var(--space-4)] flex flex-wrap gap-2">
              <Link to="/talent/auth" className="pill" style={{ background: "var(--site-accent)", color: "var(--site-on-accent)" }}>Create your profile</Link>
              <Link to="/talent/discover" className="pill">Browse verified talent</Link>
            </div>
          </div>
          <div className="relative flex flex-wrap items-center justify-between gap-x-[var(--space-3)] gap-y-2 lg:flex-nowrap">
            <ul className="flex flex-wrap items-center gap-x-[var(--space-3)] gap-y-2">
              {PROOF_CHIPS.map((chip) => (
                <li key={chip.label} className="flex items-center gap-2 text-sm">
                  <StepMark kind={chip.kind} />
                  {chip.label}
                </li>
              ))}
            </ul>
            <StarBurst label="moderated before it lists" />
          </div>
        </section>
        <MarqueeBoard
          line="on the marquee tonight"
          title="Now booking"
          bill={DISCIPLINES}
          sub="A one-sheet per member: the credits up top, the work in the shapes it is watched in."
        />
      </div>

      <DisciplineStrip />

      <section className="flex flex-col gap-[var(--space-3)]">
        <div className="flex flex-wrap items-end justify-between gap-2">
          <h2 className="text-2xl font-semibold">Four moves, sign-up to signed-off</h2>
          <p className="max-w-xl text-sm text-muted-foreground">The whole exchange runs on this order, and nothing skips the moderation step.</p>
        </div>
        <ol className="grid gap-[var(--space-3)] sm:grid-cols-2 xl:grid-cols-4">
          {STEPS.map((step, index) => (
            <li key={step.title} className="plate plate-hover flex flex-col gap-2 p-[var(--space-3)]">
              <div className="flex items-center gap-2">
                <StepMark kind={step.kind} />
                <span className="illo-step-no">step {index + 1}</span>
              </div>
              <h3 className="text-base font-semibold">{step.title}</h3>
              <p className="text-sm text-muted-foreground">{step.body}</p>
            </li>
          ))}
        </ol>
      </section>

      <section className="flex flex-col gap-[var(--space-2)]">
        <div className="flex flex-wrap items-end justify-between gap-2">
          <h2 className="text-2xl font-semibold">Your page, framed like the work</h2>
          <p className="max-w-xl text-sm text-muted-foreground">A one-sheet for the credits, and a frame shaped for each kind of sample: a clip, a still, a link out to the piece.</p>
        </div>
        <div className="plate flex flex-wrap items-end justify-between gap-[var(--space-4)] p-[var(--space-4)]">
          <FrameTrio />
          <p className="max-w-xs text-sm text-muted-foreground">
            The coloured edge names the medium — blue for a clip, amber for a still, pink for a page — which is
            the only place colour carries meaning here.
          </p>
        </div>
        <SampleOneSheet />
      </section>

      <AccessRequestForm />
    </div>
  );
}

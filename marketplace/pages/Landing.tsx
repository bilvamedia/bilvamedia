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
  { kind: "star", label: "Nine roles" },
  { kind: "shield", label: "Every sample moderated" },
  { kind: "clip", label: "Reviews both ways" },
] as const;

// The order people actually move through, in the words they would use: what you do, then what happens.
const STEPS = [
  {
    kind: "door",
    title: "Sign up with an email code",
    body: "We email you a code, so there is no password to invent. You confirm you are 18 or older on the way in.",
  },
  {
    kind: "clip",
    title: "Add your work",
    body: "Upload clips and stills, or link out to the piece. Credit each one with the project, your role and the year.",
  },
  {
    kind: "shield",
    title: "A moderator checks it",
    body: "A person reviews the sample and your right to post it. Until it is approved, it stays out of search.",
  },
  {
    kind: "star",
    title: "Get briefs and requests",
    body: "Casting directors and producers find your page and send work. You agree terms, deliver, and both sides leave a review.",
  },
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
            <h1 className="mt-2 text-4xl font-bold sm:text-5xl">Post your film work. Get hired from it.</h1>
            <p className="mt-3 max-w-2xl text-muted-foreground">
              One page for your reel, stills, writing and credits — for actors, voice-over artists,
              cinematographers, editors, composers and writers in India. Casting directors and producers
              search it, and every sample is checked by a person before it goes live.
            </p>
            <div className="mt-[var(--space-4)] flex flex-wrap gap-2">
              <Link to="/talent/auth" className="pill" style={{ background: "var(--site-accent)", color: "var(--site-on-accent)" }}>Create your profile</Link>
              <Link to="/talent/discover" className="pill">Browse talent</Link>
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
            <StarBurst label="no agent needed" />
          </div>
        </section>
        <MarqueeBoard
          line="who is on it"
          title="Nine film roles"
          bill={DISCIPLINES}
          sub="Pick your role when you sign up. Casters filter by role, city and language."
        />
      </div>

      <AccessRequestForm />

      <section className="flex flex-col gap-[var(--space-3)]">
        <div className="flex flex-wrap items-end justify-between gap-2">
          <h2 className="text-3xl font-bold">How it works</h2>
          <p className="max-w-xl text-sm text-muted-foreground">Four steps, in this order. Nothing reaches search until a moderator approves it.</p>
        </div>
        <ol className="grid gap-[var(--space-3)] sm:grid-cols-2 xl:grid-cols-4">
          {STEPS.map((step, index) => (
            <li key={step.title} className="plate plate-hover flex flex-col gap-2 p-[var(--space-3)]">
              <div className="flex items-center gap-2">
                <StepMark kind={step.kind} />
                <span className="illo-step-no">step {index + 1}</span>
              </div>
              <h3 className="text-lg font-semibold">{step.title}</h3>
              <p className="text-sm text-muted-foreground">{step.body}</p>
            </li>
          ))}
        </ol>
      </section>

      <DisciplineStrip />

      <section className="flex flex-col gap-[var(--space-2)]">
        <div className="flex flex-wrap items-end justify-between gap-2">
          <h2 className="text-3xl font-bold">What your profile page shows</h2>
          <p className="max-w-xl text-sm text-muted-foreground">Credits along the top, then the work itself — a clip, a still, or a link to the piece.</p>
        </div>
        <div className="plate flex flex-wrap items-end justify-between gap-[var(--space-4)] p-[var(--space-4)]">
          <FrameTrio />
          <p className="max-w-xs text-sm text-muted-foreground">
            The coloured edge tells you what kind of sample it is — blue for a clip, amber for a still, pink
            for a page.
          </p>
        </div>
        <SampleOneSheet />
      </section>
    </div>
  );
}

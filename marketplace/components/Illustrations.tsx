import { Kicker } from "@/components/bits";
import { MARQUEE_FACES, type ShowcaseFace } from "@/marketplace/lib/showcase";
import { useId, type ReactNode } from "react";

/* The illustration set for the marketing and signup surfaces. Everything here is drawn, not photographed:
   the exchange holds no portrait or poster field, so an invented face would be a lie in the middle of the
   page that asks people to be honest about their work. The shapes come from the house mark instead —
   curtain bars, lit bulbs, a sun disc, sprocket holes, a punched ticket — overprinted in the five curtain
   colours with the multiply blend that makes riso ink look like ink.

   The one exception is the marquee board's face strip, which carries the four seeded demo members' own
   sample artwork. Those files ship with the bundle because a visitor has no session to sign a real
   member's file with, and the strip says it is sample work rather than passing the pieces off as credits.

   Bulbs are CSS dot grids rather than SVG circles so they stay round at every width, and the frame uses
   two offset grids on alternating delays, which reads as a chase without a hundred animated nodes. */

type Illo = { className?: string };

const clean = (raw: string) => raw.replace(/[^a-zA-Z0-9]/g, "");

/** The valance across the top of a board: curtain swags, one bar per curtain colour. */
export function CurtainArc({ className = "" }: Illo) {
  const bars = ["var(--cur-pink)", "var(--cur-amber)", "var(--cur-green)", "var(--cur-blue)", "var(--cur-flame)"];
  const width = 100 / bars.length;
  return (
    <svg viewBox="0 0 100 26" preserveAspectRatio="none" aria-hidden focusable="false" className={`illo-arc ${className}`}>
      <g style={{ mixBlendMode: "multiply" }}>
        {bars.map((fill, index) => (
          <path
            key={fill}
            d={`M${index * width},0 H${(index + 1) * width} V16 Q${(index + 1) * width - width / 2},26 ${index * width},16 Z`}
            fill={fill}
            opacity={0.82}
          />
        ))}
      </g>
      <rect x="0" y="0" width="100" height="4.5" fill="var(--site-fg)" opacity="0.9" />
    </svg>
  );
}

/** A sun disc with rays, the device the house mark uses for a lit stage. */
export function SunDisc({ className = "" }: Illo) {
  const rays = Array.from({ length: 12 }, (_, i) => i * 30);
  return (
    <svg viewBox="0 0 120 120" aria-hidden focusable="false" className={`illo-sun ${className}`}>
      <g style={{ mixBlendMode: "multiply" }}>
        {rays.map((deg) => (
          <rect key={deg} x="58" y="6" width="4" height="22" rx="2" fill="var(--cur-amber)" transform={`rotate(${deg} 60 60)`} opacity="0.75" />
        ))}
        <circle cx="60" cy="60" r="30" fill="var(--sun)" />
        <circle cx="60" cy="60" r="30" fill="none" stroke="var(--site-fg)" strokeOpacity="0.18" strokeWidth="2" />
      </g>
    </svg>
  );
}

/** A short length of film, used as a rule under a marquee line. */
export function FilmStrip({ className = "" }: Illo) {
  const id = clean(useId());
  return (
    <svg viewBox="0 0 200 26" aria-hidden focusable="false" className={`illo-strip ${className}`}>
      <defs>
        <pattern id={`sp${id}`} width="20" height="26" patternUnits="userSpaceOnUse">
          <rect x="4" y="4" width="8" height="6" rx="1.5" fill="var(--site-bg)" opacity="0.9" />
          <rect x="4" y="16" width="8" height="6" rx="1.5" fill="var(--site-bg)" opacity="0.9" />
        </pattern>
      </defs>
      <rect x="0" y="0" width="200" height="26" rx="4" fill="var(--ink-field)" />
      <rect x="0" y="0" width="200" height="26" rx="4" fill={`url(#sp${id})`} />
      <rect x="14" y="10" width="150" height="6" rx="3" fill="var(--cur-amber)" opacity="0.85" />
    </svg>
  );
}

/** The starburst a poster puts the one fact it wants remembered in. The label is real text so it stays
    readable and selectable; only the burst is drawn. */
export function StarBurst({ label, className = "" }: Illo & { label: string }) {
  const spikes = Array.from({ length: 14 }, (_, i) => {
    const a = (i / 14) * Math.PI * 2;
    const r = i % 2 === 0 ? 50 : 38;
    return `${(50 + Math.cos(a) * r).toFixed(1)},${(50 + Math.sin(a) * r).toFixed(1)}`;
  }).join(" ");
  return (
    <span className={`illo-burst ${className}`}>
      <svg viewBox="0 0 100 100" aria-hidden focusable="false" className="illo-burst-shape">
        <polygon points={spikes} fill="var(--cur-amber)" />
        <polygon points={spikes} fill="none" stroke="var(--site-fg)" strokeOpacity="0.16" strokeWidth="1.5" />
      </svg>
      <span className="illo-burst-label">{label}</span>
    </span>
  );
}

/** The lit marquee board — the signature element of the marketing page. Frame and bulbs are decoration;
    every word is DOM text on the ink field, where cream measures about 15:1. The board bills the actual
    disciplines, which is what a marquee does, and it fills the tall ink field with something true. */
export function MarqueeBoard({ line, title, sub, bill = [], faces = MARQUEE_FACES, className = "" }: Illo & { line: string; title: string; sub: string; bill?: readonly string[]; faces?: readonly ShowcaseFace[] }) {
  const rows: string[][] = [];
  for (let i = 0; i < bill.length; i += 2) rows.push(bill.slice(i, i + 2) as string[]);
  return (
    <div className={`illo-board plate relative overflow-hidden ${className}`} style={{ background: "var(--ink-field)", borderColor: "transparent" }}>
      <span className="illo-bulbs illo-bulbs-x illo-bulb-a" aria-hidden />
      <span className="illo-bulbs illo-bulbs-x illo-bulb-b" aria-hidden />
      <span className="illo-bulbs illo-bulbs-y illo-bulb-a" aria-hidden />
      <span className="illo-bulbs illo-bulbs-y illo-bulb-b" aria-hidden />
      <SunDisc className="illo-board-sun" />
      <div className="relative flex h-full flex-col justify-between gap-[var(--space-3)] px-[var(--space-4)] py-[var(--space-5)]">
        <div className="flex min-h-0 flex-col gap-[var(--space-3)]">
          <div>
            <p className="illo-eyebrow">{line}</p>
            <p className="illo-title">{title}</p>
          </div>
          {rows.length ? (
            <ul className="illo-bill" aria-label="Disciplines on the marquee">
              {rows.map((row) => (
                <li className="illo-bill-row" key={row.join("|")}>
                  {row.map((name, at) => (
                    <span key={name} className="flex items-center gap-[var(--space-2)]">
                      {name}
                      {at < row.length - 1 ? <span className="illo-bill-dot" aria-hidden>&#9670;</span> : null}
                    </span>
                  ))}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
        {faces.length ? (
          <div className="flex min-h-0 flex-col gap-2">
            <ul className="illo-faces" aria-label="Sample members on the board">
              {faces.map((face) => (
                <li key={face.id} className="illo-face">
                  <img className="illo-face-img" src={face.src} alt={face.alt} loading="lazy" decoding="async" />
                  <span className="illo-face-name">{face.name}</span>
                  <span className="illo-face-credit">{face.credit}</span>
                </li>
              ))}
            </ul>
            <p className="illo-face-note">Sample members, showing their own work — this is what your card looks like once a moderator clears it.</p>
          </div>
        ) : null}
        <div className="flex flex-col gap-2">
          <FilmStrip className="illo-board-strip" />
          <p className="illo-sub">{sub}</p>
        </div>
      </div>
    </div>
  );
}

const STAGE_BARS = ["var(--cur-pink)", "var(--cur-amber)", "var(--cur-green)", "var(--cur-blue)"];

/** The stage door: an arched, lit doorway with the curtain bars of the house mark behind it and a pool of
    light on the floor. Used on the signup page, where the whole ask is "come in". */
export function StageDoor({ className = "" }: Illo) {
  const id = clean(useId());
  return (
    <svg viewBox="0 0 240 300" aria-hidden focusable="false" className={`illo-door ${className}`}>
      <defs>
        <clipPath id={`arch${id}`}>
          <path d="M52,268 V120 Q52,52 120,52 Q188,52 188,120 V268 Z" />
        </clipPath>
        <linearGradient id={`spill${id}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="var(--cur-amber)" stopOpacity="0.55" />
          <stop offset="1" stopColor="var(--cur-amber)" stopOpacity="0" />
        </linearGradient>
        <pattern id={`dots${id}`} width="12" height="12" patternUnits="userSpaceOnUse">
          <circle cx="6" cy="6" r="2.4" fill="var(--cur-pink)" opacity="0.35" />
        </pattern>
      </defs>
      <rect x="8" y="12" width="88" height="88" fill={`url(#dots${id})`} />
      <polygon points="60,268 180,268 224,296 16,296" fill={`url(#spill${id})`} style={{ mixBlendMode: "multiply" }} />
      <path d="M40,280 V116 Q40,40 120,40 Q200,40 200,116 V280 Z" fill="var(--ink-field)" />
      <g clipPath={`url(#arch${id})`}>
        {STAGE_BARS.map((fill, index) => (
          <rect key={fill} x={60 + index * 30} y="52" width="22" height="150" rx="11" fill={fill} opacity="0.9" />
        ))}
        <rect x="52" y="196" width="136" height="72" fill="var(--site-fg)" opacity="0.34" />
        <rect x="98" y="150" width="44" height="66" rx="6" fill="var(--sun)" opacity="0.92" />
        <circle cx="120" cy="118" r="13" fill="none" stroke="var(--site-bg)" strokeWidth="3.5" opacity="0.9" />
        <path d="M113,118 l5,6 9-12" fill="none" stroke="var(--site-bg)" strokeWidth="3.5" strokeLinecap="round" opacity="0.9" />
      </g>
      <path d="M40,280 V116 Q40,40 120,40 Q200,40 200,116 V280" fill="none" stroke="var(--site-fg)" strokeOpacity="0.5" strokeWidth="3" />
      <g fill="var(--cur-amber)">
        {[62, 92, 122, 152, 182].map((cx) => (
          <circle key={`t${cx}`} cx={cx} cy="30" r="5" />
        ))}
        {[70, 110, 150, 190, 230].map((cy) => (
          <g key={`s${cy}`}>
            <circle cx="26" cy={cy} r="4.5" />
            <circle cx="214" cy={cy} r="4.5" />
          </g>
        ))}
      </g>
    </svg>
  );
}

export type StepKind = "door" | "clip" | "shield" | "star";

/** The four marks the step lists are built from. Ink carries the shape, one curtain colour carries the
    accent, and the pair is chosen so the mark still reads at 28px on a phone. */
export function StepMark({ kind, className = "" }: Illo & { kind: StepKind }) {
  const shapes: Record<StepKind, ReactNode> = {
    door: (
      <>
        <path d="M9,25 V11 Q9,4 16,4 Q23,4 23,11 V25 Z" fill="var(--ink-field)" />
        <circle cx="16" cy="15" r="2.4" fill="var(--cur-amber)" />
        <rect x="6" y="24" width="20" height="3" rx="1.5" fill="var(--cur-blue)" opacity="0.85" />
      </>
    ),
    clip: (
      <>
        <rect x="4" y="12" width="24" height="15" rx="3" fill="var(--ink-field)" />
        <path d="M4,10 L28,6 L28,11 L4,14 Z" fill="var(--cur-pink)" />
        <path d="M15,16 l6,3.5 -6,3.5 Z" fill="var(--site-bg)" />
      </>
    ),
    shield: (
      <>
        <path d="M16,3 L27,7 V16 Q27,24 16,29 Q5,24 5,16 V7 Z" fill="var(--ink-field)" />
        <path d="M11,16 l4,4 7-9" fill="none" stroke="var(--cur-green)" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
      </>
    ),
    star: (
      <>
        <path d="M16,3 l4,9 10,1 -7.5,7 2,10 -8.5,-5 -8.5,5 2,-10 -7.5,-7 10,-1 Z" fill="var(--cur-amber)" />
        <path d="M16,9 l2.4,5.2 5.6.6 -4.2,3.9 1.2,5.6 -5,-2.8 -5,2.8 1.2,-5.6 -4.2,-3.9 5.6,-.6 Z" fill="var(--ink-field)" opacity="0.9" />
      </>
    ),
  };
  return (
    <svg viewBox="0 0 32 32" aria-hidden focusable="false" className={`step-mark ${className}`}>
      <g style={{ mixBlendMode: "multiply" }}>{shapes[kind]}</g>
    </svg>
  );
}

/** The three shapes work is watched in, drawn the way the frames render them: letterbox, print, page. The
    curtain edge matches the one used in the real rail, so the promise and the product agree. */
export function FrameTrio({ className = "" }: Illo) {
  const shapes = [
    { key: "reel", edge: "var(--cur-blue)", label: "A clip", body: "plays letterboxed, right here." },
    { key: "still", edge: "var(--cur-amber)", label: "A still", body: "keeps its 3:2 shape." },
    { key: "read", edge: "var(--cur-pink)", label: "A link", body: "opens the piece where it lives." },
  ] as const;
  return (
    <ul className={`illo-trio flex flex-wrap items-end gap-[var(--space-3)] ${className}`}>
      {shapes.map((shape) => (
        <li key={shape.key} className="illo-trio-item flex min-w-0 flex-col gap-2">
          <svg viewBox="0 0 120 84" aria-hidden focusable="false" className={`illo-frame illo-frame-${shape.key}`}>
            <rect x="0" y="0" width="120" height="84" rx="8" fill="var(--ink-field)" />
            <rect x="0" y="0" width="5" height="84" rx="2.5" fill={shape.edge} />
            {shape.key === "reel" ? (
              <>
                <rect x="10" y="4" width="106" height="7" rx="3.5" fill="var(--site-fg)" opacity="0.55" />
                <rect x="10" y="73" width="106" height="7" rx="3.5" fill="var(--site-fg)" opacity="0.55" />
                <circle cx="62" cy="42" r="15" fill="var(--cur-amber)" />
                <path d="M57,35 l12,7 -12,7 Z" fill="var(--site-fg)" />
              </>
            ) : null}
            {shape.key === "still" ? (
              <>
                <circle cx="88" cy="26" r="10" fill="var(--sun)" />
                <path d="M10,70 L42,40 L64,58 L84,42 L112,70 Z" fill="var(--cur-green)" opacity="0.9" />
                <path d="M10,70 L36,52 L60,70 Z" fill="var(--cur-blue)" opacity="0.85" />
              </>
            ) : null}
            {shape.key === "read" ? (
              <>
                <rect x="14" y="14" width="70" height="7" rx="3.5" fill="var(--site-bg)" opacity="0.92" />
                <rect x="14" y="28" width="92" height="5" rx="2.5" fill="var(--site-bg)" opacity="0.5" />
                <rect x="14" y="38" width="84" height="5" rx="2.5" fill="var(--site-bg)" opacity="0.5" />
                <rect x="14" y="48" width="92" height="5" rx="2.5" fill="var(--site-bg)" opacity="0.5" />
                <rect x="14" y="62" width="40" height="10" rx="5" fill="var(--cur-pink)" />
              </>
            ) : null}
          </svg>
          <p className="illo-trio-caption text-sm">
            <strong className="font-display">{shape.label}</strong> {shape.body}
          </p>
        </li>
      ))}
    </ul>
  );
}

/** The curtain reduced to its edge: the band that opens and closes every working page. */
export function CurtainBand({ className = "" }: Illo) {
  return <div className={`curtain-band ${className}`} aria-hidden />;
}

/** Page chrome for the signed-in surfaces — the same eyebrow, display title and lede the marketing pages
 *  print, at queue-page scale, with an optional action slot opposite the title. */
export function PageHead({ kicker, title, lede, action, heading = "h1" }: {
  kicker: string;
  title: string;
  lede?: string;
  action?: ReactNode;
  heading?: "h1" | "h2";
}) {
  const Tag = heading;
  return (
    <header className="flex flex-wrap items-end justify-between gap-x-[var(--space-4)] gap-y-[var(--space-3)]">
      <div className="min-w-0">
        <Kicker>{kicker}</Kicker>
        <Tag className="page-title mt-1">{title}</Tag>
        {lede ? <p className="page-lede mt-2">{lede}</p> : null}
      </div>
      {action ? <div className="flex flex-wrap items-center gap-2">{action}</div> : null}
    </header>
  );
}

/** An empty queue drawn as the board it belongs to, so "nothing here yet" reads as a stage before the
 *  show rather than a page that failed to load. */
export function InkEmpty({ title, body, action, className = "", heading = "p" }: {
  title: string;
  body: string;
  action?: ReactNode;
  className?: string;
  heading?: "h1" | "h2" | "p";
}) {
  const Tag = heading;
  return (
    <div className={`illo-ink illo-grain flex flex-col items-start gap-2 p-[var(--space-4)] ${className}`}>
      <SunDisc className="illo-board-sun" />
      <Tag className="illo-ink-title relative">{title}</Tag>
      <p className="illo-ink-body relative">{body}</p>
      {action ? <div className="relative">{action}</div> : null}
    </div>
  );
}

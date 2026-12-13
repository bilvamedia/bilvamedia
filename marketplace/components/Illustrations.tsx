import { FilmStrip, SunDisc } from "@/components/illustrations";
import { MARQUEE_FACES, type ShowcaseFace } from "@/marketplace/lib/showcase";

/* The lit marquee board — the signature element of the marketing page. Frame and bulbs are decoration;
   every word is DOM text on the ink field, where cream measures about 15:1. The board bills the actual
   disciplines, which is what a marquee does, and it fills the tall ink field with something true.

   It lives here rather than with the shared house primitives because the face strip carries the seeded
   demo members' own sample artwork. Those files ship with the bundle because a visitor has no session to
   sign a real member's file with, and the strip says it is sample work rather than passing the pieces off
   as credits. */

type Illo = { className?: string };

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

import { Link } from "@/lib/router";
import type { Brief } from "@/marketplace/types";
import { formatInr, modeLabels } from "@/marketplace/lib/format";

export function BriefCard({ brief }: { brief: Brief }) {
  return (
    <article className="plate plate-hover flex min-w-0 flex-col gap-2 p-[var(--space-3)]">
      <p className="kicker flex flex-wrap items-center gap-x-2">
        <span>{modeLabels[brief.collaborationMode]}</span>
        <span aria-hidden>·</span>
        <span>{brief.city}</span>
        {brief.remote ? (
          <>
            <span aria-hidden>·</span>
            <span>Remote</span>
          </>
        ) : null}
      </p>
      <h2 className="clamp-two text-xl font-semibold">{brief.title}</h2>
      <p className="clamp-two text-sm text-muted-foreground">{brief.description}</p>
      {brief.collaborationMode === "paid" && brief.budgetMin !== null && brief.budgetMax !== null ? (
        <p className="text-sm font-semibold">{formatInr(brief.budgetMin)}–{formatInr(brief.budgetMax)}</p>
      ) : null}
      {brief.collaborationMode === "barter" && brief.reciprocalDeliverable ? (
        <p className="clamp-two text-sm text-muted-foreground">In exchange for: {brief.reciprocalDeliverable}</p>
      ) : null}
      <p className="flex flex-wrap items-center gap-2">
        {brief.visibility === "invite_only" ? <span className="pill">Invite only</span> : null}
        {brief.languages.length ? <span className="text-xs text-[color:var(--site-accent-text)]">{brief.languages.join(" / ")}</span> : null}
      </p>
      <Link to={`/talent/briefs/${encodeURIComponent(brief.id)}`} className="pill mt-auto self-start">Open brief</Link>
    </article>
  );
}

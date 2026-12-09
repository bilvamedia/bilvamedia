import { Link } from "@/lib/router";
import type { TalentProfile } from "@/marketplace/types";
import { modeLabels } from "@/marketplace/lib/format";

const availabilityLabels: Record<TalentProfile["availabilityStatus"], string> = {
  available: "Available",
  limited: "Limited availability",
  unavailable: "Unavailable",
};

export function ProfileCard({ profile }: { profile: TalentProfile }) {
  return (
    <article className="plate plate-hover flex min-w-0 flex-col gap-2 p-[var(--space-3)]">
      <p className="kicker flex flex-wrap items-center gap-x-2">
        <span>{profile.city}</span>
        {profile.languages.length ? (
          <>
            <span aria-hidden>·</span>
            <span>{profile.languages.join(" / ")}</span>
          </>
        ) : null}
      </p>
      <h2 className="clamp-two text-xl font-semibold">{profile.headline || profile.slug}</h2>
      <p className="clamp-two text-sm text-muted-foreground">{profile.bio}</p>
      <p className="flex flex-wrap items-center gap-2">
        <span className="pill">{availabilityLabels[profile.availabilityStatus]}</span>
        {profile.collaborationModes.length ? (
          <span className="text-xs text-[color:var(--site-accent-text)]">
            {profile.collaborationModes.map((mode) => modeLabels[mode]).join(" · ")}
          </span>
        ) : null}
      </p>
      <Link to={`/talent/profile/${profile.id}`} className="pill mt-auto self-start">View profile</Link>
    </article>
  );
}

import { Link } from "@/lib/router";
import type { TalentProfile } from "@/marketplace/types";
import { modeLabels } from "@/marketplace/lib/format";
import { billingBlock } from "@/marketplace/lib/showcase";
import { SlateFace } from "@/marketplace/components/Showcase";

const availabilityLabels: Record<TalentProfile["availabilityStatus"], string> = {
  available: "Available",
  limited: "Limited availability",
  unavailable: "Unavailable",
};

export function ProfileCard({ profile, labels = {} }: { profile: TalentProfile; labels?: Record<string, string> }) {
  const credits = billingBlock(profile, labels);
  const place = [profile.city, profile.languages.length ? profile.languages.join(" / ") : ""].filter(Boolean).join(" · ");
  return (
    <article className="plate plate-hover flex min-w-0 flex-col overflow-hidden">
      <SlateFace name={profile.headline || profile.slug} eyebrow={credits[0] ?? "Member"} />
      <div className="flex flex-1 flex-col gap-2 p-[var(--space-3)]">
        <h2 className="clamp-two text-xl font-semibold">{profile.headline || profile.slug}</h2>
        {place ? <p className="kicker">{place}</p> : null}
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
      </div>
    </article>
  );
}

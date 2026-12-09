import { useEffect, useState } from "react";
import { Link } from "@/lib/router";
import { Kicker } from "@/components/bits";
import { marketplaceApi } from "@/marketplace/lib/api";
import { useAuth } from "@/marketplace/lib/auth";
import { modeLabels } from "@/marketplace/lib/format";
import { ReportDialog } from "@/marketplace/components/ReportDialog";
import type { PortfolioItem, PublicReview, TalentProfile } from "@/marketplace/types";

type Taxonomy = { roles: Array<{ id: string; label: string }>; skills: Array<{ id: string; label: string; roleId: string }> };

const availabilityLabels: Record<TalentProfile["availabilityStatus"], string> = {
  available: "Available",
  limited: "Limited availability",
  unavailable: "Not taking work",
};

function formatDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });
}

export function Profile({ id }: { id: string }) {
  const { user } = useAuth();
  const [profile, setProfile] = useState<TalentProfile | null>(null);
  const [items, setItems] = useState<PortfolioItem[]>([]);
  const [reviews, setReviews] = useState<PublicReview[]>([]);
  const [labels, setLabels] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [reviewsError, setReviewsError] = useState("");
  const [blockedNotice, setBlockedNotice] = useState("");
  const [mediaError, setMediaError] = useState("");

  useEffect(() => {
    if (!id) {
      setProfile(null);
      setLoading(false);
      return;
    }
    let active = true;
    setLoading(true);
    setError("");
    setReviews([]);
    setReviewsError("");
    setMediaError("");
    const query = new URLSearchParams({ profile_id: id }).toString();
    Promise.all([
      marketplaceApi<{ profile: TalentProfile }>(`profile.get&${query}`),
      marketplaceApi<{ items: PortfolioItem[] }>(`portfolio.list&${query}`),
    ]).then(([profileResult, portfolioResult]) => {
      if (!active) return;
      setProfile(profileResult.profile);
      setItems(portfolioResult.items);
    }).catch((cause) => {
      if (active) setError(cause instanceof Error ? cause.message : "Profile not found.");
    }).finally(() => {
      if (active) setLoading(false);
    });
    marketplaceApi<Taxonomy>("taxonomy.list")
      .then((taxonomy) => {
        if (active) setLabels(Object.fromEntries([...taxonomy.roles, ...taxonomy.skills].map((entry) => [entry.id, entry.label])));
      })
      .catch(() => {
        if (active) setLabels({});
      });
    return () => { active = false; };
  }, [id, revision]);

  useEffect(() => {
    const subjectUserId = profile?.userId;
    if (!subjectUserId) return;
    let active = true;
    marketplaceApi<{ reviews: PublicReview[] }>(`review.list&${new URLSearchParams({ user_id: subjectUserId })}`)
      .then((result) => {
        if (active) setReviews(result.reviews);
      })
      .catch((cause) => {
        if (active) setReviewsError(cause instanceof Error ? cause.message : "Reviews could not be loaded.");
      });
    return () => { active = false; };
  }, [profile?.userId]);

  const openMedia = async (item: PortfolioItem) => {
    if (!item.storagePath) {
      setMediaError("This sample has no file to open yet.");
      return;
    }
    setMediaError("");
    try {
      const result = await marketplaceApi<{ url: string }>("media.signDownload", {
        method: "POST",
        body: { bucket: "portfolio-private", path: item.storagePath },
      });
      window.open(result.url, "_blank", "noopener,noreferrer");
    } catch (cause) {
      setMediaError(cause instanceof Error ? cause.message : "This sample could not be opened.");
    }
  };

  if (loading) return <p className="plate p-[var(--space-4)]" role="status">Loading profile…</p>;
  if (error) {
    return (
      <div className="plate flex flex-col gap-[var(--space-3)] p-[var(--space-4)]">
        <div role="alert" className="text-sm">{error}</div>
        <div className="flex flex-wrap gap-2">
          <button className="pill" type="button" onClick={() => setRevision((value) => value + 1)}>Try again</button>
          <Link to="/talent/discover" className="pill">Back to discovery</Link>
        </div>
      </div>
    );
  }
  if (!id) {
    return (
      <div className="plate flex flex-col gap-[var(--space-3)] p-[var(--space-4)]">
        <h1 className="text-2xl font-bold">Choose a professional</h1>
        <p className="text-sm text-muted-foreground">Open a member from discovery to see their profile and approved work.</p>
        <Link to="/talent/discover" className="pill self-start">Browse profiles</Link>
      </div>
    );
  }
  if (!profile) {
    return (
      <div className="plate flex flex-col gap-[var(--space-3)] p-[var(--space-4)]">
        <h1 className="text-2xl font-bold">Profile not available</h1>
        <p className="text-sm text-muted-foreground">This profile could not be read. It may have been unpublished or removed.</p>
        <Link to="/talent/discover" className="pill self-start">Back to discovery</Link>
      </div>
    );
  }

  const isOwner = user?.id === profile.userId;
  const isPublic = profile.visibility === "public";
  const approved = items.filter((item) => item.moderationStatus === "approved");
  const heldBack = items.length - approved.length;
  const average = reviews.length ? reviews.reduce((total, review) => total + review.rating, 0) / reviews.length : null;
  const roleLabels = profile.roles.map((roleId) => ({ id: roleId, label: labels[roleId] ?? roleId }));
  const skillLabels = profile.skills.map((skillId) => labels[skillId] ?? skillId);

  if (!isPublic && !isOwner) {
    return (
      <div className="plate flex flex-col gap-[var(--space-3)] p-[var(--space-4)]">
        <Kicker>profile</Kicker>
        <h1 className="text-2xl font-bold">This profile is not published</h1>
        <p className="text-sm text-muted-foreground">The member has not made this profile public. Try another result from discovery.</p>
        <Link to="/talent/discover" className="pill self-start">Back to discovery</Link>
      </div>
    );
  }

  return (
    <article className="flex flex-col gap-[var(--space-4)]">
      <div className="flex flex-wrap gap-2">
        <Link to="/talent/discover" className="pill">Back to discovery</Link>
        {isOwner ? <Link to="/talent/profile/edit" className="pill">Edit my profile</Link> : null}
        {!isOwner && isPublic ? <Link to="/talent/briefs" className="pill">Choose a brief and send request</Link> : null}
        {!isOwner ? (
          <ReportDialog
            subjectType="profile"
            subjectId={profile.id}
            blockedUserId={profile.userId}
            onBlocked={() => setBlockedNotice("You blocked this member. Their profile is hidden from you and no new messages or requests pass between you.")}
          />
        ) : null}
      </div>
      {blockedNotice ? <p role="status" className="text-sm text-muted-foreground">{blockedNotice}</p> : null}

      <header className="plate flex flex-col gap-2 p-[var(--space-4)]">
        <Kicker>{profile.city}</Kicker>
        <h1 className="text-3xl font-bold">{profile.headline || profile.slug}</h1>
        <div className="flex flex-wrap items-center gap-2">
          {/* Publishing is gated on approved verification server-side, so public implies a verified adult. */}
          {isPublic ? <span className="pill">Verified adult</span> : <span className="pill">Not published</span>}
          <span className="pill">{availabilityLabels[profile.availabilityStatus]}</span>
          {profile.languages.length ? <span className="pill">{profile.languages.join(" / ")}</span> : null}
        </div>
        <p className="mt-1 max-w-2xl whitespace-pre-line">{profile.bio}</p>
        <p className="flex flex-wrap items-center gap-x-2 text-sm text-muted-foreground">
          <span>Works by</span>
          <span className="text-[color:var(--site-accent-text)]">{profile.collaborationModes.length ? profile.collaborationModes.map((mode) => modeLabels[mode]).join(" · ") : "mode shared on request"}</span>
        </p>
        {profile.availability ? <p className="max-w-2xl text-sm text-muted-foreground">Availability: {profile.availability}</p> : null}
        {profile.updatedAt ? <p className="text-xs text-muted-foreground">Profile updated {formatDate(profile.updatedAt)}</p> : null}
      </header>

      {roleLabels.length || skillLabels.length ? (
        <section className="plate flex flex-col gap-2 p-[var(--space-3)]">
          <h2 className="text-xl font-semibold">What they do</h2>
          {roleLabels.length ? (
            <div className="flex flex-wrap gap-2">
              {roleLabels.map((role) => <span key={role.id} className="pill">{role.label}</span>)}
            </div>
          ) : null}
          {skillLabels.length ? (
            <p className="flex flex-wrap items-center gap-x-2 text-sm text-muted-foreground">
              <span>Skills</span>
              <span>{skillLabels.join(" · ")}</span>
            </p>
          ) : null}
        </section>
      ) : null}

      <section className="flex flex-col gap-[var(--space-2)]">
        <h2 className="text-2xl font-semibold">Approved work</h2>
        {approved.length ? (
          <div className="grid gap-3 md:grid-cols-2">
            {approved.map((item) => (
              <div key={item.id} className="plate flex min-w-0 flex-col gap-2 p-[var(--space-3)]">
                <h3 className="clamp-two text-lg font-semibold">{item.title}</h3>
                {item.description ? <p className="clamp-two text-sm text-muted-foreground">{item.description}</p> : null}
                <p className="mt-auto flex flex-wrap items-center gap-2">
                  {item.kind === "link" && item.externalUrl ? (
                    <a href={item.externalUrl} target="_blank" rel="noopener noreferrer" className="pill">Open work</a>
                  ) : item.storagePath ? (
                    <button type="button" className="pill" onClick={() => void openMedia(item)}>Open private media</button>
                  ) : (
                    <span className="text-xs text-muted-foreground">No file attached yet</span>
                  )}
                  <span className="text-xs text-muted-foreground">{item.kind === "link" ? "External link" : "Private file"}</span>
                </p>
              </div>
            ))}
          </div>
        ) : (
          <p className="plate p-[var(--space-3)] text-sm text-muted-foreground">No approved work samples yet.</p>
        )}
        {isOwner && heldBack ? <p className="text-xs text-muted-foreground">{heldBack} sample{heldBack === 1 ? "" : "s"} still with a moderator and not shown here.</p> : null}
        {mediaError ? <p role="alert" className="text-sm text-muted-foreground">{mediaError}</p> : null}
      </section>

      <section className="flex flex-col gap-[var(--space-2)]">
        <h2 className="text-2xl font-semibold">Reviews</h2>
        {average !== null ? (
          <p className="text-sm">
            <span className="font-display text-2xl text-[color:var(--site-accent-text)]">{average.toFixed(1)}</span>
            <span className="ml-2 text-muted-foreground">of 5 from {reviews.length} completed collaboration{reviews.length === 1 ? "" : "s"}.</span>
          </p>
        ) : reviewsError ? (
          <p className="text-sm text-muted-foreground">{reviewsError}</p>
        ) : (
          <p className="text-sm text-muted-foreground">No published reviews yet. Reviews appear after a completed collaboration and can only be changed by a moderator.</p>
        )}
        {reviews.length ? (
          <ul className="flex flex-col gap-3">
            {reviews.map((review) => (
              <li key={review.id} className="plate flex min-w-0 flex-col gap-2 p-[var(--space-3)]">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Link to={`/talent/profile/${review.authorProfileId}`} className="clamp-two text-sm font-semibold hover:text-[color:var(--site-accent-text)]">
                    {review.authorName || "Member profile"}
                  </Link>
                  <span className="pill">{review.rating}/5</span>
                </div>
                <p className="text-sm">{review.comment}</p>
                <p className="text-xs text-muted-foreground">
                  {[formatDate(review.createdAt), `Version ${review.version}`].filter(Boolean).join(" · ")}
                </p>
              </li>
            ))}
          </ul>
        ) : null}
      </section>
    </article>
  );
}

export default Profile;

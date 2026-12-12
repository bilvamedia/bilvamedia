import { useEffect, useState } from "react";
import { Link } from "@/lib/router";
import { Kicker } from "@/components/bits";
import { marketplaceApi } from "@/marketplace/lib/api";
import { useAuth } from "@/marketplace/lib/auth";
import { canUseVerifiedFeatures } from "@/marketplace/lib/access";
import { modeLabels } from "@/marketplace/lib/format";
import { billingBlock } from "@/marketplace/lib/showcase";
import { BillingBlock, KeyArt, WorkRail } from "@/marketplace/components/Showcase";
import { ReportDialog } from "@/marketplace/components/ReportDialog";
import { InkEmpty } from "@/marketplace/components/Illustrations";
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
  // A credit strip built before the taxonomy lands reads "Mumbai · English" and then grows the roles it
  // was always meant to carry, so the one-sheet publishes a half-name for a beat.
  const [labelsSettled, setLabelsSettled] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [reviewsError, setReviewsError] = useState("");
  const [blockedNotice, setBlockedNotice] = useState("");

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
        if (!active) return;
        setLabels(Object.fromEntries([...taxonomy.roles, ...taxonomy.skills].map((entry) => [entry.id, entry.label])));
        setLabelsSettled(true);
      })
      .catch(() => {
        if (!active) return;
        setLabels({});
        setLabelsSettled(true);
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
      <InkEmpty
        heading="h1"
        title="Choose a professional"
        body="Open a member from discovery to see their one-sheet, their approved work and the reviews left by people they have worked with."
        action={<Link to="/talent/discover" className="pill">Browse profiles</Link>}
      />
    );
  }
  if (!profile) {
    return (
      <InkEmpty
        heading="h1"
        title="This profile is not on the board"
        body="The page could not be read — it may have been unpublished or removed. Discovery lists the members whose work is live right now."
        action={<Link to="/talent/discover" className="pill">Back to discovery</Link>}
      />
    );
  }

  const isOwner = user?.id === profile.userId;
  const isPublic = profile.visibility === "public";
  const verified = canUseVerifiedFeatures(user);
  const moderator = user?.role === "moderator" || user?.role === "admin";
  const approved = items.filter((item) => item.moderationStatus === "approved");
  const heldBack = items.length - approved.length;
  const average = reviews.length ? reviews.reduce((total, review) => total + review.rating, 0) / reviews.length : null;
  const credits = billingBlock(profile, labels);

  if (!isPublic && !isOwner) {
    return (
      <InkEmpty
        heading="h1"
        title="This profile is not published"
        body="The member has kept this page private. Discovery lists the profiles that are live, along with the work a moderator has approved."
        action={<Link to="/talent/discover" className="pill">Back to discovery</Link>}
      />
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

      <header className="plate illo-grain relative flex flex-col gap-[var(--space-3)] overflow-hidden p-[var(--space-4)] md:flex-row">
        <div className="w-full max-w-[190px] shrink-0">
          <KeyArt
            items={approved}
            name={profile.headline || profile.slug}
            verified={verified}
            owner={isOwner}
            moderator={moderator}
            profileVisibility={profile.visibility}
          />
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <Kicker>@{profile.slug}</Kicker>
          <h1 className="page-title break-words">{profile.headline || profile.slug}</h1>
          {labelsSettled ? <BillingBlock entries={credits} /> : null}
          <div className="flex flex-wrap items-center gap-2">
            {/* Publishing is gated on approved verification server-side, so public implies a verified adult. */}
            {isPublic ? <span className="pill">Verified adult</span> : <span className="pill">Not published</span>}
            <span className="pill">{availabilityLabels[profile.availabilityStatus]}</span>
          </div>
          <p className="mt-1 max-w-2xl whitespace-pre-line">{profile.bio}</p>
          <p className="flex flex-wrap items-center gap-x-2 text-sm text-muted-foreground">
            <span>Works by</span>
            <span className="text-[color:var(--site-accent-text)]">{profile.collaborationModes.length ? profile.collaborationModes.map((mode) => modeLabels[mode]).join(" · ") : "mode shared on request"}</span>
          </p>
          {profile.availability ? <p className="max-w-2xl text-sm text-muted-foreground">Availability: {profile.availability}</p> : null}
          {profile.updatedAt ? <p className="text-xs text-muted-foreground">Profile updated {formatDate(profile.updatedAt)}</p> : null}
        </div>
      </header>

      <section className="flex flex-col gap-[var(--space-2)]">
        <h2 className="section-title">Approved work</h2>
        <WorkRail
          items={approved}
          verified={verified}
          owner={isOwner}
          moderator={moderator}
          profileVisibility={profile.visibility}
        />
        {isOwner && heldBack ? <p className="text-xs text-muted-foreground">{heldBack} sample{heldBack === 1 ? "" : "s"} still with a moderator and not shown here.</p> : null}
      </section>

      <section className="flex flex-col gap-[var(--space-2)]">
        <h2 className="section-title">Reviews</h2>
        {average !== null ? (
          <p className="text-sm">
            <span className="font-display text-2xl text-[color:var(--site-accent-text)]">{average.toFixed(1)}</span>
            <span className="ml-2 text-muted-foreground">of 5 from {reviews.length} completed collaboration{reviews.length === 1 ? "" : "s"}.</span>
          </p>
        ) : reviewsError ? (
          <p className="text-sm text-muted-foreground">{reviewsError}</p>
        ) : (
          <InkEmpty
            title="No published reviews yet"
            body="A review is written by both sides after a completed collaboration, and only a moderator can change one afterwards."
          />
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

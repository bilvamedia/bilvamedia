import { useEffect, useState } from "react";
import { Link } from "@/lib/router";
import { marketplaceApi } from "@/marketplace/lib/api";
import { canOpenMedia, faceFor, faceState, frameFor, keyArtFor, monogramFrom, SAMPLE_ARTWORK, SAMPLE_FRAMES, SAMPLE_POSTER, SAMPLE_SHEET_LABEL, type FrameKind, type Framed } from "@/marketplace/lib/showcase";
import type { PortfolioItem, TalentProfile } from "@/marketplace/types";

export type SignedMedia = { url: string; mimeType: string; mediaKind: "image" | "video" | "pdf" | "file" };

const edgeFor: Record<FrameKind, string> = {
  reel: "var(--cur-blue)",
  still: "var(--cur-amber)",
  read: "var(--cur-pink)",
};

const sign = (path: string) =>
  marketplaceApi<SignedMedia>("media.signDownload", { method: "POST", body: { bucket: "portfolio-private", path } });

// Widths are set so the three shapes land within about 80px of each other in height: a clip is the widest
// and shortest, a page the narrowest and tallest, which is how the objects look on a desk. On a phone the
// viewport terms keep the leading card inside the rail so the next one peeks past it and the strip reads
// as scrollable.
const railWidth: Record<FrameKind, string> = {
  reel: "w-[min(72vw,360px)]",
  still: "w-[min(60vw,300px)]",
  read: "w-[min(42vw,190px)]",
};

/** The poster face: the sample's own picture where there is one, or its title set in the house display type
    over an ink field, with the curtain edge that names the medium either way. */
export function PosterFace({ title, eyebrow, frame, aspect, playing = false, showTitle = true, src = null, alt = "" }: { title: string; eyebrow: string; frame: FrameKind; aspect: string; playing?: boolean; showTitle?: boolean; src?: string | null; alt?: string }) {
  return (
    <div className={`poster-face w-full ${aspect}`} data-frame={frame}>
      {src ? (
        <>
          <img className="poster-img" src={src} alt={alt} loading="lazy" decoding="async" />
          <span className="poster-scrim" aria-hidden />
        </>
      ) : (
        <span className="poster-mono" aria-hidden>{monogramFrom(title)}</span>
      )}
      <span className="frame-edge" style={{ background: edgeFor[frame] }} aria-hidden />
      <span className="kicker poster-eyebrow">{eyebrow}</span>
      {showTitle ? <span className="clamp-two poster-title">{title}</span> : null}
      {playing ? <span className="poster-play" aria-hidden /> : null}
      <span className="poster-strip" aria-hidden />
    </div>
  );
}

/** The signed object is short-lived, so the preview is fetched with the frame and the "open the file"
    control re-signs at click time rather than reusing a URL that may have expired. */
/** The slate a discovery tile opens with: the member's own initials on an ink band, because the exchange holds
    no portrait to put there. */
export function SlateFace({ name, eyebrow }: { name: string; eyebrow: string }) {
  return <PosterFace title={name} eyebrow={eyebrow} frame="still" aspect="aspect-[16/9]" showTitle={false} />;
}

/** The one-sheet art. A member with an approved still opens with their own work cropped into the poster
    shape; until then the face is the title set on ink, which is the same treatment every other frame with
    no picture gets. The signature is re-used from the rail rather than cached, because it expires in
    minutes. */
export function KeyArt({
  items,
  name,
  verified,
  owner = false,
  moderator = false,
  profileVisibility,
}: {
  items: PortfolioItem[];
  name: string;
  verified: boolean;
  owner?: boolean;
  moderator?: boolean;
  profileVisibility: TalentProfile["visibility"];
}) {
  const art = keyArtFor(items);
  const canOpen = art
    ? canOpenMedia({ verified, owner, moderator, itemStatus: art.moderationStatus, profileVisibility })
    : false;
  const { media, failed } = useSignedMedia(art?.storagePath ?? null, canOpen && Boolean(art?.storagePath));
  const state = faceState({ canOpen, hasFile: Boolean(art?.storagePath), failed, mediaKind: media?.mediaKind ?? null });
  if (state === "image" && art && media) {
    return (
      <div className="frame w-full aspect-[2/3]">
        <img src={media.url} alt={`Key art from the sample “${art.title}”`} className="h-full w-full object-cover" />
        <span className="frame-edge" style={{ background: edgeFor.read }} aria-hidden />
      </div>
    );
  }
  return <PosterFace title={name} eyebrow="One-sheet" frame="read" aspect="aspect-[2/3]" />;
}

function useSignedMedia(path: string | null, enabled: boolean) {
  const [media, setMedia] = useState<SignedMedia | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!enabled || !path) {
      setMedia(null);
      setFailed(false);
      return;
    }
    let active = true;
    setMedia(null);
    setFailed(false);
    sign(path).then((result) => { if (active) setMedia(result); }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [path, enabled]);
  return { media, failed };
}

/** The key art for a whole board page, signed in one request. media.signDownload is capped at 30 a minute,
    so a card signing for itself would spend the viewer's allowance before they finished scrolling and leave
    the rest of the tiles on slate; a path the batch could not sign keeps its slate face rather than showing
    a broken image. The signature lives minutes, so this refetches when the board reloads. */
export function usePreviewMap(paths: string[]): Record<string, SignedMedia> {
  const [media, setMedia] = useState<Record<string, SignedMedia>>({});
  const key = paths.join("\n");
  useEffect(() => {
    if (!key) {
      setMedia({});
      return;
    }
    let active = true;
    setMedia({});
    marketplaceApi<{ previews: Array<{ path: string; media: SignedMedia | null }> }>("media.signPreviews", {
      method: "POST", body: { paths: key.split("\n") },
    }).then((result) => {
      if (!active) return;
      setMedia(Object.fromEntries(result.previews
        .filter((entry): entry is { path: string; media: SignedMedia } => entry.media?.mediaKind === "image")
        .map((entry) => [entry.path, entry.media])));
    }).catch(() => { if (active) setMedia({}); });
    return () => { active = false; };
  }, [key]);
  return media;
}

/** A discovery tile's face: the member's own approved still in the 16:9 slot, or the slate when there is
    nothing cleared to show. */
export function TileFace({ media, name, eyebrow }: { media: SignedMedia | null | undefined; name: string; eyebrow: string }) {
  if (media) {
    return (
      <div className="frame w-full aspect-[16/9]">
        <img src={media.url} alt={`Key art from ${name}`} loading="lazy" className="h-full w-full object-cover" />
        <span className="frame-edge" style={{ background: edgeFor.still }} aria-hidden />
      </div>
    );
  }
  return <SlateFace name={name} eyebrow={eyebrow} />;
}

function Face({ item, layout, canOpen, media, failed }: { item: PortfolioItem; layout: Framed; canOpen: boolean; media: SignedMedia | null; failed: boolean }) {
  const state = faceState({ canOpen, hasFile: Boolean(item.storagePath), failed, mediaKind: media?.mediaKind ?? null });
  const note = {
    locked: item.storagePath ? "Verified members can open the file itself." : "No file attached to this sample yet.",
    missing: "No file attached to this sample yet.",
    error: "This file could not be opened right now.",
    loading: "Loading the sample…",
    document: "Attached as a document — open the file to read it.",
    image: "The still itself, from the sample.",
    video: "Plays here in 16:9, or open the file below.",
  }[state];
  if (state === "video" && media) {
    return (
      <>
        <div className="frame w-full aspect-video">
          <video src={media.url} controls preload="metadata" playsInline className="h-full w-full object-contain" aria-label={`Clip: ${item.title}`} />
          <span className="frame-edge" style={{ background: edgeFor.reel }} aria-hidden />
        </div>
        <p className="px-[var(--space-3)] pt-2 text-xs text-muted-foreground">{note}</p>
      </>
    );
  }
  if (state === "image" && media) {
    return (
      <>
        <div className={`frame w-full ${layout.aspect}`}>
          <img src={media.url} alt={`Work sample: ${item.title}`} loading="lazy" className="h-full w-full object-cover" />
          <span className="frame-edge" style={{ background: edgeFor.still }} aria-hidden />
        </div>
        <p className="px-[var(--space-3)] pt-2 text-xs text-muted-foreground">{note}</p>
      </>
    );
  }
  return (
    <>
      <PosterFace
        title={item.title}
        eyebrow={layout.eyebrow}
        frame={layout.frame}
        aspect={layout.aspect}
        playing={layout.frame === "reel" && state !== "error" && state !== "document"}
      />
      <p
        className="px-[var(--space-3)] pt-2 text-xs text-muted-foreground"
        {...(state === "loading" ? { role: "status" as const } : {})}
      >
        {note}
      </p>
    </>
  );
}

/** One sample, framed the way the work is actually seen, with the credit line under it. */
export function WorkFrame({
  item,
  verified,
  owner = false,
  moderator = false,
  profileVisibility,
}: {
  item: PortfolioItem;
  verified: boolean;
  owner?: boolean;
  moderator?: boolean;
  profileVisibility: TalentProfile["visibility"];
}) {
  const layout = frameFor(item);
  const canOpen = canOpenMedia({ verified, owner, moderator, itemStatus: item.moderationStatus, profileVisibility });
  const { media, failed } = useSignedMedia(item.storagePath, canOpen && Boolean(item.storagePath));
  const [openError, setOpenError] = useState("");
  const openFile = async () => {
    if (!item.storagePath) return;
    setOpenError("");
    try {
      const result = await sign(item.storagePath);
      window.open(result.url, "_blank", "noopener,noreferrer");
    } catch (cause) {
      setOpenError(cause instanceof Error ? cause.message : "This sample could not be opened.");
    }
  };

  return (
    <article className="plate plate-hover work-frame flex min-w-0 flex-col overflow-hidden">
      <Face item={item} layout={layout} canOpen={canOpen} media={media} failed={failed} />
      <div className="flex flex-1 flex-col gap-1 p-[var(--space-3)]">
        <h3 className="clamp-two text-base font-semibold">{item.title}</h3>
        {item.description ? <p className="clamp-two text-sm text-muted-foreground">{item.description}</p> : null}
        <p className="mt-auto flex flex-wrap items-center gap-2 pt-1">
          {item.kind === "link" && item.externalUrl ? (
            <a href={item.externalUrl} target="_blank" rel="noopener noreferrer" className="pill">Open the piece</a>
          ) : item.storagePath && canOpen ? (
            <button type="button" className="pill" onClick={() => void openFile()}>Open the file</button>
          ) : (
            <Link to="/talent/auth" className="pill">Sign in to open</Link>
          )}
          <span className="text-xs text-muted-foreground">{layout.eyebrow === "Link" ? "External" : "On the exchange"}</span>
        </p>
        {openError ? <p role="alert" className="text-xs text-[color:var(--hotline-text)]">{openError}</p> : null}
      </div>
    </article>
  );
}

/** The rail the work is browsed in: a strip of differently shaped prints, scrolled sideways on a phone and
    given room to breathe once the viewport is wide. Each card keeps the shape its medium is watched in, so
    the rail reads as clips, stills and pages rather than a uniform grid. */
export function WorkRail({
  items,
  verified,
  owner = false,
  moderator = false,
  profileVisibility,
  emptyLabel = "No approved work samples yet.",
}: {
  items: PortfolioItem[];
  verified: boolean;
  owner?: boolean;
  moderator?: boolean;
  profileVisibility: TalentProfile["visibility"];
  emptyLabel?: string;
}) {
  if (!items.length) return <p className="plate p-[var(--space-3)] text-sm text-muted-foreground">{emptyLabel}</p>;
  return (
    <ul className="work-rail flex list-none gap-3 p-0 pb-[var(--space-2)]" tabIndex={0} aria-label="Work samples, scrolled sideways">
      {items.map((item) => (
        <li key={item.id} className={`shrink-0 ${railWidth[frameFor(item).frame]}`}>
          <WorkFrame item={item} verified={verified} owner={owner} moderator={moderator} profileVisibility={profileVisibility} />
        </li>
      ))}
    </ul>
  );
}

/** The signature credit strip — roles, skills, place, languages — set like the billing block on a one-sheet. */
export function BillingBlock({ entries, className = "" }: { entries: string[]; className?: string }) {
  if (!entries.length) return null;
  return (
    <p className={`billing ${className}`}>
      {entries.map((entry, index) => (
        <span key={`${entry}-${index}`}>
          {entry}
          {index < entries.length - 1 ? <span aria-hidden> · </span> : null}
        </span>
      ))}
    </p>
  );
}

const SAMPLE_CAPTIONS: Record<FrameKind, string> = {
  reel: "A clip plays in its own letterboxed frame.",
  still: "A still keeps its 3:2 shape.",
  read: "A link opens the piece where it is hosted.",
};

/** What a published page looks like, shown to a visitor who has no session to read a real one with. Every
    string here is layout copy rather than a member's data, and the tag above it says so. */
export function SampleOneSheet() {
  return (
    <section className="plate flex flex-col gap-[var(--space-3)] overflow-hidden p-[var(--space-4)]" aria-labelledby="sample-sheet-heading">
      <p className="sample-tag">{SAMPLE_SHEET_LABEL}</p>
      <div className="flex flex-col gap-[var(--space-3)] sm:flex-row">
        <div className="w-full max-w-[170px] shrink-0">
          <PosterFace title="Your headline here" eyebrow="One-sheet" frame="read" aspect="aspect-[2/3]" src={SAMPLE_POSTER.src} alt={SAMPLE_POSTER.alt} />
        </div>
        <div className="flex min-w-0 flex-col gap-2">
          <h3 id="sample-sheet-heading" className="text-2xl font-bold">This is the page a member publishes</h3>
          <BillingBlock entries={["Actor", "Playback singer", "Mumbai", "Hindi / English"]} />
          <p className="text-sm text-muted-foreground">
            The credit strip is built from the profile. The frames below are the shapes work is watched in —
            and nothing is listed until a moderator approves it.
          </p>
        </div>
      </div>
      <ul className="work-rail flex list-none gap-3 p-0" tabIndex={0} aria-label="Sample frames, scrolled sideways">
        {SAMPLE_FRAMES.map((sample) => {
          const face = faceFor(sample.frame);
          const art = SAMPLE_ARTWORK.find((entry) => entry.id === sample.id);
          return (
            <li key={sample.id} className={`shrink-0 ${railWidth[sample.frame]}`}>
              <div className="work-frame plate flex min-w-0 flex-col overflow-hidden">
                <PosterFace title={sample.title} eyebrow={face.eyebrow} frame={sample.frame} aspect={face.aspect} playing={sample.frame === "reel"} src={art?.src ?? null} alt={art?.alt ?? ""} />
                <div className="flex flex-col gap-1 p-[var(--space-2)]">
                  <p className="clamp-two text-sm font-semibold">{sample.title}</p>
                  <p className="text-xs text-muted-foreground">{SAMPLE_CAPTIONS[sample.frame]}</p>
                </div>
              </div>
            </li>
          );
        })}
      </ul>
      <p className="text-xs text-muted-foreground">
        The coloured edge tells you what kind of sample it is — blue for a clip, amber for a still, pink for a
        page.
      </p>
    </section>
  );
}

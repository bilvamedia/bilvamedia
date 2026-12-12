import type { PortfolioItem, TalentProfile } from "@/marketplace/types";

// Presentation rules for the showcase layer, kept out of the components so the frame choice, the credit
// strip and the "can this viewer open the file" promise are all testable without a browser.

export type FrameKind = "reel" | "still" | "read";

export type Framed = {
  frame: FrameKind;
  eyebrow: string;
  /** Tailwind aspect class for the frame's box. A clip is letterboxed in 16:9 rather than claiming to know
      the source aspect, which the portfolio row does not carry. */
  aspect: string;
  hasMedia: boolean;
};

export function frameFor(item: Pick<PortfolioItem, "kind" | "storagePath">): Framed {
  const hasMedia = Boolean(item.storagePath);
  if (hasMedia && item.kind === "video") return { frame: "reel", ...faceFor("reel"), hasMedia };
  if (hasMedia && item.kind === "image") return { frame: "still", ...faceFor("still"), hasMedia };
  return { frame: "read", eyebrow: item.kind === "link" ? "Link" : "Page", aspect: faceFor("read").aspect, hasMedia };
}

/** The box and the label each frame is known by, so the sample rail on the landing page and a member's real
    rail are drawn from the same rules. */
const FACES: Record<FrameKind, { eyebrow: string; aspect: string }> = {
  reel: { eyebrow: "Clip", aspect: "aspect-video" },
  still: { eyebrow: "Still", aspect: "aspect-[3/2]" },
  read: { eyebrow: "Page", aspect: "aspect-[2/3]" },
};

export function faceFor(frame: FrameKind): { eyebrow: string; aspect: string } {
  return FACES[frame];
}

/** One frame of each kind, with copy that describes the shape rather than a person, for the page a visitor
    reads before they have a profile to show. */
export const SAMPLE_FRAMES: Array<{ id: string; title: string; frame: FrameKind }> = [
  { id: "sample-reel", title: "Reel — three scenes, one take", frame: "reel" },
  { id: "sample-still", title: "Still from the stage run", frame: "still" },
  { id: "sample-read", title: "Feature on the release", frame: "read" },
];

/** The pictures the marketing page leads with. A visitor there has no session, so nothing on that page can
    be signed, which left every frame on it an ink slab. These are the same demo pieces the seeded sample
    members hold, flattened into the bundle so the frames show work rather than a placeholder. */
export const SAMPLE_ARTWORK: Array<{ id: string; src: string; alt: string }> = [
  {
    id: "sample-reel",
    src: "/demo/sample-reel.webp",
    alt: "Frame from the sample reel: a night street shoot in the rain, operator on the dolly and a blue HMI lamp throwing light across the wet road",
  },
  {
    id: "sample-still",
    src: "/demo/sample-still.webp",
    alt: "Still from the stage run: an empty auditorium at rehearsal with one work light on the wooden set and the red curtain drawn back",
  },
  {
    id: "sample-read",
    src: "/demo/sample-read.webp",
    alt: "Page for the release: a classical dancer caught mid-pose in back-light with brass lamps behind her, cropped tall",
  },
];

/** The one-sheet's own art, shown tall in the poster shape the published page opens with. */
export const SAMPLE_POSTER = {
  src: "/demo/sample-poster.webp",
  alt: "Sample one-sheet art: an actor in a jacket seen from behind, lit magenta and amber through stage smoke",
};

export type ShowcaseFace = { id: string; name: string; credit: string; src: string; alt: string };

/** The four demo members the seeded showcase holds, in the order the board bills them. The credit is the role
    their seeded profile actually carries, so the marketing page cannot promise a discipline the exchange
    does not have. */
export const MARQUEE_FACES: Array<{ id: string; name: string; credit: string; src: string; alt: string }> = [
  {
    id: "anaya",
    name: "Anaya",
    credit: "Actor",
    src: "/demo/face-anaya.webp",
    alt: "Unit still from the sample actor reel: a figure in a jacket seen from behind, lit magenta and amber through stage smoke",
  },
  {
    id: "dev",
    name: "Dev",
    credit: "Script reader",
    src: "/demo/face-dev.webp",
    alt: "Sample coverage desk: a thick script bound with band on a wooden desk, lamp lit, pen and glasses beside it",
  },
  {
    id: "imran",
    name: "Imran",
    credit: "Voice-over reader",
    src: "/demo/face-imran.webp",
    alt: "Sample booth: a condenser microphone with pop filter over an open script stand, headphones on the stand next to it",
  },
  {
    id: "meera",
    name: "Meera",
    credit: "Editor",
    src: "/demo/face-meera.webp",
    alt: "Sample grade review: the colour suite with a grading panel in front of a wall monitor holding a sunset river shot",
  },
];

/** Articles and connective words are dropped before initials are taken, so "The Salt City" marks as SC the
    way a poster title would, rather than as TS. */
const STOP_WORDS = new Set(["the", "a", "an", "and", "of", "to", "in", "on", "for", "with"]);

/** Two initials lifted from the sample's own title, for the poster face when there is no image to show.
    Never invents a word: a title with no letters falls back to its digits, then to its first mark. */
export function monogramFrom(title: string): string {
  const source = (title ?? "").trim();
  const words = source.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const significant = words.filter((word) => !STOP_WORDS.has(word.toLowerCase()));
  const letters = (significant.length ? significant : words).filter((word) => /\p{L}/u.test(word));
  if (letters.length >= 2) return letters.slice(0, 2).map((word) => [...word][0].toUpperCase()).join("");
  if (letters.length === 1) return [...letters[0]!][0]!.toUpperCase();
  const digits = source.replace(/[^\p{N}]/gu, "");
  if (digits) return digits.slice(0, 2);
  const marks = [...source].filter((char) => !/\s/.test(char));
  return marks.length ? marks[0]! : "•";
}

/** The credit strip under a name, in the order a billing block reads: what they play, what they do with it,
    where they work, what they work in. A role or skill the viewer has no label for is left out — the strip is
    for reading, and an internal id is not a credit. */
export function billingBlock(profile: Pick<TalentProfile, "city" | "languages" | "roles" | "skills">, labels: Record<string, string>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (value: string | null | undefined) => {
    const text = (value ?? "").trim();
    if (!text) return;
    const key = text.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(text);
  };
  for (const roleId of profile.roles ?? []) push(labels[roleId]);
  for (const skillId of profile.skills ?? []) push(labels[skillId]);
  push(profile.city);
  if ((profile.languages ?? []).length) push(profile.languages.join(" / "));
  return out;
}

export type MediaAccess = {
  verified: boolean;
  owner: boolean;
  moderator: boolean;
  itemStatus: PortfolioItem["moderationStatus"];
  profileVisibility: TalentProfile["visibility"];
};

/** Mirrors authorizeDownload in supabase/functions/marketplace/media.ts: a moderator sees any granted
    object, an owner sees their own once attested, everyone else needs an approved sample on a public
    profile while verified. The UI asks this before it offers to open a file. */
export function canOpenMedia(access: MediaAccess): boolean {
  if (access.moderator) return true;
  if (access.owner) return access.verified;
  return access.verified && access.itemStatus === "approved" && access.profileVisibility === "public";
}

export const SAMPLE_SHEET_LABEL = "Sample layout — not a real member";

export type FaceState = "locked" | "missing" | "loading" | "error" | "image" | "video" | "document";

export type SignedMediaKind = "image" | "video" | "pdf" | "file";

/** Which of the six faces a work frame shows. The component used to chain these checks inline and got the
    no-file case wrong: a sample whose work lives at an external link has nothing to sign, so waiting on a
    signature that never arrives left the card reading "Loading…" forever. A signature is only ever in
    flight when there is an object behind the row. */
export function faceState(access: {
  canOpen: boolean;
  hasFile: boolean;
  failed: boolean;
  mediaKind: SignedMediaKind | null;
}): FaceState {
  if (!access.canOpen) return access.hasFile ? "locked" : "missing";
  if (!access.hasFile) return "missing";
  if (access.failed) return "error";
  if (!access.mediaKind) return "loading";
  if (access.mediaKind === "image") return "image";
  if (access.mediaKind === "video") return "video";
  return "document";
}

/** The still a one-sheet opens with, in the order the rail already lists the work. Only an approved image
    qualifies: the hero is the public face of the profile, and a sample a moderator has not cleared is not
    the member's key art yet. */
export function keyArtFor<T extends Pick<PortfolioItem, "kind" | "storagePath" | "moderationStatus">>(items: T[]): T | null {
  return items.find((item) => item.kind === "image" && Boolean(item.storagePath) && item.moderationStatus === "approved") ?? null;
}

/** How many key art a board asks the server to sign in one go. media.signDownload allows 30 signatures a
    minute per member, so a card-per-request board would exhaust that on the first scroll and leave the rest
    of the page on slate; the batch action caps at the same number the board itself lists. */
export const PREVIEW_BATCH_LIMIT = 25;

/** The distinct paths behind one board page, in the order the cards are read. A profile whose key art is a
    link or is still with a moderator has no path, and its card keeps the slate face rather than asking for
    something that cannot arrive. */
export function previewPathsFor(profiles: Array<{ previewPath?: string | null }>, limit = PREVIEW_BATCH_LIMIT): string[] {
  const seen = new Set<string>();
  for (const profile of profiles) {
    const path = profile.previewPath?.trim();
    if (!path) continue;
    seen.add(path);
    if (seen.size >= limit) break;
  }
  return [...seen];
}


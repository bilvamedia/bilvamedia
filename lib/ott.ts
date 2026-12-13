/* The general film wires mention a streaming title a few times a day, which is how the OTT board ended up with
   six rows. It now reads release desks of its own and merges them with the news pool. A story earns its place by
   talking about something reaching a screen — naming a service alone is not news about movement, and the two tiers
   below differ on how much credit a bare season number gets. */

export type OttFeed = { name: string; url: string; industry: string; region: string };

/* Verified against the live wires: these answer with parseable RSS and carry in-window release copy.
   Koimoi, ETimes, TheWrap, India Today, Netflix's own media room and Bollywood Hungama's OTT path were tried
   and returned 403, 404 or no items, so they are not listed here. */
export const OTT_FEEDS: OttFeed[] = [
  { name: "IE Web Series", url: "https://indianexpress.com/section/entertainment/web-series/feed/", industry: "bollywood", region: "India" },
  { name: "Decider", url: "https://decider.com/feed/", industry: "hollywood", region: "Global" },
  { name: "Pinkvilla", url: "https://www.pinkvilla.com/feed", industry: "bollywood", region: "India" },
];

/* One desk should not own the board, so a source contributes at most this many rows per pass. */
export const PER_SOURCE_ROWS = 12;

/* A release desk covers streaming for a living, so a plain season number counts there. On the general wires the
   same string covers episode recaps, casting notes and a video-game battle pass, so it does not count there. */
export const RELEASE_DESK_NAMES = new Set(OTT_FEEDS.map((feed) => feed.name));

/* Words that only ever mean home-screen release copy, wherever they appear. */
const FORMAT =
  /\b(?:ott|web series|web-series|mini ?series|streamer|streaming|digital premiere|direct to ott|now streaming)\b/i;

const SEASON = /\bseason\s?\d+\b/i;

const SERVICE =
  /\b(?:netflix|prime video|amazon prime|jio[- ]?hotstar|hotstar|aha|sun nxt|zee ?5|sony ?liv(?:e)?|disney\+|apple tv|hulu|peacock|hbo ?max|hmax|mubi|crunchyroll|paramount\+|jio cinema|manorama max)\b/i;

const RELEASE =
  /\b(?:stream|streams|streaming|premiere|premieres|premiering|drop|drops|dropping|arrive[sd]?|arriving|arrival|release[d]?|releasing|out now|lands? on|goes live|telecast|renew(?:s|ed|al|ing)?|reviv(?:e|ed|al)|final season|debut(?:s|ed)?|coming to)\b/i;

export function isOttMovement(text: string, fromReleaseDesk = false): boolean {
  const value = String(text ?? "");
  if (FORMAT.test(value)) return true;
  if (fromReleaseDesk && SEASON.test(value)) return true;
  return (SERVICE.test(value) || SEASON.test(value)) && RELEASE.test(value);
}

/* Ordered: the more specific brand string has to be tested before the shorter one it contains. */
export const PLATFORMS: { name: string; test: RegExp }[] = [
  { name: "Disney+ Hotstar", test: /disney\+ ?hotstar/i },
  { name: "Netflix", test: /netflix/i },
  { name: "Prime Video", test: /prime video|amazon prime/i },
  { name: "JioHotstar", test: /jio[- ]?hotstar|hotstar/i },
  { name: "Sun NXT", test: /sun nxt/i },
  { name: "ZEE5", test: /zee\s?5/i },
  { name: "Sony LIV", test: /sony ?liv(?:e)?/i },
  { name: "Aha", test: /\baha\b|aha originals/i },
  { name: "HBO Max", test: /hbo ?max|\bhmax\b/i },
  { name: "Paramount+", test: /paramount\+/i },
  /* Wire copy sets the brand off with either sign, so match the name rather than the punctuation. */
  { name: "Apple TV+", test: /\bapple tv\b/i },
  { name: "Crunchyroll", test: /crunchyroll/i },
  { name: "Mubi", test: /\bmubi\b/i },
  { name: "Jio Cinema", test: /jio cinema/i },
  { name: "Manorama Max", test: /manorama max/i },
  { name: "Hulu", test: /\bhulu\b/i },
  { name: "Peacock", test: /peacock/i },
  { name: "YouTube Premiere", test: /youtube (?:premiere|release|direct)/i },
];

export function detectPlatform(text: string): string {
  const value = String(text ?? "");
  for (const platform of PLATFORMS) if (platform.test.test(value)) return platform.name;
  return "Unlisted";
}

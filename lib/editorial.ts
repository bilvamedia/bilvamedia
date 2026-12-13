const GALLERY_URL = /(?:^|\/\/)(?:gallery|galleries)\.|\/(?:gallery|galleries|slideshows?|photogallery)\//i;

const PHOTO_BAIT =
  /\b(?:photo(?:graph|graphic|graphs)?|photos|photoshoot|photo[-\s]?shoot|pics?|pictures?|stills|pic talk|glimpses|galler(?:y|ies)|glamour|glamorous|spotted|candids?|paparazzi)\b/i;

const ADULT_OR_SEXUALISED =
  /\b(?:adult|erotic|nude|nudity|semi[-\s]?nude|topless|scantily|lingerie|underwear|bikini|cleavage|boobs?|breasts?|buttocks?|porn|pornograph\w*|sexy|sexual|sex\b|intimate|kissing|make[-\s]?out|bed[-\s]?scene|hot scene|bold scene|item song|item number)\b/i;

const CRIME_OR_VIOLENCE =
  /\b(?:murder(?:ed)?|manslaughter|killed|kills|stabb?(?:ed|ing)|assault(?:ed|s)?|rape[ds]?|molest(?:ed|ation)?|sexual harassment|harass(?:ed|ment)?|kidnap(?:ped|ping)?|abduct(?:ed|ion)?|abuse[ds]?|domestic violence|theft|robbery|burglary|fraud|scam|arrest(?:ed|s)?|jailed|prison|police|\bfir\b|raid(?:ed|s)?|criminal|crime|drugs?|narcotics|smuggl(?:ed|ing|er)|blackmail|extortion|suicide|self[-\s]?harm)\b/i;

const DISTRESS =
  /\b(?:accident|collision|stampede|crush(?:ed)?|injur(?:ed|y|ies)|hospital(?:ised|ized|ization)?|heart attack|cardiac arrest|stroke|coma|cancer|tumou?r|illness|medical emergency|health scare|food poisoning|pandemic|outbreak|disaster|tragedy|tragic|blast|explosion|bomb(?:ing|ed)?|terror(?:ist|ism)?|earthquake|cyclone|hurricane|landslide|avalanche|anxiety|anxious|panic|disturbing|graphic violence|violent|violence|gory|bloody)\b/i;

const DIVISIVE =
  /\b(?:caste|communal|religio(?:us|n)|religious|protest(?:s|ed|ing)?|boycott(?:ed|ing|s)?|ban(?:ned)?|hurt(?:ing)? (?:religious |community )?sentiments?|offend(?:ed|ing)?)\b/i;

const TOXIC_ABUSE =
  /\b(?:trolling|trolled|cyber[-\s]?bull(?:y|ies|ied|ying)|hate comments?|abusive comments?|online abuse|brutal trolling|body[-\s]?shaming)\b/i;

const TRAILER_VIDEO =
  /\b(?:trailers?|teasers?|posters?|first[-\s]look|glimpses?|announcement|cinemas?|theatrical|movies?|films?|box[-\s]office|interviews?|press meet|pre[-\s]release|release event|climax|scenes?|making (?:of|video)|behind the scenes|promos?|video jukebox|bollywood|tollywood)\b/i;

export function isRelevantVideo(row: { title?: unknown; summary?: unknown; kind?: unknown }): boolean {
  const kind = String(row.kind ?? "");
  if (kind !== "trailers") return true;
  return TRAILER_VIDEO.test(`${String(row.title ?? "")} ${String(row.summary ?? "")}`);
}

export function isUnsafeEditorial(...parts: string[]): boolean {
  const text = parts.filter(Boolean).join(" ").replace(/\s+/g, " ");
  if (!text) return false;
  return PHOTO_BAIT.test(text)
    || ADULT_OR_SEXUALISED.test(text)
    || CRIME_OR_VIOLENCE.test(text)
    || DISTRESS.test(text)
    || DIVISIVE.test(text)
    || TOXIC_ABUSE.test(text);
}

export function isUnsafeStory(row: { title?: unknown; summary?: unknown; url?: unknown }): boolean {
  const url = String(row.url ?? "");
  return GALLERY_URL.test(url) || isUnsafeEditorial(String(row.title ?? ""), String(row.summary ?? ""), url);
}

/* Photo-bait lives in the image path as often as in the headline, so the artwork URL gets its own narrow
   check. Kept separate from PHOTO_BAIT because "photo" alone is a normal CDN directory name. */
const GALLERY_ARTWORK = /(?:^|\/\/)(?:gallery|galleries)[./]|\/(?:gallery|galleries|slideshows?|photogallery|photoshoots?|wallpapers?|hot-galleries)\/|[._-](?:photoshoot|photo-shoot|paparazzi|wallpaper|lingerie|bikini)[._-]/i;

export function safeStoryImage(row: { title?: unknown; summary?: unknown; url?: unknown; image?: unknown }): string {
  const image = String(row.image ?? "");
  if (!/^https:\/\//i.test(image)) return "";
  if (isUnsafeStory({ title: row.title, summary: row.summary, url: row.url })) return "";
  if (GALLERY_ARTWORK.test(image)) return "";
  return image;
}

export function isUnsafeVideo(row: { title?: unknown; summary?: unknown; url?: unknown }): boolean {
  return isUnsafeEditorial(String(row.title ?? ""), String(row.summary ?? ""), String(row.url ?? ""));
}

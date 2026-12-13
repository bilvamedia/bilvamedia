/* Publishers increasingly keep the score off the RSS and put it in the article's own structured data. Only a
   Review node counts: an AggregateRating is the audience's average, and a number found in prose is somebody
   else's quote. Anything ambiguous returns 0 so the desk can say "no number filed" instead of inventing one. */

const NUMERIC = /^\d+(?:\.\d+)?$/;
const SCALES = [4, 5, 10];
const LD_BLOCK = /<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi;

const num = (value: unknown): number => {
  const text = typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() : "";
  return NUMERIC.test(text) ? Number(text) : NaN;
};

const norm = (value: unknown): string =>
  String(value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

const isType = (node: Record<string, unknown>, want: string): boolean => {
  const type = node["@type"];
  const list = Array.isArray(type) ? type : [type];
  return list.some((entry) => norm(entry) === want);
};

const collect = (value: unknown, out: Record<string, unknown>[], depth = 0): void => {
  if (depth > 8 || !value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const entry of value) collect(entry, out, depth + 1);
    return;
  }
  const node = value as Record<string, unknown>;
  out.push(node);
  for (const key of ["@graph", "mainEntity", "about", "itemReviewed", "review", "reviews"]) collect(node[key], out, depth + 1);
};

const labelOf = (node: Record<string, unknown>): string[] => {
  const nested = [node.itemReviewed, node.about].flatMap((entry) =>
    entry && typeof entry === "object" && !Array.isArray(entry) ? [(entry as Record<string, unknown>).name] : [],
  );
  return [node.name, node.headline, ...nested].map(norm).filter(Boolean);
};

const scoreOf = (node: Record<string, unknown>): number => {
  const rating = Array.isArray(node.reviewRating) ? node.reviewRating[0] : node.reviewRating;
  if (!rating || typeof rating !== "object") return 0;
  const raw = num((rating as Record<string, unknown>).ratingValue);
  if (!(raw > 0)) return 0;
  const declared = num((rating as Record<string, unknown>).bestRating ?? (rating as Record<string, unknown>).ratingMax);
  const scale = declared > 0 ? (SCALES.includes(declared) ? declared : 0) : raw <= 5 ? 5 : 0;
  if (!scale) return 0;
  return Math.min(5, Math.max(0.1, (raw / scale) * 5));
};

export function reviewScoreFromHtml(html: string, film: string): number {
  const needle = norm(film);
  const candidates: { score: number; named: boolean }[] = [];
  for (const block of String(html ?? "").matchAll(LD_BLOCK)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(block[1].replace(/[\u0000-\u001f]+/g, " "));
    } catch {
      continue;
    }
    const nodes: Record<string, unknown>[] = [];
    collect(parsed, nodes);
    for (const node of nodes) {
      if (!isType(node, "review")) continue;
      const score = scoreOf(node);
      if (!(score > 0)) continue;
      const labels = labelOf(node);
      const named = labels.length === 0 || labels.some((label) => label.includes(needle) || (needle.length > 3 && needle.includes(label)));
      candidates.push({ score, named });
    }
  }
  const usable = candidates.filter((candidate) => candidate.named);
  if (!usable.length) return 0;
  const first = usable[0].score;
  // Two different numbers on one page means we cannot tell whose verdict is whose.
  return usable.every((candidate) => Math.abs(candidate.score - first) < 0.05) ? first : 0;
}

import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { ArrowUpRight, Play, RefreshCw, Search, X } from "lucide-react";
import { InkEmpty, CurtainBand } from "@/components/illustrations";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { clockTime, dayMonth, industryLabel, perDay, timeAgo, verdict, views } from "@/lib/format";
import type { Meta, Source, Story, Video } from "@/lib/types";

/* The curtain colours carry information on this wing exactly as they do on the exchange: the edge down the
   left of a piece of artwork names where it came from, so a Telugu headline, a trailer and an OTT listing
   differ before you read their labels. The mapping is by source, never by mood, so the same industry is
   the same colour on every page. */
const INDUSTRY_EDGE: Record<string, string> = {
  telugu: "var(--cur-amber)",
  bollywood: "var(--cur-pink)",
  hollywood: "var(--cur-blue)",
  korean: "var(--cur-green)",
  anime: "var(--cur-flame)",
};

const KIND_EDGE: Record<Video["kind"], string> = {
  songs: "var(--cur-pink)",
  shorts: "var(--cur-green)",
  reviews: "var(--cur-amber)",
  trailers: "var(--cur-blue)",
  ott: "var(--cur-flame)",
};

export const industryEdge = (industry?: string) => INDUSTRY_EDGE[(industry ?? "").toLowerCase()] ?? "var(--cur-flame)";
export const kindEdge = (kind: Video["kind"]) => KIND_EDGE[kind] ?? "var(--cur-flame)";

export function Kicker({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <p className={`kicker ${className}`}>{children}</p>;
}

export function Panel({
  title,
  kicker,
  action,
  children,
  className = "",
}: {
  title: string;
  kicker?: string;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={`plate illo-grain relative overflow-hidden ${className}`}>
      <header className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-[var(--space-3)] py-[var(--space-2)]">
        <div className="min-w-0">
          {kicker ? <Kicker>{kicker}</Kicker> : null}
          <h2 className="font-display text-lg font-semibold sm:text-xl">{title}</h2>
        </div>
        {action ? <div className="shrink-0">{action}</div> : null}
      </header>
      <CurtainBand className="opacity-90" />
      <div className="p-[var(--space-3)]">{children}</div>
    </section>
  );
}

export function LiveBadge({ meta, onRefresh }: { meta: Meta; onRefresh?: () => void }) {
  const live = !meta.snapshot;
  return (
    <div className="flex flex-wrap items-center gap-[var(--space-2)] text-sm text-muted-foreground">
      <span className="pill" style={{ borderColor: live ? "var(--hairline)" : "var(--hotline)" }}>
        <span
          className={`pulse-dot inline-block size-2 rounded-full ${live ? "" : "opacity-70"}`}
          style={{ background: live ? "var(--site-accent)" : "var(--hotline)" }}
        />
        {live ? `live · ${meta.liveSources}/${meta.totalSources} sources` : "snapshot · feeds unreachable"}
      </span>
      <span className="whitespace-nowrap">
        updated {dayMonth(meta.capturedAt)} {clockTime(meta.capturedAt)} UTC
      </span>
      {onRefresh ? (
        <button
          type="button"
          onClick={onRefresh}
          className="pill hover:border-[color-mix(in_srgb,var(--site-accent)_60%,transparent)]"
        >
          <RefreshCw size={12} />
          refresh
        </button>
      ) : null}
    </div>
  );
}

export function FilterChips({
  options,
  value,
  onChange,
}: {
  options: { id: string; label: string }[];
  value: string;
  onChange: (id: string) => void;
}) {
  return (
    <div className="scrollbar-none edge-fade -mx-[var(--space-1)] flex gap-[var(--space-1)] overflow-x-auto px-[var(--space-1)] pb-1">
      {options.map((option) => {
        const active = option.id === value;
        return (
          <button
            key={option.id}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(option.id)}
            className={`pill shrink-0 ${active ? "" : "opacity-70 hover:opacity-100"}`}
            style={
              active
                ? { background: "var(--site-accent)", color: "var(--site-on-accent)", borderColor: "var(--site-accent)" }
                : undefined
            }
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

export function SearchField({
  value,
  onChange,
  placeholder,
}: {
  value: string;
  onChange: (next: string) => void;
  placeholder: string;
}) {
  return (
    <div className="relative w-full max-w-sm">
      <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
      <Input
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        aria-label={placeholder}
        className="border-hairline bg-plate pr-9 pl-9"
      />
      {value ? (
        <button
          type="button"
          onClick={() => onChange("")}
          aria-label="Clear search"
          className="absolute top-1/2 right-2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
        >
          <X className="size-4" />
        </button>
      ) : null}
    </div>
  );
}

/* Artwork sits in the same frame the exchange uses for a sample: an ink field, the curtain colour of its
   source down the left edge, and — when a wire sends no picture, or the picture has moved — the publisher's
   initial printed in the corner instead of a grey box. */
function Thumb({
  src,
  alt,
  className = "",
  edge = "var(--cur-flame)",
  initial = "T",
}: {
  src: string;
  alt: string;
  className?: string;
  edge?: string;
  initial?: string;
}) {
  const [failed, setFailed] = useState(false);
  if (!src || failed) {
    return (
      <div
        className={`frame mono-strip illo-grain relative overflow-hidden ${className}`}
        style={{ "--mono-ink": edge } as CSSProperties}
        aria-hidden
      >
        <span className="frame-edge" style={{ background: edge }} />
        <span className="poster-mono">{(initial.trim().charAt(0) || "T").toUpperCase()}</span>
      </div>
    );
  }
  return (
    <span className={`relative block overflow-hidden ${className}`}>
      <img
        src={src}
        alt={alt}
        loading="lazy"
        onError={() => setFailed(true)}
        className={`object-cover ${className}`}
      />
      <span className="frame-edge" style={{ background: edge }} aria-hidden />
    </span>
  );
}

/* The artwork is the play control, at every width: a phone has no room for a
   labelled button beside a two-line title, and the headline already carries the
   link out to the publisher. */
function VideoArt({
  video,
  onSelect,
  selected = false,
  thumbClass,
  chip,
}: {
  video: Video;
  onSelect?: (video: Video) => void;
  selected?: boolean;
  thumbClass: string;
  chip?: ReactNode;
}) {
  const art = (
    <>
      <Thumb src={video.thumbnail} alt="" className={thumbClass} edge={kindEdge(video.kind)} initial={video.channelName} />
      {onSelect ? (
        <span className="play-disc" aria-hidden>
          <Play size={11} fill="currentColor" />
        </span>
      ) : null}
      {chip}
    </>
  );
  if (!onSelect) {
    return (
      <a href={video.url} target="_blank" rel="noopener noreferrer" className="relative shrink-0">
        {art}
      </a>
    );
  }
  return (
    <button
      type="button"
      onClick={() => onSelect(video)}
      aria-label={`Play ${video.title} inline`}
      aria-pressed={selected}
      className="play-frame relative shrink-0"
    >
      {art}
    </button>
  );
}

export function StoryMeta({ item }: { item: Story }) {
  return (
    <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
      <span className="text-foreground/80">{item.source}</span>
      <span aria-hidden>·</span>
      <span>{timeAgo(item.publishedAt)}</span>
      {item.industry ? (
        <>
          <span aria-hidden>·</span>
          <span className="uppercase tracking-[0.08em]">{industryLabel(item.industry)}</span>
        </>
      ) : null}
      {item.platform && item.platform !== "Unlisted" ? (
        <>
          <span aria-hidden>·</span>
          <span className="text-[color:var(--site-accent-text)]">{item.platform}</span>
        </>
      ) : null}
    </p>
  );
}

export function StoryRow({ item, promoted = false }: { item: Story; promoted?: boolean }) {
  return (
    <article className="rule-accent flex gap-[var(--space-3)] border-b border-hairline pb-[var(--space-3)]">
      <Thumb src={item.image} alt="" className="size-20 shrink-0 rounded-md sm:size-24" edge={industryEdge(item.industry)} initial={item.source} />
      <div className="min-w-0 flex-1">
        <StoryMeta item={item} />
        <h3 className={`mt-1 ${promoted ? "text-2xl" : "text-lg"} font-semibold`}>
          <a href={item.url} target="_blank" rel="noopener noreferrer" className="hover:text-[color:var(--site-accent-text)]">
            {item.title}
          </a>
        </h3>
        {item.summary ? <p className="clamp-two mt-1 text-sm text-muted-foreground">{item.summary}</p> : null}
      </div>
    </article>
  );
}

export function StoryCard({ item }: { item: Story }) {
  return (
    <article className="plate plate-hover flex flex-col overflow-hidden">
      <Thumb src={item.image} alt="" className="aspect-video w-full" edge={industryEdge(item.industry)} initial={item.source} />
      <div className="flex flex-1 flex-col gap-2 p-[var(--space-3)]">
        <StoryMeta item={item} />
        <h3 className="text-lg font-semibold">
          <a href={item.url} target="_blank" rel="noopener noreferrer" className="hover:text-[color:var(--site-accent-text)]">
            {item.title}
          </a>
        </h3>
        {item.summary ? <p className="clamp-two text-sm text-muted-foreground">{item.summary}</p> : null}
        <a
          href={item.url}
          target="_blank"
          rel="noopener noreferrer"
          className="mt-auto inline-flex items-center gap-1 text-sm text-[color:var(--site-accent-text)]"
        >
          Read at {item.source} <ArrowUpRight className="size-4" />
        </a>
      </div>
    </article>
  );
}

export function ScoreDial({ score }: { score: number }) {
  /* A dash inside a dial-shaped slot reads as a widget that failed to load. Most desks write the verdict in
     prose, so the missing number is the normal state and gets a plain statement instead of an empty circle. */
  if (!(score > 0)) {
    return (
      <p className="w-fit shrink-0 self-start whitespace-nowrap rounded-full border border-dashed border-[color:var(--hairline)] px-2 py-1 text-[0.7rem] text-muted-foreground">
        no number filed
      </p>
    );
  }
  return (
    <div className="flex items-center gap-2">
      <div
        className="flex size-11 shrink-0 items-center justify-center rounded-full font-display text-lg"
        style={{ border: "2px solid var(--site-accent)", color: "var(--site-accent-text)" }}
        aria-hidden
      >
        {score.toFixed(1)}
      </div>
      <div className="text-xs text-muted-foreground">
        <p className="font-display uppercase tracking-[0.1em] text-foreground/85">{verdict(score)}</p>
        <p>out of 5</p>
      </div>
    </div>
  );
}

export function Bar({ value, max, tone = "accent" }: { value: number; max: number; tone?: "accent" | "cool" }) {
  const pct = max > 0 ? Math.max(2, Math.round((value / max) * 100)) : 0;
  return (
    <div className="h-1.5 w-full overflow-hidden rounded-full" style={{ background: "var(--hairline)" }}>
      <div
        className="bar-fill h-full rounded-full"
        style={{ width: `${pct}%`, background: tone === "accent" ? "var(--site-accent)" : "var(--color-chart-3)" }}
      />
    </div>
  );
}

export function StatTile({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="illo-ink illo-grain px-[var(--space-3)] py-[var(--space-2)]">
      <p className="illo-eyebrow">{label}</p>
      <p className="font-display text-2xl leading-tight sm:text-3xl" style={{ color: "var(--sun)" }}>{value}</p>
      {hint ? <p className="illo-ink-body mt-1 text-xs">{hint}</p> : null}
    </div>
  );
}

export function VideoEmbed({ video }: { video: Video }) {
  if (!/^[A-Za-z0-9_-]{11}$/.test(video.videoId)) return null;
  return (
    <iframe
      src={`https://www.youtube-nocookie.com/embed/${video.videoId}?autoplay=1&playsinline=1&rel=0`}
      title={video.title}
      loading="lazy"
      allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
      referrerPolicy="strict-origin-when-cross-origin"
      allowFullScreen
      className="aspect-video w-full rounded-lg border border-hairline bg-black"
    />
  );
}

export function VideoPlayer({ video, onClose }: { video: Video; onClose: () => void }) {
  const ref = useRef<HTMLElement>(null);

  /* The player is printed above the list, so a click on a row low on the board would otherwise look like nothing
     happened. Bring it to the reader, and hand it focus so keyboard and screen-reader users land on the clip. */
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    node.focus({ preventScroll: true });
    node.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "start" });
  }, [video.videoId]);

  return (
    <section ref={ref} tabIndex={-1} className="plate p-[var(--space-3)]" aria-label="Inline video player">
      <header className="mb-[var(--space-2)] flex flex-col gap-[var(--space-2)] sm:flex-row sm:items-start sm:justify-between sm:gap-[var(--space-3)]">
        <div className="min-w-0">
          <Kicker>now playing · {video.channelName}</Kicker>
          <h2 className="text-lg font-semibold">{video.title}</h2>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <a href={video.url} target="_blank" rel="noopener noreferrer" className="pill inline-flex items-center gap-1">
            YouTube <ArrowUpRight size={12} />
          </a>
          <button type="button" onClick={onClose} aria-label="Close inline player" className="pill inline-flex items-center gap-1">
            <X size={12} /> Close
          </button>
        </div>
      </header>
      <VideoEmbed video={video} />
    </section>
  );
}

export function VideoRow({
  video,
  rank,
  maxViews,
  onSelect,
  selected = false,
}: {
  video: Video;
  rank: number;
  maxViews: number;
  onSelect?: (video: Video) => void;
  selected?: boolean;
}) {
  const speed = perDay(video.publishedAt, video.views);
  return (
    <li className="flex items-start gap-[var(--space-2)] border-b border-hairline py-[var(--space-3)] last:border-0 sm:gap-[var(--space-3)]">
      <span className="rank w-5 shrink-0 text-right" data-top={rank <= 3 ? "" : undefined} aria-hidden>
        {rank}
      </span>
      <VideoArt video={video} onSelect={onSelect} selected={selected} thumbClass="aspect-video w-[104px] rounded-lg sm:w-28" />
      <div className="min-w-0 flex-1">
        {/* A clamped title cannot be a flex item: Chrome sizes -webkit-box by its
            longest line, so the row grows past the phone instead of wrapping.
            The track is pinned to zero minimum, which is what makes the two-line
            clamp real. */}
        <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-2">
          <a
            href={video.url}
            target="_blank"
            rel="noopener noreferrer"
            className="clamp-two text-base leading-snug font-semibold hover:text-[color:var(--site-accent-text)]"
          >
            {video.title}
          </a>
          {onSelect ? (
            <button
              type="button"
              onClick={() => onSelect(video)}
              aria-label={`Play ${video.title} inline`}
              aria-pressed={selected}
              className="pill hidden shrink-0 items-center gap-1 sm:inline-flex"
              style={selected ? { background: "var(--site-accent)", color: "var(--site-on-accent)", borderColor: "var(--site-accent)" } : undefined}
            >
              <Play size={11} fill="currentColor" />
              {selected ? "Playing" : "Play inline"}
            </button>
          ) : null}
        </div>
        <p className="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
          <span>{video.channelName}</span>
          <span aria-hidden>·</span>
          <span>{timeAgo(video.publishedAt)}</span>
          <span aria-hidden>·</span>
          <span className="text-[color:var(--site-accent-text)]">{views(speed)}/day</span>
        </p>
        <div className="mt-2 flex items-center gap-2">
          <Bar value={video.views} max={maxViews} />
          <span className="font-display w-12 shrink-0 text-right text-sm tabular-nums sm:w-14">{views(video.views)}</span>
        </div>
      </div>
    </li>
  );
}

export function VideoCard({ video, onSelect, selected = false }: { video: Video; onSelect?: (video: Video) => void; selected?: boolean }) {
  const speed = perDay(video.publishedAt, video.views);
  return (
    <article className="plate plate-hover flex flex-col overflow-hidden">
      <VideoArt
        video={video}
        onSelect={onSelect}
        selected={selected}
        thumbClass="aspect-video w-full"
        chip={
          <span className="pill absolute bottom-2 left-2" style={{ background: "rgba(0,0,0,.65)", color: "#fff6e9", borderColor: "transparent" }}>
            {views(video.views)} views
          </span>
        }
      />
      <div className="flex flex-1 flex-col gap-1 p-[var(--space-3)]">
        <h3 className="clamp-two text-base font-semibold">
          <a href={video.url} target="_blank" rel="noopener noreferrer" className="hover:text-[color:var(--site-accent-text)]">
            {video.title}
          </a>
        </h3>
        <p className="mt-auto text-xs text-muted-foreground">
          {video.channelName} · {timeAgo(video.publishedAt)} · {views(speed)} views/day
        </p>
        {onSelect ? (
          <button
            type="button"
            onClick={() => onSelect(video)}
            aria-label={`Play ${video.title} inline`}
            aria-pressed={selected}
            className="pill mt-2 inline-flex items-center justify-center gap-1"
            style={selected ? { background: "var(--site-accent)", color: "var(--site-on-accent)", borderColor: "var(--site-accent)" } : undefined}
          >
            <Play size={11} fill="currentColor" /> {selected ? "Playing" : "Play inline"}
          </button>
        ) : null}
      </div>
    </article>
  );
}

export function SkeletonRows({ rows = 4, height = 96 }: { rows?: number; height?: number }) {
  return (
    <div className="flex flex-col gap-[var(--space-2)]" aria-busy>
      {Array.from({ length: rows }, (_, index) => (
        <Skeleton key={index} className="w-full rounded-lg" style={{ height }} />
      ))}
    </div>
  );
}

export function EmptyState({ title, hint }: { title: string; hint: string }) {
  return <InkEmpty title={title} body={hint} className="w-full" />;
}

export function SourceGrid({ sources }: { sources: Source[] }) {
  const failed = sources.filter((source) => source.status === "error");
  return (
    <div className="flex flex-wrap gap-[var(--space-1)]">
      {sources.map((source) => (
        <span
          key={source.name}
          className="pill"
          title={`${source.count} items in the last 21 days · ${source.region}`}
          style={{ opacity: source.status === "ok" ? 1 : 0.55, borderColor: source.status === "ok" ? "var(--hairline)" : "var(--hotline)" }}
        >
          {source.name}
          <span className="text-muted-foreground">{source.count}</span>
        </span>
      ))}
      {failed.length ? (
        <p className="mt-2 w-full text-xs text-muted-foreground">
          {failed.map((source) => source.name).join(", ")} did not answer this pass; their slots stay filled by the desk snapshot.
        </p>
      ) : null}
    </div>
  );
}

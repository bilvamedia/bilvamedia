import { useEffect, useMemo, useRef, useState, type FormEvent, type MouseEvent } from "react";
import { Link } from "@/lib/router";
import { marketplaceApi } from "@/marketplace/lib/api";
import type { Brief, TalentProfile } from "@/marketplace/types";
import { ProfileCard } from "@/marketplace/components/ProfileCard";
import { BriefCard } from "@/marketplace/components/BriefCard";
import { usePreviewMap } from "@/marketplace/components/Showcase";
import { previewPathsFor } from "@/marketplace/lib/showcase";
import { modeLabels } from "@/marketplace/lib/format";
import { InkEmpty, PageHead } from "@/marketplace/components/Illustrations";

type Taxonomy = { roles: Array<{ id: string; label: string }>; skills: Array<{ id: string; label: string; roleId: string }> };

const FILTER_KEYS = ["city", "language", "role", "skill", "mode", "availability"] as const;
const availabilityOptions = [
  { value: "available", label: "Available now" },
  { value: "limited", label: "Limited availability" },
  { value: "unavailable", label: "Not taking work" },
];
const fieldClass = "field-input";
const selectClass = "field-input field-select";

export function Discovery() {
  const [taxonomy, setTaxonomy] = useState<Taxonomy>({ roles: [], skills: [] });
  const [taxonomyFailed, setTaxonomyFailed] = useState(false);
  const [profiles, setProfiles] = useState<TalentProfile[]>([]);
  const [briefs, setBriefs] = useState<Brief[]>([]);
  const [filters, setFilters] = useState<URLSearchParams>(() => new URLSearchParams());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  // Two quick filter submits race: the earlier response used to arrive last and repaint the grid with
  // rows that do not match the filter count shown beside them. Stamped like the request detail loads.
  const generation = useRef(0);

  const load = async (next: URLSearchParams) => {
    const mine = ++generation.current;
    const current = () => mine === generation.current;
    setLoading(true);
    setError("");
    // brief.list rejects the availability key, so only profile.list receives it.
    const briefFilters = new URLSearchParams(next);
    briefFilters.delete("availability");
    try {
      const [profileResult, briefResult] = await Promise.all([
        marketplaceApi<{ profiles: TalentProfile[] }>(`profile.list&${next}`),
        marketplaceApi<{ briefs: Brief[] }>(`brief.list&${briefFilters}`),
      ]);
      if (!current()) return;
      setProfiles(profileResult.profiles);
      setBriefs(briefResult.briefs);
    } catch (cause) {
      if (!current()) return;
      setProfiles([]);
      setBriefs([]);
      setError(cause instanceof Error ? cause.message : "Discovery could not be loaded.");
    } finally {
      if (current()) setLoading(false);
    }
  };

  useEffect(() => {
    void load(new URLSearchParams());
    marketplaceApi<Taxonomy>("taxonomy.list")
      .then((result) => setTaxonomy(result))
      .catch(() => setTaxonomyFailed(true));
  }, []);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const next = new URLSearchParams();
    for (const key of FILTER_KEYS) {
      const value = String(data.get(key) ?? "").trim();
      if (value) next.set(key, value);
    }
    setFilters(next);
    void load(next);
  };

  const clear = (event: MouseEvent<HTMLButtonElement>) => {
    event.currentTarget.form?.reset();
    const empty = new URLSearchParams();
    setFilters(empty);
    void load(empty);
  };

  const activeFilters = [...filters.keys()].length;
  const labels = Object.fromEntries([...taxonomy.roles, ...taxonomy.skills].map((entry) => [entry.id, entry.label]));
  // One batch for the whole board rather than a signature request per tile.
  const previewPaths = useMemo(() => previewPathsFor(profiles), [profiles]);
  const previews = usePreviewMap(previewPaths);

  return (
    <div className="flex flex-col gap-[var(--space-4)]">
      <PageHead
        kicker="curated discovery"
        title="Find the next collaborator"
        lede="Published profiles and open briefs from verified adult professionals. Filter by city, language, role, skill, and how you want to work together."
      />

      <form onSubmit={submit} className="plate ticket grid gap-3 p-[var(--space-3)] sm:grid-cols-2 lg:grid-cols-3">
        <label className="field-row"><span className="field-label">City</span><input name="city" className={fieldClass} placeholder="Hyderabad" maxLength={100} /></label>
        <label className="field-row"><span className="field-label">Language</span><input name="language" className={fieldClass} placeholder="English" maxLength={60} /></label>
        <label className="field-row">
          <span className="field-label">Role</span>
          <select name="role" className={selectClass} defaultValue="">
            <option value="">Any role</option>
            {taxonomy.roles.map((role) => <option key={role.id} value={role.id}>{role.label}</option>)}
          </select>
        </label>
        <label className="field-row">
          <span className="field-label">Skill</span>
          <select name="skill" className={selectClass} defaultValue="">
            <option value="">Any skill</option>
            {taxonomy.skills.map((skill) => <option key={skill.id} value={skill.id}>{skill.label}</option>)}
          </select>
        </label>
        <label className="field-row">
          <span className="field-label">Availability</span>
          <select name="availability" className={selectClass} defaultValue="">
            <option value="">Any availability</option>
            {availabilityOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
        </label>
        <label className="field-row">
          <span className="field-label">Collaboration</span>
          <select name="mode" className={selectClass} defaultValue="">
            <option value="">Any mode</option>
            {Object.entries(modeLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        <div className="flex flex-wrap items-center gap-2 sm:col-span-2 lg:col-span-3">
          <button className="pill" type="submit">Apply filters</button>
          <button className="pill" type="button" onClick={clear} disabled={!activeFilters}>Clear filters</button>
          {activeFilters ? <span className="text-xs text-muted-foreground">{activeFilters} filter{activeFilters === 1 ? "" : "s"} applied</span> : null}
        </div>
      </form>

      {taxonomyFailed ? (
        <p className="text-sm text-muted-foreground">Role and skill options could not be loaded. City, language, availability, and collaboration filters still work.</p>
      ) : null}

      <p role="status" className="text-sm text-muted-foreground">
        {loading ? "Loading the curated exchange…" : error ? "" : `${profiles.length} ${profiles.length === 1 ? "profile" : "profiles"} and ${briefs.length} ${briefs.length === 1 ? "brief" : "briefs"} match this search.`}
      </p>

      {error ? (
        <div role="alert" className="plate flex flex-wrap items-center justify-between gap-2 p-[var(--space-3)] text-sm">
          <span>{error}</span>
          <button className="pill" type="button" onClick={() => void load(filters)}>Try again</button>
        </div>
      ) : null}

      <section className="flex flex-col gap-[var(--space-3)]">
        <h2 className="section-title">People</h2>
        {profiles.length ? (
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {profiles.map((profile) => (
              <ProfileCard
                key={profile.id}
                profile={profile}
                labels={labels}
                media={(profile.previewPath && previews[profile.previewPath]) || null}
              />
            ))}
          </div>
        ) : loading ? null : (
          <InkEmpty
            title="No one in this frame yet"
            body="Widen the city or the language and the board fills up. A profile appears here once its owner publishes it and a moderator has approved the samples."
          />
        )}
      </section>

      <section className="flex flex-col gap-[var(--space-3)]">
        <h2 className="section-title">Briefs</h2>
        {briefs.length ? (
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {briefs.map((brief) => <BriefCard key={brief.id} brief={brief} />)}
          </div>
        ) : loading ? null : (
          <InkEmpty
            title="No briefs on the board"
            body="You see published briefs you are allowed to open. Post one of your own and it goes to a moderator before it reaches the board."
            action={<Link to="/talent/briefs" className="pill">Write a brief</Link>}
          />
        )}
      </section>
    </div>
  );
}

export default Discovery;

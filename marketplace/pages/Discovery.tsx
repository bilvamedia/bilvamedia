import { useEffect, useRef, useState, type FormEvent, type MouseEvent } from "react";
import { marketplaceApi } from "@/marketplace/lib/api";
import type { Brief, TalentProfile } from "@/marketplace/types";
import { ProfileCard } from "@/marketplace/components/ProfileCard";
import { BriefCard } from "@/marketplace/components/BriefCard";
import { modeLabels } from "@/marketplace/lib/format";
import { Kicker } from "@/components/bits";

type Taxonomy = { roles: Array<{ id: string; label: string }>; skills: Array<{ id: string; label: string; roleId: string }> };

const FILTER_KEYS = ["city", "language", "role", "skill", "mode", "availability"] as const;
const availabilityOptions = [
  { value: "available", label: "Available now" },
  { value: "limited", label: "Limited availability" },
  { value: "unavailable", label: "Not taking work" },
];
const fieldClass = "w-full rounded-md border border-hairline bg-plate p-2";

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

  return (
    <div className="flex flex-col gap-[var(--space-4)]">
      <header>
        <Kicker>curated discovery</Kicker>
        <h1 className="mt-1 text-3xl font-bold sm:text-4xl">Find the next collaborator</h1>
        <p className="mt-2 max-w-2xl text-muted-foreground">
          Published profiles and open briefs from verified adult professionals. Filter by city, language, role, skill, and how you want to work together.
        </p>
      </header>

      <form onSubmit={submit} className="plate grid gap-3 p-[var(--space-3)] sm:grid-cols-2 lg:grid-cols-3">
        <label className="flex flex-col gap-1 text-sm">City<input name="city" className={fieldClass} placeholder="Hyderabad" maxLength={100} /></label>
        <label className="flex flex-col gap-1 text-sm">Language<input name="language" className={fieldClass} placeholder="English" maxLength={60} /></label>
        <label className="flex flex-col gap-1 text-sm">
          Role
          <select name="role" className={fieldClass} defaultValue="">
            <option value="">Any role</option>
            {taxonomy.roles.map((role) => <option key={role.id} value={role.id}>{role.label}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-sm">
          Skill
          <select name="skill" className={fieldClass} defaultValue="">
            <option value="">Any skill</option>
            {taxonomy.skills.map((skill) => <option key={skill.id} value={skill.id}>{skill.label}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-sm">
          Availability
          <select name="availability" className={fieldClass} defaultValue="">
            <option value="">Any availability</option>
            {availabilityOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-sm">
          Collaboration
          <select name="mode" className={fieldClass} defaultValue="">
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
        <h2 className="text-2xl font-semibold">People</h2>
        {profiles.length ? (
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {profiles.map((profile) => <ProfileCard key={profile.id} profile={profile} labels={labels} />)}
          </div>
        ) : loading ? null : (
          <p className="plate p-[var(--space-3)] text-sm text-muted-foreground">No public profiles match these filters yet. Try a wider city or language.</p>
        )}
      </section>

      <section className="flex flex-col gap-[var(--space-3)]">
        <h2 className="text-2xl font-semibold">Briefs</h2>
        {briefs.length ? (
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {briefs.map((brief) => <BriefCard key={brief.id} brief={brief} />)}
          </div>
        ) : loading ? null : (
          <p className="plate p-[var(--space-3)] text-sm text-muted-foreground">No visible briefs match these filters yet. Members see published briefs they are allowed to open.</p>
        )}
      </section>
    </div>
  );
}

export default Discovery;

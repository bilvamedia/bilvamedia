import { useEffect, useState, type FormEvent } from "react";
import { ApiError, marketplaceApi } from "@/marketplace/lib/api";
import { useAuth } from "@/marketplace/lib/auth";
import { modeLabels } from "@/marketplace/lib/format";
import { WorkPanel } from "@/marketplace/components/WorkPanel";
import { Kicker } from "@/components/bits";
import type { CollaborationMode, TalentProfile } from "@/marketplace/types";

type Input = {
  slug: string; headline: string; bio: string; city: string;
  collaborationModes: CollaborationMode[]; availability: string;
  availabilityStatus: TalentProfile["availabilityStatus"]; roleIds: string[]; skillIds: string[];
};
type Role = { id: string; label: string };
type Skill = { id: string; roleId: string; label: string };

const empty: Input = {
  slug: "", headline: "", bio: "", city: "", collaborationModes: [],
  availability: "", availabilityStatus: "limited", roleIds: [], skillIds: [],
};

// Marketplace failures reach the client as "code: human sentence"; only the sentence is shown.
function describeError(error: unknown, fallback: string): string {
  const message = error instanceof ApiError ? error.message.replace(/^[a-z0-9_]+:\s*/, "") : "";
  return message || fallback;
}

function toggleValue<T>(values: T[], value: T): T[] {
  return values.includes(value) ? values.filter((item) => item !== value) : [...values, value];
}

function parseLanguages(text: string): string[] {
  return text.split(",").map((language) => language.trim()).filter(Boolean);
}

export default function ProfileEditor() {
  const { user } = useAuth();
  const [form, setForm] = useState<Input>(empty);
  const [languagesText, setLanguagesText] = useState("");
  const [roles, setRoles] = useState<Role[]>([]);
  const [skills, setSkills] = useState<Skill[]>([]);
  const [profileId, setProfileId] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [publishing, setPublishing] = useState(false);

  useEffect(() => {
    let active = true;
    Promise.all([
      marketplaceApi<{ roles: Role[]; skills: Skill[] }>("taxonomy.list"),
      marketplaceApi<{ profile: TalentProfile | null }>("profile.me"),
    ]).then(([taxonomy, own]) => {
      if (!active) return;
      setRoles(taxonomy.roles);
      setSkills(taxonomy.skills);
      if (own.profile) {
        setProfileId(own.profile.id);
        setForm({
          slug: own.profile.slug, headline: own.profile.headline, bio: own.profile.bio, city: own.profile.city,
          collaborationModes: own.profile.collaborationModes,
          availability: own.profile.availability, availabilityStatus: own.profile.availabilityStatus,
          roleIds: own.profile.roles, skillIds: own.profile.skills,
        });
        setLanguagesText(own.profile.languages.join(", "));
      }
    }).catch((error: unknown) => {
      if (!active) return;
      setFailed(true);
      setMessage(describeError(error, "The profile could not be loaded."));
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);

  const selectRole = (roleId: string) => {
    setForm((current) => {
      const roleIds = toggleValue(current.roleIds, roleId);
      return {
        ...current,
        roleIds,
        // The server rejects skills that belong to a role that is no longer selected.
        skillIds: current.skillIds.filter((skillId) => {
          const skill = skills.find((entry) => entry.id === skillId);
          return !skill || roleIds.includes(skill.roleId);
        }),
      };
    });
  };

  const check = (): string | null => {
    const languages = parseLanguages(languagesText);
    if (!languages.length) return "Add at least one language.";
    if (languages.length > 10) return "List up to 10 languages, separated by commas.";
    if (!form.collaborationModes.length) return "Select at least one collaboration mode.";
    if (!form.roleIds.length) return "Select at least one role.";
    if (form.roleIds.length > 8) return "Select up to 8 roles.";
    if (!form.skillIds.length) return "Select at least one skill under the roles you chose.";
    if (form.skillIds.length > 30) return "Select up to 30 skills.";
    return null;
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    const problem = check();
    if (problem) {
      setFailed(true);
      setMessage(problem);
      return;
    }
    setSaving(true);
    setMessage("");
    setFailed(false);
    try {
      const result = await marketplaceApi<{ profile: TalentProfile }>("profile.upsert", {
        method: "POST",
        idempotencyKey: crypto.randomUUID(),
        body: {
          ...form,
          slug: form.slug.trim().toLowerCase(),
          languages: parseLanguages(languagesText),
        },
      });
      setProfileId(result.profile.id);
      setMessage("Profile saved privately. Add moderated work samples before publishing.");
    } catch (error) {
      setFailed(true);
      setMessage(describeError(error, "The profile could not be saved."));
    } finally {
      setSaving(false);
    }
  };

  const publish = async () => {
    if (!profileId) return;
    setPublishing(true);
    setMessage("");
    setFailed(false);
    try {
      await marketplaceApi("profile.publish", { method: "POST", idempotencyKey: crypto.randomUUID(), body: { profileId } });
      setMessage("Profile published. Verified members can now find you.");
    } catch (error) {
      setFailed(true);
      setMessage(describeError(error, "The profile could not be published."));
    } finally {
      setPublishing(false);
    }
  };

  if (loading) return <p className="plate p-[var(--space-4)]">Loading your profile…</p>;

  const visibleSkills = skills.filter((skill) => form.roleIds.includes(skill.roleId));

  return (
    <>
    <section className="plate mx-auto max-w-3xl p-[var(--space-4)]">
      <Kicker>your listing</Kicker>
      <h1 className="mt-1 text-3xl font-bold">My professional profile</h1>
      <p className="mt-2 text-sm text-muted-foreground">Everything here is private until you publish. A moderator approves each work sample before anyone else can see it.</p>
      <form onSubmit={save} className="mt-[var(--space-3)] flex flex-col gap-[var(--space-3)]">
        <label className="flex flex-col gap-1 text-sm">
          Profile URL
          <input className="rounded-md border border-hairline bg-plate p-2" required maxLength={80} pattern="[a-z0-9]+(?:-[a-z0-9]+)*"
            autoComplete="off" title="Lowercase letters, numbers and single dashes between words" placeholder="your-name"
            value={form.slug} onChange={(event) => setForm({ ...form, slug: event.target.value })} />
          <span className="text-xs text-muted-foreground">Lowercase letters, numbers and dashes, like an @handle.</span>
        </label>
        <label className="flex flex-col gap-1 text-sm">
          Headline
          <input className="rounded-md border border-hairline bg-plate p-2" required maxLength={120} placeholder="Character actor · Mumbai · 8 years on set"
            value={form.headline} onChange={(event) => setForm({ ...form, headline: event.target.value })} />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          Bio
          <textarea className="rounded-md border border-hairline bg-plate p-2" required maxLength={2000} rows={5}
            value={form.bio} onChange={(event) => setForm({ ...form, bio: event.target.value })} />
        </label>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="flex flex-col gap-1 text-sm">
            City
            <input className="rounded-md border border-hairline bg-plate p-2" required maxLength={100}
              value={form.city} onChange={(event) => setForm({ ...form, city: event.target.value })} />
          </label>
          <label className="flex flex-col gap-1 text-sm">
            Languages, comma-separated
            <input className="rounded-md border border-hairline bg-plate p-2" required maxLength={620} placeholder="Hindi, English, Marathi"
              value={languagesText} onChange={(event) => setLanguagesText(event.target.value)} />
            <span className="text-xs text-muted-foreground">Up to 10 languages.</span>
          </label>
        </div>
        <label className="flex flex-col gap-1 text-sm">
          Availability
          <textarea className="rounded-md border border-hairline bg-plate p-2" required maxLength={500} rows={3}
            placeholder="Weekday evenings and weekends, short notice within Mumbai."
            value={form.availability} onChange={(event) => setForm({ ...form, availability: event.target.value })} />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          Availability status
          <select className="rounded-md border border-hairline bg-plate p-2" value={form.availabilityStatus}
            onChange={(event) => setForm({ ...form, availabilityStatus: event.target.value as Input["availabilityStatus"] })}>
            <option value="available">Available</option>
            <option value="limited">Limited</option>
            <option value="unavailable">Unavailable</option>
          </select>
        </label>
        <fieldset className="rounded-md border border-hairline p-[var(--space-2)]">
          <legend className="px-1 text-sm font-semibold">Collaboration modes</legend>
          {(["skill_exchange", "barter", "paid"] as CollaborationMode[]).map((mode) => (
            <label key={mode} className="mr-4 inline-flex items-center gap-2 text-sm">
              <input type="checkbox" checked={form.collaborationModes.includes(mode)}
                onChange={() => setForm((current) => ({ ...current, collaborationModes: toggleValue(current.collaborationModes, mode) }))} />
              {modeLabels[mode]}
            </label>
          ))}
        </fieldset>
        <fieldset className="rounded-md border border-hairline p-[var(--space-2)]">
          <legend className="px-1 text-sm font-semibold">Roles</legend>
          {roles.length ? roles.map((role) => (
            <label key={role.id} className="mr-4 inline-flex items-center gap-2 text-sm">
              <input type="checkbox" checked={form.roleIds.includes(role.id)} onChange={() => selectRole(role.id)} />
              {role.label}
            </label>
          )) : <p className="text-sm text-muted-foreground">No roles are listed yet. The pilot team publishes the role list.</p>}
        </fieldset>
        <fieldset className="rounded-md border border-hairline p-[var(--space-2)]">
          <legend className="px-1 text-sm font-semibold">Skills</legend>
          {!form.roleIds.length ? <p className="text-sm text-muted-foreground">Choose a role first to see its skills.</p> : null}
          {form.roleIds.length && !visibleSkills.length ? <p className="text-sm text-muted-foreground">No skills are listed for the chosen roles yet.</p> : null}
          {visibleSkills.map((skill) => (
            <label key={skill.id} className="mr-4 inline-flex items-center gap-2 text-sm">
              <input type="checkbox" checked={form.skillIds.includes(skill.id)}
                onChange={() => setForm((current) => ({ ...current, skillIds: toggleValue(current.skillIds, skill.id) }))} />
              {skill.label}
            </label>
          ))}
        </fieldset>
        <div className="flex flex-wrap gap-2">
          <button className="pill" type="submit" disabled={saving}>{saving ? "Saving…" : "Save profile"}</button>
          <button className="pill" type="button" disabled={!profileId || publishing || user?.verificationStatus !== "approved"} onClick={publish}>
            {publishing ? "Publishing…" : "Publish profile"}
          </button>
        </div>
      </form>
      {!profileId ? (
        <p className="mt-3 text-sm text-muted-foreground">Save the profile first — work samples attach to a saved profile, and publishing needs an approved identity check plus at least one approved work sample.</p>
      ) : user?.verificationStatus !== "approved" ? (
        <p className="mt-3 text-sm text-muted-foreground">Publishing unlocks once your adult verification is approved.</p>
      ) : null}
      {message ? (
        <p role={failed ? "alert" : "status"} className={`mt-3 text-sm ${failed ? "text-[color:var(--hotline-text)]" : "text-muted-foreground"}`}>{message}</p>
      ) : null}
    </section>
    {profileId ? <WorkPanel profileId={profileId} /> : null}
    </>
  );
}

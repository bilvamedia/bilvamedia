import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link, useRoute } from "@/lib/router";
import { Kicker } from "@/components/bits";
import { marketplaceApi } from "@/marketplace/lib/api";
import { useAuth } from "@/marketplace/lib/auth";
import type { Brief, CollaborationMode } from "@/marketplace/types";
import { BriefCard } from "@/marketplace/components/BriefCard";
import { InkEmpty, PageHead } from "@/marketplace/components/Illustrations";

const FIELD = "field-input";
const LABEL = "field-row min-w-0";
const GROUP = "m-0 border-0 p-0";

type TaxonomyRole = { id: string; label: string };
type TaxonomySkill = { id: string; label: string; roleId: string };

function textField(form: FormData, name: string): string {
  return String(form.get(name) ?? "").trim();
}

function listField(form: FormData, name: string): string[] {
  return [...new Set(form.getAll(name).map((value) => String(value).trim()).filter(Boolean))];
}

function moneyField(form: FormData, name: string): number | null {
  const raw = textField(form, name);
  return raw === "" ? null : Number(raw);
}

function languageField(form: FormData): string[] {
  return [...new Set(textField(form, "languages").split(",").map((value) => value.trim()).filter(Boolean))];
}

export function Briefs({ compose }: { compose?: boolean } = {}) {
  const route = useRoute();
  const { user } = useAuth();
  const composerRef = useRef<HTMLFormElement>(null);
  const [briefs, setBriefs] = useState<Brief[]>([]);
  const [roles, setRoles] = useState<TaxonomyRole[]>([]);
  const [skills, setSkills] = useState<TaxonomySkill[]>([]);
  const [mode, setMode] = useState<CollaborationMode>("paid");
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState("");
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);
  const [publishedId, setPublishedId] = useState("");
  const [inviteBriefId, setInviteBriefId] = useState("");
  const [inviteMessage, setInviteMessage] = useState("");
  const [inviteFailed, setInviteFailed] = useState(false);
  const showComposer = compose ?? route.path === "/talent/briefs/new";

  const load = () =>
    marketplaceApi<{ briefs: Brief[] }>("brief.list")
      .then((result) => {
        setBriefs(result.briefs);
        setListError("");
      })
      .catch((error) => setListError(error instanceof Error ? error.message : "Briefs could not be loaded."))
      .finally(() => setLoading(false));

  useEffect(() => {
    void load();
    marketplaceApi<{ roles: TaxonomyRole[]; skills: TaxonomySkill[] }>("taxonomy.list")
      .then((result) => {
        setRoles(result.roles);
        setSkills(result.skills);
      })
      .catch(() => setListError("Role and skill filters could not be loaded."));
  }, []);

  useEffect(() => {
    if (showComposer) composerRef.current?.scrollIntoView({ block: "start" });
  }, [showComposer]);

  const ownedInviteOnly = briefs.filter((brief) => user && brief.ownerId === user.id && brief.visibility === "invite_only");

  const publish = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const element = event.currentTarget;
    const form = new FormData(element);
    const budgetMin = mode === "paid" ? moneyField(form, "budgetMin") : null;
    const budgetMax = mode === "paid" ? moneyField(form, "budgetMax") : null;
    const hasBudget = budgetMin !== null || budgetMax !== null;
    if (Number.isNaN(budgetMin) || Number.isNaN(budgetMax)) {
      setFailed(true);
      setPublishedId("");
      setMessage("Budgets must be numbers, or leave both empty.");
      return;
    }
    setMessage("Publishing…");
    setFailed(false);
    setPublishedId("");
    try {
      const result = await marketplaceApi<{ brief: Brief }>("brief.create", {
        method: "POST",
        idempotencyKey: crypto.randomUUID(),
        body: {
          title: textField(form, "title"),
          description: textField(form, "description"),
          roleIds: listField(form, "roleIds"),
          skillIds: listField(form, "skillIds"),
          deliverables: textField(form, "deliverables"),
          acceptanceCriteria: textField(form, "acceptanceCriteria"),
          deadline: textField(form, "deadline"),
          city: textField(form, "city"),
          remote: form.get("remote") === "on",
          languages: languageField(form),
          collaborationMode: mode,
          reciprocalDeliverable: mode === "barter" ? textField(form, "reciprocalDeliverable") : null,
          budgetMin,
          budgetMax,
          currency: mode === "paid" && hasBudget ? "INR" : null,
          paymentChannel: mode === "paid" ? textField(form, "paymentChannel") : null,
          usageRights: textField(form, "usageRights"),
          attribution: textField(form, "attribution"),
          revisionLimit: Number(textField(form, "revisionLimit") || "1"),
          cancellationTerms: textField(form, "cancellationTerms"),
          visibility: textField(form, "visibility") === "invite_only" ? "invite_only" : "verified",
        },
      });
      element.reset();
      setMode("paid");
      setPublishedId(result.brief.id);
      setMessage("Brief published.");
      await load();
    } catch (error) {
      setFailed(true);
      setMessage(error instanceof Error ? error.message : "The brief could not be published.");
    }
  };

  const invite = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const element = event.currentTarget;
    const form = new FormData(element);
    const briefId = textField(form, "briefId");
    const userId = textField(form, "userId");
    if (!briefId || !userId) return;
    setInviteMessage("Inviting…");
    setInviteFailed(false);
    try {
      await marketplaceApi("brief.invite", {
        method: "POST",
        idempotencyKey: crypto.randomUUID(),
        body: { briefId, userId },
      });
      element.reset();
      setInviteBriefId("");
      setInviteMessage("Invitation saved.");
      await load();
    } catch (error) {
      setInviteFailed(true);
      setInviteMessage(error instanceof Error ? error.message : "The invitation could not be saved.");
    }
  };

  const composer: ReactNode = (
    <form ref={composerRef} onSubmit={publish} className="plate ticket grid gap-[var(--space-4)] p-[var(--space-3)]">
      <div>
        <Kicker>new opportunity</Kicker>
        <h2 className="section-title">Write a brief</h2>
      </div>

      <fieldset className={GROUP}>
        <legend className="kicker mb-2">The work</legend>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className={`${LABEL} sm:col-span-2`}>
            <span className="field-label">Title</span>
            <input required name="title" maxLength={140} className={FIELD} placeholder="Actor for a 3-minute short film" />
          </label>
          <label className={`${LABEL} sm:col-span-2`}>
            <span className="field-label">Description</span>
            <textarea required name="description" maxLength={3000} rows={4} className={`${FIELD} field-textarea`} />
          </label>
          <label className={LABEL}>
            <span className="field-label">Deliverables</span>
            <textarea required name="deliverables" maxLength={2000} rows={3} className={`${FIELD} field-textarea`} />
          </label>
          <label className={LABEL}>
            <span className="field-label">Acceptance criteria</span>
            <textarea required name="acceptanceCriteria" maxLength={2000} rows={3} className={`${FIELD} field-textarea`} />
          </label>
          <label className={`${LABEL} sm:col-span-2`}>
            <span className="field-label">Roles needed (select at least one, up to 8)</span>
            <select required multiple size={5} name="roleIds" className={FIELD}>
              {roles.map((role) => <option key={role.id} value={role.id}>{role.label}</option>)}
            </select>
          </label>
          <label className={`${LABEL} sm:col-span-2`}>
            <span className="field-label">Skills needed (select at least one, up to 30)</span>
            <select required multiple size={6} name="skillIds" className={FIELD}>
              {roles.map((role) => {
                const scoped = skills.filter((skill) => skill.roleId === role.id);
                return scoped.length
                  ? <optgroup key={role.id} label={role.label}>{scoped.map((skill) => <option key={skill.id} value={skill.id}>{skill.label}</option>)}</optgroup>
                  : null;
              })}
              {skills
                .filter((skill) => !roles.some((role) => role.id === skill.roleId))
                .map((skill) => <option key={skill.id} value={skill.id}>{skill.label}</option>)}
            </select>
          </label>
        </div>
      </fieldset>

      <fieldset className={GROUP}>
        <legend className="kicker mb-2">When and where</legend>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className={LABEL}>
            <span className="field-label">Deadline</span>
            <input required type="date" name="deadline" min={new Date().toISOString().slice(0, 10)} className={FIELD} />
          </label>
          <label className={LABEL}>
            <span className="field-label">City</span>
            <input required name="city" maxLength={100} className={FIELD} placeholder="Hyderabad" />
          </label>
          <label className={`${LABEL} sm:col-span-2`}>
            <span className="field-label">Languages (comma separated)</span>
            <input required name="languages" maxLength={600} className={FIELD} placeholder="English, Hindi" />
          </label>
          <label className="flex min-w-0 items-center gap-2 text-sm">
            <input type="checkbox" name="remote" className="field-check" />
            Work can be remote
          </label>
        </div>
      </fieldset>

      <fieldset className={GROUP}>
        <legend className="kicker mb-2">How you will collaborate</legend>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className={LABEL}>
            <span className="field-label">Collaboration mode</span>
            <select
              name="collaborationMode"
              value={mode}
              onChange={(event) => setMode(event.target.value as CollaborationMode)}
              className={`${FIELD} field-select`}
            >
              <option value="paid">Paid</option>
              <option value="barter">Barter</option>
              <option value="skill_exchange">Skill exchange</option>
            </select>
          </label>
          <label className={LABEL}>
            <span className="field-label">Visibility</span>
            <select name="visibility" className={`${FIELD} field-select`}>
              <option value="verified">All verified adults</option>
              <option value="invite_only">Invited adults only</option>
            </select>
          </label>
          {mode === "paid" ? (
            <>
              <label className={LABEL}>
                <span className="field-label">Minimum budget (INR, optional)</span>
                <input name="budgetMin" type="number" min="0" step="0.01" className={FIELD} />
              </label>
              <label className={LABEL}>
                <span className="field-label">Maximum budget (INR, optional)</span>
                <input name="budgetMax" type="number" min="0" step="0.01" className={FIELD} />
              </label>
              <p className="text-xs text-muted-foreground sm:col-span-2">Budgets are indicative. Give both or neither. Payment settles outside Takeok.</p>
              <label className={`${LABEL} sm:col-span-2`}>
                <span className="field-label">External payment channel</span>
                <input required name="paymentChannel" maxLength={120} className={FIELD} placeholder="Bank transfer outside Takeok" />
              </label>
            </>
          ) : null}
          {mode === "barter" ? (
            <>
              <label className={`${LABEL} sm:col-span-2`}>
                <span className="field-label">Reciprocal deliverable</span>
                <textarea required name="reciprocalDeliverable" maxLength={1000} rows={3} className={`${FIELD} field-textarea`} />
              </label>
              <p className="text-xs text-muted-foreground sm:col-span-2">This is a direct exchange of work, not transferable Takeok credit.</p>
            </>
          ) : null}
          {mode === "skill_exchange" ? (
            <p className="text-xs text-muted-foreground sm:col-span-2">For learning and feedback only; no production deliverable and no commercial terms.</p>
          ) : null}
        </div>
      </fieldset>

      <fieldset className={GROUP}>
        <legend className="kicker mb-2">Terms</legend>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className={LABEL}>
            <span className="field-label">Usage rights</span>
            <input required name="usageRights" maxLength={1000} className={FIELD} />
          </label>
          <label className={LABEL}>
            <span className="field-label">Attribution</span>
            <input required name="attribution" maxLength={500} className={FIELD} />
          </label>
          <label className={LABEL}>
            <span className="field-label">Revision limit</span>
            <input required name="revisionLimit" type="number" min="0" max="20" defaultValue="1" className={FIELD} />
          </label>
          <label className={LABEL}>
            <span className="field-label">Cancellation terms</span>
            <input required name="cancellationTerms" maxLength={1000} className={FIELD} />
          </label>
        </div>
      </fieldset>

      <button type="submit" className="pill self-start">Publish brief</button>
      <p role={failed ? "alert" : "status"} className={failed ? "text-sm text-[color:var(--hotline-text)]" : "text-sm text-muted-foreground"}>
        {message}
        {publishedId ? <Link to={`/talent/briefs/${publishedId}`} className="pill ml-2">Open the brief</Link> : null}
      </p>
    </form>
  );

  return (
    <section className="grid min-w-0 gap-[var(--space-4)]">
      <PageHead
        kicker="brief-first collaboration"
        title="Opportunities"
        lede="Published briefs from verified adults. Open one to review the terms and, as its owner, send a request to an eligible collaborator."
        action={<Link to="/talent/briefs/new" className="pill" style={{ background: "var(--site-accent)", color: "var(--site-on-accent)" }}>Write a brief</Link>}
      />

      {showComposer ? composer : null}

      <section className="grid min-w-0 gap-[var(--space-3)]">
        {loading ? <p className="plate p-[var(--space-3)] text-sm text-muted-foreground">Loading briefs…</p> : null}
        {!loading && listError ? <p role="alert" className="plate p-[var(--space-3)] text-sm text-[color:var(--hotline-text)]">{listError}</p> : null}
        {!loading && !listError && !briefs.length ? (
          <InkEmpty
            title="Nothing on the board yet"
            body="Published briefs from verified adults appear here. Write one and it goes out to everyone you allow once it is published."
            action={<Link to="/talent/briefs/new" className="pill">Write a brief</Link>}
          />
        ) : null}
        <div className="grid gap-3 md:grid-cols-2">
          {briefs.map((brief) => <BriefCard key={brief.id} brief={brief} />)}
        </div>
      </section>

      {!showComposer ? composer : null}

      {ownedInviteOnly.length ? (
        <form onSubmit={invite} className="plate ticket grid gap-3 p-[var(--space-3)]">
          <div>
            <Kicker>invite-only</Kicker>
            <h2 className="card-title">Invite a verified adult to one of your briefs</h2>
          </div>
          <label className={LABEL}>
            <span className="field-label">Your brief</span>
            <select required name="briefId" value={inviteBriefId} onChange={(event) => setInviteBriefId(event.target.value)} className={`${FIELD} field-select`}>
              <option value="">Select a brief</option>
              {ownedInviteOnly.map((brief) => <option key={brief.id} value={brief.id}>{brief.title}</option>)}
            </select>
          </label>
          <label className={LABEL}>
            <span className="field-label">Verified member ID</span>
            <input
              required
              name="userId"
              maxLength={36}
              pattern="[0-9a-fA-F-]{36}"
              title="The member UUID from their profile, for example 3f2a1b6c-8d4e-4a7f-9c1b-2d5e6f7a8b90"
              className={FIELD}
            />
          </label>
          <button type="submit" className="pill self-start">Send invitation</button>
          {inviteMessage ? <p role={inviteFailed ? "alert" : "status"} className={`text-sm ${inviteFailed ? "text-[color:var(--hotline-text)]" : "text-muted-foreground"}`}>{inviteMessage}</p> : null}
        </form>
      ) : null}
    </section>
  );
}

export default Briefs;

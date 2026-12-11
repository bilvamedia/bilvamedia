import { useEffect, useState, type FormEvent } from "react";
import { Link } from "@/lib/router";
import { Kicker } from "@/components/bits";
import { StatusPill } from "@/marketplace/components/StatusPill";
import { ApiError, marketplaceApi } from "@/marketplace/lib/api";
import { useAuth } from "@/marketplace/lib/auth";
import { formatInr, modeLabels } from "@/marketplace/lib/format";
import type { Brief, MarketplaceRequest, RequestStatus, TalentProfile } from "@/marketplace/types";

const OPEN_STATUSES: RequestStatus[] = ["sent", "agreement_pending", "active", "submitted", "disputed"];
const MODE_DISCLOSURE: Record<Brief["collaborationMode"], string> = {
  paid: "Takeok does not hold funds or provide payment protection.",
  barter: "This is a direct exchange of work, not transferable Takeok credit.",
  skill_exchange: "For learning and feedback only; no production deliverable.",
};

function describeFailure(error: unknown, copy: { missing?: string; forbidden?: string; fallback?: string } = {}): string {
  if (error instanceof ApiError) {
    if (error.status === 404) return copy.missing ?? "This brief is not available to you. It may be closed, unlisted, or invite-only.";
    if (error.status === 403) return copy.forbidden ?? "You do not have access to this brief.";
    return error.message;
  }
  return error instanceof Error ? error.message : copy.fallback ?? "The brief could not be loaded.";
}

export function BriefDetail({ briefId }: { briefId: string }) {
  const { user } = useAuth();
  const [brief, setBrief] = useState<Brief | null>(null);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState("");
  const [labels, setLabels] = useState<Record<string, string>>({});
  const [providers, setProviders] = useState<TalentProfile[]>([]);
  const [providerFailure, setProviderFailure] = useState("");
  const [providersLoading, setProvidersLoading] = useState(false);
  const [requests, setRequests] = useState<MarketplaceRequest[]>([]);
  const [selected, setSelected] = useState("");
  const [sendState, setSendState] = useState<"idle" | "sending" | "sent" | "failed">("idle");
  const [sendMessage, setSendMessage] = useState("");

  const loadRequests = async (id: string) => {
    const listing = await marketplaceApi<{ requests: MarketplaceRequest[] }>("request.list");
    setRequests(listing.requests.filter((row) => row.briefId === id));
  };

  useEffect(() => {
    let active = true;
    setLoading(true);
    setFailure("");
    setBrief(null);
    setProviders([]);
    setRequests([]);
    setSelected("");
    setSendState("idle");
    setSendMessage("");
    marketplaceApi<{ brief: Brief }>(`brief.get&brief_id=${encodeURIComponent(briefId)}`)
      .then((result) => { if (active) setBrief(result.brief); })
      .catch((error) => { if (active) setFailure(describeFailure(error)); })
      .finally(() => { if (active) setLoading(false); });
    marketplaceApi<{ roles: Array<{ id: string; label: string }>; skills: Array<{ id: string; label: string }> }>("taxonomy.list")
      .then((taxonomy) => {
        if (active) setLabels(Object.fromEntries([...taxonomy.roles, ...taxonomy.skills].map((entry) => [entry.id, entry.label])));
      })
      .catch(() => {});
    return () => { active = false; };
  }, [briefId]);

  const isOwner = Boolean(user && brief && brief.ownerId === user.id);

  useEffect(() => {
    if (!isOwner || !brief) return;
    if (brief.status !== "published") return;
    let active = true;
    setProvidersLoading(true);
    Promise.all([
      marketplaceApi<{ providers: TalentProfile[] }>(`brief.providers&brief_id=${encodeURIComponent(brief.id)}`),
      loadRequests(brief.id),
    ])
      .then(([result]) => { if (active) setProviders(result.providers); })
      .catch((error) => {
        if (!active) return;
        setProviderFailure(describeFailure(error, {
          missing: "Eligible providers are listed only for your own published briefs.",
          forbidden: "Eligible providers are not available for this brief.",
          fallback: "Eligible providers could not be loaded.",
        }));
      })
      .finally(() => { if (active) setProvidersLoading(false); });
    return () => { active = false; };
  }, [isOwner, brief]);

  if (loading) return <p className="plate p-[var(--space-4)] text-sm text-muted-foreground">Loading brief…</p>;
  if (failure || !brief) {
    return (
      <section className="plate grid gap-[var(--space-3)] p-[var(--space-4)]">
        <p role="alert" className="text-sm text-[color:var(--hotline-text)]">{failure || "This brief is not available to you."}</p>
        <Link to="/talent/briefs" className="pill self-start">Back to briefs</Link>
      </section>
    );
  }

  const openRequests = requests.filter((row) => OPEN_STATUSES.includes(row.status));
  const requestedUsers = new Set(openRequests.map((row) => row.recipientUserId));
  const selectedProvider = providers.find((profile) => profile.userId === selected);
  const canSend = Boolean(selectedProvider) && !requestedUsers.has(selected) && sendState !== "sending";

  const send = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!selectedProvider) return;
    setSendState("sending");
    setSendMessage("");
    try {
      await marketplaceApi("request.create", {
        method: "POST",
        idempotencyKey: crypto.randomUUID(),
        body: { briefId: brief.id, recipientUserId: selectedProvider.userId },
      });
      setSendState("sent");
      setSendMessage(`Request sent to ${selectedProvider.headline}.`);
      await loadRequests(brief.id);
    } catch (error) {
      setSendState("failed");
      setSendMessage(
        error instanceof ApiError && error.code === "request_exists"
          ? "An open request already exists for this provider on this brief."
          : describeFailure(error, {
              missing: "This brief is no longer open for requests.",
              forbidden: "You cannot send a request for this brief.",
              fallback: "The request could not be sent.",
            }),
      );
    }
  };

  const rows: Array<[string, string]> = [
    ["Deadline", brief.deadline],
    ["City", brief.city],
    ["Remote", brief.remote ? "Remote possible" : "On site only"],
    ["Languages", brief.languages.join(", ")],
    ["Deliverables", brief.deliverables],
    ["Acceptance criteria", brief.acceptanceCriteria],
    ["Usage rights", brief.usageRights],
    ["Attribution", brief.attribution],
    ["Revision limit", String(brief.revisionLimit)],
    ["Cancellation terms", brief.cancellationTerms],
    ["Visibility", brief.visibility === "invite_only" ? "Invited verified adults only" : "All verified adults"],
  ];

  return (
    <article className="grid min-w-0 gap-[var(--space-4)]">
      <div>
        <Link to="/talent/briefs" className="pill">Back to briefs</Link>
      </div>

      <header className="plate p-[var(--space-4)]">
        <Kicker>{modeLabels[brief.collaborationMode]} · {brief.city}</Kicker>
        <h1 className="mt-1 text-3xl font-bold break-words">{brief.title}</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          {brief.status === "published" ? "Open for collaboration" : brief.status === "closed" ? "Closed for new requests" : "Draft — not visible to collaborators"}
        </p>
        <p className="mt-3 max-w-2xl break-words">{brief.description}</p>
        {brief.collaborationMode === "paid" ? (
          <div className="mt-[var(--space-3)] grid gap-1 text-sm">
            {brief.budgetMin !== null && brief.budgetMax !== null
              ? <p className="font-semibold">{formatInr(brief.budgetMin)} – {formatInr(brief.budgetMax)} {brief.currency ?? "INR"}</p>
              : <p className="text-muted-foreground">Budget agreed directly between the parties.</p>}
            <p>Payment channel: {brief.paymentChannel ?? "Not stated"}</p>
            <p className="text-xs text-muted-foreground">{MODE_DISCLOSURE.paid}</p>
          </div>
        ) : null}
        {brief.collaborationMode === "barter" ? (
          <div className="mt-[var(--space-3)] grid gap-1 text-sm">
            <p className="font-semibold">In exchange for: {brief.reciprocalDeliverable}</p>
            <p className="text-xs text-muted-foreground">{MODE_DISCLOSURE.barter}</p>
          </div>
        ) : null}
        {brief.collaborationMode === "skill_exchange" ? (
          <p className="mt-[var(--space-3)] text-sm text-muted-foreground">{MODE_DISCLOSURE.skill_exchange}</p>
        ) : null}
      </header>

      <section className="plate p-[var(--space-4)]">
        <Kicker>brief terms</Kicker>
        <h2 className="mt-1 text-2xl font-semibold">What the work involves</h2>
        <dl className="mt-[var(--space-3)] grid gap-[var(--space-2)] text-sm">
          <div className="flex flex-wrap gap-x-2">
            <dt className="kicker w-full sm:w-44">Roles</dt>
            <dd className="min-w-0 flex-1">{brief.roleIds.map((id) => labels[id] ?? id).join(", ")}</dd>
          </div>
          <div className="flex flex-wrap gap-x-2">
            <dt className="kicker w-full sm:w-44">Skills</dt>
            <dd className="min-w-0 flex-1">{brief.skillIds.map((id) => labels[id] ?? id).join(", ")}</dd>
          </div>
          {rows.map(([label, value]) => (
            <div key={label} className="flex flex-wrap gap-x-2">
              <dt className="kicker w-full sm:w-44">{label}</dt>
              <dd className="min-w-0 flex-1 break-words">{value}</dd>
            </div>
          ))}
        </dl>
      </section>

      {isOwner ? (
        <section className="plate grid gap-[var(--space-3)] p-[var(--space-4)]">
          <div>
            <Kicker>as the brief owner</Kicker>
            <h2 className="mt-1 text-2xl font-semibold">Send a request</h2>
          </div>

          {brief.status !== "published" ? (
            <p className="text-sm text-muted-foreground">Only a published brief can receive requests. Publish it before inviting a collaborator.</p>
          ) : (
            <>
              <form onSubmit={send} className="grid gap-[var(--space-3)]">
                {providersLoading ? <p className="text-sm text-muted-foreground">Checking eligible providers…</p> : null}
                {!providersLoading && providerFailure ? <p role="alert" className="text-sm text-[color:var(--hotline-text)]">{providerFailure}</p> : null}
                {!providersLoading && !providerFailure && !providers.length ? (
                  <p className="text-sm text-muted-foreground">
                    No eligible providers yet.
                    {brief.visibility === "invite_only"
                      ? " Invite verified adults from the briefs page, then check back."
                      : " Collaborators need a public profile that matches every role, skill, language, city and mode on this brief."}
                  </p>
                ) : null}
                {providers.length ? (
                  <fieldset className="m-0 border-0 p-0">
                    <legend className="kicker mb-2">Eligible providers</legend>
                    <ul className="grid gap-[var(--space-2)]">
                      {providers.map((profile) => {
                        const alreadySent = requestedUsers.has(profile.userId);
                        const checked = selected === profile.userId;
                        return (
                          <li key={profile.id} className="plate flex items-start gap-[var(--space-2)] p-[var(--space-2)]" style={checked ? { borderColor: "var(--site-accent)" } : undefined}>
                            <input
                              type="radio"
                              id={`provider-${profile.userId}`}
                              name="provider"
                              value={profile.userId}
                              checked={checked}
                              disabled={alreadySent}
                              onChange={() => { setSelected(profile.userId); setSendState("idle"); setSendMessage(""); }}
                              className="mt-1 size-4 shrink-0"
                            />
                            <label htmlFor={`provider-${profile.userId}`} className="min-w-0 flex-1 text-sm">
                              <span className="block font-semibold break-words">{profile.headline}</span>
                              <span className="block text-muted-foreground">{profile.city} · {profile.languages.join(" / ")}</span>
                              {alreadySent ? <span className="block text-xs text-muted-foreground">An open request already exists.</span> : null}
                            </label>
                            <Link to={`/talent/profile/${profile.id}`} className="pill shrink-0">Profile</Link>
                          </li>
                        );
                      })}
                    </ul>
                  </fieldset>
                ) : null}
                {providers.length ? <button type="submit" className="pill self-start" disabled={!canSend}>Send request</button> : null}
              </form>

              {sendMessage ? (
                <p role={sendState === "failed" ? "alert" : "status"} className={`text-sm ${sendState === "failed" ? "text-[color:var(--hotline-text)]" : "text-muted-foreground"}`}>
                  {sendMessage}
                  {sendState === "sent" ? <Link to="/talent/requests" className="pill ml-2">View requests</Link> : null}
                </p>
              ) : null}

              {openRequests.length ? (
                <div>
                  <Kicker>open requests</Kicker>
                  <ul className="mt-2 grid gap-[var(--space-1)] text-sm">
                    {openRequests.map((row) => {
                      const profile = providers.find((candidate) => candidate.userId === row.recipientUserId);
                      return (
                        <li key={row.id} className="flex flex-wrap items-center gap-2">
                          <span className="min-w-0 break-words">{profile ? profile.headline : "Previously invited collaborator"}</span>
                          <StatusPill status={row.status} />
                        </li>
                      );
                    })}
                  </ul>
                  <p className="mt-2 text-xs text-muted-foreground">
                    <Link to="/talent/requests" className="hover:text-[color:var(--site-accent-text)]">Manage every request</Link>
                  </p>
                </div>
              ) : null}
            </>
          )}
        </section>
      ) : (
        <p className="text-sm text-muted-foreground">Brief owners send requests. Providers accept or decline them from the requests page.</p>
      )}
    </article>
  );
}

export default BriefDetail;

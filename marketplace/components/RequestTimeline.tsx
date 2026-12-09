import { StatusPill } from "./StatusPill";
import { requestLabels } from "@/marketplace/lib/format";
import type { MarketplaceRequest } from "@/marketplace/types";

export type ParticipantNames = Record<string, string | undefined>;

const stamp = new Intl.DateTimeFormat("en-IN", { dateStyle: "medium", timeStyle: "short" });

export function formatRequestDate(value: string): string {
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? "Recent activity" : stamp.format(new Date(ms));
}

export function resolveParticipantName(userId: string, actorId: string, names: ParticipantNames, fallback = "Collaborator"): string {
  if (userId === actorId) return "You";
  return names[userId] ?? fallback;
}

export function requestParticipants(request: MarketplaceRequest, actorId: string, names: ParticipantNames) {
  const sender = resolveParticipantName(request.senderId, actorId, names, "Brief owner");
  const provider = resolveParticipantName(request.recipientUserId, actorId, names, "Provider");
  return {
    sender: sender === "You" ? "You (brief owner)" : `${sender} (brief owner)`,
    provider: provider === "You" ? "You (provider)" : `${provider} (provider)`,
    senderName: sender,
    providerName: provider,
  };
}

type TimelineEntry = { label: string; at: string };

function statusEntry(request: MarketplaceRequest, senderName: string, providerName: string): TimelineEntry | null {
  const provider = providerName === "You" ? "you" : providerName;
  const sender = senderName === "You" ? "you" : senderName;
  switch (request.status) {
    case "sent": return { label: `Awaiting a decision from ${provider}`, at: request.updatedAt };
    case "agreement_pending": return { label: "Agreement stage: both participants must sign the terms", at: request.updatedAt };
    case "active": return { label: "Agreement signed: the collaboration is active", at: request.updatedAt };
    case "submitted": return { label: "Work submitted for review", at: request.updatedAt };
    case "completed": return { label: "Both participants confirmed completion", at: request.updatedAt };
    case "declined": return { label: `Declined by ${provider}`, at: request.updatedAt };
    case "withdrawn": return { label: `Withdrawn by ${sender}`, at: request.updatedAt };
    case "cancelled": return { label: "Collaboration cancelled", at: request.updatedAt };
    case "disputed": return { label: "Dispute opened and sent to moderation", at: request.updatedAt };
    default: return null;
  }
}

export function requestTimeline(request: MarketplaceRequest, actorId: string, names: ParticipantNames): TimelineEntry[] {
  const { senderName, providerName } = requestParticipants(request, actorId, names);
  const entries: TimelineEntry[] = [{ label: `Request sent by ${senderName === "You" ? "you" : senderName}`, at: request.createdAt }];
  const current = statusEntry(request, senderName, providerName);
  if (request.disputedFrom) entries.push({ label: `Disputed from ${requestLabels[request.disputedFrom]}`, at: request.updatedAt });
  if (request.cancellationRequestedBy) {
    const name = resolveParticipantName(request.cancellationRequestedBy, actorId, names);
    entries.push({ label: `Cancellation requested by ${name === "You" ? "you" : name}`, at: request.updatedAt });
  }
  if (request.completionConfirmedBy) {
    const name = resolveParticipantName(request.completionConfirmedBy, actorId, names);
    entries.push({ label: `Final work confirmed by ${name === "You" ? "you" : name}`, at: request.updatedAt });
  }
  if (current) entries.push(current);
  return entries;
}

export function RequestTimeline({ request, actorId, names = {} }: {
  request: MarketplaceRequest;
  actorId: string;
  names?: ParticipantNames;
}) {
  const participants = requestParticipants(request, actorId, names);
  const entries = requestTimeline(request, actorId, names);
  return (
    <section className="plate p-[var(--space-3)]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">Collaboration status</h2>
        <StatusPill status={request.status} />
      </div>
      <dl className="mt-2 grid gap-[var(--space-2)] text-sm sm:grid-cols-2">
        <div>
          <dt className="text-muted-foreground">Brief owner</dt>
          <dd>{participants.sender}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Provider</dt>
          <dd>{participants.provider}</dd>
        </div>
      </dl>
      <ol className="mt-[var(--space-3)] space-y-2 text-sm">
        {entries.map((entry, index) => (
          <li key={`${entry.label}-${index}`} className="flex flex-wrap items-baseline justify-between gap-2 border-b border-hairline pb-2 last:border-b-0">
            <span>{entry.label}</span>
            <span className="text-xs text-muted-foreground">{formatRequestDate(entry.at)}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}

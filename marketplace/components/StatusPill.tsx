import type { RequestStatus } from "@/marketplace/types";
import { requestLabels } from "@/marketplace/lib/format";

export function StatusPill({ status }: { status: RequestStatus }) {
  const tone = status === "completed" ? "var(--cur-green)" : status === "disputed" || status === "cancelled" ? "var(--hotline)" : "var(--site-accent)";
  return <span className="pill" style={{ borderColor: tone }}>{requestLabels[status]}</span>;
}

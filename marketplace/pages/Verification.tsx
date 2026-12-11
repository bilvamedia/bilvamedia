import { useEffect, useState } from "react";
import { Link } from "@/lib/router";
import { ApiError, marketplaceApi } from "@/marketplace/lib/api";
import { UploadField, type UploadedFile } from "@/marketplace/components/UploadField";
import { Kicker } from "@/components/bits";
import type { VerificationCase } from "@/marketplace/types";

// Marketplace failures reach the client as "code: human sentence"; only the sentence is shown.
function describeError(error: unknown, fallback: string): string {
  const message = error instanceof ApiError ? error.message.replace(/^[a-z0-9_]+:\s*/, "") : "";
  return message || fallback;
}

export default function Verification() {
  const [verification, setVerification] = useState<VerificationCase | null>(null);
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);
  const [starting, setStarting] = useState(false);
  const [evidenceOpen, setEvidenceOpen] = useState(false);

  const load = () =>
    marketplaceApi<{ verification: VerificationCase | null; identityEvidence?: boolean }>("verification.status")
      .then((result) => {
        setVerification(result.verification);
        // The server owns this policy: media.signUpload refuses verification-private until the
        // approved evidence policy is enabled, so the control appears only when it can work.
        setEvidenceOpen(result.identityEvidence === true);
      })
      .catch((error: unknown) => {
        setFailed(true);
        setMessage(describeError(error, "The verification status could not be loaded."));
      });

  useEffect(() => { void load(); }, []);

  const start = async () => {
    setStarting(true);
    setMessage("");
    setFailed(false);
    try {
      await marketplaceApi("verification.create", { method: "POST", idempotencyKey: crypto.randomUUID(), body: {} });
      await load();
    } catch (error) {
      setFailed(true);
      setMessage(describeError(error, "Verification could not be started."));
    } finally {
      setStarting(false);
    }
  };

  const attach = async (file: UploadedFile) => {
    await marketplaceApi("verification.attach", {
      method: "POST",
      idempotencyKey: crypto.randomUUID(),
      body: { path: file.storagePath },
    });
    await load();
  };

  return (
    <section className="plate mx-auto max-w-xl p-[var(--space-4)]">
      <Kicker>adult verification</Kicker>
      <h1 className="mt-1 text-3xl font-bold">Adult verification</h1>
      <p className="mt-2 text-sm text-muted-foreground">Verification is a one-time identity check by the pilot team. Real identity documents are not collected in this pilot.</p>
      {!verification ? (
        <div className="mt-[var(--space-3)]">
          <p className="text-sm">Create your professional profile, then submit it for review.</p>
          <div className="mt-[var(--space-2)] flex flex-wrap gap-2">
            <button className="pill" type="button" onClick={start} disabled={starting}>{starting ? "Starting…" : "Start verification"}</button>
            <Link to="/talent/profile/edit" className="pill">Open my profile</Link>
          </div>
        </div>
      ) : null}
      {verification?.status === "pending" ? (
        <div className="mt-[var(--space-3)]">
          <p className="text-sm">Verification is under review.</p>
          {verification.storagePath ? (
            <p className="mt-1 text-sm text-muted-foreground">Your evidence is on file with the pilot team.</p>
          ) : null}
          {evidenceOpen ? (
            <div className="mt-[var(--space-2)] rounded-md border border-hairline p-[var(--space-2)]">
              <UploadField bucket="verification-private" onUploaded={attach} />
            </div>
          ) : (
            <p className="mt-[var(--space-2)] text-sm text-muted-foreground">No documents are needed for this pilot. The team checks your published profile and will ask you directly if anything else is required.</p>
          )}
        </div>
      ) : null}
      {verification?.status === "approved" ? (
        <div className="mt-[var(--space-3)]">
          <p className="text-sm">You are verified as an adult professional.</p>
          <Link to="/talent/discover" className="pill mt-[var(--space-2)]">Open discovery</Link>
        </div>
      ) : null}
      {verification?.status === "rejected" ? (
        <div className="mt-[var(--space-3)]">
          <p className="text-sm">Verification was not approved.</p>
          {verification.rejectionReason ? <p className="mt-1 text-sm text-muted-foreground">{verification.rejectionReason}</p> : null}
          <p className="mt-2 text-sm">A moderator must reset this case before you can submit again.</p>
        </div>
      ) : null}
      {message ? (
        <p role={failed ? "alert" : "status"} className={`mt-3 text-sm ${failed ? "text-[color:var(--hotline-text)]" : "text-muted-foreground"}`}>{message}</p>
      ) : null}
    </section>
  );
}

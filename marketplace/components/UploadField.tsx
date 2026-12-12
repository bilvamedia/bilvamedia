import { useState } from "react";
import { ApiError, marketplaceApi } from "@/marketplace/lib/api";

export type UploadBucket = "portfolio-private" | "verification-private";
export type UploadedFile = { storagePath: string; filename: string; mimeType: string; sizeBytes: number };

const accept: Record<UploadBucket, string> = {
  "verification-private": "image/jpeg,image/png,image/webp,application/pdf",
  "portfolio-private": "image/jpeg,image/png,image/webp,video/mp4,video/webm",
};

const hints: Record<UploadBucket, string> = {
  "verification-private": "JPG, PNG, WebP or PDF, up to 5 MB.",
  "portfolio-private": "JPG, PNG or WebP up to 10 MB, or MP4 and WebM video up to 100 MB.",
};

// Marketplace failures reach the client as "code: human sentence"; only the sentence is shown.
function describeError(error: unknown, fallback: string): string {
  const message = error instanceof ApiError ? error.message.replace(/^[a-z0-9_]+:\s*/, "") : "";
  return message || fallback;
}

export function UploadField({ bucket, onUploaded }: { bucket: UploadBucket; onUploaded: (file: UploadedFile) => Promise<void> }) {
  const [status, setStatus] = useState("");
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);

  const upload = async (file: File) => {
    setStatus("");
    setFailed(false);
    if (!file.type) {
      setFailed(true);
      setStatus("That file type is not recognised. Choose an image, video or PDF.");
      return;
    }
    setBusy(true);
    setStatus("Uploading…");
    try {
      const ticket = await marketplaceApi<{ path: string; signedUrl: string; token: string }>("media.signUpload", {
        method: "POST",
        body: { bucket, filename: file.name, mimeType: file.type, sizeBytes: file.size },
      });
      const response = await fetch(ticket.signedUrl, {
        method: "PUT",
        headers: { "Content-Type": file.type, "x-upsert": "false" },
        body: file,
      });
      if (!response.ok) throw new ApiError(response.status, "upload_failed", "The upload did not complete. Choose the file again.");
      await onUploaded({ storagePath: ticket.path, filename: file.name, mimeType: file.type, sizeBytes: file.size });
      setStatus("Uploaded and awaiting review.");
    } catch (error) {
      setFailed(true);
      setStatus(describeError(error, "The upload did not complete. Choose the file again."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <label className="field-row text-sm">
      <span className="field-label">{busy ? "Uploading a file…" : "Choose a file"}</span>
      <input
        type="file"
        className="field-input"
        disabled={busy}
        accept={accept[bucket]}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) void upload(file);
        }}
      />
      <span className="text-xs text-muted-foreground">{hints[bucket]}</span>
      <span role={failed ? "alert" : "status"} className={failed ? "text-[color:var(--hotline-text)]" : "text-muted-foreground"}>{status}</span>
    </label>
  );
}

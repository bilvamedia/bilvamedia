import { useRef, useState, type FormEvent } from "react";
import { ApiError, marketplaceApi } from "@/marketplace/lib/api";
import { getSupabase } from "@/marketplace/lib/supabase";
import type { CollaborationMode, Submission, SubmissionFile } from "@/marketplace/types";

type DraftFile = Omit<SubmissionFile, "id">;

const MAX_BYTES: Record<string, number> = {
  "image/jpeg": 10485760,
  "image/png": 10485760,
  "image/webp": 10485760,
  "video/mp4": 104857600,
  "video/webm": 104857600,
  "application/pdf": 52428800,
};
const ACCEPT = Object.keys(MAX_BYTES).join(",");
const MAX_FILES = 20;
const MAX_NOTES = 4000;
const fieldClass = "field-input field-textarea";

export function SubmissionForm({ requestId, requestVersion, mode, replace, onSubmit }: {
  requestId: string;
  requestVersion: number;
  mode: CollaborationMode;
  replace?: Submission;
  onSubmit: (submission: Submission, requestVersion: number) => void;
}) {
  const [notes, setNotes] = useState("");
  const [files, setFiles] = useState<DraftFile[]>([]);
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const pendingKey = useRef<string | null>(null);
  const changed = () => { pendingKey.current = null; setStatus(""); };
  const acceptsFiles = mode !== "skill_exchange";
  const ready = notes.trim().length > 0 && notes.trim().length <= MAX_NOTES && (!acceptsFiles || files.length > 0);

  const upload = async (file: File) => {
    const limit = MAX_BYTES[file.type];
    if (!limit) { setError("Choose a JPEG, PNG, WebP, MP4, WebM, or PDF file."); return; }
    if (file.size > limit) { setError(`${file.name} is over the ${Math.round(limit / 1_048_576)} MB limit for this file type.`); return; }
    if (files.length >= MAX_FILES) { setError("A submission can carry at most 20 files."); return; }
    setUploading(true);
    setError("");
    setStatus(`Uploading ${file.name}…`);
    try {
      const ticket = await marketplaceApi<{ path: string; signedUrl: string; token: string }>("media.signUpload", {
        method: "POST",
        body: { bucket: "deliverables-private", requestId, filename: file.name, mimeType: file.type, sizeBytes: file.size },
      });
      const { error: uploadError } = await getSupabase().storage
        .from("deliverables-private")
        .uploadToSignedUrl(ticket.path, ticket.token, file, { contentType: file.type });
      if (uploadError) throw new ApiError(502, "upload_failed", "Upload failed. Choose the file again.");
      changed();
      setFiles((current) => [...current, { storagePath: ticket.path, filename: file.name, mimeType: file.type, sizeBytes: file.size }]);
      setStatus(`${file.name} is ready to submit.`);
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : "Upload failed. Choose the file again.");
      setStatus("");
    } finally {
      setUploading(false);
    }
  };

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || uploading || !ready) return;
    setBusy(true);
    setError("");
    try {
      pendingKey.current ??= crypto.randomUUID();
      const body = replace
        ? { requestId, submissionId: replace.id, expectedVersion: requestVersion, notes: notes.trim(), files }
        : { requestId, notes: notes.trim(), files };
      const result = await marketplaceApi<{ submission: Submission; requestVersion: number }>(
        replace ? "submission.replace" : "submission.create",
        { method: "POST", idempotencyKey: pendingKey.current, body },
      );
      pendingKey.current = null;
      onSubmit(result.submission, result.requestVersion);
      setNotes("");
      setFiles([]);
      setStatus("");
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : "Submission was not saved. Keep the files and press Submit to retry.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="plate ticket grid gap-[var(--space-3)] p-[var(--space-3)]">
      <h2 className="card-title">{replace ? "Replace submission" : "Submit work"}</h2>
      <label className="field-row">
        <span className="field-label">Submission notes</span>
        <textarea className={fieldClass} rows={3} maxLength={MAX_NOTES} value={notes} onChange={(event) => { changed(); setNotes(event.target.value); }} required />
      </label>
      {acceptsFiles ? (
        <label className="field-row min-w-0">
          <span className="field-label">Deliverable files (private to this collaboration)</span>
          <input
            className="field-input"
            type="file"
            multiple
            accept={ACCEPT}
            disabled={busy || uploading || files.length >= MAX_FILES}
            onChange={(event) => {
              const chosen = Array.from(event.target.files ?? []);
              event.target.value = "";
              for (const file of chosen) void upload(file);
            }}
          />
        </label>
      ) : (
        <p className="text-sm text-muted-foreground">No production deliverable is owed; submit feedback notes to complete the exchange.</p>
      )}
      {files.length > 0 ? (
        <ul className="grid gap-1 text-sm">
          {files.map((file) => (
            <li key={file.storagePath} className="flex flex-wrap items-center justify-between gap-2">
              <span className="break-all">{file.filename}</span>
              <button type="button" className="pill" onClick={() => { changed(); setFiles((current) => current.filter((item) => item.storagePath !== file.storagePath)); }}>Remove</button>
            </li>
          ))}
        </ul>
      ) : null}
      {status ? <p role="status" className="text-sm text-muted-foreground">{status}</p> : null}
      {error ? <p role="alert" className="text-sm text-muted-foreground">{error}</p> : null}
      <button className="pill justify-self-start" type="submit" disabled={busy || uploading || !ready}>
        {busy ? "Submitting…" : replace ? "Replace submission" : "Submit"}
      </button>
    </form>
  );
}

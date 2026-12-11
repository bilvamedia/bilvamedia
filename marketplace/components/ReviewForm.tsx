import { useRef, useState, type FormEvent } from "react";
import { marketplaceApi } from "@/marketplace/lib/api";
import type { Review, ReviewCorrection } from "@/marketplace/types";

const inputClass = "rounded-md border border-hairline bg-plate p-2 text-sm";

export function ReviewForm({ requestId, review, onSaved }: { requestId: string; review?: Review; onSaved: (review: Review) => void }) {
  const [rating, setRating] = useState(String(review?.rating ?? 5));
  const [comment, setComment] = useState(review?.comment ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  // One key covers an unchanged retry so a dropped response cannot publish a second review.
  // Editing the draft clears it, because the retried request is then a different request.
  const pendingKey = useRef<string | null>(null);
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true); setError(""); setSuccess("");
    try {
      pendingKey.current ??= crypto.randomUUID();
      const body = { rating: Number(rating), comment };
      if (review) {
        await marketplaceApi<{ correction: ReviewCorrection }>("review.correctionRequest", { method: "POST", idempotencyKey: pendingKey.current, body: { ...body, reviewId: review.id } });
        setSuccess("Correction requested. The published review is unchanged.");
      } else {
        const created = await marketplaceApi<{ review: Review }>("review.create", { method: "POST", idempotencyKey: pendingKey.current, body: { ...body, requestId } });
        onSaved(created.review);
      }
      pendingKey.current = null;
    } catch (cause) { setError(cause instanceof Error ? cause.message : "The review could not be saved."); }
    finally { setBusy(false); }
  };
  return (
    <form onSubmit={submit} className="plate grid gap-[var(--space-3)] p-[var(--space-3)]">
      <h2 className="text-xl font-semibold">{review ? "Request a moderated correction" : "Leave a review"}</h2>
      <p className="text-sm text-muted-foreground">
        {review
          ? "Your published review stays as it is until a moderator approves a correction. Moderators see the current review and your proposed replacement."
          : "Your profile headline, the rating, and your comment appear on the other member's profile. A published review cannot be deleted, only corrected by a moderator."}
      </p>
      <label className="flex flex-col gap-1 text-sm">Rating
        <select className={inputClass} value={rating} onChange={(event) => { setRating(event.target.value); pendingKey.current = null; }}>
          <option value="5">5 — Excellent</option>
          <option value="4">4 — Good</option>
          <option value="3">3 — Adequate</option>
          <option value="2">2 — Poor</option>
          <option value="1">1 — Very poor</option>
        </select>
      </label>
      <label className="flex flex-col gap-1 text-sm">Comment
        <textarea className={inputClass} required rows={4} maxLength={2000} value={comment} onChange={(event) => { setComment(event.target.value); pendingKey.current = null; }} />
      </label>
      {error ? <p role="alert" className="text-sm text-[color:var(--hotline-text)]">{error}</p> : null}
      {success ? <p role="status" className="text-sm text-[color:var(--cur-green)]">{success}</p> : null}
      {review && !success ? <p className="text-sm text-muted-foreground">Correction requests are reviewed by a moderator.</p> : null}
      <button className="pill self-start" type="submit" disabled={busy || !comment.trim()}>{busy ? "Saving…" : review ? "Request correction" : "Publish review"}</button>
    </form>
  );
}

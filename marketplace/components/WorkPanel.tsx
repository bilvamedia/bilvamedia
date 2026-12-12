import { useEffect, useState, type FormEvent } from "react";
import { ApiError, marketplaceApi } from "@/marketplace/lib/api";
import { UploadField, type UploadedFile } from "@/marketplace/components/UploadField";
import { InkEmpty } from "@/marketplace/components/Illustrations";
import type { PortfolioItem } from "@/marketplace/types";

const statusLabels: Record<PortfolioItem["moderationStatus"], string> = {
  pending: "Waiting on a moderator",
  approved: "Approved",
  rejected: "Declined",
  hidden: "Hidden after a report",
};

// Marketplace failures reach the client as "code: human sentence"; only the sentence is shown.
function describeError(error: unknown, fallback: string): string {
  const message = error instanceof ApiError ? error.message.replace(/^[a-z0-9_]+:\s*/, "") : "";
  return message || fallback;
}

function titleFromFilename(filename: string): string {
  const base = filename.replace(/\.[A-Za-z0-9]{1,10}$/, "").replace(/[-_]+/g, " ").trim();
  return (base || filename).slice(0, 140);
}

function itemIds(items: PortfolioItem[]): string[] {
  return items.map((item) => item.id);
}

export function WorkPanel({ profileId }: { profileId: string }) {
  const [items, setItems] = useState<PortfolioItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [failed, setFailed] = useState(false);
  const [rights, setRights] = useState(false);
  const [link, setLink] = useState({ externalUrl: "", title: "", description: "" });

  useEffect(() => {
    // One read per profile, and a response is only allowed to paint the profile it was asked for.
    let active = true;
    setLoading(true);
    marketplaceApi<{ items: PortfolioItem[] }>(`portfolio.list&${new URLSearchParams({ profile_id: profileId })}`)
      .then((result) => { if (active) setItems(result.items); })
      .catch((error: unknown) => {
        if (!active) return;
        setFailed(true);
        setStatus(describeError(error, "Your work samples could not be loaded."));
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [profileId]);

  const report = (message: string, problem = false) => {
    setFailed(problem);
    setStatus(message);
  };

  const add = async (payload: Record<string, unknown>, done: string) => {
    setBusy(true);
    try {
      await marketplaceApi("portfolio.add", {
        method: "POST",
        idempotencyKey: crypto.randomUUID(),
        body: { profileId, rightsDeclared: true, ...payload },
      });
      const listed = await marketplaceApi<{ items: PortfolioItem[] }>(`portfolio.list&${new URLSearchParams({ profile_id: profileId })}`);
      setItems(listed.items);
      report(done);
      return true;
    } catch (error) {
      report(describeError(error, "The work sample could not be added."), true);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const addLink = async (event: FormEvent) => {
    event.preventDefault();
    if (!rights) {
      report("Tick the rights declaration before adding a work sample.", true);
      return;
    }
    const url = link.externalUrl.trim();
    const title = link.title.trim();
    if (!/^https?:\/\/\S+$/i.test(url)) {
      report("Give the full web address, starting with https://.", true);
      return;
    }
    if (!title) {
      report("Name the work sample so a reviewer knows what they are looking at.", true);
      return;
    }
    const added = await add({
      kind: "link", storagePath: null, externalUrl: url, title, description: link.description.trim(),
    }, "Link added. A moderator reviews it before anyone else sees it.");
    if (added) setLink({ externalUrl: "", title: "", description: "" });
  };

  const addFile = async (file: UploadedFile) => {
    if (!rights) {
      report("Tick the rights declaration before adding a work sample. The file is not listed yet.", true);
      return;
    }
    await add({
      kind: file.mimeType.startsWith("video/") ? "video" : "image",
      storagePath: file.storagePath,
      externalUrl: null,
      title: titleFromFilename(file.filename),
      description: "",
    }, "File added. A moderator reviews it before anyone else sees it.");
  };

  const move = async (index: number, delta: -1 | 1) => {
    const next = [...items];
    const swapped = index + delta;
    if (swapped < 0 || swapped >= next.length) return;
    [next[index], next[swapped]] = [next[swapped], next[index]];
    setBusy(true);
    try {
      const result = await marketplaceApi<{ items: PortfolioItem[] }>("portfolio.reorder", {
        method: "POST",
        idempotencyKey: crypto.randomUUID(),
        body: { profileId, itemIds: itemIds(next) },
      });
      setItems(result.items);
      report("Order saved.");
    } catch (error) {
      report(describeError(error, "The order could not be saved."), true);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (item: PortfolioItem) => {
    const confirmed = window.confirm(item.storagePath
      ? "Remove this work sample? Its file and the reviewer's decision go with it. This cannot be undone."
      : "Remove this work sample? The reviewer's decision goes with it. This cannot be undone.");
    if (!confirmed) return;
    setBusy(true);
    try {
      await marketplaceApi("portfolio.remove", {
        method: "POST",
        idempotencyKey: crypto.randomUUID(),
        body: { itemId: item.id },
      });
      setItems((current) => current.filter((entry) => entry.id !== item.id));
      report("Work sample removed.");
    } catch (error) {
      report(describeError(error, "The work sample could not be removed."), true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="plate ticket flex w-full max-w-3xl flex-col gap-[var(--space-3)] p-[var(--space-4)]">
      <h2 className="section-title">My work</h2>
      <p className="text-sm text-muted-foreground">
        Add what you have made or shot. Nothing here is public until your profile is published and a
        moderator approves the sample.
      </p>
      <label className="flex items-start gap-2 text-sm">
        <input className="field-check mt-1" type="checkbox" checked={rights} onChange={(event) => setRights(event.target.checked)} />
        <span>I have the rights to show this work, and I am adding only work I made or was paid to make.</span>
      </label>

      <div className="grid gap-3 sm:grid-cols-2">
        <form className="flex flex-col gap-2" onSubmit={(event) => void addLink(event)}>
          <h3 className="card-title">Link a piece</h3>
          <label className="field-row">
            <span className="field-label">Link address</span>
            <input className="field-input" required maxLength={2048}
              placeholder="https://vimeo.com/your-film" value={link.externalUrl}
              onChange={(event) => setLink({ ...link, externalUrl: event.target.value })} />
          </label>
          <label className="field-row">
            <span className="field-label">Work title</span>
            <input className="field-input" required maxLength={140}
              placeholder="Short film — camera operator" value={link.title}
              onChange={(event) => setLink({ ...link, title: event.target.value })} />
          </label>
          <label className="field-row">
            <span className="field-label">What the work shows</span>
            <textarea className="field-input field-textarea" maxLength={2000} rows={2}
              placeholder="Two actors, one handheld take, lit in available light." value={link.description}
              onChange={(event) => setLink({ ...link, description: event.target.value })} />
          </label>
          <button className="pill self-start" type="submit" disabled={busy}>Add link</button>
        </form>

        <div className="flex flex-col gap-2">
          <h3 className="card-title">Upload a clip or still</h3>
          <UploadField bucket="portfolio-private" onUploaded={addFile} />
          <p className="text-xs text-muted-foreground">
            A file is attached as a still or a clip named after the file. Rename it before uploading if you
            want a tidier title.
          </p>
        </div>
      </div>

      {loading ? (
        <p role="status" className="text-sm text-muted-foreground">Loading your work samples…</p>
      ) : items.length ? (
        <ul id="my-work-list" className="flex flex-col gap-2">
          {items.map((item, index) => (
            <li key={item.id} className="rule-accent flex flex-col gap-1 rounded-md border border-hairline p-[var(--space-2)]">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="card-title clamp-two">{item.title}</h3>
                <span className="pill">{statusLabels[item.moderationStatus]}</span>
              </div>
              {item.description ? <p className="clamp-two text-sm text-muted-foreground">{item.description}</p> : null}
              {item.moderationReason ? (
                <p className="text-sm text-[color:var(--hotline-text)]">Reviewer note: {item.moderationReason}</p>
              ) : null}
              <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <span>{item.kind === "link" ? "External link" : item.kind === "video" ? "Video file" : "Image file"}</span>
                <span className="flex flex-wrap gap-1">
                  <button className="pill" type="button" disabled={busy || index === 0} onClick={() => void move(index, -1)}>Move up</button>
                  <button className="pill" type="button" disabled={busy || index === items.length - 1} onClick={() => void move(index, 1)}>Move down</button>
                  <button className="pill" type="button" disabled={busy} onClick={() => void remove(item)}>Remove</button>
                </span>
              </p>
            </li>
          ))}
        </ul>
      ) : (
        <InkEmpty
          title="Nothing on the board yet"
          body="Publishing needs at least one approved sample, so add the piece you are most proud of — a clip, a still, or a link to the finished work."
        />
      )}

      {status ? (
        <p role={failed ? "alert" : "status"} className={`text-sm ${failed ? "text-[color:var(--hotline-text)]" : "text-muted-foreground"}`}>{status}</p>
      ) : null}
    </section>
  );
}

export default WorkPanel;

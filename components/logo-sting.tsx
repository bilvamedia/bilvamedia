import { useCallback, useEffect, useState } from "react";
import { BrandMark } from "@/components/brand-mark";

const SEEN_KEY = "takeok.brand.sting-seen";

/** Once per browser, and never for a visitor who asked for less motion. */
export function shouldPlaySting({ seen, reduceMotion }: { seen: boolean; reduceMotion: boolean }): boolean {
  return !seen && !reduceMotion;
}

export function useBrandSting() {
  const [active, setActive] = useState(false);

  useEffect(() => {
    let seen = true;
    try {
      seen = window.localStorage.getItem(SEEN_KEY) === "1";
    } catch {
      // Storage blocked (private mode, cookies off): treat the visitor as seen
      // so the overlay never returns on every navigation.
      seen = true;
    }
    const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    setActive(shouldPlaySting({ seen, reduceMotion }));
  }, []);

  const dismiss = useCallback(() => {
    setActive(false);
    try {
      window.localStorage.setItem(SEEN_KEY, "1");
    } catch {
      // Nothing to do: the flag is best-effort, the overlay is already closed.
    }
  }, []);

  return { active, dismiss };
}

export function StingPanel({ onDismiss }: { onDismiss: () => void }) {
  return (
    <div className="sting" onClick={onDismiss}>
      <div className="sting-inner">
        <BrandMark className="h-28 w-28 sm:h-36 sm:w-36" breathe />
        <p className="font-display text-4xl leading-none tracking-[0.04em] text-[#fff6e9] sm:text-5xl">TAKEOK</p>
        <p className="text-[0.7rem] tracking-[0.42em] text-[#ffd166] uppercase">entertainments</p>
        <span className="sting-strip" aria-hidden />
      </div>
      <button
        type="button"
        aria-label="Skip the brand intro"
        className="pill sting-skip"
        onClick={(event) => {
          event.stopPropagation();
          onDismiss();
        }}
      >
        skip
      </button>
    </div>
  );
}

export function LogoSting({ open, onDismiss }: { open: boolean; onDismiss: () => void }) {
  useEffect(() => {
    if (!open) return;
    const hold = window.setTimeout(onDismiss, 2600);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onDismiss();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.clearTimeout(hold);
      window.removeEventListener("keydown", onKey);
    };
  }, [open, onDismiss]);

  return open ? <StingPanel onDismiss={onDismiss} /> : null;
}

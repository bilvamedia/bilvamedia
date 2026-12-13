import { useId, type CSSProperties } from "react";
import { cn } from "@/lib/utils";

/**
 * The house mark: sl-03-valley-small. Plate, scalloped hem, five curtain
 * stripes, plaster valance and the three small lamps in the hem valleys.
 */
const HEM = "M26,34 H214 V168 Q190.5,206.0 167.0,168 Q143.5,206.0 120.0,168 Q96.5,206.0 73.0,168 Q49.5,206.0 26.0,168 Z";
const STRIPES = ["#ff2e7e", "#ffb800", "#00c48a", "#1e4dff", "#ff5e13"];
const LAMPS = [
  { cx: 73, fill: "#ff2e7e" },
  { cx: 120, fill: "#1e4dff" },
  { cx: 167, fill: "#ff5e13" },
];

export function BrandMark({
  className,
  strike = true,
  breathe = false,
}: {
  className?: string;
  strike?: boolean;
  breathe?: boolean;
}) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  return (
    <svg
      viewBox="0 0 240 240"
      className={cn("block shrink-0", strike && "mark-strike", breathe && "mark-breathe", className)}
      aria-hidden
    >
      <defs>
        <clipPath id={`${uid}-plate`}>
          <rect x="20" y="34" width="200" height="172" rx="26" />
        </clipPath>
        <clipPath id={`${uid}-hem`}>
          <path d={HEM} />
        </clipPath>
      </defs>
      <rect x="20" y="34" width="200" height="172" rx="26" fill="#fff0d2" />
      <g clipPath={`url(#${uid}-plate)`}>
        <g clipPath={`url(#${uid}-hem)`}>
          {STRIPES.map((fill, index) => {
            const x = 20 + index * 40;
            return (
              <g key={fill}>
                <rect x={x} y="34" width="40.6" height="172" fill={fill} />
                <rect x={x + 15} y="34" width="10" height="172" fill="#17111a" opacity=".28" />
                <rect x={x + 25} y="34" width="5" height="172" fill="#ffffff" opacity=".15" />
              </g>
            );
          })}
        </g>
        <rect x="26" y="34" width="188" height="13" fill="#fff6e9" />
        <rect x="26" y="52" width="188" height="4" fill="#fff6e9" opacity=".6" />
        {LAMPS.map((lamp, index) => (
          <g key={lamp.cx} className="mk-lamp" style={{ "--i": index } as CSSProperties}>
            <circle className="mk-glow" cx={lamp.cx} cy="182" r="15" fill={lamp.fill} opacity="0" />
            <circle className="mk-halo" cx={lamp.cx} cy="182" r="9" fill={lamp.fill} opacity="0" />
            <rect x={lamp.cx - 2.4} y="173" width="4.8" height="4" fill="#17111a" opacity=".5" />
            <circle cx={lamp.cx} cy="182" r="6" fill={lamp.fill} />
            <circle cx={lamp.cx} cy="182" r="7" fill="none" stroke="#17111a" strokeWidth="2" />
          </g>
        ))}
      </g>
      <rect x="20" y="34" width="200" height="172" rx="26" fill="none" stroke="#141416" strokeWidth="6" />
    </svg>
  );
}

import { formatDelta, type Trend } from "@/lib/buying/comp-history";

// formatDelta tone → theme text class.
export function toneClass(tone: "pos" | "neg" | "muted"): string {
  return tone === "pos" ? "text-pos" : tone === "neg" ? "text-neg" : "text-ink-muted";
}

/** Whole-dollar label for the MAX line and the mobile log ("$237"). */
export function wholeUsd(n: number): string {
  return `$${Math.round(n).toLocaleString("en-US")}`;
}

/** Compact mono delta badge: "▲ +9.1%", "▼ -5.1%", "— 0%", "1 comp", "—". */
export function DeltaBadge({ trend, className = "" }: { trend: Trend; className?: string }) {
  const d = formatDelta(trend);
  return (
    <span className={`text-[11px] font-semibold tabular-nums ${toneClass(d.tone)} ${className}`}>
      {d.text}
    </span>
  );
}

/** Subtle mono pill for a comp's source ("manual", "ebay", "130point"). */
export function SourcePill({ source, href }: { source: string | null; href: string | null }) {
  if (source == null && href == null) return <span className="text-ink-muted">—</span>;
  const label = source ?? "link";
  const cls =
    "inline-block whitespace-nowrap rounded-[2px] border border-line bg-chip-bg px-1.5 font-mono text-[10.5px] leading-[1.5] text-ink-muted";
  return href ? (
    <a href={href} target="_blank" rel="noopener noreferrer" className={`${cls} hover:text-ink`}>
      {label}
    </a>
  ) : (
    <span className={cls}>{label}</span>
  );
}

"use client";

import Spark from "@/components/dashboard/Spark";
import { sparkCents, trendColor, type CompPoint, type Trend } from "@/lib/buying/comp-history";
import { DeltaBadge } from "./shared";

// Desktop Trend column: sparkline + delta badge; toggles the row's drawer.
export default function TrendCell({
  comps,
  trend,
  open,
  controls,
  onToggle,
}: {
  comps: CompPoint[];
  trend: Trend;
  open: boolean;
  controls: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={open}
      aria-controls={open ? controls : undefined}
      title="Change vs. first comp"
      className="flex w-full flex-col items-start gap-0.5 text-left"
    >
      <Spark values={sparkCents(comps)} color={trendColor(trend.direction)} className="h-[26px] w-[72px]" />
      <span className="flex items-center gap-1 whitespace-nowrap leading-tight">
        <DeltaBadge trend={trend} />
        <span
          className={`text-[11px] text-ink-muted transition-transform ${open ? "rotate-180" : ""}`}
          aria-hidden
        >
          ▾
        </span>
      </span>
    </button>
  );
}

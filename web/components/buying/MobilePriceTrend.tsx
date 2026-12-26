"use client";

import { useState } from "react";
import { usd } from "@/lib/format";
import { computeTrend, safeHttpUrl, sortNewestFirst, type CompPoint } from "@/lib/buying/comp-history";
import CompTrendChart from "./CompTrendChart";
import { DeltaBadge, SourcePill, wholeUsd } from "./shared";

const LATEST = 5;

// "See more" price trend on the mobile card: 150px chart + stacked 2-line
// comp log (a 5-column table doesn't fit at 390px).
export default function MobilePriceTrend({
  comps,
  maxAllIn,
}: {
  comps: CompPoint[];
  maxAllIn: number | null;
}) {
  const [all, setAll] = useState(false);
  const rows = sortNewestFirst(comps);
  const shown = all ? rows : rows.slice(0, LATEST);

  return (
    <div className="min-w-0 space-y-2">
      <div className="flex items-center justify-between gap-3">
        <span className="text-[10.5px] font-semibold uppercase tracking-[0.14em] text-amber">
          Price trend
        </span>
        <DeltaBadge trend={computeTrend(comps)} />
      </div>
      <CompTrendChart comps={comps} maxAllIn={maxAllIn} className="h-[150px]" />
      {rows.length > 0 && (
        <ul className="divide-y divide-grid font-mono text-[12px] tabular-nums">
          {shown.map((c) => (
            <li key={c.id} className="min-w-0 py-1.5">
              <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                <span className="text-ink-muted">{c.observed_on}</span>
                <span className="text-ink-muted">·</span>
                <span className="font-semibold text-ink">{usd(c.price)}</span>
                {c.max_buy_price != null && (
                  <>
                    <span className="text-ink-muted">·</span>
                    <span className="text-amber">max {wholeUsd(Number(c.max_buy_price))}</span>
                  </>
                )}
                {(c.source != null || safeHttpUrl(c.source_url)) && (
                  <>
                    <span className="text-ink-muted">·</span>
                    <SourcePill source={c.source} href={safeHttpUrl(c.source_url)} />
                  </>
                )}
              </div>
              {c.notes && <p className="mt-0.5 wrap-anywhere text-[11.5px] text-ink-muted">{c.notes}</p>}
            </li>
          ))}
        </ul>
      )}
      {rows.length > LATEST && (
        <button
          type="button"
          onClick={() => setAll((v) => !v)}
          aria-expanded={all}
          className="lk text-[12px]"
        >
          {all ? "Show latest 5" : `Show all (${rows.length})`}
        </button>
      )}
    </div>
  );
}

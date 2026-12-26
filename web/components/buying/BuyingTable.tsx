"use client";

import { Fragment, useState } from "react";
import { usd } from "@/lib/format";
import { computeTrend, type CompPoint } from "@/lib/buying/comp-history";
import CompInput from "@/components/CompInput";
import CopyTitle from "@/components/CopyTitle";
import RowNotes from "@/components/RowNotes";
import CardImageLightbox from "@/components/CardImageLightbox";
import TrendCell from "./TrendCell";
import CompTrendChart from "./CompTrendChart";
import CompLog from "./CompLog";

/** One buying-list row, already resolved server-side. Plain data only. */
export type BuyingRow = {
  id: number;
  title: string;
  img?: string;
  latestComp: number | null;
  compAgeDays: number | null;
  isStale: boolean;
  maxAllIn: number | null;
  isManual: boolean;
  notes: string | null;
  soldUrl: string;
  searchUrl: string;
  pointUrl: string;
  /** Newest first. */
  comps: CompPoint[];
};

// Desktop (sm+) buying table. Client-side only for the per-row drawer state:
// several rows can be open at once so two targets can be compared stacked.
export default function BuyingTable({ rows }: { rows: BuyingRow[] }) {
  const [expanded, setExpanded] = useState<Set<number>>(() => new Set());

  function toggle(id: number) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  return (
    <table className="tb">
      <thead>
        <tr>
          <th>Card</th>
          <th className="r">Comp</th>
          <th className="w-[116px]">Trend</th>
          <th className="r">Target price</th>
          <th>Recent sales</th>
          <th>Listings</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((t) => {
          const open = expanded.has(t.id);
          const drawerId = `comp-drawer-${t.id}`;
          return (
            <Fragment key={t.id}>
              <tr>
                <td>
                  <div className="flex items-center gap-3.5">
                    {t.img && <CardImageLightbox src={t.img} alt={t.title} size="sm" />}
                    <div className="min-w-0">
                      <CopyTitle title={t.title}>{t.title}</CopyTitle>
                      <RowNotes itemId={t.id} initialNotes={t.notes} />
                    </div>
                  </div>
                </td>
                <td className="r">
                  <CompInput
                    itemId={t.id}
                    current={t.latestComp}
                    stale={t.isStale}
                    historyOpen={open}
                    onToggleHistory={() => toggle(t.id)}
                    ageLabel={
                      <>
                        {t.compAgeDays === 0 ? "today" : `${t.compAgeDays}d old`}
                        {t.isStale ? " · stale" : ""}
                      </>
                    }
                  />
                </td>
                <td className="w-[116px]">
                  <TrendCell
                    comps={t.comps}
                    trend={computeTrend(t.comps)}
                    open={open}
                    controls={drawerId}
                    onToggle={() => toggle(t.id)}
                  />
                </td>
                <td className="r whitespace-nowrap">
                  {t.maxAllIn == null ? "—" : usd(t.maxAllIn)}
                  {t.isManual && <span className="block text-[11.5px] text-ink-muted">manual</span>}
                </td>
                <td className="whitespace-nowrap">
                  <a href={t.soldUrl} target="_blank" rel="noopener noreferrer" className="lk">
                    eBay
                  </a>
                  <span className="text-ink-muted"> · </span>
                  <a href={t.pointUrl} target="_blank" rel="noopener noreferrer" className="lk">
                    130point
                  </a>
                </td>
                <td>
                  <a href={t.searchUrl} target="_blank" rel="noopener noreferrer" className="lk">
                    eBay
                  </a>
                </td>
              </tr>
              {open && (
                // .tb lives in @layer components, so p-0 / border-t here beat
                // its `td { padding; border-bottom }` without !important.
                // `hero` keeps the dark token values in light theme, so ink
                // text stays readable on the fixed #080d18 drawer surface.
                <tr id={drawerId} className="hero bg-[#080d18]">
                  <td colSpan={6} className="p-0 border-t border-line">
                    <div className="border-l-2 border-l-[#f0b429] p-4">
                      <div className="grid grid-cols-1 gap-4 min-[1180px]:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)] min-[1180px]:gap-5">
                        <CompTrendChart
                          comps={t.comps}
                          maxAllIn={t.maxAllIn}
                          className="h-[190px] min-[1180px]:h-[210px]"
                        />
                        <CompLog comps={t.comps} />
                      </div>
                    </div>
                  </td>
                </tr>
              )}
            </Fragment>
          );
        })}
      </tbody>
    </table>
  );
}

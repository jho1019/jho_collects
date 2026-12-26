import { usd } from "@/lib/format";
import { safeHttpUrl, sortNewestFirst, type CompPoint } from "@/lib/buying/comp-history";
import { SourcePill } from "./shared";

// Desktop drawer comp log: newest first, 5 compact mono columns. Plain
// table, not .tb — .tb's caps header and row padding are sized for the page
// table, too loose for a 210px scroll box.
export default function CompLog({ comps }: { comps: CompPoint[] }) {
  const rows = sortNewestFirst(comps);
  const th = "border-b-0 px-2 pt-0 pb-1.5 text-[10px] font-semibold uppercase tracking-[0.1em] text-ink-muted";
  return (
    <div className="min-w-0">
      <span className="mb-2 block text-[10.5px] font-semibold uppercase tracking-[0.14em] text-amber">
        Comp history ({rows.length})
      </span>
      {rows.length === 0 ? (
        <p className="text-[12px] text-ink-muted">Nothing logged yet.</p>
      ) : (
        <div className="max-h-[210px] overflow-y-auto">
          <table className="w-full table-fixed border-collapse font-mono text-[12px] tabular-nums">
            {/* Fixed layout: Note takes what is left and truncates, so the
                log never scrolls sideways in the ~470px wide-desktop column. */}
            <colgroup>
              <col className="w-[92px]" />
              <col className="w-[84px]" />
              <col className="w-[80px]" />
              <col className="w-[104px]" />
              <col />
            </colgroup>
            <thead className="sticky top-0 bg-[#080d18]">
              <tr className="border-b border-line">
                <th className={`${th} text-left`}>Date</th>
                <th className={`${th} text-right`}>Comp</th>
                <th className={`${th} text-right`}>Max then</th>
                <th className={`${th} text-left`}>Source</th>
                <th className={`${th} text-left`}>Note</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((c) => (
                <tr key={c.id} className="border-b border-grid last:border-b-0">
                  <td className="whitespace-nowrap px-2 py-1.5 text-ink-muted">{c.observed_on}</td>
                  <td className="px-2 py-1.5 text-right font-semibold text-ink">{usd(c.price)}</td>
                  <td className="px-2 py-1.5 text-right text-amber">
                    {c.max_buy_price == null ? "—" : usd(c.max_buy_price)}
                  </td>
                  <td className="truncate px-2 py-1.5">
                    <SourcePill source={c.source} href={safeHttpUrl(c.source_url)} />
                  </td>
                  <td className="px-2 py-1.5 text-ink-muted">
                    {c.notes ? (
                      <span className="block truncate" title={c.notes}>
                        {c.notes}
                      </span>
                    ) : (
                      "—"
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

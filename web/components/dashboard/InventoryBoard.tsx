"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { Fragment, useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, useTransition } from "react";
import { createPortal } from "react-dom";
import BottomSheet from "@/components/BottomSheet";
import {
  costItemsText,
  gapItemsText,
  sealedAtCostNote,
  sealedSegmentSub,
  type InventoryBoardModel,
  type SegmentKey,
} from "@/lib/dashboard/inventoryBoard";
import { money, moneyAria } from "@/lib/dashboard/format";
import { SEALED_HREF } from "@/lib/sealedView";

// Inventory + PC board (spec 18): today's estimated value across Selling,
// Holding and PC, beside the profit hero. Every figure comes from
// lib/dashboard/inventoryBoard.ts; this only lays it out. Selling opens a
// breakdown (popover from md up, the shared bottom sheet below md); Holding
// and PC link to the filtered inventory page. Held sealed is a fourth
// "Sealed" segment (only when there are held units) linking to the Sealed
// tab; it is in the headline total and the known cost / vs-cost lines, but
// never in the card groups or the Selling breakdown.

const COLOR: Record<SegmentKey, string> = {
  selling: "var(--color-blue)",
  holding: "var(--color-amber)",
  pc: "var(--color-pos)",
  sealed: "var(--color-sealed)",
};
const unsigned = (c: number) => money(c, { signed: false });
const cardsWord = (n: number) => `${n} card${n === 1 ? "" : "s"}`;

// md is 900px in this app (globals.css --breakpoint-md), the same switch the
// shell uses between its account menu and its bottom sheet.
const MD_QUERY = "(min-width: 900px)";
function subscribeMd(cb: () => void) {
  const mq = window.matchMedia(MD_QUERY);
  mq.addEventListener("change", cb);
  return () => mq.removeEventListener("change", cb);
}

export default function InventoryBoard({ model, failed }: { model: InventoryBoardModel | null; failed: boolean }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const label = (
    <div className="sb-bl">
      <span>Inventory + PC value · Today</span>
    </div>
  );

  if (failed || !model) {
    return (
      <section className="board sb-board hero sb-invb" aria-label="Inventory and PC value today" aria-busy={pending || undefined}>
        {label}
        <div className="sb-ban sb-err" role="alert" style={{ marginTop: 14 }}>
          <span><b>Couldn&rsquo;t load inventory.</b> Try again.</span>
          <button type="button" className="sb-btn sb-pri" onClick={() => startTransition(() => router.refresh())}>
            Retry
          </button>
        </div>
      </section>
    );
  }
  return <Board model={model} label={label} />;
}

function Board({ model: m, label }: { model: InventoryBoardModel; label: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const wide = useSyncExternalStore(subscribeMd, () => window.matchMedia(MD_QUERY).matches, () => true);
  const wrapRef = useRef<HTMLDivElement>(null);
  const openerRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const panelId = useId();

  // The popover is ~480px tall and opens below the segments, so on a short
  // desktop viewport (e.g. 1440x900) its foot lands below the fold. Bring
  // the whole panel into view, scrolling only as far as needed.
  useEffect(() => {
    if (open && wide) popRef.current?.scrollIntoView({ block: "nearest" });
  }, [open, wide]);

  const close = useCallback((refocus: boolean) => {
    setOpen(false);
    if (refocus) openerRef.current?.focus();
  }, []);
  const closeSheet = useCallback(() => setOpen(false), []);

  // Desktop popover: Escape (focus back to the opener) and outside pointerdown.
  useEffect(() => {
    if (!open || !wide) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") close(true);
    }
    function onDown(e: PointerEvent) {
      if (!wrapRef.current?.contains(e.target as Node)) close(false);
    }
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onDown);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onDown);
    };
  }, [open, wide, close]);

  const g = m.groups;
  const total = m.totalCents;
  const seg = (k: SegmentKey) => m.segments.find((s) => s.key === k)!;
  const ariaFor = (k: SegmentKey) => {
    if (k === "sealed") {
      const sl = m.sealed!;
      return `${seg(k).label} ${moneyAria(sl.valueCents, false)}, ${sealedSegmentSub(sl).replace(" · ", ", ")}, view sealed`;
    }
    const t = g[k];
    const unpriced = t.missingPrice > 0 ? `, ${t.missingPrice} unpriced` : "";
    const action = k === "selling" ? "open breakdown" : `view ${k === "pc" ? "PC" : "holding"} cards`;
    return `${seg(k).label} ${moneyAria(t.valueCents, false)}, ${cardsWord(t.cards)}${unpriced}, ${action}`;
  };
  const href = (k: SegmentKey) => (k === "sealed" ? SEALED_HREF : `/inventory?group=${k}`);
  const toggle = () => setOpen((o) => !o);

  // ------------------------------------------------------------ copy
  // Cost and gap include held sealed; the item counts say which side is which.
  const costItems = costItemsText(m);
  const costLine =
    costItems == null ? (
      <>No single cards on hand yet.</>
    ) : (
      <>
        Known cost <b>{unsigned(m.cost.knownCents)}</b> · {costItems}
      </>
    );
  const gapLine = m.gap ? (
    <>
      <b className={m.gap.cents >= 0 ? "sb-up" : "sb-dn"}>
        {money(m.gap.cents)}
      </b>{" "}
      {gapItemsText(m.gap)}
    </>
  ) : m.sealed ? (
    <>Nothing has both a cost and a value yet</>
  ) : m.singles > 0 ? (
    <>No card has both a cost and a value yet</>
  ) : null;

  // Each "$6–20 × 7" stays on one line; the row wraps between parts.
  const bulkParts = m.bulk.buckets.map((b) => (
    <Fragment key={b.label}>
      {" · "}
      <span className="whitespace-nowrap">
        {b.label} × {b.count}
      </span>
    </Fragment>
  ));

  const content = <SellingBreakdown model={m} onNavigate={closeSheet} />;

  return (
    <section className="board sb-board hero sb-invb" aria-label="Inventory and PC value today">
      {label}
      <div className="sb-hv" aria-label={`Total estimated value ${moneyAria(total, false)}`} title={unsigned(total)}>
        {money(total, { signed: false, decimals: 0 })}
      </div>
      <p className="sb-nt">{costLine}</p>
      {gapLine && <p className="sb-nt">{gapLine}</p>}

      <div ref={wrapRef}>
        {/* The bar is a pointer convenience; the labelled cells below are the
            keyboard / screen-reader controls (one tab stop per group). */}
        {total > 0 ? (
          <div className="sb-invbar">
            {m.segments
              .filter((s) => s.valueCents > 0)
              .map((s) =>
                s.key === "selling" ? (
                  <button
                    key={s.key}
                    type="button"
                    tabIndex={-1}
                    aria-hidden="true"
                    aria-haspopup="dialog"
                    aria-expanded={open}
                    onClick={toggle}
                    title={s.label}
                    style={{ width: `${s.widthPct}%`, background: COLOR[s.key] }}
                  />
                ) : (
                  <Link
                    key={s.key}
                    href={href(s.key)}
                    tabIndex={-1}
                    aria-hidden="true"
                    title={s.label}
                    style={{ width: `${s.widthPct}%`, background: COLOR[s.key] }}
                  />
                ),
              )}
          </div>
        ) : (
          <div className="sb-invbar sb-nobar">No estimated values yet</div>
        )}

        <div className={m.segments.length > 3 ? "sb-invsegs sb-n4" : "sb-invsegs"}>
          {m.segments.map((s) => {
            if (s.key === "sealed") {
              const sl = m.sealed!;
              return (
                <Link key={s.key} href={href(s.key)} className="sb-invseg" aria-label={ariaFor(s.key)}>
                  <small><i style={{ background: COLOR.sealed }} />{s.label}</small>
                  <b className={sl.valueCents === 0 ? "sb-nil" : undefined}>{unsigned(sl.valueCents)}</b>
                  <span>{sealedSegmentSub(sl)}</span>
                </Link>
              );
            }
            const t = g[s.key];
            const inner = (
              <>
                <small><i style={{ background: COLOR[s.key] }} />{s.label}</small>
                <b className={t.valueCents === 0 ? "sb-nil" : undefined}>{unsigned(t.valueCents)}</b>
                <span>{cardsWord(t.cards)}</span>
                {t.missingPrice > 0 && <em>{t.missingPrice} unpriced</em>}
              </>
            );
            return s.key === "selling" ? (
              <button
                key={s.key}
                ref={openerRef}
                type="button"
                className="sb-invseg"
                aria-haspopup="dialog"
                aria-expanded={open}
                aria-controls={open && wide ? panelId : undefined}
                aria-label={ariaFor(s.key)}
                onClick={toggle}
              >
                {inner}
              </button>
            ) : (
              <Link key={s.key} href={href(s.key)} className="sb-invseg" aria-label={ariaFor(s.key)}>
                {inner}
              </Link>
            );
          })}

          {open && wide && (
            <div
              ref={popRef}
              id={panelId}
              role="dialog"
              aria-label="Selling breakdown"
              className="absolute top-full left-0 z-40 mt-2 hidden w-[300px] max-w-full rounded-[6px] border border-line bg-board px-3 pt-2.5 pb-3 shadow-[0_12px_30px_rgb(0_0_0/0.6)] md:block"
            >
              <div className="mb-2 flex items-center justify-between gap-2">
                <p className="font-mono text-[11px] font-semibold uppercase tracking-[0.2em] text-amber">
                  Selling breakdown
                </p>
                {/* Compact twin of the sheet's Close; returns focus to Selling. */}
                <button
                  type="button"
                  aria-label="Close"
                  onClick={() => close(true)}
                  className="-mr-1 px-1 font-mono text-[13px] leading-none text-ink-muted hover:text-ink"
                >
                  <span aria-hidden="true">✕</span>
                </button>
              </div>
              {content}
            </div>
          )}
        </div>
      </div>

      <div className="sb-invhint">Tap a segment for details</div>
      <div className="sb-invgrow" />

      <div className="sb-invfoot">
        <span>
          {m.bulk.cards > 0 ? (
            <>
              Bulk boxes{bulkParts} · <b>{unsigned(m.bulk.valueCents)}</b> (included in Selling)
            </>
          ) : (
            <>No bulk boxes counted yet</>
          )}
        </span>
        {m.missingPrice > 0 ? (
          <Link href="/inventory?price=missing" className="sb-chip sb-warn">
            {cardsWord(m.missingPrice)} missing a price →
          </Link>
        ) : (
          <span className="sb-mute">All cards priced</span>
        )}
      </div>
      <p className="sb-sub" style={{ marginTop: 10 }}>
        Today&rsquo;s snapshot · ignores the date range. Values are estimates (est_value, mostly Card Dealer Pro);
        cards without one are flagged, not counted as $0. Bulk boxes have no cost basis yet.
        {m.sealed && (
          <>
            {" "}
            Sealed counts held and listed units at est. value, or cost where there is no estimate
            {sealedAtCostNote(m.sealed) && <> {sealedAtCostNote(m.sealed)}</>}.
          </>
        )}
      </p>

      {/* Below md: the shell's bottom sheet, portalled to <body> so it takes
          the page theme like the More sheet instead of the dark board's. */}
      {open && !wide && createPortal(<BottomSheet title="Selling breakdown" onClose={closeSheet}>{content}</BottomSheet>, document.body)}
    </section>
  );
}

/** Same rows in the popover and the sheet. Total = the Selling segment. */
function SellingBreakdown({ model: m, onNavigate }: { model: InventoryBoardModel; onNavigate: () => void }) {
  const { rows, total } = m.selling;
  const firstBox = rows.findIndex((r) => r.kind === "box");
  const missing = rows.findIndex((r) => r.kind === "missing");
  return (
    <div>
      <table className="sb-bdt">
        <thead>
          <tr>
            <th scope="col">Tier</th>
            <th scope="col">Cards</th>
            <th scope="col">Value</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => {
            const cls = [
              r.count === 0 ? "sb-z" : "",
              i === firstBox || i === missing ? "sb-gap" : "",
              r.kind === "missing" && r.count > 0 ? "sb-miss" : "",
            ]
              .filter(Boolean)
              .join(" ");
            return (
              <tr key={r.key} className={cls || undefined}>
                <td>{r.kind === "tier" ? `${r.label} singles` : r.label}</td>
                <td>{r.count}</td>
                <td>{r.valueCents == null ? "—" : unsigned(r.valueCents)}</td>
              </tr>
            );
          })}
          <tr className="sb-tot">
            <td>Total</td>
            <td>{total.count}</td>
            <td>{unsigned(total.valueCents)}</td>
          </tr>
        </tbody>
      </table>
      <p className="sb-sub" style={{ marginTop: 8, fontSize: 11 }}>
        {m.selling.caption} Missing price is counted, never valued at $0.
      </p>
      <p className="sb-sub" style={{ marginTop: 8 }}>
        <Link href="/inventory?group=selling" onClick={onNavigate} className="text-blue underline underline-offset-2">
          View selling cards →
        </Link>{" "}
        Bulk boxes aren&rsquo;t card rows.
      </p>
    </div>
  );
}

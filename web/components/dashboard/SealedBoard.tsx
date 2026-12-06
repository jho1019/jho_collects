import { Fragment } from "react";
import Link from "next/link";
import { sealedLegendKeys, type SealedBoardModel, type SealedIntentKey } from "@/lib/dashboard/sealedBoard";
import { money, moneyAria, pct } from "@/lib/dashboard/format";
import { SEALED_HREF, SEALED_MISSING_EST_HREF } from "@/lib/sealedView";

// SEALED · HELD board (Daisy's sealed spec §2): directly under the Inventory
// board, full width, compact. Read-only. Every figure comes from
// lib/dashboard/sealedBoard.ts (held = held + listed, missing-est rules
// there); this only lays it out. The parent hides it when units === 0.

const COLOR: Record<SealedIntentKey, string> = {
  hold: "var(--color-amber)",
  sell: "var(--color-blue)",
  unset: "var(--color-ink-muted)",
};
const LABEL: Record<SealedIntentKey, string> = { hold: "Hold", sell: "Sell", unset: "Unset" };
const unsigned = (c: number) => money(c, { signed: false });
const unitsWord = (n: number) => `${n} unit${n === 1 ? "" : "s"}`;

export default function SealedBoard({ model: m }: { model: SealedBoardModel }) {
  const gap = m.unrealized;
  const gapCls = gap == null ? "sb-nil" : gap.cents > 0 ? "sb-up" : gap.cents < 0 ? "sb-dn" : "sb-nil";
  const pctText =
    gap?.pct == null ? null : `${gap.cents > 0 ? "+" : gap.cents < 0 ? "−" : ""}${pct(gap.pct)}`;
  const splitTotal = m.split.reduce((s, x) => s + x.valueCents, 0);

  return (
    <section className="board sb-board hero sb-slb" aria-label="Sealed, held">
      <div className="sb-slh">
        <h2 className="sb-slt">Sealed · Held</h2>
        <span className="sb-slu">{unitsWord(m.units)}</span>
        <Link href={SEALED_HREF} className="sb-sll">
          View all <span aria-hidden="true">›</span>
        </Link>
      </div>

      <div className="sb-slbody">
        <dl className="sb-slnums">
          <div>
            <dt>Cost basis</dt>
            <dd
              aria-label={`Cost basis ${moneyAria(m.costCents, false)}`}
              title={m.withCost < m.units ? `${m.withCost} of ${m.units} units have a cost` : undefined}
            >
              {unsigned(m.costCents)}
            </dd>
          </div>
          <div>
            <dt>Est value</dt>
            {m.estCents == null ? (
              <dd className="sb-nil" aria-label="Est value: no estimates">—</dd>
            ) : (
              <dd aria-label={`Est value ${moneyAria(m.estCents, false)}`}>{unsigned(m.estCents)}</dd>
            )}
          </div>
          <div>
            <dt>Unrealized</dt>
            {gap == null ? (
              <dd className="sb-nil" aria-label="Unrealized: no units with both an estimate and a cost">—</dd>
            ) : (
              <dd
                className={gapCls}
                aria-label={`Unrealized ${moneyAria(gap.cents)} on ${unitsWord(gap.units)} with an estimate and a cost`}
              >
                {money(gap.cents)}
                {pctText && <small>{pctText}</small>}
              </dd>
            )}
          </div>
        </dl>

        <div className="sb-slint">
          {/* Sized by est value, falling back to cost (lib/dashboard/sealedBoard.ts). */}
          <div className="sb-slbar" aria-hidden="true">
            {splitTotal > 0 &&
              m.split
                .filter((s) => s.valueCents > 0)
                .map((s) => (
                  <i
                    key={s.key}
                    title={`${LABEL[s.key]} ${unsigned(s.valueCents)} · ${unitsWord(s.units)}`}
                    style={{ width: `${s.widthPct}%`, background: COLOR[s.key] }}
                  />
                ))}
          </div>
          <div className="sb-slleg">
            {/* Unset (pc + no intent) only when non-zero; each key stays whole and
                the line wraps between keys at 390px rather than clipping. */}
            <span className="sb-slkeys">
              {sealedLegendKeys(m).map((s, i) => (
                <Fragment key={s.key}>
                  {i > 0 && " · "}
                  <span>
                    <i style={{ background: COLOR[s.key] }} />
                    {LABEL[s.key]} {unsigned(s.valueCents)}
                  </span>
                </Fragment>
              ))}
            </span>
            {m.missingEst > 0 && (
              <Link href={SEALED_MISSING_EST_HREF} className="sb-chip sb-warn">
                {unitsWord(m.missingEst)} missing est. →
              </Link>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

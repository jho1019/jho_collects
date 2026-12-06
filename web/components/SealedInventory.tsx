"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useId, useMemo, useState } from "react";
import { money } from "@/lib/dashboard/format";
import {
  NO_SEALED_FILTERS,
  SEALED_HREF,
  SEALED_MISSING_EST_HREF,
  SEALED_STATUSES,
  buildSealedGroups,
  filterSealed,
  hasSealedFilters,
  isSealedHeld,
  sealedMoney,
  sealedSportOptions,
  type SealedFilters,
  type SealedGroup,
  type SealedRow,
  type SealedViewUnit,
} from "@/lib/sealedView";

// Read-only Sealed tab on /inventory (Daisy's sealed spec §1). Every number
// comes from lib/sealedView.ts; this only filters (client-side, the rows are
// already loaded) and lays out. No editor, no actions: nothing here writes.
// Two layouts: a table from 700px up, a stacked list below (the 390px spec).

const unsigned = (c: number) => money(c, { signed: false });
const gapCls = (c: number) => (c > 0 ? "text-pos" : c < 0 ? "text-neg" : "text-ink-muted");
const INTENTS: SealedFilters["intent"][] = ["all", "hold", "sell", "unset"];
const CATEGORIES: SealedFilters["category"][] = ["all", "business", "pc"];

export default function SealedInventory({
  units,
  missingEst = false,
}: {
  units: SealedViewUnit[];
  /** ?est=missing: held units with no est_value only (the dashboard chip). */
  missingEst?: boolean;
}) {
  const router = useRouter();
  const [filters, setFilters] = useState<SealedFilters>(NO_SEALED_FILTERS);
  // Collapse state per lot; unset = the group's default (open when <= 3 units).
  const [openMap, setOpenMap] = useState<Record<string, boolean>>({});
  // 390px: which unit rows show their location / acquired / notes.
  const [detail, setDetail] = useState<Record<number, boolean>>({});

  const sports = useMemo(() => sealedSportOptions(units), [units]);
  const shown = useMemo(() => filterSealed(units, filters, missingEst), [units, filters, missingEst]);
  const groups = useMemo(() => buildSealedGroups(shown), [shown]);
  const sum = useMemo(() => sealedMoney(shown), [shown]);
  const filtered = hasSealedFilters(filters, missingEst);

  const isOpen = (g: SealedGroup) => openMap[g.key] ?? g.defaultOpen;
  const toggle = (g: SealedGroup) => setOpenMap((m) => ({ ...m, [g.key]: !isOpen(g) }));
  const set = <K extends keyof SealedFilters>(k: K, v: SealedFilters[K]) => setFilters((f) => ({ ...f, [k]: v }));
  const clear = () => {
    setFilters(NO_SEALED_FILTERS);
    if (missingEst) router.push(SEALED_HREF);
  };

  if (units.length === 0) {
    return (
      <section className="board bd">
        <div className="sl-empty">
          <svg width="32" height="32" viewBox="0 0 32 32" fill="none" aria-hidden="true">
            <path d="M4 10l12-6 12 6v12l-12 6-12-6V10z" stroke="var(--color-sealed)" strokeWidth="1.75" strokeLinejoin="round" />
            <path d="M4 10l12 6 12-6M16 16v12" stroke="var(--color-sealed)" strokeWidth="1.75" strokeLinejoin="round" />
          </svg>
          <b>No sealed yet</b>
          <span>Sealed boxes and packs you track will show here.</span>
        </div>
      </section>
    );
  }

  return (
    <section className="board bd" aria-label="Sealed products">
      {missingEst && (
        <p className="ban mb-3.5" role="note">
          <span>
            <b>Showing held sealed units with no est. value.</b>{" "}
            <Link href={SEALED_HREF} className="lk">
              Show all sealed
            </Link>
          </span>
        </p>
      )}

      {/* Filter rail: Status, Intent, Category, Sport only. */}
      <div className="sl-rail">
        <div className="seg sm" role="group" aria-label="Status">
          {(["all", ...SEALED_STATUSES] as SealedFilters["status"][]).map((s) => (
            <button key={s} type="button" aria-pressed={filters.status === s} onClick={() => set("status", s)}>
              {s}
            </button>
          ))}
        </div>
        <div className="seg sm" role="group" aria-label="Intent">
          {INTENTS.map((s) => (
            <button key={s} type="button" aria-pressed={filters.intent === s} onClick={() => set("intent", s)}>
              {s}
            </button>
          ))}
        </div>
        <div className="seg sm" role="group" aria-label="Category">
          {CATEGORIES.map((s) => (
            <button key={s} type="button" aria-pressed={filters.category === s} onClick={() => set("category", s)}>
              {s === "pc" ? "PC" : s}
            </button>
          ))}
        </div>
        <select
          className="field field-sm"
          aria-label="Sport"
          value={filters.sport}
          onChange={(e) => set("sport", e.target.value)}
        >
          <option value="all">All sports</option>
          {sports.map((s) => (
            <option key={s || "none"} value={s}>
              {s || "No sport"}
            </option>
          ))}
        </select>
        {/* The dashboard chip's filter, shown as an active chip (URL state). */}
        <div className="seg sm" role="group" aria-label="Estimate filter">
          <Link
            href={missingEst ? SEALED_HREF : SEALED_MISSING_EST_HREF}
            aria-pressed={missingEst}
            className={missingEst ? "on" : undefined}
            title={missingEst ? "Show all sealed" : "Held units with no est. value"}
          >
            No est.
          </Link>
        </div>
        {filtered && (
          <button type="button" className="sl-clear" onClick={clear}>
            Clear filters
          </button>
        )}
      </div>

      {/* Summary strip: held + listed only, follows the filters. */}
      <div className="sl-sum" aria-label="Held sealed summary">
        <div>
          <small>Held units</small>
          <b>{sum.units}</b>
        </div>
        <div>
          <small>Cost</small>
          <b>{unsigned(sum.costCents)}</b>
        </div>
        <div>
          <small>Est</small>
          <b className={sum.estCents == null ? "text-ink-muted" : undefined}>
            {sum.estCents == null ? "—" : unsigned(sum.estCents)}
          </b>
        </div>
        <div>
          <small>Gap</small>
          <b className={sum.gap ? gapCls(sum.gap.cents) : "text-ink-muted"}>{sum.gap ? money(sum.gap.cents) : "—"}</b>
        </div>
      </div>
      <p className="sl-cap">
        Held + listed units only; opened and sold are excluded. Gap compares est. to cost only on units with both
        {sum.missingEst > 0 ? ` (${sum.missingEst} held without an est.)` : ""}.
      </p>

      {shown.length === 0 ? (
        <div className="sl-none">
          <span>Nothing sealed matches these filters</span>
          <button type="button" className="sl-clear" onClick={clear}>
            Clear filters
          </button>
        </div>
      ) : (
        <>
          {/* ---------------------------------------------- 700px and up */}
          <div className="hm overflow-x-auto">
            <table className="tb sl-tb">
              <thead>
                <tr>
                  <th>Unit #</th>
                  <th>Status</th>
                  <th>Intent</th>
                  <th className="r">Cost</th>
                  <th className="r">Est</th>
                  <th className="r">Gap</th>
                  <th>Location</th>
                  <th className="r">Acquired</th>
                </tr>
              </thead>
              {groups.map((g) =>
                g.kind === "lot" ? (
                  <LotBody key={g.key} g={g} open={isOpen(g)} onToggle={() => toggle(g)} />
                ) : (
                  <tbody key={g.key}>
                    <UnitTr u={g.rows[0]} single={g} />
                  </tbody>
                ),
              )}
            </table>
          </div>

          {/* ------------------------------------------------ below 700px */}
          <div className="sm-only sl-list">
            {groups.map((g) =>
              g.kind === "lot" ? (
                <LotCard
                  key={g.key}
                  g={g}
                  open={isOpen(g)}
                  onToggle={() => toggle(g)}
                  detail={detail}
                  onDetail={(id) => setDetail((d) => ({ ...d, [id]: !d[id] }))}
                />
              ) : (
                <UnitCard
                  key={g.key}
                  u={g.rows[0]}
                  single={g}
                  open={!!detail[g.rows[0].id]}
                  onDetail={() => setDetail((d) => ({ ...d, [g.rows[0].id]: !d[g.rows[0].id] }))}
                />
              ),
            )}
          </div>
        </>
      )}
    </section>
  );
}

// ------------------------------------------------------------ desktop
function LotBody({ g, open, onToggle }: { g: SealedGroup; open: boolean; onToggle: () => void }) {
  const id = useId();
  return (
    <>
      <tbody className={g.dim ? "sl-dim" : undefined}>
        <tr className="sl-gh">
          <td colSpan={8}>
            <div className="sl-ghi">
              <Chevron open={open} onClick={onToggle} controls={id} label={g.product_name} />
              <div className="min-w-0">
                <div className="sl-name">
                  {g.product_name} <span className="sl-x">× {g.count}</span>
                </div>
                <Subline g={g} />
              </div>
              <LotMoney g={g} />
            </div>
          </td>
        </tr>
      </tbody>
      <tbody id={id} hidden={!open}>
        {g.rows.map((u) => (
          <UnitTr key={u.id} u={u} count={g.count} />
        ))}
      </tbody>
    </>
  );
}

function UnitTr({ u, count, single }: { u: SealedRow; count?: number; single?: SealedGroup }) {
  return (
    <tr className={`sl-u${single ? " sl-single" : ""}${u.dim ? " sl-dim" : ""}`}>
      <td>
        {single ? (
          <div className="min-w-0">
            <div className="sl-name">
              {single.product_name}
              <Notes u={u} />
            </div>
            <Subline g={single} pc={u.category === "pc"} />
          </div>
        ) : (
          <span className="sl-idx">
            {u.index}/{count}
            {u.category === "pc" && <span className="tg sl-pc">PC</span>}
            <Notes u={u} />
          </span>
        )}
      </td>
      <td>
        <StatusPill u={u} />
      </td>
      <td>
        <IntentTag intent={u.intent} />
      </td>
      <td className="r sl-m">{u.acquisition_cost == null ? <span className="mute">—</span> : unsigned(u.acquisition_cost)}</td>
      <td className="r sl-m">
        <Est u={u} />
      </td>
      <td className="r sl-m">
        <Gap u={u} />
      </td>
      <td className="mute">{u.location ?? "—"}</td>
      <td className="r mute sl-m">{u.acquired_on ?? "—"}</td>
    </tr>
  );
}

// ------------------------------------------------------------- 390px
function LotCard({
  g,
  open,
  onToggle,
  detail,
  onDetail,
}: {
  g: SealedGroup;
  open: boolean;
  onToggle: () => void;
  detail: Record<number, boolean>;
  onDetail: (id: number) => void;
}) {
  const id = useId();
  const m = g.money;
  return (
    <div className={`sl-mlot${g.dim ? " sl-dim" : ""}`}>
      <button type="button" className="sl-mgh" aria-expanded={open} aria-controls={id} onClick={onToggle}>
        <span className="sl-mgh1">
          <span className="sl-name">
            {g.product_name} <span className="sl-x">× {g.count}</span>
          </span>
          <span className={`sl-chev${open ? "" : " sl-shut"}`} aria-hidden="true">
            ▾
          </span>
        </span>
        <span className="sl-mgh2">
          <span className="tg sl-type">{g.product_type}</span>
          <span className={`sl-m ${m.gap ? gapCls(m.gap.cents) : "text-ink-muted"}`}>
            {m.gap ? `GAP ${money(m.gap.cents)}` : "GAP —"}
          </span>
        </span>
      </button>
      <div id={id} hidden={!open}>
        <p className="sl-mlm">
          {g.subline && <>{g.subline} · </>}COST {unsigned(m.costCents)} · EST {m.estCents == null ? "—" : unsigned(m.estCents)}
        </p>
        {g.rows.map((u) => (
          <UnitCard key={u.id} u={u} count={g.count} open={!!detail[u.id]} onDetail={() => onDetail(u.id)} />
        ))}
      </div>
    </div>
  );
}

function UnitCard({
  u,
  count,
  single,
  open,
  onDetail,
}: {
  u: SealedRow;
  count?: number;
  single?: SealedGroup;
  open: boolean;
  onDetail: () => void;
}) {
  const id = useId();
  return (
    <div className={`sl-mu${single ? " sl-single" : ""}${u.dim ? " sl-dim" : ""}`}>
      {single && (
        <div className="sl-mun">
          <div className="sl-name">{single.product_name}</div>
          <Subline g={single} pc={u.category === "pc"} />
        </div>
      )}
      <div className="sl-mu1">
        {!single && (
          <span className="sl-idx">
            {u.index}/{count}
          </span>
        )}
        <StatusPill u={u} />
        <IntentTag intent={u.intent} />
        {!single && u.category === "pc" && <span className="tg sl-pc">PC</span>}
      </div>
      <div className="sl-mu2">
        <span className="sl-m">
          <span className="sl-lbl">Cost</span>{" "}
          {u.acquisition_cost == null ? <span className="text-ink-muted">—</span> : unsigned(u.acquisition_cost)}
          {" · "}
          <span className="sl-lbl">Est</span> <Est u={u} />
        </span>
        <span className="sl-m">
          <Gap u={u} />
        </span>
      </div>
      <button type="button" className="sl-more" aria-expanded={open} aria-controls={id} onClick={onDetail}>
        {open ? "Less" : "Details"}
        <span aria-hidden="true" className={`sl-chev${open ? "" : " sl-shut"}`}>
          ▾
        </span>
      </button>
      <dl id={id} hidden={!open} className="sl-det">
        <div>
          <dt>Location</dt>
          <dd>{u.location ?? "—"}</dd>
        </div>
        <div>
          <dt>Acquired</dt>
          <dd>{u.acquired_on ?? "—"}</dd>
        </div>
        {u.notes && (
          <div>
            <dt>Notes</dt>
            <dd className="whitespace-pre-line">{u.notes}</dd>
          </div>
        )}
      </dl>
    </div>
  );
}

// -------------------------------------------------------------- shared
function Chevron({ open, onClick, controls, label }: { open: boolean; onClick: () => void; controls: string; label: string }) {
  return (
    <button
      type="button"
      className="sl-chevbtn"
      aria-expanded={open}
      aria-controls={controls}
      aria-label={`${open ? "Collapse" : "Expand"} ${label}`}
      onClick={onClick}
    >
      <span className={`sl-chev${open ? "" : " sl-shut"}`} aria-hidden="true">
        ▾
      </span>
    </button>
  );
}

function Subline({ g, pc = false }: { g: Pick<SealedGroup, "subline" | "product_type">; pc?: boolean }) {
  return (
    <div className="sl-sub">
      {g.subline && <span>{g.subline}</span>}
      <span className="tg sl-type">{g.product_type}</span>
      {pc && <span className="tg sl-pc">PC</span>}
    </div>
  );
}

function LotMoney({ g }: { g: SealedGroup }) {
  const m = g.money;
  return (
    <div className="sl-lotm">
      <span>
        <small>Cost</small> {unsigned(m.costCents)}
      </span>
      <span>
        <small>Est</small> {m.estCents == null ? <span className="text-ink-muted">—</span> : unsigned(m.estCents)}
      </span>
      <span>
        <small>Gap</small>{" "}
        <span className={m.gap ? gapCls(m.gap.cents) : "text-ink-muted"}>{m.gap ? money(m.gap.cents) : "—"}</span>
      </span>
    </div>
  );
}

// HELD muted outline; LISTED solid blue + "$list_price"; SOLD mint outline;
// OPENED strikethrough gray.
function StatusPill({ u }: { u: SealedViewUnit }) {
  return (
    <span className={`sl-st sl-st-${u.status}`}>
      {u.status}
      {u.status === "listed" && u.list_price != null && <> {unsigned(u.list_price)}</>}
    </span>
  );
}

function IntentTag({ intent }: { intent: SealedViewUnit["intent"] }) {
  if (intent == null) return <span className="text-ink-muted" aria-label="No intent">—</span>;
  return (
    <span className={`sl-in sl-in-${intent}`}>
      <i aria-hidden="true" />
      {intent}
    </span>
  );
}

/**
 * Missing est on a held / listed unit is a dashed amber chip, never $0; on an
 * opened / sold unit it is the muted "—" (nothing left to estimate). Manual
 * est gets an "M".
 */
function Est({ u }: { u: SealedViewUnit }) {
  if (u.est_value == null) {
    return isSealedHeld(u) ? <span className="sl-noest">no est.</span> : <span className="text-ink-muted">—</span>;
  }
  const manual = u.est_value_source === "manual";
  return (
    <span className="whitespace-nowrap">
      {unsigned(u.est_value)}
      {manual && (
        <Tip label={`Manual estimate${u.est_valued_on ? `, ${u.est_valued_on}` : ""}`} text={`Manual${u.est_valued_on ? ` · ${u.est_valued_on}` : ""}`}>
          <sup className="sl-man">M</sup>
        </Tip>
      )}
    </span>
  );
}

function Gap({ u }: { u: SealedViewUnit }) {
  if (u.est_value == null || u.acquisition_cost == null) return <span className="text-ink-muted">—</span>;
  const c = u.est_value - u.acquisition_cost;
  return <span className={gapCls(c)}>{money(c)}</span>;
}

function Notes({ u }: { u: SealedViewUnit }) {
  if (!u.notes) return null;
  return (
    <Tip label="Notes" text={u.notes} wide>
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="8" cy="8" r="6.5" stroke="currentColor" strokeWidth="1.3" />
        <path d="M8 7.2V11.5M8 4.6v.1" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
    </Tip>
  );
}

/** Hover / focus / tap to show; tap again (or blur) to hide. */
function Tip({ label, text, wide = false, children }: { label: string; text: string; wide?: boolean; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <span className={`sl-tipw${open ? " sl-open" : ""}`}>
      <button
        type="button"
        className="sl-tipb"
        aria-label={label}
        aria-describedby={id}
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        onBlur={() => setOpen(false)}
      >
        {children}
      </button>
      <span role="tooltip" id={id} className={`pop sl-tip${wide ? " sl-tip-w" : ""}`}>
        {text}
      </span>
    </span>
  );
}

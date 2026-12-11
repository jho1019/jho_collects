"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useId, useMemo, useState, useTransition } from "react";
import SealedEditor, { type SealedEditDone, type SealedEditTarget } from "@/components/SealedEditor";
import { SealedThumb } from "@/components/SealedPhoto";
import type { SealedPhotoMap } from "@/lib/sealed-images/photoState";
import { productSuggestions } from "@/lib/sealedForm";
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

// Sealed tab on /inventory (Daisy's sealed spec §1). Every number comes from
// lib/sealedView.ts; this filters (client-side, the rows are already loaded)
// and lays out. Writes go only through components/SealedEditor.tsx (server
// actions in app/(app)/inventory/sealedActions.ts): "+ ADD SEALED" on the tab
// row, a pencil per unit row (UNIT EDIT), per lot header (LOT EDIT) and one
// per standalone unit (both sections). Two layouts: a table from 700px up, a
// stacked list below (the 390px spec).

type Open = (t: SealedEditTarget) => void;

function Pencil({ label, testId, onClick }: { label: string; testId: string; onClick: () => void }) {
  return (
    <button type="button" className="se-pen" aria-label={label} title="Edit" data-testid={testId} data-sealed-edit="" onClick={onClick}>
      <span>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M10.5 2.5l3 3L5.5 13.5H2.5v-3l8-8z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
        </svg>
      </span>
    </button>
  );
}

/** The lot's stored units (unsorted props), for the editor. */
const lotUnits = (all: SealedViewUnit[], g: SealedGroup) =>
  g.lot_id ? all.filter((u) => u.lot_id === g.lot_id).sort((a, b) => a.id - b.id) : g.rows.map(stripRow);
const stripRow = (r: SealedRow): SealedViewUnit => {
  const { index: _i, dim: _d, ...u } = r;
  void _i;
  void _d;
  return u;
};

const unsigned = (c: number) => money(c, { signed: false });
const gapCls = (c: number) => (c > 0 ? "text-pos" : c < 0 ? "text-neg" : "text-ink-muted");
const INTENTS: SealedFilters["intent"][] = ["all", "hold", "sell", "unset"];
const CATEGORIES: SealedFilters["category"][] = ["all", "business", "pc"];

export default function SealedInventory({
  units,
  missingEst = false,
  tabs,
  locations = [],
  photos = {},
}: {
  units: SealedViewUnit[];
  /** Photo per group (lot_id, else unit-{id}); page.tsx, loadSealedPhotos. */
  photos?: SealedPhotoMap;
  /** ?est=missing: held units with no est_value only (the dashboard chip). */
  missingEst?: boolean;
  /** The CARDS | SEALED control; "+ ADD SEALED" sits on its row. */
  tabs?: React.ReactNode;
  /** Location pick-list (inventory_locations + spots in use). */
  locations?: readonly string[];
}) {
  const router = useRouter();
  const [editing, setEditing] = useState<SealedEditTarget | null>(null);
  const [toast, setToast] = useState<{ text: string; n: number } | null>(null);
  const [flash, setFlash] = useState<{ ids: Set<number>; n: number }>({ ids: new Set(), n: 0 });
  const [, startRefresh] = useTransition();
  const suggestions = useMemo(() => productSuggestions(units), [units]);
  const open: Open = setEditing;
  const closeEditor = useCallback(() => setEditing(null), []);
  const onDone = useCallback(
    (r: SealedEditDone) => {
      setEditing(null);
      setToast((t) => ({ text: r.message, n: (t?.n ?? 0) + 1 }));
      setFlash((f) => ({ ids: new Set(r.ids), n: f.n + 1 }));
      startRefresh(() => router.refresh());
    },
    [router],
  );
  // Photo saves (and a failed ADD photo) toast and refresh but keep the drawer open.
  const onNotice = useCallback(
    (r: SealedEditDone) => {
      setToast((t) => ({ text: r.message, n: (t?.n ?? 0) + 1 }));
      if (r.ids.length) setFlash((f) => ({ ids: new Set(r.ids), n: f.n + 1 }));
      startRefresh(() => router.refresh());
    },
    [router],
  );
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 2500);
    return () => clearTimeout(t);
  }, [toast]);
  // Pulse for 1s once the rows are on screen (new units arrive with the refresh).
  useEffect(() => {
    if (flash.ids.size === 0) return;
    const shown = [...flash.ids].every((id) => units.some((u) => u.id === id));
    const t = setTimeout(() => setFlash((f) => ({ ids: new Set(), n: f.n })), shown ? 1100 : 5000);
    return () => clearTimeout(t);
  }, [flash, units]);
  const pulse = (id: number) => (flash.ids.has(id) ? " se-pulse" : "");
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

  const tabRow = (
    <div className="it-row">
      {tabs}
      <button type="button" className="se-addbtn" data-testid="add-sealed-button" onClick={() => open({ mode: "add" })}>
        + Add sealed
      </button>
    </div>
  );
  const chrome = (
    <>
      {editing && (
        <SealedEditor
          target={editing}
          locations={locations}
          suggestions={suggestions}
          photos={photos}
          onClose={closeEditor}
          onDone={onDone}
          onNotice={onNotice}
        />
      )}
      <div className="se-toast" role="status" aria-live="polite">
        {toast && <span key={toast.n}>{toast.text}</span>}
      </div>
    </>
  );

  if (units.length === 0) {
    return (
      <>
      {tabRow}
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
      {chrome}
      </>
    );
  }

  return (
    <>
    {tabRow}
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
          <div className="hm overflow-x-auto sl-tbw">
            <table className="tb sl-tb">
              <thead>
                <tr>
                  <th className="sl-uh" data-sealed-unit-header="">Unit #</th>
                  <th>Status</th>
                  <th>Intent</th>
                  <th className="r">Cost</th>
                  <th className="r">Est</th>
                  <th className="r">Gap</th>
                  <th>Location</th>
                  <th className="r">Acquired</th>
                  <th className="se-pen-th">
                    <span className="sr-only">Edit</span>
                  </th>
                </tr>
              </thead>
              {groups.map((g) =>
                g.kind === "lot" ? (
                  <LotBody key={g.key} g={g} open={isOpen(g)} onToggle={() => toggle(g)} all={units} onEdit={open} pulse={pulse} photos={photos} />
                ) : (
                  <tbody key={g.key}>
                    <UnitTr u={g.rows[0]} single={g} all={units} onEdit={open} pulse={pulse} photos={photos} />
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
                  all={units}
                  onEdit={open}
                  pulse={pulse}
                  photos={photos}
                />
              ) : (
                <UnitCard
                  key={g.key}
                  u={g.rows[0]}
                  single={g}
                  open={!!detail[g.rows[0].id]}
                  onDetail={() => setDetail((d) => ({ ...d, [g.rows[0].id]: !d[g.rows[0].id] }))}
                  all={units}
                  onEdit={open}
                  pulse={pulse}
                  photos={photos}
                />
              ),
            )}
          </div>
        </>
      )}
    </section>
    {chrome}
    </>
  );
}

// ------------------------------------------------------------ desktop
type EditProps = { all: SealedViewUnit[]; onEdit: Open; pulse: (id: number) => string; photos?: SealedPhotoMap };

function LotBody({ g, open, onToggle, all, onEdit, pulse, photos }: { g: SealedGroup; open: boolean; onToggle: () => void } & EditProps) {
  const id = useId();
  return (
    <>
      <tbody className={g.dim ? "sl-dim" : undefined}>
        <tr className="sl-gh" data-sealed-row="lot">
          <td colSpan={8}>
            {/* [28px chevron col] 8 [44 thumb] 12 [title] … [totals] 16 | [44px pencil col] */}
            <div className="sl-ghi">
              <Chevron open={open} onClick={onToggle} controls={id} label={g.product_name} />
              <SealedThumb image={photos?.[g.key]?.shown} name={g.product_name} size="lg" />
              <div className="min-w-0" data-sealed-title="">
                <div className="sl-name">
                  {g.product_name} <span className="sl-x">× {g.count}</span>
                </div>
                <Subline g={g} />
              </div>
              <LotMoney g={g} />
            </div>
          </td>
          <td className="se-pen-td">
            <Pencil
              label={`Edit lot ${g.product_name}`}
              testId={`lot-pencil-${g.lot_id ?? g.rows[0].id}`}
              onClick={() => onEdit({ mode: "lot", units: lotUnits(all, g) })}
            />
          </td>
        </tr>
      </tbody>
      <tbody id={id} hidden={!open}>
        {g.rows.map((u) => (
          <UnitTr key={u.id} u={u} count={g.count} group={g} all={all} onEdit={onEdit} pulse={pulse} />
        ))}
      </tbody>
    </>
  );
}

/** Unit row pencil: UNIT EDIT; a standalone unit's one pencil: the combined form. */
function editUnit(u: SealedRow, g: SealedGroup, all: SealedViewUnit[], onEdit: Open, single: boolean) {
  const units = lotUnits(all, g);
  const unit = units.find((x) => x.id === u.id) ?? stripRow(u);
  onEdit(single ? { mode: "combined", units, unit } : { mode: "unit", units, unit, index: u.index });
}
function unitPencil(u: SealedRow, g: SealedGroup, all: SealedViewUnit[], onEdit: Open, single: boolean) {
  return single ? (
    <Pencil
      label={`Edit ${g.product_name}`}
      testId={`lot-pencil-${g.lot_id ?? u.id}`}
      onClick={() => editUnit(u, g, all, onEdit, true)}
    />
  ) : (
    <Pencil
      label={`Edit unit ${u.index} of ${g.count}, ${g.product_name}`}
      testId={`unit-pencil-${u.id}`}
      onClick={() => editUnit(u, g, all, onEdit, false)}
    />
  );
}

function UnitTr({
  u,
  count,
  single,
  group,
  all,
  onEdit,
  pulse,
  photos,
}: { u: SealedRow; count?: number; single?: SealedGroup; group?: SealedGroup } & EditProps) {
  const g = (single ?? group)!;
  return (
    <tr className={`sl-u${single ? " sl-single" : ""}${u.dim ? " sl-dim" : ""}${pulse(u.id)}`} data-sealed-row={single ? "standalone" : "unit"}>
      <td>
        {single ? (
          <div className="sl-thn">
            {/* Empty chevron column so the thumb / title share the lot headers' rail. */}
            <span className="sl-gut" aria-hidden="true" />
            <SealedThumb image={photos?.[single.key]?.shown} name={single.product_name} size="lg" />
            <div className="min-w-0" data-sealed-title="">
              <div className="sl-name">
                {single.product_name}
                <Notes u={u} />
              </div>
              <Subline g={single} pc={u.category === "pc"} />
            </div>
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
      <td className="se-pen-td">{unitPencil(u, g, all, onEdit, !!single)}</td>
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
  all,
  onEdit,
  pulse,
  photos,
}: {
  g: SealedGroup;
  open: boolean;
  onToggle: () => void;
  detail: Record<number, boolean>;
  onDetail: (id: number) => void;
} & EditProps) {
  const id = useId();
  const m = g.money;
  return (
    <div className={`sl-mlot${g.dim ? " sl-dim" : ""}`}>
      {/* [40 thumb] 12 [title … chevron] 4 [pencil]: the whole title area toggles. */}
      <div className="sl-mghw" data-sealed-row="lot">
      <SealedThumb image={photos?.[g.key]?.shown} name={g.product_name} size="sm" />
      <button type="button" className="sl-mgh" aria-expanded={open} aria-controls={id} onClick={onToggle}>
        <span className="sl-mghb" data-sealed-title="">
          <span className="sl-mgh1">
            <span className="sl-name">
              {g.product_name} <span className="sl-x">× {g.count}</span>
            </span>
          </span>
          <span className="sl-mgh2">
            <span className="tg sl-type">{g.product_type}</span>
            <span className={`sl-m ${m.gap ? gapCls(m.gap.cents) : "text-ink-muted"}`}>
              {m.gap ? `GAP ${money(m.gap.cents)}` : "GAP —"}
            </span>
          </span>
        </span>
        <span className="sl-mchev" data-sealed-chevron="" aria-hidden="true">
          <span className={`sl-chev${open ? "" : " sl-shut"}`}>▾</span>
        </span>
      </button>
      <Pencil
        label={`Edit lot ${g.product_name}`}
        testId={`lot-pencil-${g.lot_id ?? g.rows[0].id}`}
        onClick={() => onEdit({ mode: "lot", units: lotUnits(all, g) })}
      />
      </div>
      <div id={id} hidden={!open}>
        <p className="sl-mlm">
          {g.subline && <>{g.subline} · </>}COST {unsigned(m.costCents)} · EST {m.estCents == null ? "—" : unsigned(m.estCents)}
        </p>
        {g.rows.map((u) => (
          <UnitCard
            key={u.id}
            u={u}
            count={g.count}
            group={g}
            open={!!detail[u.id]}
            onDetail={() => onDetail(u.id)}
            all={all}
            onEdit={onEdit}
            pulse={pulse}
          />
        ))}
      </div>
    </div>
  );
}

function UnitCard({
  u,
  count,
  single,
  group,
  open,
  onDetail,
  all,
  onEdit,
  pulse,
  photos,
}: {
  u: SealedRow;
  count?: number;
  single?: SealedGroup;
  group?: SealedGroup;
  open: boolean;
  onDetail: () => void;
} & EditProps) {
  const id = useId();
  const g = (single ?? group)!;
  return (
    <div className={`sl-mu${single ? " sl-single" : ""}${u.dim ? " sl-dim" : ""}${pulse(u.id)}`} data-sealed-row={single ? "standalone" : "unit"}>
      {unitPencil(u, g, all, onEdit, !!single)}
      {single && (
        <div className="sl-mun">
          <SealedThumb image={photos?.[single.key]?.shown} name={single.product_name} size="sm" />
          <div className="min-w-0" data-sealed-title="">
            <div className="sl-name">{single.product_name}</div>
            <Subline g={single} pc={u.category === "pc"} />
          </div>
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
      data-sealed-chevron=""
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

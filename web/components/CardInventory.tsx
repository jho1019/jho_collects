"use client";

import { useCallback, useMemo, useState } from "react";
import Link from "next/link";
import { usd } from "@/lib/format";
import { inventoryStats, isFiltered, shownStats } from "@/lib/inventoryStats";
import { needsCost, needsPrice } from "@/lib/cardEdit";
import CardEditor, { type EditorFocus } from "@/components/CardEditor";

export type Card = {
  id: number;
  title: string;
  player: string | null;
  year: string | null;
  set_name: string | null;
  parallel: string | null;
  grader: string | null;
  grade: string | null;
  status: "held" | "listed" | "sold" | "traded";
  /** pc | business | riftbound | sealed (025); pc is not business inventory. */
  category?: string | null;
  /** hold | sell | null (027); null = undecided, counts as Selling. */
  intent?: string | null;
  sku: string | null;
  acquisition_cost: string | number | null;
  /** Estimated market value (027, mostly CDP). Null = no price, never $0. */
  est_value?: string | number | null;
  acquired_on: string | null;
  exited_on: string | null;
  is_opening_stock: boolean;
  // Card editor fields (/inventory). Optional so other callers stay valid.
  card_number?: string | null;
  cert_number?: string | null;
  /** Physical spot (027), free text; the editor picks from inventory_locations (029). */
  location?: string | null;
  notes?: string | null;
  /** 'cdp' | 'manual' | ... — where est_value came from. */
  est_value_source?: string | null;
  est_valued_on?: string | null;
};

export type TrackedInventory = {
  cards_on_hand: number;
  opening_stock_cards: number;
  acquired_since_start: number;
  cards_without_cost: number;
  known_cost_basis: string | number;
  opening_cost_basis: string | number;
  acquired_cost_basis: string | number;
} | null;

const STATUSES = ["all", "held", "listed", "sold", "traded"] as const;
type Filter = (typeof STATUSES)[number];

function grade(c: Card) {
  return [c.grader, c.grade].filter(Boolean).join(" ") || "raw";
}
function setLine(c: Card) {
  return [c.year, c.set_name, c.parallel].filter(Boolean).join(" ") || "—";
}

// List thumb (Daisy's card-photos spec §1, §4): front only, 5:7 well,
// contain. `src` is the batch-signed 224 px thumb; absent = no photo yet.
// Native lazy-loading keeps rows below the fold from fetching.
function CardThumb({ card, src }: { card: Card; src?: string }) {
  if (!src) {
    return (
      <span className="cthumb cthumb-empty" aria-hidden="true">
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
          <rect x="3.5" y="1.5" width="9" height="13" rx="1.5" stroke="currentColor" strokeWidth="1.25" />
        </svg>
      </span>
    );
  }
  const alt = `${[card.player, card.year, card.set_name].filter(Boolean).join(" ") || card.title} front`;
  return (
    <span className="cthumb">
      {/* Signed Storage URL, already a 224 px WebP: next/image would only re-proxy it. */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={src} alt={alt} loading="lazy" decoding="async" />
    </span>
  );
}

export default function CardInventory({
  cards,
  summary,
  missingCost = false,
  groupView = false,
  locations = [],
  thumbs = {},
}: {
  cards: Card[];
  summary: TrackedInventory;
  /** ?cost=missing is active (spec I6); the chip links in and out of it. */
  missingCost?: boolean;
  /** ?group= / ?price=missing (spec 18): every row is on hand, PC included. */
  groupView?: boolean;
  /** Location pick-list for the editor (lib/cardEdit.ts locationOptions). */
  locations?: readonly string[];
  /** card id -> signed front thumb URL (schema/033). Missing = empty thumb. */
  thumbs?: Readonly<Record<number, string>>;
}) {
  const [filter, setFilter] = useState<Filter>("all");
  const [q, setQ] = useState("");
  // Rows saved in the editor, merged over the server props so a row updates
  // in place before (and after) revalidation lands.
  const [overlay, setOverlay] = useState<Record<number, Card>>({});
  // Snapshot of the card being edited: the editor survives the row dropping
  // out of a filtered view (?price=missing after a price is set).
  const [editing, setEditing] = useState<{ card: Card; focus: EditorFocus } | null>(null);

  const merged = useMemo(
    () => cards.map((c) => (overlay[c.id] ? { ...c, ...overlay[c.id] } : c)),
    [cards, overlay],
  );
  const openEditor = (c: Card, focus: EditorFocus = null) => setEditing({ card: c, focus });
  const closeEditor = useCallback(() => setEditing(null), []);
  const onSaved = useCallback((saved: Card) => {
    setOverlay((prev) => ({ ...prev, [saved.id]: saved }));
    setEditing((e) => (e && e.card.id === saved.id ? { ...e, card: saved } : e));
  }, []);

  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return merged.filter((c) => {
      if (filter !== "all" && c.status !== filter) return false;
      if (!needle) return true;
      return [c.title, c.player, c.set_name, c.parallel, c.sku]
        .filter(Boolean)
        .some((v) => String(v).toLowerCase().includes(needle));
    });
  }, [merged, filter, q]);

  // Spec 17.3 #3: the strip follows the filters so it matches the table.
  // Unfiltered it is the tracked_inventory view, unchanged.
  // A ?group= / ?price=missing view counts the shown rows themselves (PC
  // included), so ?group=pc never shows zeros next to a full table.
  const filtered = groupView || isFiltered(filter, q, missingCost);
  const stats = groupView
    ? shownStats(rows)
    : filtered
      ? inventoryStats(rows, filter, missingCost)
      : summary && { label: "On hand", ...summary };

  const emptyText =
    cards.length === 0
      ? missingCost
        ? "No sold cards are missing a cost."
        : groupView
          ? "No cards in this view."
          : "No tracked cards yet — bulk lots stay as cash rows."
      : "No matches.";

  return (
    <section className="board bd">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="bl">Card inventory ({rows.length})</h2>
        <div className="flex w-full flex-wrap items-center gap-2.5 sm:w-auto">
          <div className="seg" role="group" aria-label="Status">
            {STATUSES.map((s) => (
              <button
                key={s}
                type="button"
                aria-pressed={filter === s}
                onClick={() => setFilter(s)}
              >
                {s}
              </button>
            ))}
          </div>
          {/* I6: the dashboard's "Fix N sales" target as a filter chip. A
              link, because the filter lives in the URL (server-side). */}
          <div className="seg" role="group" aria-label="Cost filter">
            <Link
              href={missingCost ? "/inventory" : "/inventory?cost=missing"}
              aria-pressed={missingCost}
              className={missingCost ? "on" : undefined}
              title={missingCost ? "Show all cards" : "Sold cards with no cost"}
            >
              No cost
            </Link>
          </div>
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="filter title / player / set / sku"
            aria-label="Filter cards"
            // 17.3 #1: 33 chars of 13px Plex Mono (7.8px advance) is ~258px of
            // text (264px measured); 270px border-box minus padding clipped "sku". 296px
            // fits it with room for the caret; shrink-0 stops the flex row eating it.
            className="field w-full sm:w-[296px] sm:shrink-0"
          />
        </div>
      </div>

      {stats && (
        <div className="strip my-3.5">
          <div>
            <small>{stats.label}</small>
            <b>{stats.cards_on_hand}</b>
          </div>
          <div>
            <small>Without a cost</small>
            <b className={stats.cards_without_cost > 0 ? "text-amber" : undefined}>
              {stats.cards_without_cost}
            </b>
          </div>
          <div>
            <small>Opening stock</small>
            <b>
              {stats.opening_stock_cards} · {usd(stats.opening_cost_basis)}
            </b>
          </div>
          <div>
            <small>Known cost basis</small>
            <b>{usd(stats.known_cost_basis)}</b>
          </div>
          <div>
            <small>Acquired since start</small>
            <b>
              {stats.acquired_since_start} · {usd(stats.acquired_cost_basis)}
            </b>
          </div>
        </div>
      )}

      {/* Same table at every width; Set / Acquired / Exited fold away below
          700px and the set line moves under the card name. */}
      <div className="overflow-x-auto">
        <table className="tb">
          <thead>
            <tr>
              <th>Card</th>
              <th className="hm">Set</th>
              <th>Status</th>
              <th className="r">Cost</th>
              <th className="r hm">Acquired</th>
              <th className="r hm">Exited</th>
              <th className="w-11">
                <span className="sr-only">Edit</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((c) => (
              <tr key={c.id}>
                <td>
                  <div className="cthumb-row">
                    <CardThumb card={c} src={thumbs[c.id]} />
                    <div className="min-w-0">
                      {c.title}
                      <span className="tg">{grade(c)}</span>
                      {c.is_opening_stock && <span className="tg">opening</span>}
                      {needsCost(c) && (
                        <button
                          type="button"
                          className="tg tg-amber tg-btn"
                          aria-label={`Add cost for ${c.title}`}
                          onClick={() => openEditor(c, "acquisition_cost")}
                        >
                          needs cost
                        </button>
                      )}
                      {needsPrice(c) && (
                        <button
                          type="button"
                          className="tg tg-amber tg-btn"
                          aria-label={`Add price for ${c.title}`}
                          onClick={() => openEditor(c, "est_value")}
                        >
                          needs price
                        </button>
                      )}
                      <span className="sm-only mt-0.5 block text-[11px] text-ink-muted">
                        {setLine(c)} · {c.acquired_on ?? "—"}
                        {c.exited_on && <> → {c.exited_on}</>}
                      </span>
                    </div>
                  </div>
                </td>
                <td className="hm mute">{setLine(c)}</td>
                <td>
                  <span className={statusPill(c.status)}>{c.status}</span>
                </td>
                <td className="r whitespace-nowrap">
                  {c.acquisition_cost == null ? "—" : usd(c.acquisition_cost)}
                </td>
                <td className="r hm mute whitespace-nowrap">{c.acquired_on ?? "—"}</td>
                <td className="r hm mute whitespace-nowrap">{c.exited_on ?? "—"}</td>
                <td className="r py-0">
                  <button
                    type="button"
                    aria-label={`Edit ${c.title}`}
                    title="Edit"
                    onClick={() => openEditor(c)}
                    className="inline-grid size-11 place-items-center rounded-[3px] text-ink-muted hover:text-amber focus-visible:outline-2 focus-visible:outline-amber"
                  >
                    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                      <path
                        d="M10.5 2.5l3 3L5.5 13.5H2.5v-3l8-8z"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </button>
                </td>
              </tr>
            ))}
            {rows.length === 0 && (
              <tr>
                <td colSpan={7} className="py-6 text-center text-ink-muted">
                  {emptyText}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {editing && (
        <CardEditor
          key={editing.card.id}
          card={editing.card}
          focus={editing.focus}
          locations={locations}
          onClose={closeEditor}
          onSaved={onSaved}
        />
      )}
    </section>
  );
}

// Spec 6.15: held = blue, listed = amber, sold = muted, traded = neg.
function statusPill(status: Card["status"]) {
  switch (status) {
    case "held":
      return "pill pill-held";
    case "listed":
      return "pill pill-listed";
    case "traded":
      return "pill pill-traded";
    case "sold":
    default:
      return "pill pill-sold";
  }
}

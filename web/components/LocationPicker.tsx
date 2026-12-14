"use client";

import { useState } from "react";
import { addLocation } from "@/app/(app)/inventory/actions";
import { cleanLocationName, findSpot } from "@/lib/cardEdit";

// The Location pick-list with "+ Add spot", shared by the card editor and the
// sealed editor (moved out of CardEditor.tsx unchanged). (none) first, the
// known spots, the current value if it isn't one of them, "+ Add spot" last.
// Adding a spot persists it through addLocation (deduped ignoring case) and
// selects it. Escape in the new-spot input cancels only the add.
const ADD_SPOT = "__add_spot__";

export default function LocationPicker({
  id,
  value,
  locations,
  onChange,
  disabled = false,
  noneLabel = "(none)",
  invalid,
  describedBy,
  selectClassName = "field min-h-11 w-full",
}: {
  id: string;
  value: string;
  locations: readonly string[];
  onChange: (name: string) => void;
  disabled?: boolean;
  noneLabel?: string;
  invalid?: boolean;
  describedBy?: string;
  selectClassName?: string;
}) {
  const [spots, setSpots] = useState<string[]>(() => [...locations]);
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState("");
  const [spotError, setSpotError] = useState<string | null>(null);
  const [spotPending, setSpotPending] = useState(false);

  async function confirmSpot() {
    const clean = cleanLocationName(draft);
    if (!clean.ok) {
      setSpotError(clean.error);
      return;
    }
    const existing = findSpot(spots, clean.name);
    if (existing) {
      // Already a spot: select it; still persist it in case it only came
      // from the distinct-locations fallback.
      onChange(existing);
      setAdding(false);
      setSpotError(null);
      void addLocation(existing);
      return;
    }
    setSpotPending(true);
    const res = await addLocation(clean.name);
    setSpotPending(false);
    if (!res.ok) {
      setSpotError(res.error);
      return;
    }
    const name = findSpot(spots, res.name) ?? res.name;
    setSpots((prev) =>
      findSpot(prev, name)
        ? prev
        : [...prev, name].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase())),
    );
    onChange(name);
    setAdding(false);
    setSpotError(null);
  }

  const locationKnown = value === "" || spots.includes(value);
  const errIds = [describedBy, spotError ? `${id}-spot-err` : null].filter(Boolean).join(" ") || undefined;

  return (
    <>
      {adding ? (
        <div className="flex items-center gap-2">
          <input
            id={id}
            type="text"
            autoFocus
            autoComplete="off"
            maxLength={80}
            value={draft}
            disabled={disabled}
            placeholder="New spot, e.g. Binder A"
            onChange={(e) => {
              setDraft(e.target.value);
              setSpotError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void confirmSpot();
              } else if (e.key === "Escape") {
                // Cancel the add only; don't close the sheet / drawer.
                e.preventDefault();
                e.stopPropagation();
                setAdding(false);
                setSpotError(null);
              }
            }}
            className="field min-w-0 flex-1"
            aria-invalid={spotError ? true : undefined}
            aria-describedby={spotError ? `${id}-spot-err` : undefined}
          />
          <div className="seg" role="group" aria-label="New spot">
            <button
              type="button"
              aria-label="Add spot"
              disabled={spotPending || disabled}
              onClick={() => void confirmSpot()}
              className="min-h-11 min-w-11"
            >
              ✓
            </button>
            <button
              type="button"
              aria-label="Cancel adding spot"
              disabled={disabled}
              onClick={() => {
                setAdding(false);
                setSpotError(null);
              }}
              className="min-h-11 min-w-11"
            >
              ×
            </button>
          </div>
        </div>
      ) : (
        <select
          id={id}
          value={value}
          disabled={disabled}
          onChange={(e) => {
            if (e.target.value === ADD_SPOT) {
              setDraft("");
              setSpotError(null);
              setAdding(true);
            } else {
              onChange(e.target.value);
            }
          }}
          className={selectClassName}
          aria-invalid={invalid ? true : undefined}
          aria-describedby={errIds}
        >
          <option value="">{noneLabel}</option>
          {!locationKnown && <option value={value}>{value}</option>}
          {spots.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
          <option value={ADD_SPOT}>+ Add spot</option>
        </select>
      )}
      {spotError && (
        <p id={`${id}-spot-err`} className="mt-1 text-[11.5px] text-neg">
          {spotError}
        </p>
      )}
    </>
  );
}

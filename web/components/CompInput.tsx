"use client";

import { useState, useTransition } from "react";
import { addComp } from "@/app/(app)/buying/actions";

// Type a price, press Enter or leave the field. A blank or unchanged value
// saves nothing. Each save is a NEW dated comp row, never an edit — the old
// price stays in history.
//
// History itself lives in the row's comp drawer (desktop) or the "Price
// trend" section (mobile "See more"); this component no longer has its own
// popup. Pass onToggleHistory to make the age line the drawer's toggle.
export default function CompInput({
  itemId,
  current,
  ageLabel,
  stale = false,
  onToggleHistory,
  historyOpen = false,
}: {
  itemId: number;
  current: number | null;
  ageLabel: React.ReactNode;
  /** Comp older than 30 days: the age line turns amber (spec B8). */
  stale?: boolean;
  /** When set, the age line is a button that toggles the comp history. */
  onToggleHistory?: () => void;
  historyOpen?: boolean;
}) {
  const [value, setValue] = useState(current == null ? "" : current.toFixed(2));
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function save() {
    const price = Number(value.replace(/[$,]/g, ""));
    if (value.trim() === "" || (current != null && price === current)) return;
    startTransition(async () => {
      const res = await addComp(itemId, price);
      setError(res.error ?? null);
    });
  }

  const ageTone = stale ? "text-amber" : "text-ink-muted";

  return (
    <div className="flex flex-col items-end">
      <div className="relative">
        <span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-muted">
          $
        </span>
        <input
          type="text"
          inputMode="decimal"
          aria-label="Comp price"
          placeholder="0.00"
          value={value}
          disabled={pending}
          onChange={(e) => setValue(e.target.value)}
          onBlur={save}
          onKeyDown={(e) => {
            if (e.key === "Enter") e.currentTarget.blur();
          }}
          className="field r w-[112px] !pl-6"
        />
      </div>
      {error && <span className="text-[11.5px] text-neg">{error}</span>}
      {current != null &&
        (onToggleHistory ? (
          <button
            type="button"
            onClick={onToggleHistory}
            aria-expanded={historyOpen}
            className={`mt-[3px] flex items-center gap-1 text-[11.5px] hover:underline ${ageTone}`}
          >
            {ageLabel}
            <span className={`transition-transform ${historyOpen ? "rotate-180" : ""}`} aria-hidden>
              ▾
            </span>
          </button>
        ) : (
          <span className={`mt-[3px] text-[11.5px] ${ageTone}`}>{ageLabel}</span>
        ))}
    </div>
  );
}

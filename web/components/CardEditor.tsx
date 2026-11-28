"use client";

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  useTransition,
} from "react";
import BottomSheet from "@/components/BottomSheet";
import type { Card } from "@/components/CardInventory";
import { addLocation, updateCard } from "@/app/(app)/inventory/actions";
import {
  DETAIL_FIELDS,
  FORM_ERROR,
  GRADER_SUGGESTIONS,
  PC_STATUS_REASON,
  buildPatch,
  cleanLocationName,
  findSpot,
  formFromCard,
  pacificToday,
  validateCardPatch,
  type EditableField,
  type FieldErrors,
  type FormValues,
} from "@/lib/cardEdit";

/** Fields a row chip can open the editor on. */
export type EditorFocus = "acquisition_cost" | "est_value" | null;

// ---------------------------------------------------------------- breakpoint
// md (900px) decides sheet vs drawer, read once via matchMedia so exactly one
// wrapper (and one copy of the form) is in the DOM.
const DESKTOP_QUERY = "(min-width: 900px)";
function subscribeDesktop(cb: () => void) {
  const mq = window.matchMedia(DESKTOP_QUERY);
  mq.addEventListener("change", cb);
  return () => mq.removeEventListener("change", cb);
}
export function useIsDesktop(): boolean {
  return useSyncExternalStore(
    subscribeDesktop,
    () => window.matchMedia(DESKTOP_QUERY).matches,
    () => false,
  );
}

// ---------------------------------------------------------------- drawer
// Desktop: 480px right-side drawer, AccountMenu chrome (board fill, 1px line).
// Escape and scrim close it (through the guarded onClose); focus moves into
// the panel on open and back to the opener on close, like BottomSheet.
function Drawer({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const titleId = useId();

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    panelRef.current?.focus();
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      opener?.focus?.();
    };
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-40 hidden md:block">
      <button
        type="button"
        aria-label={`Close ${title.toLowerCase()}`}
        tabIndex={-1}
        onClick={onClose}
        className="absolute inset-0 bg-black/55"
      />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="absolute inset-y-0 right-0 flex w-[480px] max-w-full flex-col overflow-y-auto border-l border-line bg-board px-[18px] pt-3.5 shadow-[-20px_0_60px_rgb(0_0_0/0.6)] focus:outline-none"
      >
        <div className="mb-2.5 flex items-center justify-between gap-2.5">
          <h2
            id={titleId}
            className="font-mono text-[11px] font-semibold uppercase tracking-[0.2em] text-amber"
          >
            {title}
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="min-h-11 px-1 font-mono text-[11px] font-semibold uppercase tracking-[0.2em] text-ink-muted hover:text-ink"
          >
            <span aria-hidden="true">✕ </span>Close
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- editor
const ADD_SPOT = "__add_spot__";
const LABEL = "mb-1 block font-mono text-[10.5px] font-semibold uppercase tracking-[0.14em] text-ink-muted";
const GROUP = "font-mono text-[11px] font-semibold uppercase tracking-[0.2em] text-amber";
const MISSING_FIELDS: readonly EditableField[] = [
  "acquisition_cost",
  "acquired_on",
  "est_value",
  "title",
  "set_name",
];

export default function CardEditor({
  card,
  locations,
  focus,
  imageUrl,
  onClose,
  onSaved,
}: {
  card: Card;
  locations: readonly string[];
  focus: EditorFocus;
  /** Optional thumbnail. `cards` has no image column yet, so callers pass none. */
  imageUrl?: string | null;
  onClose: () => void;
  onSaved: (card: Card) => void;
}) {
  const isDesktop = useIsDesktop();
  const uid = useId();
  const fid = (k: string) => `${uid}-${k}`;

  const [saved, setSaved] = useState<Card>(card);
  const [values, setValues] = useState<FormValues>(() => formFromCard(card));
  const [errors, setErrors] = useState<FieldErrors>({});
  const [pending, startTransition] = useTransition();
  const [confirming, setConfirming] = useState(false);
  const [toast, setToast] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);

  const [spots, setSpots] = useState<string[]>(() => [...locations]);
  const [adding, setAdding] = useState(false);
  const [draft, setDraft] = useState("");
  const [spotError, setSpotError] = useState<string | null>(null);
  const [spotPending, setSpotPending] = useState(false);

  const patch = useMemo(() => buildPatch(saved, values), [saved, values]);
  const dirty = Object.keys(patch).length > 0;

  // The wrappers' Escape / scrim / × call onClose; keep one stable guarded
  // handler (BottomSheet re-runs its focus effect when onClose changes).
  const dirtyRef = useRef(dirty);
  useEffect(() => {
    dirtyRef.current = dirty;
  }, [dirty]);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);
  const requestClose = useCallback(() => {
    if (dirtyRef.current) setConfirming(true);
    else onCloseRef.current();
  }, []);

  // Chip entry: focus the field after the wrapper has moved focus into the
  // panel (its effect runs after ours), so the opener is still recorded.
  useEffect(() => {
    if (!focus) return;
    const raf = requestAnimationFrame(() => document.getElementById(`${uid}-${focus}`)?.focus());
    return () => cancelAnimationFrame(raf);
  }, [focus, uid]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(false), 2000);
    return () => clearTimeout(t);
  }, [toast]);

  const set = (k: EditableField, v: string) => {
    setValues((prev) => ({ ...prev, [k]: v }));
    setConfirming(false);
    if (errors[k] || errors[FORM_ERROR]) {
      setErrors((prev) => {
        const next = { ...prev };
        delete next[k];
        delete next[FORM_ERROR];
        return next;
      });
    }
  };

  function showErrors(errs: FieldErrors) {
    setErrors(errs);
    if (DETAIL_FIELDS.some((k) => errs[k])) setDetailsOpen(true);
  }

  function save() {
    if (!dirty || pending) return;
    const pre = validateCardPatch(patch, pacificToday(), saved);
    if (!pre.ok) {
      showErrors(pre.errors);
      return;
    }
    startTransition(async () => {
      const res = await updateCard(saved.id, patch);
      if (!res.ok) {
        showErrors(res.errors ?? { [FORM_ERROR]: res.error ?? "Couldn't save the card." });
        return;
      }
      setSaved(res.card);
      setValues(formFromCard(res.card));
      setErrors({});
      setConfirming(false);
      setToast(true);
      onSaved(res.card);
    });
  }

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
      set("location", existing);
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
    set("location", name);
    setAdding(false);
    setSpotError(null);
  }

  // ---- field helpers
  const errProps = (k: EditableField) =>
    errors[k]
      ? { "aria-invalid": true as const, "aria-describedby": `${fid(k)}-err` }
      : {};
  const errLine = (k: EditableField) =>
    errors[k] ? (
      <p id={`${fid(k)}-err`} className="mt-1 text-[11.5px] text-neg">
        {errors[k]}
      </p>
    ) : null;
  const miss = (k: EditableField) =>
    MISSING_FIELDS.includes(k) && values[k].trim() === "" ? " miss" : "";
  const placeholder = (k: EditableField, fallback = "") =>
    MISSING_FIELDS.includes(k) ? "missing" : fallback;

  const moneyField = (k: "acquisition_cost" | "est_value", label: string, tag?: React.ReactNode) => (
    <div>
      <label htmlFor={fid(k)} className={LABEL}>
        {label}
        {tag}
      </label>
      <div className="relative">
        <span
          aria-hidden="true"
          className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 font-mono text-[13px] text-ink-muted"
        >
          $
        </span>
        <input
          id={fid(k)}
          type="text"
          inputMode="decimal"
          autoComplete="off"
          value={values[k]}
          onChange={(e) => set(k, e.target.value)}
          placeholder={placeholder(k)}
          className={`field r w-full pl-6${miss(k)}`}
          {...errProps(k)}
        />
      </div>
      {errLine(k)}
    </div>
  );

  const textField = (
    k: EditableField,
    label: string,
    opts: { list?: string; upper?: boolean; required?: boolean } = {},
  ) => (
    <div>
      <label htmlFor={fid(k)} className={LABEL}>
        {label}
      </label>
      <input
        id={fid(k)}
        type="text"
        autoComplete="off"
        list={opts.list}
        required={opts.required}
        value={values[k]}
        onChange={(e) => set(k, opts.upper ? e.target.value.toUpperCase() : e.target.value)}
        placeholder={placeholder(k)}
        className={`field w-full${miss(k)}`}
        {...errProps(k)}
      />
      {errLine(k)}
    </div>
  );

  // ---- status rules
  const category = values.category;
  const editableCategory = category === "business" || category === "pc";
  const pcBlocked = saved.status === "listed" || saved.status === "sold";
  const isPc = category === "pc";
  const estManual = saved.est_value_source === "manual" || "est_value" in patch;
  const estTag = estManual ? (
    <span className="tg tg-amber">MANUAL</span>
  ) : saved.est_value_source ? (
    <span className="tg">{saved.est_value_source}</span>
  ) : null;

  const subLine =
    [saved.year, saved.set_name, saved.card_number && `#${saved.card_number}`, saved.parallel]
      .filter(Boolean)
      .join(" · ") || "No set details";

  const locationValue = values.location;
  const locationKnown = locationValue === "" || spots.includes(locationValue);

  const footerPos = isDesktop
    ? "bottom-0 pb-3.5"
    : "bottom-[calc(max(22px,env(safe-area-inset-bottom))*-1)] pb-[max(22px,env(safe-area-inset-bottom))]";

  const form = (
    <form
      noValidate
      aria-busy={pending}
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
      className="flex flex-1 flex-col"
    >
      <header className="mb-3 flex items-start gap-3">
        {imageUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={imageUrl} alt="" className="h-16 w-12 shrink-0 rounded-[3px] border border-line object-cover" />
        ) : null}
        <div className="min-w-0">
          <p className="text-[15px] font-semibold text-ink">{saved.title}</p>
          <p className="mt-0.5 font-mono text-[11.5px] text-ink-muted">{subLine}</p>
        </div>
      </header>

      <div className="flex flex-col gap-5 pb-4">
        <fieldset className="flex flex-col gap-3">
          <legend className={`${GROUP} mb-2`}>Money</legend>
          <div className="grid grid-cols-2 gap-3">
            {moneyField("acquisition_cost", "Cost")}
            <div>
              <label htmlFor={fid("acquired_on")} className={LABEL}>
                Acquired
              </label>
              <input
                id={fid("acquired_on")}
                type="date"
                value={values.acquired_on}
                onChange={(e) => set("acquired_on", e.target.value)}
                className={`field w-full${miss("acquired_on")}`}
                {...errProps("acquired_on")}
              />
              {errLine("acquired_on")}
            </div>
          </div>
          {moneyField("est_value", "Est value", estTag)}
        </fieldset>

        <fieldset className="flex flex-col gap-3">
          <legend className={`${GROUP} mb-2`}>Status</legend>
          <div>
            <span id={fid("intent-label")} className={LABEL}>
              Intent
            </span>
            <div className="seg" role="group" aria-labelledby={fid("intent-label")} {...errProps("intent")}>
              {(
                [
                  ["sell", "Sell"],
                  ["hold", "Hold"],
                  ["", "None"],
                ] as const
              ).map(([v, label]) => (
                <button
                  key={label}
                  type="button"
                  disabled={isPc}
                  aria-pressed={values.intent === v}
                  onClick={() => set("intent", v)}
                  className="min-h-11 disabled:cursor-default disabled:opacity-50"
                >
                  {label}
                </button>
              ))}
            </div>
            {isPc && <p className="mt-1 text-[11.5px] text-ink-muted">PC cards are never for sale, so intent stays None.</p>}
            {errLine("intent")}
          </div>
          <div>
            <span id={fid("category-label")} className={LABEL}>
              Category
            </span>
            {editableCategory ? (
              <>
                <div className="seg" role="group" aria-labelledby={fid("category-label")} {...errProps("category")}>
                  <button
                    type="button"
                    aria-pressed={category === "business"}
                    onClick={() => set("category", "business")}
                    className="min-h-11"
                  >
                    Business
                  </button>
                  <button
                    type="button"
                    disabled={pcBlocked && category !== "pc"}
                    aria-pressed={category === "pc"}
                    aria-describedby={pcBlocked ? fid("pc-reason") : undefined}
                    onClick={() => {
                      setValues((prev) => ({ ...prev, category: "pc", intent: "" }));
                      setConfirming(false);
                    }}
                    className="min-h-11 disabled:cursor-default disabled:opacity-50"
                  >
                    PC
                  </button>
                </div>
                {pcBlocked && (
                  <p id={fid("pc-reason")} className="mt-1 text-[11.5px] text-ink-muted">
                    {PC_STATUS_REASON}
                  </p>
                )}
              </>
            ) : (
              <span className="tg ml-0">{category || "—"}</span>
            )}
            {errLine("category")}
          </div>
        </fieldset>

        <fieldset className="flex flex-col gap-3">
          <legend className={`${GROUP} mb-2`}>Grading</legend>
          <div className="grid grid-cols-3 gap-3">
            {textField("grader", "Grader", { list: fid("graders"), upper: true })}
            {textField("grade", "Grade")}
            {textField("cert_number", "Cert #")}
          </div>
          <datalist id={fid("graders")}>
            {GRADER_SUGGESTIONS.map((g) => (
              <option key={g} value={g} />
            ))}
          </datalist>
        </fieldset>

        <details
          open={detailsOpen}
          onToggle={(e) => setDetailsOpen(e.currentTarget.open)}
          className="border-t border-line pt-3"
        >
          <summary className={`${GROUP} min-h-11 cursor-pointer`}>Details</summary>
          <div className="mt-2 flex flex-col gap-3">
            <div>
              <label htmlFor={fid("location")} className={LABEL}>
                Location
              </label>
              {adding ? (
                <div className="flex items-center gap-2">
                  <input
                    id={fid("location")}
                    type="text"
                    autoFocus
                    autoComplete="off"
                    maxLength={80}
                    value={draft}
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
                    aria-describedby={spotError ? `${fid("location")}-spot-err` : undefined}
                  />
                  <div className="seg" role="group" aria-label="New spot">
                    <button
                      type="button"
                      aria-label="Add spot"
                      disabled={spotPending}
                      onClick={() => void confirmSpot()}
                      className="min-h-11 min-w-11"
                    >
                      ✓
                    </button>
                    <button
                      type="button"
                      aria-label="Cancel adding spot"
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
                  id={fid("location")}
                  value={locationValue}
                  onChange={(e) => {
                    if (e.target.value === ADD_SPOT) {
                      setDraft("");
                      setSpotError(null);
                      setAdding(true);
                    } else {
                      set("location", e.target.value);
                    }
                  }}
                  className="field min-h-11 w-full"
                  {...errProps("location")}
                >
                  <option value="">(none)</option>
                  {!locationKnown && <option value={locationValue}>{locationValue}</option>}
                  {spots.map((s) => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  ))}
                  <option value={ADD_SPOT}>+ Add spot</option>
                </select>
              )}
              {spotError && (
                <p id={`${fid("location")}-spot-err`} className="mt-1 text-[11.5px] text-neg">
                  {spotError}
                </p>
              )}
              {errLine("location")}
            </div>
            <div>
              <label htmlFor={fid("notes")} className={LABEL}>
                Notes
              </label>
              <textarea
                id={fid("notes")}
                rows={3}
                value={values.notes}
                onChange={(e) => set("notes", e.target.value)}
                className="field w-full"
                {...errProps("notes")}
              />
              {errLine("notes")}
            </div>
            {textField("title", "Title", { required: true })}
            {textField("set_name", "Set")}
            <div className="grid grid-cols-2 gap-3">
              {textField("card_number", "Card #")}
              {textField("parallel", "Parallel")}
              {textField("year", "Year")}
              {textField("player", "Player")}
            </div>
          </div>
        </details>
      </div>

      <div
        className={`sticky z-10 mt-auto -mx-[18px] border-t border-line bg-board px-[18px] pt-3 ${footerPos}`}
      >
        {errors[FORM_ERROR] && (
          <p role="alert" className="mb-2 text-[12px] text-neg">
            {errors[FORM_ERROR]}
          </p>
        )}
        {confirming ? (
          <div className="flex flex-wrap items-center justify-between gap-2" role="alertdialog" aria-label="Discard changes?">
            <span className="text-[13px] font-semibold text-amber">Discard changes?</span>
            <div className="flex gap-2">
              <button type="button" className="btn min-h-11" autoFocus onClick={() => setConfirming(false)}>
                Keep editing
              </button>
              <button type="button" className="btn min-h-11" onClick={() => onCloseRef.current()}>
                Discard
              </button>
            </div>
          </div>
        ) : (
          <div className="flex items-center justify-between gap-2">
            <span role="status" aria-live="polite" className="font-mono text-[12px] font-semibold text-pos">
              {toast ? "Saved" : ""}
            </span>
            <div className="flex gap-2">
              <button type="button" className="btn min-h-11" onClick={requestClose}>
                Cancel
              </button>
              <button
                type="submit"
                className="btn pri min-h-11"
                disabled={!dirty || pending}
                aria-busy={pending}
              >
                {pending ? "Saving…" : "Save"}
              </button>
            </div>
          </div>
        )}
      </div>
    </form>
  );

  return isDesktop ? (
    <Drawer title="Edit card" onClose={requestClose}>
      {form}
    </Drawer>
  ) : (
    <BottomSheet title="Edit card" onClose={requestClose}>
      {form}
    </BottomSheet>
  );
}

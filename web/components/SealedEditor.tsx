"use client";

import { useCallback, useEffect, useId, useMemo, useReducer, useRef, useState, useTransition } from "react";
import LocationPicker from "@/components/LocationPicker";
import Spinner from "@/components/Spinner";
import { SealedMiniThumb, SealedPhotoBlock } from "@/components/SealedPhoto";
import {
  createSealed,
  setSealedHideStockAction,
  deleteSealedLotAction,
  deleteSealedUnitAction,
  updateSealedLotAction,
  updateSealedUnitAction,
} from "@/app/(app)/inventory/sealedActions";
import {
  FORM_ERROR,
  MAX_LOT_QTY,
  PC_SELL_REASON,
  SEALED_PLATFORMS,
  SEALED_SPORTS,
  SEALED_TYPES,
  pacificToday,
  type SealedFail,
} from "@/lib/sealedEdit";
import {
  addedToast,
  applySuggestion,
  blankForm,
  checkForm,
  clearNotice,
  deleteConfirm,
  deletedToast,
  errorCount,
  errorSummary,
  estInfo,
  finalStatusText,
  firstBadField,
  formFromStored,
  formPayloads,
  isDirty,
  isFinal,
  lotPaidText,
  lotSpotsVary,
  matchSuggestion,
  qtyHelper,
  stepQty,
  toFormErrors,
  totalReadout,
  unitsWord,
  type FormErrors,
  type FormField,
  type ProductSuggestion,
  type SealedFormMode,
  type SealedFormValues,
} from "@/lib/sealedForm";
import type { SealedViewUnit } from "@/lib/sealedView";
import { sealedProductKey } from "@/lib/sealed-images/key";
import { sealedGroupKey } from "@/lib/sealed-images/precedence";
import {
  addPhotoOutcome,
  checkPhotoFile,
  initialPhotoState,
  photoForName,
  photoReducer,
  photoView,
  photoOpToast,
  planAddPhoto,
  shownImage,
  type SealedPhotoMap,
} from "@/lib/sealed-images/photoState";
import { removeSealedPhoto, uploadSealedPhoto } from "@/lib/sealed-images/upload";

// Sealed add / edit drawer (Daisy's sealed forms spec, Dec 5 2026). The card
// editor's shell, sized to the spec: a 480px right drawer from 700px up, a
// 92vh bottom sheet with a grab handle below. Every rule is lib/sealedEdit.ts
// (via lib/sealedForm.ts); the server actions re-run the same validators.

export type SealedEditTarget =
  | { mode: "add" }
  | { mode: "lot"; units: SealedViewUnit[] }
  | { mode: "unit"; units: SealedViewUnit[]; unit: SealedViewUnit; index: number }
  | { mode: "combined"; units: SealedViewUnit[]; unit: SealedViewUnit };

export type SealedEditDone = { message: string; ids: number[] };

/** The lot's stored units, lowest id first (its photo key is the first one's). */
const byId = (units: readonly SealedViewUnit[]) => [...units].sort((a, b) => a.id - b.id);

const TITLES: Record<SealedFormMode, string> = {
  add: "Add sealed",
  lot: "Edit lot",
  unit: "Edit unit",
  combined: "Edit sealed",
};
const PLATFORM_LABEL: Record<string, string> = {
  ebay: "eBay",
  collx: "CollX",
  card_show: "Card show",
  local: "Local",
  lcs: "LCS",
  online: "Online",
  other: "Other",
};
const STATUSES = ["held", "listed", "opened", "sold"] as const;
const INTENTS = [
  ["hold", "Hold"],
  ["sell", "Sell"],
  ["", "Unset"],
] as const;

type Banner = { text: string; detail: string | null; retry: () => void };

// ------------------------------------------------------------------ shell
const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * role=dialog with a focus trap. Escape, the scrim and × go through onClose
 * (the guarded close). Focus moves in on open and back to the opener on
 * close. Below 700px the panel follows visualViewport so the footer sits
 * above the on-screen keyboard.
 */
function Shell({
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
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);
  const [kb, setKb] = useState<{ bottom: number; height: number } | null>(null);

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    const panel = panelRef.current;
    panel?.focus();
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        onCloseRef.current();
        return;
      }
      if (e.key !== "Tab" || !panel) return;
      const items = [...panel.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.offsetParent !== null);
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      if (e.shiftKey && (active === first || active === panel)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      } else if (!panel.contains(active)) {
        e.preventDefault();
        first.focus();
      }
    }
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = overflow;
      opener?.focus?.();
    };
  }, []);

  // Keyboard-aware bottom sheet: lift the panel by the keyboard's height and
  // keep the focused field in view above the sticky footer.
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const mq = window.matchMedia("(max-width: 699.98px)");
    const update = () => {
      if (!mq.matches) return setKb(null);
      const bottom = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
      setKb(bottom > 40 ? { bottom, height: Math.min(window.innerHeight * 0.92, vv.height - 8) } : null);
    };
    const panel = panelRef.current;
    // Footer clearance (Daisy #57 item 6). --se-foot-h = how much of the
    // scroll area the sticky Cancel / Save bar covers: its own height
    // (safe-area padding included) plus anything below the visual viewport
    // when the keyboard moves it. sealed.css pads .se-scroll by that + 24px,
    // as padding-bottom AND scroll-padding-bottom.
    const footClear = () => {
      const scroll = panel?.querySelector<HTMLElement>(".se-scroll");
      const foot = panel?.querySelector<HTMLElement>(".se-foot");
      if (!scroll || !foot) return null;
      const f = foot.getBoundingClientRect();
      const visibleTop = Math.min(f.top, vv.offsetTop + vv.height - f.height);
      return { scroll, top: visibleTop, cover: Math.ceil(f.height + Math.max(0, scroll.getBoundingClientRect().bottom - visibleTop)) };
    };
    const syncFoot = () => {
      const c = footClear();
      if (c) panel?.style.setProperty("--se-foot-h", `${c.cover}px`);
    };
    const onFocus = (e: FocusEvent) => {
      const t = e.target as HTMLElement | null;
      if (!mq.matches || !t?.matches?.("input, select, textarea")) return;
      setTimeout(() => {
        t.scrollIntoView({ block: "nearest" });
        // Read-outs tied to the field (cost → "Total $X", marked
        // data-clear-foot) must clear the footer by 16px, not just the input.
        syncFoot();
        const c = footClear();
        for (const id of (t.getAttribute("aria-describedby") ?? "").split(" ")) {
          const r = id ? document.getElementById(id) : null;
          if (!c || !r?.hasAttribute("data-clear-foot")) continue;
          const over = r.getBoundingClientRect().bottom - (c.top - 16);
          if (over > 0) c.scroll.scrollBy({ top: over });
        }
      }, 250);
    };
    update();
    syncFoot();
    const onVv = () => {
      update();
      requestAnimationFrame(syncFoot);
    };
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(syncFoot);
    for (const el of panel?.querySelectorAll(".se-foot, .se-scroll") ?? []) ro?.observe(el);
    vv.addEventListener("resize", onVv);
    vv.addEventListener("scroll", onVv);
    mq.addEventListener("change", onVv);
    panel?.addEventListener("focusin", onFocus);
    return () => {
      ro?.disconnect();
      vv.removeEventListener("resize", onVv);
      vv.removeEventListener("scroll", onVv);
      mq.removeEventListener("change", onVv);
      panel?.removeEventListener("focusin", onFocus);
    };
  }, []);

  return (
    <div className="se-root">
      <button type="button" aria-label={`Close ${title.toLowerCase()}`} tabIndex={-1} onClick={onClose} className="se-scrim" />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        data-testid="sealed-editor"
        className="se-panel"
        style={kb ? { bottom: kb.bottom, height: kb.height } : undefined}
      >
        <div className="se-grab" aria-hidden="true" />
        <div className="se-head">
          <h2 id={titleId} className="se-title">
            {title}
          </h2>
          <button type="button" className="se-x" aria-label="Close" onClick={onClose}>
            <span aria-hidden="true">×</span>
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

// ----------------------------------------------------------------- editor
export default function SealedEditor({
  target,
  locations,
  suggestions,
  photos = {},
  onClose,
  onDone,
  onNotice,
}: {
  target: SealedEditTarget;
  locations: readonly string[];
  suggestions: readonly ProductSuggestion[];
  /** Sealed-tab photos per group (page.tsx, loadSealedPhotos). */
  photos?: SealedPhotoMap;
  onClose: () => void;
  onDone: (r: SealedEditDone) => void;
  /** Toast + refresh WITHOUT closing (photo saves, a failed ADD photo). */
  onNotice?: (r: SealedEditDone) => void;
}) {
  const uid = useId();
  const fid = (k: string) => `${uid}-${k}`;
  const [today] = useState(() => pacificToday());

  const [mode, setMode] = useState<SealedFormMode>(target.mode);
  // The stored lot / unit the form is checked against; replaced after a
  // partial save so a retry only sends what is still unsaved.
  const [units, setUnits] = useState<SealedViewUnit[]>(() => (target.mode === "add" ? [] : target.units));
  const [unitId] = useState<number | null>(() => (target.mode === "unit" || target.mode === "combined" ? target.unit.id : null));
  const unit = mode === "unit" || mode === "combined" ? (units.find((u) => u.id === unitId) ?? null) : null;
  const unitIndex = target.mode === "unit" ? target.index : 1;
  const lotId = units[0]?.lot_id ?? null;
  // A standalone unit without a lot_id has no lot to edit: its product /
  // purchase fields show read-only and only the unit part is sent.
  const lotEditable = mode !== "combined" || lotId != null;
  const payMode: SealedFormMode = mode === "combined" && !lotEditable ? "unit" : mode;

  const base = useMemo(
    () => (mode === "add" ? blankForm(today) : formFromStored(units, unit, today)),
    [mode, units, unit, today],
  );
  const [values, setValues] = useState<SealedFormValues>(base);
  const [errors, setErrors] = useState<FormErrors>({});
  const [showSummary, setShowSummary] = useState(false);
  const [banner, setBanner] = useState<Banner | null>(null);
  const [confirming, setConfirming] = useState<null | "close" | "lot">(null);
  const [deleting, setDeleting] = useState(false);
  const [notesOpen, setNotesOpen] = useState(() => base.notes !== "");
  const [pending, startTransition] = useTransition();

  // ---- photo (Daisy's sealed photos spec). Lives apart from the form: a
  // photo action saves on its own and never makes the form dirty. ADD holds
  // the file until Save (that one does count as unsaved).
  const [photo, dispatchPhoto] = useReducer(
    photoReducer,
    target.mode === "add" ? null : (photos[sealedGroupKey(byId(target.units)[0])] ?? null),
    initialPhotoState,
  );
  const photoFile = useRef<{ file: File; preview: string; productName: string; incomingPath?: string } | null>(null);
  const previews = useRef<string[]>([]);
  useEffect(() => {
    const list = previews.current;
    return () => list.forEach((u) => URL.revokeObjectURL(u));
  }, []);
  const photoBlockRef = useRef<HTMLDivElement>(null);
  const retryRef = useRef<HTMLButtonElement>(null);
  const [focusPhoto, setFocusPhoto] = useState(0);
  useEffect(() => {
    if (!focusPhoto || pending) return;
    photoBlockRef.current?.scrollIntoView({ block: "start" });
    (retryRef.current ?? photoBlockRef.current?.querySelector<HTMLElement>("button:not([disabled])"))?.focus({ preventScroll: true });
    setFocusPhoto(0);
  }, [focusPhoto, pending]);
  useEffect(() => {
    if (!photo.justSaved) return;
    const t = setTimeout(() => dispatchPhoto({ type: "settled" }), 1200);
    return () => clearTimeout(t);
  }, [photo.justSaved]);

  const dirty = isDirty(payMode, values, base) || (mode === "add" && photo.local != null);
  const dirtyRef = useRef(dirty);
  useEffect(() => {
    dirtyRef.current = dirty;
  }, [dirty]);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);
  const pendingRef = useRef(pending);
  useEffect(() => {
    pendingRef.current = pending;
  }, [pending]);
  const requestClose = useCallback(() => {
    if (pendingRef.current) return;
    if (dirtyRef.current) setConfirming("close");
    else onCloseRef.current();
  }, []);

  // ADD: the typed name's existing product (if any) shows read-only.
  const addMatch = mode === "add" ? photoForName(photos, values.product_name) : null;
  const photoNow = mode === "add" ? { ...photo, upload: addMatch?.upload ?? null, stock: addMatch?.stock ?? null, hidden: false } : photo;
  const pv = photoView(photoNow, { add: mode === "add" });
  const photoKey = byId(units)[0]?.product_key ?? sealedProductKey(values.product_name);

  /** Upload the file in photoFile. true = saved. */
  async function sendPhoto(): Promise<boolean> {
    const j = photoFile.current;
    if (!j) return false;
    dispatchPhoto({ type: "start", preview: j.preview });
    const r = await uploadSealedPhoto(j.file, j.productName, (p) => dispatchPhoto({ type: "progress", progress: p }), {
      incomingPath: j.incomingPath,
    });
    if (r.ok) {
      photoFile.current = null;
      const img = r.image ?? { thumbUrl: j.preview, mainUrl: j.preview };
      dispatchPhoto({ type: "saved", upload: { thumbUrl: img.thumbUrl, mainUrl: img.mainUrl } });
      return true;
    }
    j.incomingPath = r.incomingPath;
    if (!r.retry) photoFile.current = null;
    dispatchPhoto({ type: "failed", message: r.message, retry: r.retry, preview: r.retry ? j.preview : null });
    return false;
  }
  // Upload / Replace / Retry only; remove and hide / show toast their own copy.
  const photoSaved = (ok: boolean) => {
    if (ok) onNotice?.({ message: photoOpToast("upload"), ids: [] });
  };

  function onPhotoFile(file: File) {
    const c = checkPhotoFile(file);
    if (!c.ok) {
      dispatchPhoto({ type: "invalid", message: c.error });
      return;
    }
    const preview = URL.createObjectURL(file);
    previews.current.push(preview);
    if (mode === "add") {
      photoFile.current = { file, preview, productName: "" };
      dispatchPhoto({ type: "hold", preview });
      return;
    }
    photoFile.current = { file, preview, productName: photoKey };
    void sendPhoto().then(photoSaved);
  }

  async function onPhotoRemove() {
    if (mode === "add") {
      photoFile.current = null;
      dispatchPhoto({ type: "unhold" });
      return;
    }
    dispatchPhoto({ type: "busy" });
    if (await removeSealedPhoto(photoKey)) {
      dispatchPhoto({ type: "removed" });
      onNotice?.({ message: photoOpToast("remove"), ids: [] });
    } else dispatchPhoto({ type: "opFailed", message: "Couldn't remove the photo. Try again." });
  }

  /** Hide / show the stock image for the whole lot (the lot update path). */
  async function onPhotoStock(hide: boolean) {
    dispatchPhoto({ type: "busy" });
    let ok = false;
    try {
      const r = await setSealedHideStockAction(lotId ? { lotId } : { unitIds: units.map((u) => u.id) }, hide);
      ok = r.ok;
    } catch {
      ok = false;
    }
    if (ok) {
      dispatchPhoto({ type: "hidden", hidden: hide });
      onNotice?.({ message: photoOpToast(hide ? "hide" : "show"), ids: [] });
    } else dispatchPhoto({ type: "opFailed", message: "Couldn't update the photo. Try again." });
  }

  /** ADD's photo failed after the units were created: LOT EDIT, on the photo block. */
  function reopenAsLot(created: SealedViewUnit[]) {
    dispatchPhoto({ type: "product", upload: addMatch?.upload ?? null, stock: addMatch?.stock ?? null });
    dispatchPhoto({ type: "unhold" });
    setUnits(created);
    setMode("lot");
    setValues(formFromStored(created, null, today));
    setErrors({});
    setShowSummary(false);
    setBanner(null);
    setConfirming(null);
    setFocusPhoto((n) => n + 1);
  }

  const showAdd = mode === "add";
  const showProduct = mode !== "unit";
  const showValue = mode !== "lot";
  const final = unit != null && isFinal(unit.status);
  const isPc = values.category === "pc";
  const n = errorCount(errors);

  // ---- state helpers
  const set = (k: FormField, v: string) => {
    setValues((prev) => ({ ...prev, [k]: v }));
    setConfirming(null);
    setErrors((prev) => {
      if (!prev[k] && !prev[FORM_ERROR]) return prev;
      const next = { ...prev };
      delete next[k];
      delete next[FORM_ERROR];
      return next;
    });
  };
  const setMany = (patch: Partial<SealedFormValues>) => {
    setValues((prev) => ({ ...prev, ...patch }));
    setConfirming(null);
    setErrors((prev) => {
      const next = { ...prev };
      for (const k of Object.keys(patch)) delete next[k as FormField];
      return next;
    });
  };

  // Retry always runs the latest save (a partial save rebases `units`).
  const saveRef = useRef<() => void>(() => {});
  const removeRef = useRef<() => void>(() => {});
  const retrySave = useCallback(() => saveRef.current(), []);
  const retryRemove = useCallback(() => removeRef.current(), []);

  const check = (v: SealedFormValues) => checkForm(payMode, v, base, pacificToday(), { units, unit });

  /** Validate on blur: refresh just the field that lost focus. */
  function onBlurCapture(e: React.FocusEvent<HTMLElement>) {
    const k = (e.target as HTMLElement).dataset?.f as FormField | undefined;
    if (!k) return;
    const all = check(values);
    setErrors((prev) => {
      if ((prev[k] ?? null) === (all[k] ?? null)) return prev;
      const next = { ...prev };
      if (all[k]) next[k] = all[k];
      else delete next[k];
      return next;
    });
  }

  function focusField(k: FormField) {
    if (k === "notes") setNotesOpen(true);
    requestAnimationFrame(() => {
      const el = document.getElementById(fid(k));
      if (!el) return;
      const target = el.matches("input, select, textarea, button") ? el : el.querySelector<HTMLElement>("button:not([disabled]), input, select");
      (target ?? el).scrollIntoView({ block: "center" });
      (target ?? el).focus({ preventScroll: true });
    });
  }

  function showFieldErrors(errs: FormErrors) {
    setErrors(errs);
    setShowSummary(true);
    const first = firstBadField(errs);
    if (first) focusField(first);
  }

  /** A failed action: field errors go under their fields; anything else is the banner. */
  function failed(r: SealedFail, retry: () => void) {
    const errs = toFormErrors(r.errors);
    if (errorCount(errs) > 0) {
      showFieldErrors(errs);
      if (errs[FORM_ERROR]) setBanner({ text: "Couldn't save. Your changes are still here.", detail: errs[FORM_ERROR] ?? null, retry });
      return;
    }
    setBanner({ text: "Couldn't save. Your changes are still here.", detail: errs[FORM_ERROR] ?? r.error ?? null, retry });
  }

  function save() {
    if (pending) return;
    const all = check(values);
    if (errorCount(all) > 0) {
      showFieldErrors(all);
      return;
    }
    if (!dirty) {
      onCloseRef.current();
      return;
    }
    setShowSummary(false);
    setBanner(null);
    const p = formPayloads(payMode, values, base);
    startTransition(async () => {
      try {
        if (p.add) {
          const r = await createSealed(p.add);
          if (!r.ok) return failed(r, retrySave);
          const ids = r.units.map((u) => u.id);
          // A held photo uploads only now, keyed by the new units' name.
          const plan = planAddPhoto({ created: true, hasFile: photoFile.current != null, productName: byId(r.units)[0]?.product_name ?? "" });
          if (!plan.upload || !photoFile.current) {
            onDone({ message: addedToast(r.units.length), ids });
            return;
          }
          photoFile.current.productName = plan.productName;
          const out = addPhotoOutcome({ addedToast: addedToast(r.units.length), photo: (await sendPhoto()) ? "saved" : "failed" });
          if (!out.reopenLot) {
            onDone({ message: out.toast, ids });
            return;
          }
          onNotice?.({ message: out.toast, ids });
          reopenAsLot(r.units);
          return;
        }
        const ids = new Set<number>();
        let added = 0;
        if (p.lot && Object.keys(p.lot).length && lotId) {
          const r = await updateSealedLotAction(lotId, p.lot);
          if (!r.ok) return failed(r, retrySave);
          added = r.added;
          r.units.forEach((u) => ids.add(u.id));
          // Saved: rebase so a unit failure below doesn't resend the lot part.
          setUnits(r.units);
        }
        if (p.unit && Object.keys(p.unit).length && unitId != null) {
          const r = await updateSealedUnitAction(unitId, p.unit);
          if (!r.ok) return failed(r, retrySave);
          ids.add(r.unit.id);
        }
        onDone({ message: added > 0 ? addedToast(added) : "Saved", ids: [...ids] });
      } catch {
        setBanner({ text: "Couldn't save. Your changes are still here.", detail: null, retry: retrySave });
      }
    });
  }

  function remove() {
    if (pending) return;
    setBanner(null);
    startTransition(async () => {
      try {
        const r = mode === "lot" && lotId ? await deleteSealedLotAction(lotId) : await deleteSealedUnitAction(unitId ?? -1);
        if (!r.ok) {
          setBanner({ text: "Couldn't delete. Nothing was removed.", detail: r.error ?? r.errors?.[FORM_ERROR] ?? null, retry: retryRemove });
          return;
        }
        onDone({ message: deletedToast(r.deleted), ids: [] });
      } catch {
        setBanner({ text: "Couldn't delete. Nothing was removed.", detail: null, retry: retryRemove });
      }
    });
  }

  useEffect(() => {
    saveRef.current = save;
    removeRef.current = remove;
  });

  /** UNIT EDIT "Edit lot ›": LOT EDIT in place (after the discard prompt if dirty). */
  function toLot(force = false) {
    if (!force && dirty) {
      setConfirming("lot");
      return;
    }
    setMode("lot");
    setValues(formFromStored(units, null, today));
    setErrors({});
    setShowSummary(false);
    setBanner(null);
    setConfirming(null);
    setDeleting(false);
  }

  // ---- field helpers
  const errProps = (k: FormField) =>
    errors[k] ? { "aria-invalid": true as const, "aria-describedby": `${fid(k)}-err` } : {};
  const errLine = (k: FormField) =>
    errors[k] ? (
      <p id={`${fid(k)}-err`} className="se-err">
        {errors[k]}
      </p>
    ) : null;
  const label = (k: string, text: React.ReactNode, extra?: React.ReactNode) => (
    <label htmlFor={fid(k)} className="se-lbl">
      {text}
      {extra}
    </label>
  );

  const textInput = (k: FormField, text: string, opts: { list?: string; inputMode?: "numeric"; maxLength?: number; className?: string; onChange?: (v: string) => void } = {}) => (
    <div>
      {label(k, text)}
      <input
        id={fid(k)}
        data-f={k}
        type="text"
        autoComplete="off"
        list={opts.list}
        inputMode={opts.inputMode}
        maxLength={opts.maxLength}
        value={values[k]}
        onChange={(e) => (opts.onChange ? opts.onChange(e.target.value) : set(k, e.target.value))}
        className={opts.className ? `field w-full ${opts.className}` : "field w-full"}
        {...errProps(k)}
      />
      {errLine(k)}
    </div>
  );

  const moneyInput = (k: FormField, text: React.ReactNode, extra?: React.ReactNode, describedBy?: string) => {
    const ep = errProps(k);
    return (
      <div>
        {label(k, text, extra)}
        <div className="se-money">
          <span aria-hidden="true">$</span>
          <input
            id={fid(k)}
            data-f={k}
            type="text"
            inputMode="decimal"
            autoComplete="off"
            value={values[k]}
            onChange={(e) => set(k, e.target.value)}
            className="field r w-full"
            aria-invalid={ep["aria-invalid"]}
            aria-describedby={[ep["aria-describedby"], describedBy].filter(Boolean).join(" ") || undefined}
          />
        </div>
        {errLine(k)}
      </div>
    );
  };

  const dateInput = (k: FormField, text: string) => (
    <div>
      {label(k, text)}
      <input
        id={fid(k)}
        data-f={k}
        type="date"
        max={today}
        value={values[k]}
        onChange={(e) => set(k, e.target.value)}
        className="field w-full"
        {...errProps(k)}
      />
      {errLine(k)}
    </div>
  );

  const segment = (
    k: FormField,
    text: string,
    opts: readonly (readonly [string, string])[],
    disabledFor: (v: string) => boolean = () => false,
    onPick: (v: string) => void = (v) => set(k, v),
  ) => (
    <div>
      <span id={`${fid(k)}-label`} className="se-lbl">
        {text}
      </span>
      <div id={fid(k)} className="seg se-seg" role="group" aria-labelledby={`${fid(k)}-label`} {...errProps(k)}>
        {opts.map(([v, l]) => (
          <button
            key={l}
            type="button"
            data-f={k}
            aria-pressed={values[k] === v}
            disabled={disabledFor(v)}
            onClick={() => onPick(v)}
          >
            {l}
          </button>
        ))}
      </div>
      {errLine(k)}
    </div>
  );

  // ---- derived read-outs
  const total = totalReadout(values.qty, values.cost_per_unit);
  const est = estInfo(values.est_value, unit);
  const cleared = showValue && !final ? clearNotice(payMode, values, base) : null;
  const storedQty = mode === "add" ? 1 : units.length;
  const qtyMin = mode === "add" ? 1 : storedQty;
  const spotsVary = mode === "lot" && lotSpotsVary(units);
  const sportOptions = values.sport && !(SEALED_SPORTS as readonly string[]).includes(values.sport) ? [...SEALED_SPORTS, values.sport] : SEALED_SPORTS;
  const lotPaid = units.reduce((s, u) => s + (u.acquisition_cost ?? 0), 0);
  const lotHasCost = units.some((u) => u.acquisition_cost != null);
  const paid = lotPaidText(unit?.acquisition_cost ?? null, lotPaid, lotHasCost);
  const deleteUnits = mode === "lot" ? units : unit ? [unit] : [];

  // ---- sections
  const productSection = showProduct && (
    <fieldset className="se-sec">
      <legend className="se-h">Product</legend>
      <SealedPhotoBlock
        view={pv}
        name={mode === "add" ? values.product_name : (byId(units)[0]?.product_name ?? "")}
        justSaved={photo.justSaved}
        disabled={pending}
        blockRef={photoBlockRef}
        retryRef={retryRef}
        onFile={onPhotoFile}
        onRetry={() => void sendPhoto().then(photoSaved)}
        onRemove={() => void onPhotoRemove()}
        onAskRemove={(open) => dispatchPhoto({ type: "askRemove", open })}
        onStock={(hide) => void onPhotoStock(hide)}
      />
      {/* Product fields only: a lot-less unit can still change its photo. */}
      <fieldset className="se-sec" disabled={!lotEditable}>
      {!lotEditable && <p className="se-help">This unit has no lot, so its product and purchase details can&rsquo;t be edited here.</p>}
      {textInput("product_name", "Product name", {
        list: fid("names"),
        maxLength: 120,
        className: "se-name",
        onChange: (v) => {
          const s = matchSuggestion(suggestions, v);
          if (s && s.product_name !== values.product_name) {
            const next = applySuggestion({ ...values, product_name: v }, s);
            setMany({ product_name: next.product_name, year: next.year, manufacturer: next.manufacturer, sport: next.sport, product_type: next.product_type });
          } else set("product_name", v);
        },
      })}
      <datalist id={fid("names")}>
        {suggestions.map((s) => (
          <option key={s.product_name} value={s.product_name} />
        ))}
      </datalist>
      <div className="se-pair se-pair-yr">
        {textInput("year", "Year", { inputMode: "numeric", maxLength: 4 })}
        {textInput("manufacturer", "Manufacturer", { maxLength: 60 })}
      </div>
      <div>
        {label("sport", "Sport")}
        <select id={fid("sport")} data-f="sport" value={values.sport} onChange={(e) => set("sport", e.target.value)} className="field w-full" {...errProps("sport")}>
          <option value="">—</option>
          {sportOptions.map((s) => (
            <option key={s} value={s}>
              {s === "pokemon" ? "Pokémon" : s.charAt(0).toUpperCase() + s.slice(1)}
            </option>
          ))}
        </select>
        {errLine("sport")}
      </div>
      <div>
        <span id={`${fid("product_type")}-label`} className="se-lbl">
          Product type
        </span>
        <div id={fid("product_type")} className="se-chips" role="group" aria-labelledby={`${fid("product_type")}-label`} {...errProps("product_type")}>
          {SEALED_TYPES.map((t) => (
            <button key={t} type="button" data-f="product_type" className="se-chip" aria-pressed={values.product_type === t} onClick={() => set("product_type", t)}>
              {t}
            </button>
          ))}
        </div>
        {errLine("product_type")}
      </div>
      {segment(
        "category",
        "Category",
        [
          ["business", "Business"],
          ["pc", "PC"],
        ],
        () => false,
        (v) => (v === "pc" ? setMany({ category: "pc", intent: "" }) : set("category", v)),
      )}
      </fieldset>
    </fieldset>
  );

  const purchaseSection = showProduct && (
    <fieldset className="se-sec" disabled={!lotEditable}>
      <legend className="se-h">Purchase</legend>
      <div>
        {label("qty", "Qty")}
        <div className="se-step">
          <button
            type="button"
            aria-label="One fewer"
            disabled={Number(values.qty) <= qtyMin}
            onClick={() => set("qty", stepQty(values.qty, -1, qtyMin))}
          >
            −
          </button>
          <input
            id={fid("qty")}
            data-f="qty"
            data-testid="sealed-qty-input"
            type="text"
            inputMode="numeric"
            autoComplete="off"
            value={values.qty}
            onChange={(e) => set("qty", e.target.value.replace(/[^\d]/g, ""))}
            className="field"
            aria-invalid={errors.qty ? true : undefined}
            aria-describedby={[errors.qty ? `${fid("qty")}-err` : null, `${fid("qty")}-help`].filter(Boolean).join(" ")}
          />
          <button
            type="button"
            aria-label="One more"
            disabled={Number(values.qty) >= MAX_LOT_QTY}
            onClick={() => set("qty", stepQty(values.qty, 1, qtyMin))}
          >
            +
          </button>
        </div>
        <p id={`${fid("qty")}-help`} className="se-help">
          {qtyHelper(mode === "add" ? "add" : "lot", values.qty, storedQty)}
        </p>
        {errLine("qty")}
      </div>
      <div>
        {moneyInput("cost_per_unit", "Cost per unit", undefined, `${fid("total")}`)}
        <p id={fid("total")} className="se-total" aria-live="polite" data-clear-foot>
          {total ?? " "}
        </p>
      </div>
      {dateInput("acquired_on", "Purchase date")}
      {lotEditable && (
      <div>
        {label("location", "Location")}
        <LocationPicker
          id={fid("location")}
          value={values.location}
          locations={locations}
          onChange={(v) => set("location", v)}
          selectClassName="field w-full"
          noneLabel={spotsVary ? "(varies by unit)" : "(none)"}
          invalid={!!errors.location}
          describedBy={errors.location ? `${fid("location")}-err` : undefined}
        />
        {spotsVary && <p className="se-help">Units are in different spots. Picking one moves them all.</p>}
        {errLine("location")}
      </div>
      )}
    </fieldset>
  );

  const statusExtras =
    values.status === "listed" ? (
      <div key="listed" className="se-slide se-pair">
        {moneyInput("list_price", "List price")}
        {dateInput("listed_on", "Listed on")}
      </div>
    ) : values.status === "sold" ? (
      <div key="sold" className="se-slide se-pair se-pair3">
        {moneyInput("sold_price", Number(values.qty) > 1 && mode === "add" ? "Sold price (each)" : "Sold price")}
        {dateInput("sold_on", "Sold date")}
        <div>
          {label("sold_platform", "Sold on")}
          <select id={fid("sold_platform")} data-f="sold_platform" value={values.sold_platform} onChange={(e) => set("sold_platform", e.target.value)} className="field w-full" {...errProps("sold_platform")}>
            <option value="" disabled>
              Pick channel
            </option>
            {SEALED_PLATFORMS.map((p) => (
              <option key={p} value={p}>
                {PLATFORM_LABEL[p] ?? p}
              </option>
            ))}
          </select>
          {errLine("sold_platform")}
        </div>
      </div>
    ) : null;

  const valueSection = showValue && (
    <fieldset className="se-sec">
      <legend className="se-h">Value &amp; status</legend>
      {showAdd && <p className="se-help">Applies to every unit created.</p>}
      {segment("intent", "Intent", INTENTS, () => isPc)}
      {isPc && <p className="se-help">PC units are never for sale, so intent stays unset.</p>}
      {final && unit ? (
        <div>
          <span className="se-lbl">Status</span>
          <p className="se-final">
            <span className={`sl-st sl-st-${unit.status}`}>{finalStatusText(unit)}</span>
            <span className="se-help">{unit.status === "sold" ? "Sold" : "Opened"} is final.</span>
          </p>
        </div>
      ) : (
        <>
          {segment(
            "status",
            "Status",
            STATUSES.map((s) => [s, s] as const),
            (s) => isPc && (s === "listed" || s === "sold") && values.status !== s,
          )}
          {isPc && <p className="se-help">{PC_SELL_REASON}.</p>}
          {statusExtras}
          {cleared && (
            <p className="se-help se-warn" aria-live="polite">
              {cleared}
            </p>
          )}
        </>
      )}
      {moneyInput(
        "est_value",
        "Est value",
        est.manual ? (
          <span className="se-m" title="Manual estimate">
            M
          </span>
        ) : null,
        `${fid("est")}-help`,
      )}
      <p id={`${fid("est")}-help`} className="se-help se-est">
        {est.manual && est.manualText && <span>{est.manualText}</span>}
        {est.source && <span>{est.source.text}</span>}
        {est.source && est.canRestore && (
          <button type="button" className="se-link" onClick={() => set("est_value", est.source!.restore)}>
            {est.source.link}
          </button>
        )}
      </p>
      {(mode === "unit" || !lotEditable) && (
        <div>
          {label("location", "Location")}
          <LocationPicker
            id={fid("location")}
            value={values.location}
            locations={locations}
            onChange={(v) => set("location", v)}
            selectClassName="field w-full"
            invalid={!!errors.location}
            describedBy={errors.location ? `${fid("location")}-err` : undefined}
          />
          {errLine("location")}
        </div>
      )}
    </fieldset>
  );

  const notesSection = showValue && (
    <fieldset className="se-sec">
      <legend className="se-h">Notes</legend>
      {notesOpen ? (
        <div>
          <label htmlFor={fid("notes")} className="sr-only">
            Notes
          </label>
          <textarea
            id={fid("notes")}
            data-f="notes"
            rows={3}
            autoFocus={values.notes === "" && !showSummary}
            value={values.notes}
            onChange={(e) => set("notes", e.target.value)}
            className="field w-full se-notes"
            {...errProps("notes")}
          />
          {errLine("notes")}
        </div>
      ) : (
        <button type="button" className="se-addnote" onClick={() => setNotesOpen(true)}>
          + Add note
        </button>
      )}
    </fieldset>
  );

  const unitSummary = mode === "unit" && unit && (
    <div className="se-lotrow">
    <SealedMiniThumb image={shownImage(photo)} name={unit.product_name} />
    <div className="se-lot" data-sealed-lot-summary="">
      {/* "Edit lot ›" shares only the title line; the meta row below gets the full card width. */}
      <div className="se-lot-top">
        <p className="se-lot-name">{unit.product_name}</p>
        {lotId && (
          <button type="button" className="se-link se-lot-edit" onClick={() => toLot()}>
            Edit lot ›
          </button>
        )}
      </div>
      {/* Middot before the lot total comes from CSS (::before, only when paid is shown) and is
          hidden <700px, where the lot total wraps to its own line, so no line starts with a dot. */}
      <p className="se-lot-sub" data-sealed-lot-meta="">
        <span className="tg sl-type">{unit.product_type}</span>
        <span>
          Unit {unitIndex} of {units.length}
        </span>
        {paid.paid && <span>{paid.paid}</span>}
        <span className={paid.paid ? "se-lot-total se-lot-total--dot" : "se-lot-total"}>{paid.lot}</span>
      </p>
    </div>
    </div>
  );

  const deleteBlock = mode !== "add" && deleteUnits.length > 0 && (
    <div className="se-del">
      {deleting ? (
        <div role="group" aria-label="Confirm delete" className="se-delc">
          <p>{deleteConfirm(deleteUnits, mode === "lot")}</p>
          <div className="flex gap-2">
            <button type="button" className="btn se-danger min-h-11" data-testid="sealed-delete-confirm" disabled={pending} onClick={remove}>
              Delete
            </button>
            <button type="button" className="btn se-ghost min-h-11" disabled={pending} onClick={() => setDeleting(false)} autoFocus>
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <button type="button" className="se-delb" data-testid="sealed-delete" disabled={pending} onClick={() => setDeleting(true)}>
          {mode === "lot" ? `Delete lot (${unitsWord(units.length)})` : "Delete unit"}
        </button>
      )}
    </div>
  );

  return (
    <Shell title={TITLES[mode]} onClose={requestClose}>
      <form
        noValidate
        aria-busy={pending}
        className="se se-form"
        onBlurCapture={onBlurCapture}
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <div className="se-scroll">
          <div aria-live="assertive" className="se-sumw">
            {showSummary && n > 0 && (
              <p className="se-sum" data-testid="sealed-editor-error-summary">
                {errorSummary(n)}
              </p>
            )}
          </div>
          {banner && (
            <div className="ban err se-ban" role="alert">
              <span>
                <b>{banner.text}</b>
                {banner.detail && <span className="se-ban-d"> {banner.detail}</span>}
              </span>
              <button type="button" className="btn min-h-11" onClick={banner.retry} disabled={pending}>
                Retry
              </button>
            </div>
          )}
          <fieldset disabled={pending} className="se-lock">
            {unitSummary}
            {productSection}
            {purchaseSection}
            {valueSection}
            {notesSection}
          </fieldset>
          {deleteBlock}
        </div>

        <div className="se-foot">
          {confirming ? (
            <div className="flex flex-wrap items-center justify-between gap-2" role="alertdialog" aria-label="Discard changes?">
              <span className="text-[13px] font-semibold text-amber">Discard changes?</span>
              <div className="flex gap-2">
                <button type="button" className="btn min-h-11" autoFocus onClick={() => setConfirming(null)}>
                  Keep editing
                </button>
                <button
                  type="button"
                  className="btn min-h-11"
                  onClick={() => (confirming === "lot" ? toLot(true) : onCloseRef.current())}
                >
                  Discard
                </button>
              </div>
            </div>
          ) : (
            <div className="flex items-center justify-end gap-2">
              <button type="button" className="btn se-ghost min-h-11" onClick={requestClose} disabled={pending}>
                Cancel
              </button>
              <button type="submit" className="btn pri se-save" data-testid="sealed-editor-save" aria-busy={pending} disabled={pending}>
                {pending ? (
                  <>
                    <span aria-hidden="true">
                      <Spinner className="h-4 w-4" />
                    </span>
                    Saving…
                  </>
                ) : (
                  "Save"
                )}
              </button>
            </div>
          )}
        </div>
      </form>
    </Shell>
  );
}

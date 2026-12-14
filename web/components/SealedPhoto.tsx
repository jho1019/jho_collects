"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { DisplayImage } from "@/lib/sealed-images/constants";
import { PHOTO_ACCEPT, type PhotoView } from "@/lib/sealed-images/photoState";

// Sealed product photos (Daisy's sealed photos spec, Dec 5 2026; drop zone /
// uploading / error visuals from the card photo spec §3). `sp-` classes in
// app/(app)/inventory/sealed.css. State lives in lib/sealed-images/
// photoState.ts; this file only renders it.
//
//   SealedThumb      Sealed tab: group headers only (qty-1 groups have one too).
//                    Hover (fine pointer, 300 ms) → 200px preview of the main
//                    image; click / tap → PhotoLightbox. No photo → the dashed
//                    empty square, not interactive.
//   SealedMiniThumb  UNIT EDIT: display-only 40×40.
//   SealedPhotoBlock Drawer (ADD / LOT EDIT / combined): tile + actions.

export function BoxIcon({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 18 18" fill="none" aria-hidden="true">
      <path d="M2.5 5.5L9 2.5l6.5 3v7L9 15.5l-6.5-3v-7z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
      <path d="M2.5 5.5L9 8.5l6.5-3M9 8.5v7" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
    </svg>
  );
}

function EmptySquare({ className, thumb = false }: { className: string; thumb?: boolean }) {
  return (
    <span className={`sp-sq sp-empty ${className}`} aria-hidden="true" data-sealed-thumb={thumb ? "" : undefined}>
      <BoxIcon />
    </span>
  );
}

const CAPTION: Record<DisplayImage["source"], string> = { stock: "Stock image", upload: "Your photo" };

// ------------------------------------------------------------- lightbox
/**
 * Single-image fullscreen viewer (#04060a at 95%): the overlay approach of
 * components/CardImageLightbox.tsx, portalled to <body>. Close with ×, Esc
 * or the backdrop. Focus moves to × (the only control, so Tab stays there)
 * and returns to the opener on close.
 */
export function PhotoLightbox({ src, alt, onClose }: { src: string; alt: string; onClose: () => void }) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
      } else if (e.key === "Tab") {
        e.preventDefault();
        closeRef.current?.focus();
      }
    }
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.body.style.overflow = overflow;
      opener?.focus?.();
    };
  }, []);
  return createPortal(
    <div className="sp-lb" role="dialog" aria-modal="true" aria-label={alt} onClick={onClose}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={src} alt={alt} className="sp-lb-img" onClick={(e) => e.stopPropagation()} />
      <button ref={closeRef} type="button" className="btn sp-lb-x" aria-label="Close" onClick={onClose}>
        ✕
      </button>
    </div>,
    document.body,
  );
}

// ------------------------------------------------------------ list thumb
const HOVER_MS = 300;
const POP = 200;

/**
 * Sealed tab thumbnail. `size` "lg" = 44×44 (table), "sm" = 40×40 (390
 * list). Requests the 96px thumb, lazy; the popover and lightbox use the
 * main image.
 */
export function SealedThumb({ image, name, size }: { image: DisplayImage | null | undefined; name: string; size: "lg" | "sm" }) {
  const [open, setOpen] = useState(false);
  const [pop, setPop] = useState<{ left: number; top: number } | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const hide = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    setPop(null);
  }, []);

  useEffect(() => hide, [hide]);
  useEffect(() => {
    if (!pop) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") hide();
    };
    window.addEventListener("scroll", hide, true);
    window.addEventListener("resize", hide);
    document.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("scroll", hide, true);
      window.removeEventListener("resize", hide);
      document.removeEventListener("keydown", onKey);
    };
  }, [pop, hide]);

  if (!image) return <EmptySquare className={`sp-${size}`} thumb />;

  function onEnter(e: React.PointerEvent) {
    if (e.pointerType !== "mouse" || !window.matchMedia("(hover: hover) and (pointer: fine)").matches) return;
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      const r = btnRef.current?.getBoundingClientRect();
      if (!r) return;
      const h = POP + 26; // image + caption
      const right = r.right + 12 + POP <= window.innerWidth - 8;
      const left = right ? r.right + 12 : Math.max(8, r.left - 12 - POP);
      const top = Math.min(Math.max(8, r.top + r.height / 2 - h / 2), window.innerHeight - h - 8);
      setPop({ left, top });
    }, HOVER_MS);
  }

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={`sp-sq sp-thumb sp-${size}`}
        data-sealed-thumb=""
        aria-label={`View photo of ${name}`}
        onPointerEnter={onEnter}
        onPointerLeave={hide}
        onClick={() => {
          hide();
          setOpen(true);
        }}
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={image.thumbUrl} alt={name} loading="lazy" decoding="async" width={96} height={96} />
      </button>
      {pop &&
        createPortal(
          <div className="sp-pop pop" aria-hidden="true" style={{ left: pop.left, top: pop.top }}>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={image.mainUrl} alt="" decoding="async" />
            <span>{CAPTION[image.source]}</span>
          </div>,
          document.body,
        )}
      {open && <PhotoLightbox src={image.mainUrl} alt={name} onClose={() => setOpen(false)} />}
    </>
  );
}

/** UNIT EDIT: display only; changes go through "Edit lot ›". */
export function SealedMiniThumb({ image, name }: { image: DisplayImage | null | undefined; name: string }) {
  if (!image) return <EmptySquare className="sp-sm sp-mini" />;
  return (
    <span className="sp-sq sp-sm sp-mini">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={image.thumbUrl} alt={name} decoding="async" width={96} height={96} />
    </span>
  );
}

// ---------------------------------------------------------- drawer block
export type PhotoBlockHandlers = {
  onFile: (file: File) => void;
  onRetry: () => void;
  onRemove: () => void;
  onAskRemove: (open: boolean) => void;
  onStock: (hide: boolean) => void;
};

/**
 * The drawer's photo block (top of PRODUCT). The tile is a real <button>:
 * click / tap opens the picker (accept="image/*", no capture), and on
 * desktop it is also the drop zone. Everything here acts immediately; none
 * of it touches the form's dirty state.
 */
export function SealedPhotoBlock({
  view,
  name,
  justSaved,
  disabled,
  blockRef,
  retryRef,
  ...h
}: {
  view: PhotoView;
  /** Product name for the alt text / labels. */
  name: string;
  justSaved: boolean;
  disabled: boolean;
  blockRef?: React.Ref<HTMLDivElement>;
  retryRef?: React.Ref<HTMLButtonElement>;
} & PhotoBlockHandlers) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [drag, setDrag] = useState(false);
  const [broken, setBroken] = useState<string | null>(null);
  const off = disabled || view.busy;
  const pick = () => {
    if (!off) inputRef.current?.click();
  };
  const hasFiles = (e: React.DragEvent) => [...e.dataTransfer.types].includes("Files");

  const src = view.src && view.src !== broken ? view.src : null;
  const tileCls = [
    "sp-tile",
    drag ? "sp-drag" : "",
    view.failed ? "sp-fail" : "",
    view.uploading != null ? "sp-up" : "",
  ]
    .filter(Boolean)
    .join(" ");
  const pct = view.uploading != null ? Math.round(view.uploading * 100) : null;

  return (
    <div className="sp-block" ref={blockRef} data-testid="sealed-photo-block">
      <button
        type="button"
        className={tileCls}
        aria-label={`${view.primary}${name ? ` for ${name}` : ""}. Choose a file or drop one here.`}
        disabled={off}
        onClick={pick}
        onDragEnter={(e) => {
          if (off || !hasFiles(e)) return;
          e.preventDefault();
          setDrag(true);
        }}
        onDragOver={(e) => {
          if (off || !hasFiles(e)) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "copy";
          if (!drag) setDrag(true);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDrag(false);
        }}
        onDrop={(e) => {
          e.preventDefault();
          setDrag(false);
          const f = e.dataTransfer.files?.[0];
          if (f && !off) h.onFile(f);
        }}
      >
        <span className={`sp-well${src ? "" : " sp-empty"}`}>
          {src ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={src} alt={name} decoding="async" onError={() => setBroken(src)} />
          ) : (
            <BoxIcon />
          )}
        </span>
        {pct != null && (
          <>
            <span className="sp-pct" aria-hidden="true">
              {pct}%
            </span>
            <span className="sp-bar" aria-hidden="true">
              <i style={{ width: `${pct}%` }} />
            </span>
          </>
        )}
        {justSaved && (
          <span className="sp-ok" aria-hidden="true">
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none">
              <path d="M2.5 6.2l2.3 2.3 4.7-5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </span>
        )}
        {drag && <span className="sp-dropl">Drop to upload</span>}
      </button>
      <input
        ref={inputRef}
        type="file"
        accept={PHOTO_ACCEPT}
        hidden
        tabIndex={-1}
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (f) h.onFile(f);
        }}
      />

      <div className="sp-side">
        <p className="sp-src" aria-live="polite">
          {view.label}
          {pct != null && <span className="sr-only">, uploading {pct}%</span>}
        </p>
        {view.failed && (
          <p className="sp-err" role="alert">
            <span>{view.failed.retry ? "Upload failed" : view.failed.message}</span>
            {view.failed.retry && (
              <button ref={retryRef} type="button" className="btn sp-retry" disabled={disabled} onClick={h.onRetry}>
                Retry
              </button>
            )}
          </p>
        )}
        {view.notice && (
          <p className="sp-err" role="alert">
            {view.notice}
          </p>
        )}
        <button type="button" className="btn sp-btn" disabled={off} onClick={pick}>
          {view.primary}
        </button>
        {view.canRemove &&
          (view.busy ? null : (
            <RemoveControl asking={view.confirming} confirmText={view.removeConfirm} disabled={off} onAsk={h.onAskRemove} onRemove={h.onRemove} />
          ))}
        {view.stockLink === "hide" && (
          <button type="button" className="se-link sp-hide" disabled={off} onClick={() => h.onStock(true)}>
            Wrong box? Hide stock image
          </button>
        )}
        {view.stockLink === "show" && (
          <button type="button" className="se-link" disabled={off} onClick={() => h.onStock(false)}>
            Show stock image
          </button>
        )}
      </div>
    </div>
  );
}

function RemoveControl({
  asking,
  confirmText,
  disabled,
  onAsk,
  onRemove,
}: {
  asking: boolean;
  confirmText: string;
  disabled: boolean;
  onAsk: (open: boolean) => void;
  onRemove: () => void;
}) {
  if (!asking) {
    return (
      <button type="button" className="sp-rm" disabled={disabled} onClick={() => onAsk(true)}>
        Remove
      </button>
    );
  }
  return (
    <div className="sp-rmc" role="group" aria-label="Confirm remove photo">
      <p>{confirmText}</p>
      <div>
        <button type="button" className="sp-rm" disabled={disabled} onClick={onRemove}>
          Remove
        </button>
        <button type="button" className="se-link" disabled={disabled} autoFocus onClick={() => onAsk(false)}>
          Cancel
        </button>
      </div>
    </div>
  );
}

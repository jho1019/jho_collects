"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  GALLERY_FILTERS,
  GALLERY_PREFS_KEY,
  FILMSTRIP_COUNT,
  IDLE_HIDE_MS,
  ROTATE_SECONDS,
  counterLabel,
  displayChromeAttrs,
  escapeAction,
  filterCards,
  filterCounts,
  filterPillLabel,
  formatEstValue,
  gradeLabel,
  gradeTone,
  isTypingTarget,
  leavesDisplayOnFullscreenChange,
  parsePrefs,
  requestDisplayFullscreen,
  serializePrefs,
  setLine,
  shortSetLine,
  statusLabel,
  thumbCaption,
  upcoming,
  wrapIndex,
  type GalleryCard,
  type GalleryFilter,
  type GalleryMode,
  type GalleryPrefs,
} from "@/lib/gallery";

// Slab Gallery client (Daisy's locked spec, mock: gallery_mockup.png).
//
//   LIVE    hero spotlight + plaque + filmstrip. All motion is CSS
//           (app/(app)/gallery/gallery.css): tilt, sheen, crossfade, and the
//           countdown bar, whose animationend advances the slab. No rAF, no
//           JS interval, no polling.
//   STATIC  trophy case: pinned showcase + vault wall. Zero motion.
//
// Display mode (⛶ / F): requests real fullscreen on document.documentElement
// (lib/gallery.ts requestDisplayFullscreen), falls back to a CSS display mode
// when the API is missing or the browser refuses, and sets data attributes on
// <html> that globals.css uses to collapse the AppShell top bar after 3s idle.
// Esc leaves in one press in both cases.
//
// The cards prop never carries cost basis (lib/gallery.ts toGalleryCard).

// ------------------------------------------------------------- prefs store

const PREFS_EVENT = "shotime-gallery-prefs";
const REDUCED_QUERY = "(prefers-reduced-motion: reduce)";

function subscribePrefs(onChange: () => void) {
  window.addEventListener("storage", onChange);
  window.addEventListener(PREFS_EVENT, onChange);
  const mq = window.matchMedia?.(REDUCED_QUERY);
  mq?.addEventListener?.("change", onChange);
  return () => {
    window.removeEventListener("storage", onChange);
    window.removeEventListener(PREFS_EVENT, onChange);
    mq?.removeEventListener?.("change", onChange);
  };
}

// A string snapshot (stable between renders); parsed with useMemo.
function readPrefsSnapshot(): string {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(GALLERY_PREFS_KEY);
  } catch {
    raw = null;
  }
  const reduced = window.matchMedia?.(REDUCED_QUERY).matches ? "1" : "0";
  return `${reduced}${raw ?? ""}`;
}

function writePrefs(p: GalleryPrefs) {
  try {
    localStorage.setItem(GALLERY_PREFS_KEY, serializePrefs(p));
  } catch {
    // Storage unavailable: the choice only lasts until the next render.
  }
  window.dispatchEvent(new Event(PREFS_EVENT));
}

// Mouse clicks on gallery controls do not take focus, so Space keeps meaning
// pause/resume after a click. Keyboard focus is unaffected.
const keepFocus = (e: React.MouseEvent) => e.preventDefault();

// ------------------------------------------------------------------ shared

function GradeChip({ card, size = "md" }: { card: GalleryCard; size?: "sm" | "md" | "lg" }) {
  return (
    <span className={`sg-grade sg-grade-${size}`} data-tone={gradeTone(card)}>
      {gradeLabel(card)}
    </span>
  );
}

function StatusPill({ card }: { card: GalleryCard }) {
  return (
    <span className="sg-status" data-status={card.status}>
      {statusLabel(card.status)}
    </span>
  );
}

function EstValue({ card }: { card: GalleryCard }) {
  const v = formatEstValue(card.estValue);
  return v ? <span className="sg-est">{v}</span> : <span className="sg-est sg-est-none">NO EST.</span>;
}

function SlabImage({ src, alt, className }: { src: string; alt: string; className?: string }) {
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={src} alt={alt} className={className} draggable={false} decoding="async" />;
}

function altText(c: GalleryCard) {
  return `${c.player}, ${setLine(c)}, ${gradeLabel(c)}`;
}

// -------------------------------------------------------------------- root

export default function SlabGallery({ cards, loadError }: { cards: GalleryCard[]; loadError: string | null }) {
  const snapshot = useSyncExternalStore(subscribePrefs, readPrefsSnapshot, () => null);
  const prefs = useMemo(
    () => (snapshot == null ? null : parsePrefs(snapshot.slice(1) || null, snapshot[0] === "1")),
    [snapshot],
  );
  const setPrefs = useCallback(
    (patch: Partial<GalleryPrefs>) => {
      if (!prefs) return;
      writePrefs({ ...prefs, ...patch });
    },
    [prefs],
  );

  const counts = useMemo(() => filterCounts(cards), [cards]);
  const filter: GalleryFilter = prefs?.filter ?? "slabs";
  const mode: GalleryMode = prefs?.mode ?? "static";
  const showValues = prefs?.showValues ?? false;
  const list = useMemo(() => filterCards(cards, filter), [cards, filter]);

  // ---------------------------------------------------------- display mode
  const [display, setDisplay] = useState(false);
  const [idle, setIdle] = useState(false);
  const realFullscreen = useRef(false);
  // True from the click until exit. Lets a fullscreen request that resolves
  // after the user already left display mode undo itself.
  const wantDisplay = useRef(false);
  // Set by the idle effect: shows the chrome and re-arms the 3s hide timer.
  const wakeChrome = useRef<(() => void) | null>(null);

  const enterDisplay = useCallback(async () => {
    wantDisplay.current = true;
    setDisplay(true);
    setIdle(false);
    // false = API missing / blocked (iframe, permissions, kiosk): CSS display mode only.
    const granted = await requestDisplayFullscreen(document);
    if (granted && !wantDisplay.current) {
      document.exitFullscreen?.()?.catch(() => {});
      return;
    }
    realFullscreen.current = granted;
  }, []);

  const exitDisplay = useCallback(() => {
    wantDisplay.current = false;
    setDisplay(false);
    setIdle(false);
    if (realFullscreen.current && document.fullscreenElement) {
      document.exitFullscreen?.()?.catch(() => {});
    }
    realFullscreen.current = false;
  }, []);

  const toggleDisplay = useCallback(() => {
    if (display) exitDisplay();
    else void enterDisplay();
  }, [display, enterDisplay, exitDisplay]);

  // <html> attributes the shell CSS reads (globals.css, "Slab Gallery").
  useEffect(() => {
    const html = document.documentElement;
    const attrs = displayChromeAttrs(display, idle);
    if (attrs.display) html.setAttribute("data-gallery-display", "on");
    else html.removeAttribute("data-gallery-display");
    if (attrs.idle) html.setAttribute("data-gallery-idle", "on");
    else html.removeAttribute("data-gallery-idle");
  }, [display, idle]);

  // Leaving the page: drop the attributes and our fullscreen.
  useEffect(
    () => () => {
      const html = document.documentElement;
      html.removeAttribute("data-gallery-display");
      html.removeAttribute("data-gallery-idle");
      wantDisplay.current = false;
      if (realFullscreen.current && document.fullscreenElement) document.exitFullscreen?.()?.catch(() => {});
    },
    [],
  );

  // Browser Esc (or the OS) left real fullscreen: leave display mode too.
  useEffect(() => {
    function onFs() {
      if (leavesDisplayOnFullscreenChange(document.fullscreenElement, realFullscreen.current)) {
        realFullscreen.current = false;
        wantDisplay.current = false;
        setDisplay(false);
        setIdle(false);
      }
    }
    document.addEventListener("fullscreenchange", onFs);
    return () => document.removeEventListener("fullscreenchange", onFs);
  }, []);

  // 3s of mouse inactivity hides the chrome; movement brings it back. One
  // timeout, re-armed by activity — not a polling loop.
  useEffect(() => {
    if (!display) return;
    let t: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      clearTimeout(t);
      t = setTimeout(() => setIdle(true), IDLE_HIDE_MS);
    };
    const wake = () => {
      setIdle(false);
      arm();
    };
    wakeChrome.current = wake;
    arm();
    const evs = ["mousemove", "pointerdown", "touchstart", "wheel"] as const;
    for (const e of evs) window.addEventListener(e, wake, { passive: true });
    return () => {
      clearTimeout(t);
      wakeChrome.current = null;
      for (const e of evs) window.removeEventListener(e, wake);
    };
  }, [display]);

  // F toggles display mode. Esc is two-step in display mode: hidden chrome
  // comes back first, a second Esc (chrome shown) exits. In real fullscreen
  // the browser usually handles Esc and fullscreenchange above does the exit.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      if (isTypingTarget(e.target as HTMLElement | null)) return;
      if (e.key === "f" || e.key === "F") {
        e.preventDefault();
        toggleDisplay();
      } else if (e.key === "Escape") {
        const action = escapeAction(display, idle);
        if (action === "show") {
          if (wakeChrome.current) wakeChrome.current();
          else setIdle(false);
        } else if (action === "exit") {
          exitDisplay();
        }
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [display, idle, toggleDisplay, exitDisplay]);

  // ---------------------------------------------------------------- render
  const ready = prefs != null;
  const sub = mode === "live" ? (
    <>
      <span className="sg-sub-portrait">VERTICAL DISPLAY · 9:16</span>
      <span className="sg-sub-wide">LIVE SHOWCASE · {ROTATE_SECONDS}s</span>
    </>
  ) : (
    "STATIC TROPHY CASE"
  );

  return (
    <div
      className="sg"
      data-display={display ? "on" : undefined}
      data-idle={display && idle ? "on" : undefined}
      data-mode={ready ? mode : undefined}
    >
      <div className="sg-panel">
        <div className="sg-chrome">
          <div className="sg-chrome-inner">
            <div className="sg-bar">
              <div className="sg-brand">
                <span className="sg-coin" aria-hidden="true">S</span>
                <div className="min-w-0">
                  <h1 className="sg-title">Shotime Gallery</h1>
                  <p className="sg-sub">{ready ? sub : " "}</p>
                </div>
              </div>
              <div className="sg-modes" role="group" aria-label="Gallery mode">
                <button
                  type="button"
                  className="sg-btn sg-mode-live"
                  aria-pressed={ready && mode === "live"}
                  onMouseDown={keepFocus}
                  onClick={() => setPrefs({ mode: "live" })}
                >
                  <span className="sg-live-dot" aria-hidden="true" />
                  LIVE
                </button>
                <button
                  type="button"
                  className="sg-btn sg-mode-static"
                  aria-pressed={ready && mode === "static"}
                  onMouseDown={keepFocus}
                  onClick={() => setPrefs({ mode: "static" })}
                >
                  STATIC
                </button>
                <button
                  type="button"
                  className="sg-btn sg-fs"
                  aria-pressed={display}
                  aria-label={display ? "Exit display mode (F)" : "Enter display mode (F)"}
                  title={display ? "Exit display mode (F)" : "Display mode (F)"}
                  onMouseDown={keepFocus}
                  onClick={toggleDisplay}
                >
                  <span aria-hidden="true">⛶</span>
                </button>
              </div>
            </div>
            <div className="sg-filters">
              <div className="sg-pills" role="group" aria-label="Filter">
                {GALLERY_FILTERS.map((f) => (
                  <button
                    key={f}
                    type="button"
                    className="sg-pill"
                    aria-pressed={filter === f}
                    onMouseDown={keepFocus}
                    onClick={() => setPrefs({ filter: f })}
                  >
                    {filterPillLabel(f, counts[f], filter === f)}
                  </button>
                ))}
              </div>
              <div className="sg-filters-right">
                {mode === "static" && <span className="sg-sort">SORT: FEATURED</span>}
                <button
                  type="button"
                  className="sg-values"
                  aria-pressed={showValues}
                  onMouseDown={keepFocus}
                  onClick={() => setPrefs({ showValues: !showValues })}
                >
                  VALUES: {showValues ? "ON" : "OFF"}
                </button>
              </div>
            </div>
          </div>
        </div>

        {loadError ? (
          <div className="sg-empty" role="alert">
            <p className="sg-empty-h">Couldn&rsquo;t load cards</p>
            <p className="sg-empty-p">{loadError}</p>
            <Link href="/inventory" className="sg-empty-cta">
              Back to inventory
            </Link>
          </div>
        ) : !ready ? (
          <div className="sg-body" aria-busy="true" />
        ) : list.length === 0 ? (
          <EmptyState filter={filter} total={cards.length} />
        ) : mode === "live" ? (
          <LiveShowcase key={filter} list={list} showValues={showValues} idle={display && idle} />
        ) : (
          <TrophyCase key={filter} list={list} showValues={showValues} />
        )}
      </div>
    </div>
  );
}

function EmptyState({ filter, total }: { filter: GalleryFilter; total: number }) {
  const what = filter === "slabs" ? "graded slabs" : filter === "pc" ? "PC cards" : "cards";
  return (
    <div className="sg-empty">
      <p className="sg-empty-h">No {what} with photos yet</p>
      <p className="sg-empty-p">
        The gallery only shows on-hand cards with a front photo, so display mode never shows a blank slab.
        {total > 0 && filter !== "all" ? " Try ALL PHOTOS, or add photos in inventory." : " Add photos in inventory."}
      </p>
      <Link href="/inventory" className="sg-empty-cta">
        Go to inventory →
      </Link>
    </div>
  );
}

// ------------------------------------------------------------- LIVE mode

function LiveShowcase({ list, showValues, idle }: { list: GalleryCard[]; showValues: boolean; idle: boolean }) {
  const total = list.length;
  // cycle re-keys the countdown so every jump restarts the 8s timer.
  const [{ index, prev, cycle }, setNav] = useState({ index: 0, prev: null as number | null, cycle: 0 });
  const [userPaused, setUserPaused] = useState(false);
  const [hover, setHover] = useState(false);
  const [touch, setTouch] = useState(false);
  // Only mounted on the client (prefs come from localStorage), so document
  // is safe to read here.
  const [hidden, setHidden] = useState(() => document.visibilityState === "hidden");

  useEffect(() => {
    const onVis = () => setHidden(document.visibilityState === "hidden");
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);

  const go = useCallback(
    (to: number) =>
      setNav((s) => {
        const next = wrapIndex(to, total);
        return { index: next, prev: list[next]?.id === list[s.index]?.id ? null : s.index, cycle: s.cycle + 1 };
      }),
    [list, total],
  );

  // ← / → prev / next, Space pause / resume.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (isTypingTarget(t)) return;
      if (e.key === "ArrowRight") {
        e.preventDefault();
        go(index + 1);
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        go(index - 1);
      } else if (e.key === " " || e.code === "Space") {
        if (t && (t.tagName === "BUTTON" || t.tagName === "A")) return;
        e.preventDefault();
        setUserPaused((p) => !p);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [go, index]);

  // A resting, hidden cursor in display mode is nobody hovering: ignore hover
  // while the chrome is idle so the wall keeps rotating.
  const paused = userPaused || hidden || touch || (hover && !idle);
  const card = list[index];
  const leaving = prev != null ? list[prev] : null;
  const film = upcoming(list, index, FILMSTRIP_COUNT);

  return (
    <section className="sg-body sg-live" data-paused={paused ? "on" : undefined} aria-roledescription="carousel" aria-label="Slab showcase">
      <div
        className="sg-hero"
        onPointerEnter={(e) => e.pointerType === "mouse" && setHover(true)}
        onPointerLeave={(e) => e.pointerType === "mouse" && setHover(false)}
        onTouchStart={() => setTouch(true)}
        onTouchEnd={() => setTouch(false)}
        onTouchCancel={() => setTouch(false)}
      >
        <div className="sg-slot">
          {leaving && (
            <div
              key={`out-${leaving.id}-${cycle}`}
              className="sg-layer sg-leave"
              aria-hidden="true"
              onAnimationEnd={(e) => {
                if (e.target === e.currentTarget) setNav((s) => ({ ...s, prev: null }));
              }}
            >
              <div className="sg-tilt">
                <div className="sg-frame">
                  <SlabImage src={leaving.imageUrl} alt="" className="sg-hero-img" />
                </div>
              </div>
            </div>
          )}
          <div key={`in-${card.id}-${cycle}`} className="sg-layer sg-enter">
            <div className="sg-tilt">
              <div className="sg-frame sg-sheen">
                <SlabImage src={card.imageUrl} alt={altText(card)} className="sg-hero-img" />
              </div>
            </div>
          </div>
        </div>
      </div>

      <div className="sg-plaque" aria-live="polite">
        <div key={`p-${card.id}-${cycle}`} className="sg-plaque-body sg-enter-soft">
          <div className="sg-plaque-top">
            <h2 className="sg-player">{card.player}</h2>
            <GradeChip card={card} size="lg" />
          </div>
          <p className="sg-setline">{setLine(card)}</p>
          <div className="sg-plaque-meta">
            <div className="sg-meta-left">
              <StatusPill card={card} />
              {card.sport && <span className="sg-sport">{card.sport.toUpperCase()}</span>}
              {showValues && <EstValue card={card} />}
            </div>
            <div className="sg-meta-right">
              <span>{counterLabel(index, total)}</span>
              <span aria-hidden="true"> · </span>
              {paused ? (
                <span className="sg-paused">PAUSED</span>
              ) : (
                <span>
                  NEXT IN <span key={`n-${cycle}`} className="sg-next sg-timed" />
                </span>
              )}
            </div>
          </div>
        </div>
        <div className="sg-count" aria-hidden="true">
          <div
            key={`c-${cycle}`}
            className="sg-count-fill sg-timed"
            onAnimationEnd={(e) => {
              if (e.target === e.currentTarget) go(index + 1);
            }}
          />
        </div>
      </div>

      <div className="sg-film">
        <div className="sg-film-head">
          <span>UP NEXT · AUTO-ROTATE {ROTATE_SECONDS}s</span>
          <span className="sg-film-hint">CLICK ANY SLAB TO JUMP</span>
        </div>
        <ol className="sg-film-list">
          {film.map(({ item, index: i }) => (
            <li key={`${item.id}-${i}`}>
              <button
                type="button"
                className="sg-thumb"
                aria-current={i === index ? "true" : undefined}
                aria-label={`Show ${item.player}, ${gradeLabel(item)}`}
                onMouseDown={keepFocus}
                onClick={() => go(i)}
              >
                <span className="sg-thumb-img">
                  <SlabImage src={item.thumbUrl} alt="" />
                </span>
                <span className="sg-thumb-cap">{thumbCaption(item)}</span>
              </button>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}

// ----------------------------------------------------------- STATIC mode

function TrophyCase({ list, showValues }: { list: GalleryCard[]; showValues: boolean }) {
  // Defaults to the first card: the list arrives in featured order
  // (highest est. value first, lib/gallery.ts sortFeatured).
  const [pinnedId, setPinnedId] = useState<number | null>(null);
  const pinned = list.find((c) => c.id === pinnedId) ?? list[0];
  const wall = list.filter((c) => c.id !== pinned.id);
  const pinRef = useRef<HTMLElement>(null);

  function pin(id: number) {
    setPinnedId(id);
    // Zero motion: jump, never smooth-scroll.
    pinRef.current?.scrollIntoView({ block: "nearest", behavior: "auto" });
  }

  return (
    <section className="sg-body sg-static" aria-label="Trophy case">
      <article ref={pinRef} className="sg-pinned">
        <div className="sg-pinned-img">
          <SlabImage src={pinned.imageUrl} alt={altText(pinned)} />
        </div>
        <div className="sg-pinned-info">
          <p className="sg-kicker">★ PINNED SHOWCASE</p>
          <h2 className="sg-player sg-player-xl">{pinned.player}</h2>
          <p className="sg-setline">{setLine(pinned)}</p>
          <div className="sg-pinned-chips">
            <GradeChip card={pinned} size="lg" />
            <StatusPill card={pinned} />
            {showValues && <EstValue card={pinned} />}
          </div>
        </div>
      </article>

      {wall.length > 0 && (
        <>
          <div className="sg-wall-head">
            <span>VAULT WALL</span>
            <span>TAP ANY SLAB TO PIN</span>
          </div>
          <ul className="sg-wall">
            {wall.map((c) => (
              <li key={c.id}>
                <button type="button" className="sg-vault" onClick={() => pin(c.id)} aria-label={`Pin ${c.player}, ${gradeLabel(c)}`}>
                  <span className="sg-vault-frame">
                    <SlabImage src={c.previewUrl} alt="" />
                  </span>
                  <span className="sg-vault-name">{c.player}</span>
                  <span className="sg-vault-set">{shortSetLine(c) || " "}</span>
                  <span className="sg-vault-chips">
                    <GradeChip card={c} size="sm" />
                    {showValues && <EstValue card={c} />}
                    <StatusPill card={c} />
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

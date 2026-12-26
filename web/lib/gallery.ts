// Slab Gallery (/gallery) — pure helpers. No I/O, safe in client and server.
// Spec: /workspace/slab-gallery-daisy-spec.md (Daisy, locked Dec 25, 2026).
//
// Privacy rule (spec 3): the gallery never shows cost basis. toGalleryCard
// copies an explicit allow-list of fields, so acquisition_cost (and any other
// money-in figure) never reaches the client payload. Never spread a card row
// into a GalleryCard.

export type GalleryMode = "live" | "static";
export type GalleryFilter = "slabs" | "all" | "pc";

export const GALLERY_FILTERS: readonly GalleryFilter[] = ["slabs", "all", "pc"];
export const GALLERY_FILTER_LABELS: Record<GalleryFilter, string> = {
  slabs: "SLABS",
  all: "ALL PHOTOS",
  pc: "PC",
};

/** Seconds each slab holds the stage in LIVE mode (spec 4). */
export const ROTATE_SECONDS = 8;
/** Mouse inactivity before display mode hides the chrome (spec 1). */
export const IDLE_HIDE_MS = 3000;
/**
 * Signed photo URL lifetime for /gallery, in seconds (24 hours). The rest of
 * the app signs for SIGNED_URL_TTL (1 hour); a display wall stays open all
 * day, and the gallery never polls or refreshes URLs on a timer.
 */
export const GALLERY_SIGNED_URL_TTL = 86400;
/** Upcoming thumbnails in the filmstrip (spec 4: 4–5). */
export const FILMSTRIP_COUNT = 5;

/** The fields the gallery page reads from `cards`. No cost basis. */
export const GALLERY_CARD_COLUMNS =
  "id, title, player, year, set_name, card_number, parallel, grader, grade, cert_number, status, category, sport, est_value";

/** What the gallery reads per card. Extra fields on the row are ignored. */
export type GallerySourceCard = {
  id: number;
  title: string | null;
  player: string | null;
  year: string | null;
  set_name: string | null;
  card_number?: string | null;
  parallel?: string | null;
  grader: string | null;
  grade: string | null;
  status: string;
  category?: string | null;
  sport?: string | null;
  est_value?: string | number | null;
};

/** The client payload. Allow-listed; contains no cost basis by construction. */
export type GalleryCard = {
  id: number;
  player: string;
  year: string | null;
  setName: string | null;
  cardNumber: string | null;
  parallel: string | null;
  grader: string | null;
  grade: string | null;
  graded: boolean;
  status: "held" | "listed";
  pc: boolean;
  sport: string | null;
  estValue: number | null;
  /** Full-size image for the hero / pinned showcase (sized to 52vh). */
  imageUrl: string;
  /** 480px preview for the vault wall; falls back to imageUrl. */
  previewUrl: string;
  /** 224px thumb for the filmstrip; falls back to previewUrl. */
  thumbUrl: string;
};

export const GALLERY_CARD_KEYS: readonly (keyof GalleryCard)[] = [
  "id",
  "player",
  "year",
  "setName",
  "cardNumber",
  "parallel",
  "grader",
  "grade",
  "graded",
  "status",
  "pc",
  "sport",
  "estValue",
  "imageUrl",
  "previewUrl",
  "thumbUrl",
];

const blank = (s: string | null | undefined) => !s || s.trim() === "";
const clean = (s: string | null | undefined) => (blank(s) ? null : s!.trim());

/** Graded = has a grader or a grade that is not "raw". */
export function isGraded(c: Pick<GallerySourceCard, "grader" | "grade">): boolean {
  const grade = clean(c.grade);
  if (grade && /^raw$/i.test(grade)) return false;
  return !blank(c.grader) || !!grade;
}

/** A usable photo URL: absolute http(s) only, so nothing renders blank. */
export function isValidPhotoUrl(u: string | null | undefined): u is string {
  if (blank(u)) return false;
  try {
    const p = new URL(u!);
    return p.protocol === "https:" || p.protocol === "http:";
  } catch {
    return false;
  }
}

function toMoney(v: string | number | null | undefined): number | null {
  if (v == null || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * Build the client payload for one on-hand card with a valid front photo.
 * Returns null when the card is not on hand or has no usable photo
 * (photo-only rule, spec 3).
 */
export function toGalleryCard(
  c: GallerySourceCard,
  photo: { imageUrl?: string | null; previewUrl?: string | null; thumbUrl?: string | null },
): GalleryCard | null {
  if (c.status !== "held" && c.status !== "listed") return null;
  const ok = [photo.imageUrl, photo.previewUrl, photo.thumbUrl].filter(isValidPhotoUrl);
  if (!ok.length) return null;
  const imageUrl = isValidPhotoUrl(photo.imageUrl) ? photo.imageUrl : ok[0];
  const previewUrl = isValidPhotoUrl(photo.previewUrl) ? photo.previewUrl : imageUrl;
  const thumbUrl = isValidPhotoUrl(photo.thumbUrl) ? photo.thumbUrl : previewUrl;
  return {
    id: c.id,
    player: clean(c.player) ?? clean(c.title) ?? "Untitled card",
    year: clean(c.year),
    setName: clean(c.set_name),
    cardNumber: clean(c.card_number),
    parallel: clean(c.parallel),
    grader: clean(c.grader),
    grade: clean(c.grade),
    graded: isGraded(c),
    status: c.status,
    pc: (c.category ?? "business") === "pc",
    sport: clean(c.sport),
    estValue: toMoney(c.est_value),
    imageUrl,
    previewUrl,
    thumbUrl,
  };
}

/** Featured order: highest est. value first (unpriced last), then newest id. */
export function sortFeatured(cards: readonly GalleryCard[]): GalleryCard[] {
  return [...cards].sort((a, b) => {
    if (a.estValue != null && b.estValue != null && a.estValue !== b.estValue) return b.estValue - a.estValue;
    if (a.estValue != null && b.estValue == null) return -1;
    if (a.estValue == null && b.estValue != null) return 1;
    return b.id - a.id;
  });
}

export function filterCards(cards: readonly GalleryCard[], filter: GalleryFilter): GalleryCard[] {
  if (filter === "slabs") return cards.filter((c) => c.graded);
  if (filter === "pc") return cards.filter((c) => c.pc);
  return [...cards];
}

export function filterCounts(cards: readonly GalleryCard[]): Record<GalleryFilter, number> {
  return {
    slabs: cards.filter((c) => c.graded).length,
    all: cards.length,
    pc: cards.filter((c) => c.pc).length,
  };
}

/** "SLABS (12)" on the active pill, the bare label otherwise (spec 3). */
export function filterPillLabel(filter: GalleryFilter, count: number, active: boolean): string {
  const label = GALLERY_FILTER_LABELS[filter];
  return active ? `${label} (${count})` : label;
}

// ------------------------------------------------------------------ plaque

export type GradeTone = "gold" | "mint" | "muted" | "raw";

/** "PSA 10", "BGS 9.5", "PSA" (grader only), or "RAW". */
export function gradeLabel(c: Pick<GalleryCard, "graded" | "grader" | "grade">): string {
  if (!c.graded) return "RAW";
  return [c.grader?.toUpperCase(), c.grade].filter(Boolean).join(" ") || "GRADED";
}

/** Grade chip colour: 10 amber, 9 mint, other grades muted, raw violet (spec 4). */
export function gradeTone(c: Pick<GalleryCard, "graded" | "grade">): GradeTone {
  if (!c.graded) return "raw";
  const n = Number((c.grade ?? "").replace(/[^0-9.]/g, ""));
  if (n === 10) return "gold";
  if (n === 9) return "mint";
  return "muted";
}

/** "2024 Panini Revolution Kaboom! Horizontal #7" */
export function setLine(c: Pick<GalleryCard, "year" | "setName" | "parallel" | "cardNumber">): string {
  const num = c.cardNumber ? (c.cardNumber.startsWith("#") ? c.cardNumber : `#${c.cardNumber}`) : null;
  return [c.year, c.setName, c.parallel, num].filter(Boolean).join(" ");
}

/** Shorter line for the vault wall: year, set and number (no parallel). */
export function shortSetLine(c: Pick<GalleryCard, "year" | "setName" | "cardNumber">): string {
  return setLine({ ...c, parallel: null });
}

/** Filmstrip caption: "Jokic PSA 9". */
export function thumbCaption(c: Pick<GalleryCard, "player" | "graded" | "grader" | "grade">): string {
  const parts = c.player.split(/\s+/);
  const last = parts.length > 1 ? parts[parts.length - 1] : c.player;
  return `${last} ${gradeLabel(c)}`;
}

export function statusLabel(s: GalleryCard["status"]): string {
  return s === "listed" ? "LISTED" : "HELD";
}

/** "01 / 12" */
export function counterLabel(index: number, total: number): string {
  const w = Math.max(2, String(total).length);
  return `${String(total ? index + 1 : 0).padStart(w, "0")} / ${String(total).padStart(w, "0")}`;
}

/** Whole-dollar estimate for the plaque ("EST. $1,250"); null when unpriced. */
export function formatEstValue(v: number | null): string | null {
  if (v == null) return null;
  return `EST. $${Math.round(v).toLocaleString("en-US")}`;
}

/** Index wrap for prev / next. */
export function wrapIndex(i: number, total: number): number {
  if (total <= 0) return 0;
  return ((i % total) + total) % total;
}

/** The next `count` cards after `index`, wrapping, never repeating the active one. */
export function upcoming<T>(list: readonly T[], index: number, count = FILMSTRIP_COUNT): { item: T; index: number }[] {
  const out: { item: T; index: number }[] = [];
  const n = Math.min(count, list.length);
  for (let k = 0; k < n; k++) {
    const i = wrapIndex(index + k, list.length);
    out.push({ item: list[i], index: i });
  }
  return out;
}

// ------------------------------------------------------------- persistence

export const GALLERY_PREFS_KEY = "shotime.gallery.prefs";

export type GalleryPrefs = {
  mode: GalleryMode;
  filter: GalleryFilter;
  showValues: boolean;
};

/**
 * Parse saved prefs. Missing / invalid fields fall back to defaults: filter
 * SLABS, VALUES OFF, and mode LIVE — or STATIC when no mode was saved and the
 * device asks for reduced motion (spec 3).
 */
export function parsePrefs(raw: string | null, prefersReducedMotion: boolean): GalleryPrefs {
  let saved: Partial<Record<keyof GalleryPrefs, unknown>> = {};
  if (raw) {
    try {
      const v = JSON.parse(raw);
      if (v && typeof v === "object") saved = v;
    } catch {
      saved = {};
    }
  }
  const mode: GalleryMode =
    saved.mode === "live" || saved.mode === "static" ? saved.mode : prefersReducedMotion ? "static" : "live";
  const filter: GalleryFilter = (GALLERY_FILTERS as readonly unknown[]).includes(saved.filter)
    ? (saved.filter as GalleryFilter)
    : "slabs";
  const showValues = saved.showValues === true;
  return { mode, filter, showValues };
}

export function serializePrefs(p: GalleryPrefs): string {
  return JSON.stringify({ mode: p.mode, filter: p.filter, showValues: p.showValues });
}

/** Keys that the F / arrow / space shortcuts must ignore (typing in a field). */
export function isTypingTarget(t: { tagName?: string; isContentEditable?: boolean } | null | undefined): boolean {
  if (!t) return false;
  const tag = (t.tagName ?? "").toUpperCase();
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || !!t.isContentEditable;
}

// ------------------------------------------------------------ display mode
// ⛶ / F (spec 1). Small decisions pulled out of SlabGallery so they can be
// tested without a DOM. The component owns the state and the listeners.

/** The slice of `document` the fullscreen helpers touch. */
export type FullscreenDoc<E = unknown> = {
  documentElement: E & { requestFullscreen?: (options?: FullscreenOptions) => Promise<void> | void };
  fullscreenElement: unknown;
};

/**
 * Always the whole page (<html>), never the gallery section: the AppShell top
 * bar must stay inside the fullscreen tree so its idle collapse
 * (globals.css, html[data-gallery-idle]) still applies.
 */
export function fullscreenTarget<E>(doc: FullscreenDoc<E>): FullscreenDoc<E>["documentElement"] {
  return doc.documentElement;
}

/**
 * Request real fullscreen on <html>. Resolves true when the browser granted
 * it, false when the API is missing, already fullscreen on something else,
 * throws, or rejects (iframe, permissions policy, kiosk) — the caller then
 * stays in the CSS display mode. Never rejects.
 */
export async function requestDisplayFullscreen(doc: FullscreenDoc): Promise<boolean> {
  const el = fullscreenTarget(doc);
  if (typeof el.requestFullscreen !== "function" || doc.fullscreenElement) return false;
  try {
    await el.requestFullscreen({ navigationUI: "hide" });
    return true;
  } catch {
    return false;
  }
}

/**
 * fullscreenchange: leave display mode only when the page was in real
 * fullscreen that we asked for and the browser (Esc, F11, OS) has now left it.
 * Entering (fullscreenElement set) and CSS-fallback mode never trigger it.
 */
export function leavesDisplayOnFullscreenChange(fullscreenElement: unknown, realFullscreen: boolean): boolean {
  return realFullscreen && !fullscreenElement;
}

/**
 * Esc in display mode is two-step (Daisy's spec §1: hidden chrome "reappears
 * on mousemove or Esc"): with the chrome idle/hidden, Esc brings it back and
 * stays in display mode; with the chrome already shown, Esc exits display mode
 * (and our real fullscreen). In real fullscreen the browser usually consumes
 * Esc itself and fullscreenchange does the exit. Outside display mode Esc is
 * left alone.
 */
export function escapeAction(display: boolean, idle: boolean): "show" | "exit" | "none" {
  if (!display) return "none";
  return idle ? "show" : "exit";
}

/** Values for <html data-gallery-display / data-gallery-idle>; null = remove. */
export function displayChromeAttrs(display: boolean, idle: boolean): { display: "on" | null; idle: "on" | null } {
  return { display: display ? "on" : null, idle: display && idle ? "on" : null };
}

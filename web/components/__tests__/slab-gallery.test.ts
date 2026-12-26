import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { SIGNED_URL_TTL } from "@/lib/card-images/constants";
import { signPaths } from "@/lib/card-images/signed";
import {
  FILMSTRIP_COUNT,
  GALLERY_CARD_COLUMNS,
  GALLERY_CARD_KEYS,
  GALLERY_PREFS_KEY,
  GALLERY_SIGNED_URL_TTL,
  IDLE_HIDE_MS,
  ROTATE_SECONDS,
  counterLabel,
  displayChromeAttrs,
  escapeAction,
  filterCards,
  filterCounts,
  filterPillLabel,
  formatEstValue,
  fullscreenTarget,
  gradeLabel,
  gradeTone,
  isGraded,
  isTypingTarget,
  isValidPhotoUrl,
  leavesDisplayOnFullscreenChange,
  parsePrefs,
  requestDisplayFullscreen,
  serializePrefs,
  setLine,
  shortSetLine,
  sortFeatured,
  statusLabel,
  thumbCaption,
  toGalleryCard,
  upcoming,
  wrapIndex,
  type GalleryCard,
  type GallerySourceCard,
} from "@/lib/gallery";

// Slab Gallery (Daisy's locked spec). The unit suite has no DOM, so the
// helpers are tested directly and the wiring is checked at source level, the
// same way as sealed-wiring.test.ts.
const read = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), "utf8");

const IMG = "https://x.supabase.co/storage/v1/object/sign/card-images/u/cards/1/front.webp?token=a";
const THUMB = "https://x.supabase.co/storage/v1/object/sign/card-images/u/cards/1/thumb.webp?token=b";

function row(over: Partial<GallerySourceCard> & Record<string, unknown> = {}): GallerySourceCard {
  return {
    id: 1,
    title: "2024 Panini Revolution Kaboom! Nikola Jokic PSA 9",
    player: "Nikola Jokic",
    year: "2024",
    set_name: "Panini Revolution",
    card_number: "7",
    parallel: "Kaboom! Horizontal",
    grader: "PSA",
    grade: "9",
    status: "held",
    category: "business",
    sport: "basketball",
    est_value: "120.00",
    ...over,
  } as GallerySourceCard;
}

function card(over: Partial<GalleryCard> = {}): GalleryCard {
  return { ...toGalleryCard(row(), { imageUrl: IMG, thumbUrl: THUMB })!, ...over };
}

describe("toGalleryCard: data + photo-only rule", () => {
  it("maps an on-hand card with a photo to the client shape", () => {
    expect(toGalleryCard(row(), { imageUrl: IMG, thumbUrl: THUMB })).toEqual({
      id: 1,
      player: "Nikola Jokic",
      year: "2024",
      setName: "Panini Revolution",
      cardNumber: "7",
      parallel: "Kaboom! Horizontal",
      grader: "PSA",
      grade: "9",
      graded: true,
      status: "held",
      pc: false,
      sport: "basketball",
      estValue: 120,
      imageUrl: IMG,
      previewUrl: IMG,
      thumbUrl: THUMB,
    });
  });

  it("drops cards with no valid photo URL", () => {
    expect(toGalleryCard(row(), {})).toBeNull();
    expect(toGalleryCard(row(), { imageUrl: "", thumbUrl: null })).toBeNull();
    expect(toGalleryCard(row(), { imageUrl: "not a url" })).toBeNull();
    expect(toGalleryCard(row(), { imageUrl: "javascript:alert(1)" })).toBeNull();
  });

  it("falls back between full, preview and thumb URLs", () => {
    const PREV = IMG.replace("front", "preview");
    expect(toGalleryCard(row(), { thumbUrl: THUMB })).toMatchObject({ imageUrl: THUMB, previewUrl: THUMB, thumbUrl: THUMB });
    expect(toGalleryCard(row(), { imageUrl: IMG })).toMatchObject({ imageUrl: IMG, previewUrl: IMG, thumbUrl: IMG });
    expect(toGalleryCard(row(), { previewUrl: PREV })).toMatchObject({ imageUrl: PREV, previewUrl: PREV, thumbUrl: PREV });
    expect(toGalleryCard(row(), { imageUrl: "bad", previewUrl: PREV, thumbUrl: THUMB })).toMatchObject({
      imageUrl: PREV,
      previewUrl: PREV,
      thumbUrl: THUMB,
    });
  });

  it("only on-hand cards (held / listed)", () => {
    expect(toGalleryCard(row({ status: "sold" }), { imageUrl: IMG })).toBeNull();
    expect(toGalleryCard(row({ status: "traded" }), { imageUrl: IMG })).toBeNull();
    expect(toGalleryCard(row({ status: "listed" }), { imageUrl: IMG })?.status).toBe("listed");
  });

  it("player falls back to title; blanks become null; bad est_value is null", () => {
    const c = toGalleryCard(row({ player: "  ", year: "", sport: null, est_value: "abc" }), { imageUrl: IMG })!;
    expect(c.player).toBe("2024 Panini Revolution Kaboom! Nikola Jokic PSA 9");
    expect(c.year).toBeNull();
    expect(c.sport).toBeNull();
    expect(c.estValue).toBeNull();
    expect(toGalleryCard(row({ est_value: null }), { imageUrl: IMG })!.estValue).toBeNull();
    expect(toGalleryCard(row({ est_value: 45 }), { imageUrl: IMG })!.estValue).toBe(45);
  });

  it("pc flag comes from category", () => {
    expect(toGalleryCard(row({ category: "pc" }), { imageUrl: IMG })!.pc).toBe(true);
    expect(toGalleryCard(row({ category: null }), { imageUrl: IMG })!.pc).toBe(false);
    expect(toGalleryCard(row({ category: "riftbound" }), { imageUrl: IMG })!.pc).toBe(false);
  });

  it("isValidPhotoUrl accepts only absolute http(s)", () => {
    expect(isValidPhotoUrl(IMG)).toBe(true);
    expect(isValidPhotoUrl("http://localhost:54321/a.jpg")).toBe(true);
    expect(isValidPhotoUrl("/relative.jpg")).toBe(false);
    expect(isValidPhotoUrl("data:image/png;base64,AAA")).toBe(false);
    expect(isValidPhotoUrl(null)).toBe(false);
    expect(isValidPhotoUrl(undefined)).toBe(false);
  });

  it("isGraded: grader or a non-raw grade", () => {
    expect(isGraded({ grader: "PSA", grade: "10" })).toBe(true);
    expect(isGraded({ grader: "BGS", grade: null })).toBe(true);
    expect(isGraded({ grader: null, grade: "9" })).toBe(true);
    expect(isGraded({ grader: null, grade: null })).toBe(false);
    expect(isGraded({ grader: " ", grade: "" })).toBe(false);
    expect(isGraded({ grader: null, grade: "Raw" })).toBe(false);
  });
});

describe("privacy: no cost basis in the client payload", () => {
  const COST_FIELDS = [
    "acquisition_cost",
    "acquisitionCost",
    "cost",
    "cost_basis",
    "known_cost_basis",
    "opening_cost_basis",
    "acquired_cost_basis",
    "acquired_on",
    "is_opening_stock",
  ];

  it("toGalleryCard copies an allow-list, even when the row carries cost basis", () => {
    const leaky = row({ acquisition_cost: "55.00", acquired_on: "2026-09-01", is_opening_stock: false, notes: "paid 55" });
    const c = toGalleryCard(leaky, { imageUrl: IMG, thumbUrl: THUMB })!;
    expect(Object.keys(c).sort()).toEqual([...GALLERY_CARD_KEYS].sort());
    for (const f of COST_FIELDS) expect(c).not.toHaveProperty(f);
    expect(JSON.stringify(c)).not.toContain("55");
    expect(JSON.stringify(c)).not.toContain("paid");
  });

  it("the page never selects cost basis columns", () => {
    for (const f of ["acquisition_cost", "cost_basis", "acquired_on", "notes", "is_opening_stock"]) {
      expect(GALLERY_CARD_COLUMNS).not.toContain(f);
    }
    const page = read("../../app/(app)/gallery/page.tsx");
    expect(page).toContain(".select(GALLERY_CARD_COLUMNS)");
    const code = page.replace(/\/\/.*$/gm, "");
    expect(code).not.toMatch(/acquisition_cost|(?<!GALLERY_)CARD_COLUMNS|cost_basis|tracked_inventory/);
    expect(page).toContain("toGalleryCard(");
    expect(page).not.toMatch(/\.\.\.c\b/);
  });

  it("the client component never mentions cost basis", () => {
    const client = read("../SlabGallery.tsx").replace(/\/\/.*$/gm, "");
    expect(client).not.toMatch(/acquisition|cost_basis|costBasis|acquired_on/i);
  });

  it("no polling: the page loads once, the client never fetches", () => {
    const client = read("../SlabGallery.tsx");
    expect(client).not.toMatch(/\bfetch\(|setInterval|requestAnimationFrame|supabase|router\.refresh/);
    const page = read("../../app/(app)/gallery/page.tsx");
    expect(page).toContain('export const dynamic = "force-dynamic"');
    expect(page).not.toMatch(/revalidate\s*=/);
  });
});

describe("filters", () => {
  const slab = card({ id: 1 });
  const raw = card({ id: 2, graded: false, grader: null, grade: null });
  const pcSlab = card({ id: 3, pc: true });
  const pcRaw = card({ id: 4, pc: true, graded: false, grader: null, grade: null });
  const all = [slab, raw, pcSlab, pcRaw];

  it("SLABS = graded, ALL PHOTOS = everything, PC = pc", () => {
    expect(filterCards(all, "slabs").map((c) => c.id)).toEqual([1, 3]);
    expect(filterCards(all, "all").map((c) => c.id)).toEqual([1, 2, 3, 4]);
    expect(filterCards(all, "pc").map((c) => c.id)).toEqual([3, 4]);
  });

  it("counts per filter", () => {
    expect(filterCounts(all)).toEqual({ slabs: 2, all: 4, pc: 2 });
    expect(filterCounts([])).toEqual({ slabs: 0, all: 0, pc: 0 });
  });

  it("count shows on the active pill only", () => {
    expect(filterPillLabel("slabs", 12, true)).toBe("SLABS (12)");
    expect(filterPillLabel("slabs", 12, false)).toBe("SLABS");
    expect(filterPillLabel("all", 3, true)).toBe("ALL PHOTOS (3)");
    expect(filterPillLabel("pc", 0, true)).toBe("PC (0)");
  });
});

describe("sorting: featured = highest est. value first", () => {
  it("value desc, unpriced last, newest id breaks ties", () => {
    const list = [
      card({ id: 1, estValue: 50 }),
      card({ id: 2, estValue: null }),
      card({ id: 3, estValue: 300 }),
      card({ id: 4, estValue: null }),
      card({ id: 5, estValue: 50 }),
    ];
    expect(sortFeatured(list).map((c) => c.id)).toEqual([3, 5, 1, 4, 2]);
  });

  it("does not mutate the input", () => {
    const list = [card({ id: 1, estValue: 1 }), card({ id: 2, estValue: 2 })];
    sortFeatured(list);
    expect(list.map((c) => c.id)).toEqual([1, 2]);
  });
});

describe("plaque helpers", () => {
  it("grade label", () => {
    expect(gradeLabel(card())).toBe("PSA 9");
    expect(gradeLabel(card({ grader: "bgs", grade: "9.5" }))).toBe("BGS 9.5");
    expect(gradeLabel(card({ grader: "PSA", grade: null }))).toBe("PSA");
    expect(gradeLabel(card({ graded: false, grader: null, grade: null }))).toBe("RAW");
  });

  it("grade tone: 10 amber, 9 mint, others muted, raw violet", () => {
    expect(gradeTone(card({ grade: "10" }))).toBe("gold");
    expect(gradeTone(card({ grade: "GEM MT 10" }))).toBe("gold");
    expect(gradeTone(card({ grade: "9" }))).toBe("mint");
    expect(gradeTone(card({ grade: "8" }))).toBe("muted");
    expect(gradeTone(card({ grade: "9.5" }))).toBe("muted");
    expect(gradeTone(card({ graded: false }))).toBe("raw");
  });

  it("set lines", () => {
    expect(setLine(card())).toBe("2024 Panini Revolution Kaboom! Horizontal #7");
    expect(setLine(card({ cardNumber: "#49", parallel: null }))).toBe("2024 Panini Revolution #49");
    expect(setLine(card({ year: null, setName: null, parallel: null, cardNumber: null }))).toBe("");
    expect(shortSetLine(card())).toBe("2024 Panini Revolution #7");
  });

  it("thumb caption, status, counter", () => {
    expect(thumbCaption(card())).toBe("Jokic PSA 9");
    expect(thumbCaption(card({ player: "Yamamoto", graded: false }))).toBe("Yamamoto RAW");
    expect(statusLabel("held")).toBe("HELD");
    expect(statusLabel("listed")).toBe("LISTED");
    expect(counterLabel(0, 12)).toBe("01 / 12");
    expect(counterLabel(11, 12)).toBe("12 / 12");
    expect(counterLabel(4, 120)).toBe("005 / 120");
    expect(counterLabel(0, 0)).toBe("00 / 00");
  });

  it("est value is whole dollars, null when unpriced", () => {
    expect(formatEstValue(1249.6)).toBe("EST. $1,250");
    expect(formatEstValue(45)).toBe("EST. $45");
    expect(formatEstValue(null)).toBeNull();
  });

  it("wrapIndex and upcoming (filmstrip)", () => {
    expect(wrapIndex(-1, 5)).toBe(4);
    expect(wrapIndex(5, 5)).toBe(0);
    expect(wrapIndex(3, 0)).toBe(0);
    const l = ["a", "b", "c", "d", "e", "f", "g"];
    expect(upcoming(l, 5).map((u) => u.index)).toEqual([5, 6, 0, 1, 2]);
    expect(upcoming(l, 0, 4).map((u) => u.item)).toEqual(["a", "b", "c", "d"]);
    expect(upcoming(["a", "b"], 1).map((u) => u.item)).toEqual(["b", "a"]);
    expect(FILMSTRIP_COUNT).toBeGreaterThanOrEqual(4);
    expect(FILMSTRIP_COUNT).toBeLessThanOrEqual(5);
  });

  it("timings: 8s per slab, 3s idle", () => {
    expect(ROTATE_SECONDS).toBe(8);
    expect(IDLE_HIDE_MS).toBe(3000);
  });
});

describe("persistence + reduced motion", () => {
  it("defaults: SLABS, VALUES OFF, LIVE (or STATIC under reduced motion)", () => {
    expect(parsePrefs(null, false)).toEqual({ mode: "live", filter: "slabs", showValues: false });
    expect(parsePrefs(null, true)).toEqual({ mode: "static", filter: "slabs", showValues: false });
  });

  it("a saved mode wins over reduced motion", () => {
    expect(parsePrefs(serializePrefs({ mode: "live", filter: "pc", showValues: true }), true)).toEqual({
      mode: "live",
      filter: "pc",
      showValues: true,
    });
  });

  it("reduced motion still applies when only filter / values were saved", () => {
    expect(parsePrefs(JSON.stringify({ filter: "all" }), true)).toEqual({ mode: "static", filter: "all", showValues: false });
  });

  it("invalid storage falls back field by field", () => {
    expect(parsePrefs("{not json", false)).toEqual({ mode: "live", filter: "slabs", showValues: false });
    expect(parsePrefs(JSON.stringify({ mode: "spin", filter: "x", showValues: "yes" }), false)).toEqual({
      mode: "live",
      filter: "slabs",
      showValues: false,
    });
    expect(parsePrefs("null", true).mode).toBe("static");
  });

  it("round trip", () => {
    const p = { mode: "static" as const, filter: "all" as const, showValues: true };
    expect(parsePrefs(serializePrefs(p), false)).toEqual(p);
    expect(GALLERY_PREFS_KEY).toBe("shotime.gallery.prefs");
  });

  it("isTypingTarget ignores inputs, textareas, selects, contenteditable", () => {
    expect(isTypingTarget({ tagName: "INPUT" })).toBe(true);
    expect(isTypingTarget({ tagName: "textarea" })).toBe(true);
    expect(isTypingTarget({ tagName: "SELECT" })).toBe(true);
    expect(isTypingTarget({ tagName: "DIV", isContentEditable: true })).toBe(true);
    expect(isTypingTarget({ tagName: "BUTTON" })).toBe(false);
    expect(isTypingTarget(null)).toBe(false);
  });
});

describe("wiring", () => {
  const inventory = read("../../app/(app)/inventory/page.tsx");
  const shell = read("../AppShell.tsx");
  const client = read("../SlabGallery.tsx");
  const css = read("../../app/(app)/gallery/gallery.css");
  const globals = read("../../app/globals.css");

  it("/inventory header has a GALLERY pill beside Card Ladder", () => {
    expect(inventory).toMatch(/<Link href="\/gallery" className="btn guide gallery-pill">\s*GALLERY\s*<\/Link>/);
    const gallery = inventory.indexOf('href="/gallery"');
    const ladder = inventory.indexOf("https://app.cardladder.com/collection");
    expect(gallery).toBeGreaterThan(-1);
    expect(ladder).toBeGreaterThan(gallery);
    expect(inventory.slice(gallery, ladder)).not.toContain("</header>");
  });

  it("no new top-nav tab", () => {
    expect(shell).not.toContain('href: "/gallery"');
    expect(shell).not.toMatch(/label: "Gallery"/i);
  });

  it("shell chrome can be hidden by the gallery's html attributes", () => {
    expect(shell).toContain('data-shell-chrome="top"');
    expect(shell).toContain('data-shell-chrome="bottom"');
    expect(shell).toContain("data-shell-root");
    expect(client).toContain('html.setAttribute("data-gallery-display", "on")');
    expect(client).toContain('html.setAttribute("data-gallery-idle", "on")');
    expect(globals).toContain("html[data-gallery-display][data-gallery-idle] .shell-top");
    expect(globals).toContain("grid-template-rows: 0fr");
  });

  it("fullscreen: button, F key, CSS fallback, Esc", () => {
    expect(client).toContain("⛶");
    expect(client).toContain('e.key === "f" || e.key === "F"');
    expect(client).toContain("requestDisplayFullscreen(document)");
    expect(read("../../lib/gallery.ts")).toContain("el.requestFullscreen(");
    expect(client).toContain("CSS display mode only");
    expect(client).toContain('e.key === "Escape"');
    expect(client).toContain("isTypingTarget(");
    expect(client).toContain("IDLE_HIDE_MS");
  });

  it("LIVE: arrows, space, visibility pause; STATIC is a separate composition", () => {
    expect(client).toContain('e.key === "ArrowRight"');
    expect(client).toContain('e.key === "ArrowLeft"');
    expect(client).toContain('document.visibilityState === "hidden"');
    expect(client).toContain("<TrophyCase");
    expect(client).toContain("★ PINNED SHOWCASE");
    expect(client).toContain("VAULT WALL");
  });

  it("pure CSS motion with the spec values", () => {
    expect(css).toContain("perspective(900px) rotateY(-4deg) rotateX(2deg)");
    expect(css).toContain("perspective(900px) rotateY(4deg) rotateX(-2deg)");
    expect(css).toContain("sg-tilt 10s ease-in-out infinite alternate");
    expect(css).toContain("sg-sheen 6s");
    expect(css).toContain("sg-enter 450ms ease");
    expect(css).toContain("translateY(12px)");
    expect(css).toContain("sg-countdown 8s linear");
    expect(css).toContain("rgba(76, 141, 255, 0.16)");
    expect(css).toContain("max-height: 42vh");
    expect(css).toContain("object-fit: contain");
    expect(css).toMatch(/@media \(prefers-reduced-motion: no-preference\)\s*\{\s*\.sg-live \.sg-tilt/);
  });

  it("theme tokens", () => {
    expect(css).toContain("repeating-linear-gradient(90deg, var(--sg-page) 0 28px, var(--sg-stripe) 28px 56px)");
    for (const hex of ["#04060a", "#070b14", "#0d1424", "#1e2d4a", "#f0b429", "#171003", "#5ce0a1", "#4c8dff", "#b892ff", "#8ea0c0"]) {
      expect(css).toContain(hex);
    }
    expect(css).toContain("border: 1.5px solid #f0b429");
    expect(css).toContain("border: 2px solid #f0b429");
    expect(css).toContain("aspect-ratio: 3 / 4");
    expect(css).toContain("@media (min-width: 1180px)");
  });
});

// ---------------------------------------------------------------- QA notes

describe("signed URL TTL: 24h for /gallery, 1h everywhere else", () => {
  function fakeDb() {
    const createSignedUrls = vi.fn(async (paths: string[], expiresIn: number) => ({
      expiresIn,
      data: paths.map((path) => ({ path, signedUrl: `https://x.supabase.co/sign/${path}?t=1`, error: null })),
      error: null,
    }));
    const from = vi.fn(() => ({ createSignedUrls }));
    return { db: { storage: { from } } as unknown as SupabaseClient, createSignedUrls };
  }

  it("constants", () => {
    expect(GALLERY_SIGNED_URL_TTL).toBe(86400);
    expect(SIGNED_URL_TTL).toBe(3600);
  });

  it("signPaths defaults to the existing 1-hour TTL when expiresIn is omitted", async () => {
    const { db, createSignedUrls } = fakeDb();
    const out = await signPaths(db, ["a.webp", null, "a.webp", "b.webp"]);
    expect(createSignedUrls).toHaveBeenCalledTimes(1);
    expect(createSignedUrls).toHaveBeenCalledWith(["a.webp", "b.webp"], SIGNED_URL_TTL);
    expect([...out.keys()]).toEqual(["a.webp", "b.webp"]);
  });

  it("signPaths passes an explicit expiresIn through", async () => {
    const { db, createSignedUrls } = fakeDb();
    await signPaths(db, ["a.webp"], GALLERY_SIGNED_URL_TTL);
    expect(createSignedUrls).toHaveBeenCalledWith(["a.webp"], 86400);
  });

  it("no paths: no storage call", async () => {
    const { db, createSignedUrls } = fakeDb();
    expect((await signPaths(db, [null, undefined])).size).toBe(0);
    expect(createSignedUrls).not.toHaveBeenCalled();
  });

  it("/gallery signs with GALLERY_SIGNED_URL_TTL; /inventory keeps the default", () => {
    const page = read("../../app/(app)/gallery/page.tsx");
    expect(page).toMatch(/signPaths\(\s*supabase,[\s\S]*?,\s*GALLERY_SIGNED_URL_TTL,?\s*\)/);
    const inventory = read("../../app/(app)/inventory/page.tsx");
    expect(inventory).not.toContain("GALLERY_SIGNED_URL_TTL");
  });
});

describe("display mode helpers", () => {
  function fakeDoc(opts: { request?: () => Promise<void>; fullscreenElement?: unknown } = {}) {
    const documentElement = { tag: "html", requestFullscreen: opts.request ? vi.fn(opts.request) : undefined };
    return { documentElement, fullscreenElement: opts.fullscreenElement ?? null };
  }

  it("fullscreens <html>, not the gallery section", () => {
    const doc = fakeDoc();
    expect(fullscreenTarget(doc)).toBe(doc.documentElement);
  });

  it("granted: requests on documentElement and reports real fullscreen", async () => {
    const doc = fakeDoc({ request: async () => {} });
    await expect(requestDisplayFullscreen(doc)).resolves.toBe(true);
    expect(doc.documentElement.requestFullscreen).toHaveBeenCalledTimes(1);
  });

  it("rejected: falls back to CSS display mode without throwing", async () => {
    const doc = fakeDoc({ request: async () => Promise.reject(new TypeError("Permissions check failed")) });
    await expect(requestDisplayFullscreen(doc)).resolves.toBe(false);
  });

  it("API missing or something else already fullscreen: CSS fallback, no request", async () => {
    await expect(requestDisplayFullscreen(fakeDoc())).resolves.toBe(false);
    const busy = fakeDoc({ request: async () => {}, fullscreenElement: {} });
    await expect(requestDisplayFullscreen(busy)).resolves.toBe(false);
    expect(busy.documentElement.requestFullscreen).not.toHaveBeenCalled();
  });

  it("fullscreenchange leaves display mode only when our real fullscreen ended", () => {
    expect(leavesDisplayOnFullscreenChange(null, true)).toBe(true);
    expect(leavesDisplayOnFullscreenChange({}, true)).toBe(false); // entering
    expect(leavesDisplayOnFullscreenChange(null, false)).toBe(false); // CSS fallback
  });

  it("Esc is two-step in display mode: hidden chrome shows first, then exits", () => {
    expect(escapeAction(true, true)).toBe("show"); // idle: bring chrome back, stay in display
    expect(escapeAction(true, false)).toBe("exit"); // chrome shown: leave display mode
    expect(escapeAction(false, false)).toBe("none");
    expect(escapeAction(false, true)).toBe("none");
  });

  it("idle chrome attribute only while in display mode", () => {
    expect(displayChromeAttrs(false, false)).toEqual({ display: null, idle: null });
    expect(displayChromeAttrs(false, true)).toEqual({ display: null, idle: null });
    expect(displayChromeAttrs(true, false)).toEqual({ display: "on", idle: null });
    expect(displayChromeAttrs(true, true)).toEqual({ display: "on", idle: "on" });
  });

  it("component uses the helpers, with no rAF or interval", () => {
    const client = read("../SlabGallery.tsx");
    expect(client).toContain("requestDisplayFullscreen(document)");
    expect(client).toContain("leavesDisplayOnFullscreenChange(");
    expect(client).toContain('addEventListener("fullscreenchange"');
    expect(client).toContain("escapeAction(display, idle)");
    expect(client).not.toMatch(/requestAnimationFrame|setInterval/);
  });

  it("idle display mode gives the hero more room (portrait 50vh, landscape too)", () => {
    const css = read("../../app/(app)/gallery/gallery.css");
    expect(css).toMatch(/\.sg\[data-idle\] \.sg-hero-img \{[^}]*height: max\(42vh, min\(50vh, calc\(100dvh - \d+px\)\)\)[^}]*max-height: 50vh/);
    const lg = css.slice(css.indexOf("/* Landscape: hero left"));
    expect(lg).toMatch(/\.sg\[data-idle\] \.sg-hero-img \{ height: clamp\(/);
  });
});

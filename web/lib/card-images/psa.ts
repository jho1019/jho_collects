// PSA cert scans, ONE card per call. Server-only by use (CLI script /
// server code with the service-role client); the token is read from
// PSA_API_TOKEN and never leaves the server.
//
// Calls exactly one PSA endpoint:
//   GET https://api.psacard.com/publicapi/cert/GetImagesByCertNumber/{cert}
//   Authorization: bearer <PSA_API_TOKEN>
// Never GetByCertNumber (card details come from Card Ladder). PSA does not
// publish rate limits (community reports ~100 calls/day on a free token);
// a 429 stops the pull. There is deliberately no bulk loop here.
//
// The image bytes are downloaded into the private card-images bucket — never
// hotlinked — and recorded as source='psa'. An owner upload is never
// updated or deleted. An existing PSA row for a side is left alone unless
// replacePsa is set (which replaces the PSA row only).
//
// No `import "server-only"`: the tsx CLI (scripts/psa-pull-one.ts) imports
// this outside Next, where that guard would throw. Nothing in a client
// component imports it.

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Side } from "./constants";
import { hasCert } from "./precedence";
import { ImageRejected, processImage, type HeicDecoder } from "./process";
import { storeProcessed } from "./store";

export const PSA_API_BASE = "https://api.psacard.com/publicapi";
export const psaImagesUrl = (cert: string) => `${PSA_API_BASE}/cert/GetImagesByCertNumber/${encodeURIComponent(cert)}`;

/** PSA scans can be larger than phone photos; still bounded. */
export const PSA_MAX_IMAGE_BYTES = 40 * 1024 * 1024;

export type PsaErrorCode =
  | "no_token" | "rate_limited" | "auth" | "http" | "bad_response" | "not_found"
  | "not_psa_slab" | "bad_image" | "store";

export class PsaError extends Error {
  constructor(public code: PsaErrorCode, message: string, public status?: number) {
    super(message);
  }
}

type Fetch = typeof fetch;

export function psaToken(env: Record<string, string | undefined> = process.env): string {
  const t = env.PSA_API_TOKEN?.trim();
  if (!t) {
    throw new PsaError("no_token", "PSA_API_TOKEN is not set. Generate a token at https://www.psacard.com/publicapi and put it in web/.env.local (server-only). No request was made.");
  }
  return t;
}

export type PsaImages = { front: string | null; back: string | null; count: number; rateLimitHeaders: Record<string, string> };

function field(o: Record<string, unknown>, name: string): unknown {
  const k = Object.keys(o).find((x) => x.toLowerCase() === name.toLowerCase());
  return k ? o[k] : undefined;
}

/** Parse the GetImagesByCertNumber body. Swagger only says `object`; in
 *  practice it is a list of { ImageURL, IsFrontImage }. A wrapper object
 *  holding that list is tolerated. An empty list (common for slabs graded
 *  before Oct 2021) means "no images", not an error. */
export function parsePsaImages(body: unknown): { front: string | null; back: string | null; count: number } {
  let list: unknown = body;
  if (list && typeof list === "object" && !Array.isArray(list)) {
    list = Object.values(list as Record<string, unknown>).find(Array.isArray) ?? [];
  }
  if (!Array.isArray(list)) throw new PsaError("bad_response", "PSA images response was not a list.");
  let front: string | null = null;
  let back: string | null = null;
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const url = field(item as Record<string, unknown>, "ImageURL");
    const isFront = field(item as Record<string, unknown>, "IsFrontImage");
    if (typeof url !== "string" || !url.startsWith("https://")) continue;
    if (isFront === true && !front) front = url;
    else if (isFront === false && !back) back = url;
  }
  return { front, back, count: list.length };
}

export async function fetchPsaImages(cert: string, o: { token: string; fetch?: Fetch }): Promise<PsaImages> {
  const f = o.fetch ?? fetch;
  const res = await f(psaImagesUrl(cert), {
    headers: { Authorization: `bearer ${o.token}`, Accept: "application/json" },
  });
  const rateLimitHeaders: Record<string, string> = {};
  res.headers.forEach((v, k) => { if (/rate|limit|retry/i.test(k)) rateLimitHeaders[k] = v; });
  if (res.status === 429) {
    throw new PsaError("rate_limited", `PSA rate limit hit (429)${res.headers.get("retry-after") ? `, retry after ${res.headers.get("retry-after")}` : ""}. Stopped.`, 429);
  }
  if (res.status === 401 || res.status === 403) throw new PsaError("auth", `PSA refused the token (${res.status}).`, res.status);
  if (res.status === 404) throw new PsaError("not_found", "PSA has no record of that cert number (404).", 404);
  if (!res.ok) throw new PsaError("http", `PSA returned HTTP ${res.status}.`, res.status);
  let body: unknown;
  try { body = await res.json(); } catch { throw new PsaError("bad_response", "PSA images response was not JSON."); }
  return { ...parsePsaImages(body), rateLimitHeaders };
}

/** Download one image. No Authorization header: the token is for
 *  api.psacard.com only and must not be sent to an image CDN. */
async function downloadImage(url: string, f: Fetch): Promise<Uint8Array> {
  const res = await f(url, { headers: { Accept: "image/*" } });
  if (!res.ok) throw new PsaError("http", `Image download returned HTTP ${res.status}.`, res.status);
  const len = Number(res.headers.get("content-length") ?? 0);
  if (len > PSA_MAX_IMAGE_BYTES) throw new PsaError("bad_image", `PSA image is ${len} bytes; limit ${PSA_MAX_IMAGE_BYTES}.`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.length > PSA_MAX_IMAGE_BYTES) throw new PsaError("bad_image", `PSA image is ${bytes.length} bytes; limit ${PSA_MAX_IMAGE_BYTES}.`);
  return bytes;
}

export type SideReport = {
  side: Side;
  outcome: "stored" | "replaced" | "kept_existing" | "no_image" | "skipped_by_option";
  path?: string;
  width?: number;
  height?: number;
  bytes?: number;
};

export type PullReport = {
  card_id: number;
  cert_number: string;
  called_psa: boolean;
  psa_image_count: number | null;
  rate_limit_headers: Record<string, string>;
  sides: SideReport[];
};

export type PullOptions = {
  cardId: number;
  /** Sides to persist. ['front'] for a one-image verification run. */
  sides?: Side[];
  /** Replace an existing PSA row (never an upload). Default false. */
  replacePsa?: boolean;
  /** Read the card and say what would happen; no PSA call, no writes. */
  dryRun?: boolean;
  token?: string;
  env?: Record<string, string | undefined>;
  fetch?: Fetch;
  decodeHeic?: HeicDecoder;
};

/**
 * Pull PSA scans for ONE card. `db` should be the service-role client (the
 * CLI has no signed-in user); user_id is taken from the card row and passed
 * explicitly to put_card_image.
 */
export async function pullPsaImagesForCard(db: SupabaseClient, o: PullOptions): Promise<PullReport> {
  // Token first: without it, nothing — not even the database — is called.
  const token = o.token ?? psaToken(o.env);
  const wanted: Side[] = o.sides?.length ? [...new Set(o.sides)] : ["front", "back"];

  const { data: card, error } = await db
    .from("cards")
    .select("id, user_id, cert_number, grader")
    .eq("id", o.cardId)
    .maybeSingle();
  if (error) throw new PsaError("store", `cards: ${error.message}`);
  if (!card) throw new PsaError("not_found", `Card ${o.cardId} not found.`);
  const c = card as { id: number; user_id: string; cert_number: string | null; grader: string | null };
  if (!hasCert(c)) throw new PsaError("not_psa_slab", `Card ${c.id} has no cert_number; raw cards use owner uploads only.`);
  if ((c.grader ?? "").trim().toUpperCase() !== "PSA") {
    throw new PsaError("not_psa_slab", `Card ${c.id} is graded by ${c.grader ?? "(none)"}, not PSA.`);
  }
  const cert = c.cert_number!.trim();
  if (!/^\d{1,20}$/.test(cert)) throw new PsaError("not_psa_slab", `Card ${c.id} cert_number is not a PSA cert number.`);

  const { data: existingRows, error: exErr } = await db
    .from("card_images")
    .select("side")
    .eq("card_id", c.id)
    .eq("source", "psa");
  if (exErr) throw new PsaError("store", `card_images: ${exErr.message}`);
  const existing = new Set(((existingRows ?? []) as { side: Side }[]).map((r) => r.side));

  const report: PullReport = {
    card_id: c.id, cert_number: cert, called_psa: false, psa_image_count: null, rate_limit_headers: {}, sides: [],
  };
  const todo: Side[] = [];
  for (const side of ["front", "back"] as const) {
    if (!wanted.includes(side)) report.sides.push({ side, outcome: "skipped_by_option" });
    else if (existing.has(side) && !o.replacePsa) report.sides.push({ side, outcome: "kept_existing" });
    else todo.push(side);
  }
  // Nothing to fetch, or a dry run: do not spend a PSA call.
  if (!todo.length || o.dryRun) return report;

  const f = o.fetch ?? fetch;
  const imgs = await fetchPsaImages(cert, { token, fetch: f });
  report.called_psa = true;
  report.psa_image_count = imgs.count;
  report.rate_limit_headers = imgs.rateLimitHeaders;

  for (const side of todo) {
    const url = side === "front" ? imgs.front : imgs.back;
    if (!url) { report.sides.push({ side, outcome: "no_image" }); continue; }
    const bytes = await downloadImage(url, f);
    let image;
    try {
      image = await processImage(bytes, { maxBytes: PSA_MAX_IMAGE_BYTES, decodeHeic: o.decodeHeic });
    } catch (e) {
      if (e instanceof ImageRejected) throw new PsaError("bad_image", `PSA ${side} image: ${e.message}`);
      throw e;
    }
    const put = await storeProcessed(db, {
      userId: c.user_id, cardId: c.id, side, source: "psa", image,
      filename: url.split("?")[0].split("/").pop()?.slice(0, 255) ?? null,
      replace: !!o.replacePsa, passUserId: true,
    });
    if (!put.ok) throw new PsaError("store", put.error);
    report.sides.push({
      side,
      outcome: !put.value.written ? "kept_existing" : put.value.replaced ? "replaced" : "stored",
      path: put.value.written ? put.value.paths.storage_path : undefined,
      width: image.width, height: image.height, bytes: image.original.length,
    });
  }
  report.sides.sort((a, b) => (a.side === "front" ? -1 : 1) - (b.side === "front" ? -1 : 1));
  return report;
}

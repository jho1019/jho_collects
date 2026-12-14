import sharp from "sharp";
import type { SupabaseClient } from "@supabase/supabase-js";
import { fakeSupabase, type Row } from "@/lib/ebay-api/__tests__/fake-supabase";

// Test images made with sharp (no binary fixtures in the repo) and a fake
// Supabase client: the existing PostgREST fake plus Storage and the two
// 033 RPCs, emulated over the in-memory card_images table.

export const GPS_EXIF = {
  IFD0: { Make: "Apple", Model: "iPhone", Copyright: "owner" },
  IFD3: { GPSLatitudeRef: "N", GPSLatitude: "37/1 46/1 30/1", GPSLongitudeRef: "W", GPSLongitude: "122/1 25/1 10/1" },
};

type Kind = "jpeg" | "png" | "webp";
export async function makeImage(
  kind: Kind,
  o: { width?: number; height?: number; exif?: boolean; orientation?: number } = {},
): Promise<Uint8Array> {
  let s = sharp({
    create: { width: o.width ?? 700, height: o.height ?? 980, channels: 3, background: { r: 200, g: 30, b: 60 } },
  });
  if (o.exif) s = s.withExif(GPS_EXIF);
  if (o.orientation) s = s.withMetadata({ orientation: o.orientation });
  const out = kind === "jpeg" ? s.jpeg({ quality: 90 }) : kind === "png" ? s.png() : s.webp();
  return new Uint8Array(await out.toBuffer());
}

/** A file whose bytes start like an iPhone HEIC (ftyp heic). */
export function heicHeader(extra = 64): Uint8Array {
  const b = new Uint8Array(24 + extra);
  b.set([0, 0, 0, 24], 0);
  b.set(new TextEncoder().encode("ftypheic"), 4);
  b.set(new TextEncoder().encode("\0\0\0\0mif1heic"), 12);
  return b;
}

export type FakeDb = ReturnType<typeof fakeDb>;

export function fakeDb(init: { cards?: Row[]; card_images?: Row[]; objects?: Record<string, Uint8Array> } = {}) {
  const base = fakeSupabase({ cards: init.cards ?? [], card_images: init.card_images ?? [] });
  const objects = new Map<string, Uint8Array>(Object.entries(init.objects ?? {}));
  const log: { op: string; args: unknown }[] = [];
  const fail: { upload?: (path: string) => boolean; rpc?: string } = {};
  let nextImageId = 500;

  const bucket = {
    createSignedUploadUrl: async (path: string) => {
      log.push({ op: "createSignedUploadUrl", args: path });
      return { data: { path, token: "tok", signedUrl: `https://storage.test/upload/${path}?token=tok` }, error: null };
    },
    download: async (path: string) => {
      log.push({ op: "download", args: path });
      const b = objects.get(path);
      return b ? { data: new Blob([b as BlobPart]), error: null } : { data: null, error: { message: "Object not found" } };
    },
    upload: async (path: string, bytes: Uint8Array, opts: unknown) => {
      log.push({ op: "upload", args: { path, opts } });
      if (fail.upload?.(path)) return { data: null, error: { message: "boom" } };
      if (objects.has(path)) return { data: null, error: { message: "The resource already exists" } };
      objects.set(path, bytes);
      return { data: { path }, error: null };
    },
    remove: async (paths: string[]) => {
      log.push({ op: "remove", args: paths });
      for (const p of paths) objects.delete(p);
      return { data: [], error: null };
    },
    createSignedUrls: async (paths: string[]) => ({
      data: paths.map((p) => ({ path: p, signedUrl: `https://storage.test/sign/${p}`, error: null })),
      error: null,
    }),
  };

  const images = () => base.tables.card_images as Row[];

  const rpc = async (fn: string, args: Record<string, unknown>) => {
    log.push({ op: `rpc:${fn}`, args });
    if (fail.rpc === fn) return { data: null, error: { message: "rpc failed" } };
    if (fn === "put_card_image") {
      const hit = images().find((r) => r.card_id === args.p_card_id && r.side === args.p_side && r.source === args.p_source);
      const fields = {
        storage_path: args.p_storage_path, thumb_path: args.p_thumb_path, preview_path: args.p_preview_path,
        ebay_path: args.p_ebay_path, width: args.p_width, height: args.p_height, bytes: args.p_bytes,
        mime: args.p_mime, sha256: args.p_sha256, original_filename: args.p_original_filename,
      };
      if (hit) {
        if (args.p_replace === false) {
          return { data: [{ id: hit.id, replaced: false, written: false, old_storage_path: null, old_thumb_path: null, old_preview_path: null, old_ebay_path: null }], error: null };
        }
        const old = { ...hit };
        Object.assign(hit, fields);
        return { data: [{ id: hit.id, replaced: true, written: true, old_storage_path: old.storage_path, old_thumb_path: old.thumb_path, old_preview_path: old.preview_path, old_ebay_path: old.ebay_path }], error: null };
      }
      const row = { id: nextImageId++, user_id: args.p_user_id ?? "session-user", card_id: args.p_card_id, side: args.p_side, source: args.p_source, ...fields };
      images().push(row);
      return { data: [{ id: row.id, replaced: false, written: true, old_storage_path: null, old_thumb_path: null, old_preview_path: null, old_ebay_path: null }], error: null };
    }
    if (fn === "swap_card_image_sides") {
      const rows = images().filter((r) => r.card_id === args.p_card_id && r.source === "upload");
      for (const r of rows) r.side = r.side === "front" ? "back" : "front";
      return { data: rows.length, error: null };
    }
    return { data: null, error: { message: `rpc ${fn} not faked` } };
  };

  const db = Object.assign(base.db as unknown as Record<string, unknown>, {
    rpc,
    storage: { from: () => bucket },
  }) as unknown as SupabaseClient;

  return { db, tables: base.tables, writes: base.writes, objects, log, fail, images };
}

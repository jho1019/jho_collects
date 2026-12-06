import sharp from "sharp";
import type { SupabaseClient } from "@supabase/supabase-js";
import { fakeSupabase, type Row } from "@/lib/ebay-api/__tests__/fake-supabase";

// Test images made with sharp (no binary fixtures in the repo) and a fake
// Supabase client: the existing PostgREST fake plus Storage and the 034
// put_sealed_image RPC, emulated over the in-memory sealed_images table.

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
    create: { width: o.width ?? 800, height: o.height ?? 1000, channels: 3, background: { r: 200, g: 30, b: 60 } },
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

export function fakeDb(init: { sealed_products?: Row[]; sealed_images?: Row[]; objects?: Record<string, Uint8Array> } = {}) {
  const base = fakeSupabase({ sealed_products: init.sealed_products ?? [], sealed_images: init.sealed_images ?? [] });
  const objects = new Map<string, Uint8Array>(Object.entries(init.objects ?? {}));
  const log: { op: string; args: unknown }[] = [];
  const fail: { upload?: (path: string) => boolean; rpc?: string; remove?: boolean } = {};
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
      if (fail.remove) return { data: null, error: { message: "storage down" } };
      for (const p of paths) objects.delete(p);
      return { data: [], error: null };
    },
    createSignedUrls: async (paths: string[], ttl: number) => {
      log.push({ op: "createSignedUrls", args: { paths, ttl } });
      return { data: paths.map((p) => ({ path: p, signedUrl: `https://storage.test/sign/${p}`, error: null })), error: null };
    },
  };

  const images = () => base.tables.sealed_images as Row[];

  const rpc = async (fn: string, args: Record<string, unknown>) => {
    log.push({ op: `rpc:${fn}`, args });
    if (fail.rpc === fn) return { data: null, error: { message: "rpc failed" } };
    if (fn === "put_sealed_image") {
      const key = String(args.p_product_key);
      const hit = images().find((r) => r.product_key === key && r.source === args.p_source);
      const fields = {
        storage_path: args.p_storage_path, thumb_path: args.p_thumb_path, width: args.p_width, height: args.p_height,
        bytes: args.p_bytes, sha256: args.p_sha256, source_url: args.p_source_url, original_filename: args.p_original_filename,
      };
      if (hit) {
        const old = { ...hit };
        Object.assign(hit, fields);
        return { data: [{ id: hit.id, replaced: true, old_storage_path: old.storage_path, old_thumb_path: old.thumb_path }], error: null };
      }
      const row = { id: nextImageId++, product_key: key, source: args.p_source, ...fields };
      images().push(row);
      return { data: [{ id: row.id, replaced: false, old_storage_path: null, old_thumb_path: null }], error: null };
    }
    return { data: null, error: { message: `rpc ${fn} not faked` } };
  };

  const db = Object.assign(base.db as unknown as Record<string, unknown>, {
    rpc,
    storage: { from: () => bucket },
  }) as unknown as SupabaseClient;

  return { db, tables: base.tables, writes: base.writes, objects, log, fail, images };
}

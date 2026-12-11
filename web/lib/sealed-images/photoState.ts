// Sealed product photo UI state (Daisy's sealed photos spec, Dec 5 2026).
// Pure and client-safe: no I/O, no DOM. components/SealedPhoto.tsx renders
// it; components/SealedEditor.tsx drives it. See docs/sealed-products.md
// "Photos" (UI).
//
// The data layer resolves ONE image per Sealed-tab group (precedence.ts). The
// drawer needs a little more: whether a stock image exists behind an owner
// upload (the Remove confirm says what shows next) and behind a hidden lot
// ("Show stock image" undoes the hide). SealedGroupPhoto carries both.

import { BAD_TYPE_OR_SIZE, MAX_UPLOAD_BYTES, type DisplayImage } from "./constants";
import { sealedProductKey } from "./key";

export type ImageUrls = { thumbUrl: string; mainUrl: string };

/** One Sealed-tab group's photos, as page.tsx passes them down (plain JSON). */
export type SealedGroupPhoto = {
  /** What the group shows (precedence.ts): upload, else stock unless hidden. */
  shown: DisplayImage | null;
  /** The product's owner upload, if any. */
  upload: ImageUrls | null;
  /** The product's stock image, if any (shown or not). */
  stock: ImageUrls | null;
  /** Every unit of the group has hide_stock_image. */
  hidden: boolean;
  /** The product key the group's photo is read from. */
  productKey: string;
};

/** groupKey (lot_id, else unit-{id}) → photos. */
export type SealedPhotoMap = Record<string, SealedGroupPhoto>;

/** What the group shows, recomputed from the parts (same rule as precedence.ts). */
export function shownImage(p: Pick<SealedGroupPhoto, "upload" | "stock" | "hidden">): DisplayImage | null {
  if (p.upload) return { source: "upload", ...p.upload };
  if (p.stock && !p.hidden) return { source: "stock", ...p.stock };
  return null;
}

/**
 * ADD: the current image of an EXISTING product whose key matches the typed
 * name, from the already-loaded map. A new lot never hides stock, so this is
 * the upload, else the stock image. null = no such product (or no photo).
 */
export function photoForName(map: SealedPhotoMap, name: string): { upload: ImageUrls | null; stock: ImageUrls | null } | null {
  const key = sealedProductKey(name);
  if (!key) return null;
  let upload: ImageUrls | null = null;
  let stock: ImageUrls | null = null;
  let found = false;
  for (const g of Object.values(map)) {
    if (g.productKey !== key) continue;
    found = true;
    upload ??= g.upload;
    stock ??= g.stock;
  }
  return found ? { upload, stock } : null;
}

// ------------------------------------------------------------ file check
export const PHOTO_ACCEPT = "image/*";

const MIME_BY_EXT: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  heic: "image/heic",
  heif: "image/heif",
};
const OK_MIME = new Set(Object.values(MIME_BY_EXT));

export type FileCheck = { ok: true; contentType: string } | { ok: false; error: string };

/**
 * Client-side gate before any upload: JPG / PNG / WEBP / HEIC(F), 1 byte to
 * 15 MB. The browser's type is used when it is one of those; HEIC often
 * arrives with an empty type, so the extension decides then. The server
 * still sniffs the bytes (validate.ts) — this only saves a pointless upload.
 */
export function checkPhotoFile(f: { name: string; type: string; size: number }): FileCheck {
  if (!(f.size > 0) || f.size > MAX_UPLOAD_BYTES) return { ok: false, error: BAD_TYPE_OR_SIZE };
  const type = f.type.toLowerCase();
  if (OK_MIME.has(type)) return { ok: true, contentType: type };
  if (type === "image/jpg") return { ok: true, contentType: "image/jpeg" };
  const ext = /\.([a-z0-9]+)$/i.exec(f.name)?.[1]?.toLowerCase() ?? "";
  if ((type === "" || type === "application/octet-stream") && MIME_BY_EXT[ext]) return { ok: true, contentType: MIME_BY_EXT[ext] };
  return { ok: false, error: BAD_TYPE_OR_SIZE };
}

// ----------------------------------------------------------- the block
export type PhotoJob =
  | { status: "uploading"; progress: number; preview: string | null }
  | { status: "error"; preview: string | null; message: string; retry: boolean }
  /** Bad type / size, caught before upload: message only, no preview. */
  | { status: "invalid"; message: string }
  /** Hide / show / remove in flight. */
  | { status: "busy" };

export type PhotoState = {
  upload: ImageUrls | null;
  stock: ImageUrls | null;
  hidden: boolean;
  /** ADD: the file held until Save (its object URL). */
  local: string | null;
  job: PhotoJob | null;
  confirmRemove: boolean;
  /** Brief mint check after a save. */
  justSaved: boolean;
};

export function initialPhotoState(p?: Partial<Pick<SealedGroupPhoto, "upload" | "stock" | "hidden">> | null): PhotoState {
  return {
    upload: p?.upload ?? null,
    stock: p?.stock ?? null,
    hidden: p?.hidden ?? false,
    local: null,
    job: null,
    confirmRemove: false,
    justSaved: false,
  };
}

export type PhotoAction =
  /** ADD: the product name now matches this existing product (or none). */
  | { type: "product"; upload: ImageUrls | null; stock: ImageUrls | null }
  /** ADD: hold a file until Save. */
  | { type: "hold"; preview: string }
  | { type: "invalid"; message: string }
  | { type: "start"; preview: string | null }
  | { type: "progress"; progress: number }
  | { type: "saved"; upload: ImageUrls }
  | { type: "failed"; message: string; retry: boolean; preview?: string | null }
  | { type: "askRemove"; open: boolean }
  | { type: "busy" }
  | { type: "removed" }
  /** ADD: drop the held file (Remove on it, or the add went through). */
  | { type: "unhold" }
  | { type: "hidden"; hidden: boolean }
  /** A hide / show / remove failed: back to idle, message shown in place. */
  | { type: "opFailed"; message: string }
  | { type: "settled" };

export function photoReducer(s: PhotoState, a: PhotoAction): PhotoState {
  switch (a.type) {
    case "product":
      return { ...s, upload: a.upload, stock: a.stock, hidden: false };
    case "hold":
      return { ...s, local: a.preview, job: null, confirmRemove: false };
    case "invalid":
      return { ...s, job: { status: "invalid", message: a.message }, confirmRemove: false };
    case "start":
      return { ...s, job: { status: "uploading", progress: 0, preview: a.preview }, confirmRemove: false, justSaved: false };
    case "progress":
      if (s.job?.status !== "uploading") return s;
      return { ...s, job: { ...s.job, progress: Math.max(s.job.progress, Math.min(1, Math.max(0, a.progress))) } };
    case "saved":
      return { ...s, upload: a.upload, local: null, job: null, confirmRemove: false, justSaved: true };
    case "failed": {
      const preview = a.preview !== undefined ? a.preview : s.job && "preview" in s.job ? s.job.preview : s.local;
      return { ...s, job: { status: "error", preview, message: a.message, retry: a.retry } };
    }
    case "askRemove":
      return { ...s, confirmRemove: a.open, job: s.job?.status === "invalid" ? null : s.job };
    case "busy":
      return { ...s, job: { status: "busy" }, confirmRemove: false };
    case "removed":
      return { ...s, upload: null, job: null, confirmRemove: false, justSaved: false };
    case "unhold":
      return { ...s, local: null, confirmRemove: false };
    case "hidden":
      return { ...s, hidden: a.hidden, job: null };
    case "opFailed":
      return { ...s, job: { status: "invalid", message: a.message } };
    case "settled":
      return { ...s, justSaved: false };
  }
}

export type PhotoKind = "owner" | "stock" | "none";
export const SOURCE_LABEL: Record<PhotoKind, string> = { owner: "YOUR PHOTO", stock: "STOCK IMAGE", none: "NO PHOTO" };

export type PhotoView = {
  kind: PhotoKind;
  label: string;
  /** Tile image (main URL or the local preview); null = empty well. */
  src: string | null;
  /** The tile shows an upload in progress / failed. */
  uploading: number | null;
  failed: { message: string; retry: boolean } | null;
  /** Bad file / failed op message (no preview). */
  notice: string | null;
  primary: "Upload your own" | "Replace";
  canRemove: boolean;
  /** The inline Remove confirm is open. */
  confirming: boolean;
  removeConfirm: string;
  /** Stock link: hide it, show it again, or none. */
  stockLink: "hide" | "show" | null;
  busy: boolean;
};

/**
 * What the drawer's photo block shows. `add` = ADD mode: the matched
 * product's image is read-only (no Remove, no stock link) and a held file
 * shows as YOUR PHOTO.
 */
export function photoView(s: PhotoState, opts: { add: boolean }): PhotoView {
  const job = s.job;
  const localOwner = opts.add && s.local != null;
  const kind: PhotoKind = localOwner || s.upload ? "owner" : s.stock && !s.hidden ? "stock" : "none";
  const persisted = localOwner ? s.local : kind === "owner" ? s.upload!.mainUrl : kind === "stock" ? s.stock!.mainUrl : null;
  const uploading = job?.status === "uploading" ? job.progress : null;
  const failed = job?.status === "error" ? { message: job.message, retry: job.retry } : null;
  const jobPreview = job && (job.status === "uploading" || job.status === "error") ? job.preview : null;
  const labelKind: PhotoKind = uploading != null ? "owner" : kind;
  return {
    kind,
    label: SOURCE_LABEL[labelKind],
    src: uploading != null || failed ? (jobPreview ?? persisted) : persisted,
    uploading,
    failed,
    notice: job?.status === "invalid" ? job.message : null,
    primary: kind === "owner" ? "Replace" : "Upload your own",
    canRemove: kind === "owner" && (localOwner || !opts.add),
    confirming: s.confirmRemove,
    removeConfirm: `Remove your photo? ${s.stock && !s.hidden ? "The stock image will show instead." : "No photo will show."}`,
    stockLink: opts.add || s.upload || !s.stock ? null : s.hidden ? "show" : "hide",
    busy: job?.status === "busy" || uploading != null,
  };
}

// ------------------------------------------------- ADD: deferred upload
export type AddPhotoPlan =
  /** No file held: the normal "Added N units" toast and close. */
  | { upload: false }
  /** Upload the held file to this product, now that its units exist. */
  | { upload: true; productName: string };

/** After createSealed: upload the held file only when the units exist. */
export function planAddPhoto(o: { created: boolean; hasFile: boolean; productName: string }): AddPhotoPlan {
  if (!o.created || !o.hasFile || sealedProductKey(o.productName) === "") return { upload: false };
  return { upload: true, productName: o.productName };
}

export type AddPhotoOutcome = { toast: string; reopenLot: boolean };

/** Upload / Replace only. */
export const PHOTO_SAVED = "Photo saved";
/** Remove (after the inline confirm) of a persisted owner upload. */
export const PHOTO_REMOVED = "Photo removed";
/** "Wrong box? Hide stock image". */
export const STOCK_HIDDEN = "Stock image hidden";
/** "Show stock image" (undoes the hide). */
export const STOCK_RESTORED = "Stock image restored";

export type PhotoOp = "upload" | "remove" | "hide" | "show";

/** The toast for a photo action that succeeded on the server. */
export function photoOpToast(op: PhotoOp): string {
  switch (op) {
    case "upload":
      return PHOTO_SAVED;
    case "remove":
      return PHOTO_REMOVED;
    case "hide":
      return STOCK_HIDDEN;
    case "show":
      return STOCK_RESTORED;
  }
}

export const ADD_PHOTO_FAILED = "Units added. Photo didn't upload.";

/**
 * The toast and what happens next once the add (and the photo, if any)
 * settled. A failed photo never undoes the units: they stay, and the drawer
 * re-opens as LOT EDIT on the photo block with Retry.
 */
export function addPhotoOutcome(o: { addedToast: string; photo: "none" | "saved" | "failed" }): AddPhotoOutcome {
  return o.photo === "failed" ? { toast: ADD_PHOTO_FAILED, reopenLot: true } : { toast: o.addedToast, reopenLot: false };
}

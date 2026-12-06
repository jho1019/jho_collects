// Browser side of a sealed photo upload (docs/sealed-products.md "Photos"):
// POST /api/sealed-images/sign → PUT the raw file to the signed Storage URL
// with XMLHttpRequest (fetch has no upload progress) → POST
// /api/sealed-images/finalize. The file never passes through a JSON route.
// Client-only (XMLHttpRequest); no secrets: the signed URL carries its own
// one-time token.

import type { DisplayImage } from "./constants";
import { checkPhotoFile } from "./photoState";

export type UploadResult =
  | { ok: true; image: DisplayImage | null }
  | {
      ok: false;
      message: string;
      /** false = the file itself was refused; Retry can't help. */
      retry: boolean;
      /** Set once the raw file is in Storage: a retry only re-runs finalize. */
      incomingPath?: string;
    };

const UPLOAD_FAILED = "Upload failed";

async function postJson(url: string, body: unknown): Promise<{ status: number; data: Record<string, unknown> }> {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, data };
}

function put(url: string, file: Blob, contentType: string, onProgress: (p: number) => void): Promise<boolean> {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    xhr.setRequestHeader("content-type", contentType);
    xhr.setRequestHeader("cache-control", "max-age=3600");
    xhr.setRequestHeader("x-upsert", "false");
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && e.total > 0) onProgress(e.loaded / e.total);
    };
    xhr.onload = () => resolve(xhr.status >= 200 && xhr.status < 300);
    xhr.onerror = () => resolve(false);
    xhr.onabort = () => resolve(false);
    xhr.send(file);
  });
}

/**
 * Upload `file` as the product's owner photo. `productName` is keyed
 * server-side (sealedProductKey). Progress is 0..1 over the PUT; finalize
 * (resize, store) runs at 100%.
 */
export async function uploadSealedPhoto(
  file: File,
  productName: string,
  onProgress: (p: number) => void,
  resume?: { incomingPath?: string },
): Promise<UploadResult> {
  const check = checkPhotoFile(file);
  if (!check.ok) return { ok: false, message: check.error, retry: false };
  try {
    let incomingPath = resume?.incomingPath;
    if (!incomingPath) {
      const s = await postJson("/api/sealed-images/sign", {});
      const signedUrl = typeof s.data.signedUrl === "string" ? s.data.signedUrl : null;
      const path = typeof s.data.path === "string" ? s.data.path : null;
      if (s.status !== 200 || !signedUrl || !path) return { ok: false, message: UPLOAD_FAILED, retry: true };
      if (!(await put(signedUrl, file, check.contentType, onProgress))) return { ok: false, message: UPLOAD_FAILED, retry: true };
      incomingPath = path;
    }
    onProgress(1);
    const f = await postJson("/api/sealed-images/finalize", { incomingPath, productName, filename: file.name });
    if (f.status === 200) return { ok: true, image: (f.data.image as DisplayImage | null) ?? null };
    // The file was refused (type, size, too small): drop it, no retry.
    if (f.status === 413 || f.status === 415 || f.status === 422) {
      return { ok: false, message: typeof f.data.error === "string" ? f.data.error : UPLOAD_FAILED, retry: false };
    }
    // Incoming object gone: start over from sign on retry.
    if (f.data.code === "incoming_missing") return { ok: false, message: UPLOAD_FAILED, retry: true };
    return { ok: false, message: UPLOAD_FAILED, retry: true, incomingPath };
  } catch {
    return { ok: false, message: UPLOAD_FAILED, retry: true };
  }
}

export async function removeSealedPhoto(productKey: string): Promise<boolean> {
  try {
    return (await postJson("/api/sealed-images/remove", { productKey })).status === 200;
  } catch {
    return false;
  }
}

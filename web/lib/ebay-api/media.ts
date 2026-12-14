import type { EbayEnvironment } from "./config";
import { ApiError } from "./errors";
import { parseResponse, type FetchLike } from "./http";

// Commerce Media API — upload a listing photo to eBay Picture Services from
// bytes (the card-images bucket stays private; no URL is handed to eBay).
//
//   POST https://apim.ebay.com/commerce/media/v1_beta/image/create_image_from_file
//        multipart/form-data, one part named "image"
//   -> 201 {imageUrl, expirationDate} and a Location header (…/image/{id})
//
// UNVERIFIED AGAINST LIVE eBAY: the host (apim.*), the part name and the
// response shape are from eBay's published docs, not a live call. If the body
// lacks imageUrl, the Location resource is read (GET …/image/{id}) for it.
// Needs the sell.inventory user scope. Called only by the create executor.

export const MEDIA_BASE: Record<EbayEnvironment, string> = {
  production: "https://apim.ebay.com",
  sandbox: "https://apim.sandbox.ebay.com",
};
export const CREATE_IMAGE_FROM_FILE_PATH = "/commerce/media/v1_beta/image/create_image_from_file";

export interface MediaClientOptions {
  base: string;
  fetch: FetchLike;
  token: () => Promise<string>;
  timeoutMs?: number;
}

export interface UploadedImage {
  imageUrl: string;
  expiresAt: string | null;
}

export async function createImageFromFile(
  o: MediaClientOptions,
  img: { bytes: Uint8Array; mime: string; filename: string },
): Promise<UploadedImage> {
  const form = new FormData();
  form.append("image", new Blob([img.bytes as Uint8Array<ArrayBuffer>], { type: img.mime }), img.filename);
  const call = async (method: string, url: string, body?: FormData) => {
    try {
      return await o.fetch(url, {
        method,
        headers: { authorization: `Bearer ${await o.token()}`, accept: "application/json" },
        body,
        signal: AbortSignal.timeout(o.timeoutMs ?? 60_000),
      });
    } catch {
      throw new ApiError(502, "ebay_unreachable", "upload image: eBay Media API unreachable");
    }
  };
  const res = await call("POST", `${o.base}${CREATE_IMAGE_FROM_FILE_PATH}`, form);
  const location = res.headers.get("location");
  const body = await parseResponse<{ imageUrl?: string; expirationDate?: string } | undefined>(res, "upload image");
  let imageUrl = body?.imageUrl;
  let expiresAt = body?.expirationDate ?? null;
  if (!imageUrl && location && location.startsWith(`${o.base}/`)) {
    const got = await parseResponse<{ imageUrl?: string; expirationDate?: string }>(await call("GET", location), "get image");
    imageUrl = got?.imageUrl;
    expiresAt = got?.expirationDate ?? expiresAt;
  }
  if (!imageUrl || !/^https:\/\//.test(imageUrl)) {
    throw new ApiError(502, "ebay_bad_response", "upload image: eBay returned no image URL");
  }
  return { imageUrl, expiresAt };
}

# Card photos (schema 033)

Front/back photos of owned cards. Plan: approved 2026-12-01. UI spec:
Daisy's card-photos spec (list thumb is built; the editor photo block,
hover, lightbox, drop zone, ⋯ menu and "No photo" filter are Phase C).

**033 is not applied in prod.** Until it is, `/inventory` shows empty
thumbs and the routes below fail. See `docs/schema-migrations.md`.

## Where things live

| What | Where |
|---|---|
| Rows | `card_images` — one per (card, side, source); `source` is `upload` or `psa` |
| Bytes | private `card-images` bucket, `<user_id>/cards/<card_id>/<side>/…` |
| Precedence (SQL) | view `card_primary_images` |
| Precedence (app) | `web/lib/card-images/precedence.ts` |
| Upload routes | `web/app/api/card-images/{sign,finalize,remove,swap}` |
| Processing | `web/lib/card-images/process.ts` (sharp + heic-decode) |
| eBay helper | `web/lib/card-images/listing.ts` |
| PSA pull | `web/lib/card-images/psa.ts`, `web/scripts/psa-pull-one.ts` |

## Which image is used

Per side: the owner upload if there is one, else the PSA scan (only while the
card has a `cert_number`), else the side is missing. For slabs the PSA scan
is the default. An upload overrides it for that side only. A missing front
blocks an eBay publish; a missing back is a warning.

## Upload flow (browser)

All calls use the signed-in session cookie. The service-role key is never
involved, and no file goes through a server action or route body (JSON bodies
over 4 KB are refused).

1. Check the file in the browser: JPEG, PNG, HEIC/HEIF or WEBP, 15 MB or less.
   Otherwise show "Use JPG, PNG, HEIC or WEBP under 15 MB".
2. `POST /api/card-images/sign` with
   `{ card_id, side: "front"|"back", mime, bytes, filename }`. It returns
   `{ path, token, signed_url }` for
   `<user_id>/cards/<card_id>/<side>/inbox/<uuid>.<ext>`.
3. Upload the file straight to Storage:
   `supabase.storage.from("card-images").uploadToSignedUrl(path, token, file)`
   (browser client, anon key). Use an XHR `PUT` to `signed_url` instead if you
   need upload progress.
4. `POST /api/card-images/finalize` with `{ card_id, side, inbox_path: path,
   filename }`. The server:
   - checks the magic bytes;
   - converts HEIC/HEIF to JPEG q92 (libheif wasm, because Vercel's sharp has
     no HEVC);
   - bakes in the EXIF orientation;
   - drops EXIF/GPS/XMP;
   - keeps JPEG/PNG/WEBP pixels as uploaded (it re-encodes only when there is
     a rotation to bake);
   - refuses images whose longest side is under 500 px;
   - writes a 224×314 and a 480×672 WebP;
   - writes a `_ebay.jpg` only when the original is over 12 MB or
     width + height > 15000;
   - saves the `upload` row, deletes the replaced objects and the inbox.

   It returns signed thumb, preview and original URLs (1 hour).
   - Bad type or size → 415/413 and the inbox is deleted. Too small → 422.
   - Storage or database failure → 5xx and the **inbox is kept**, so Retry can
     call finalize again without re-uploading.

Replace means running sign + finalize again on a side that already has a
photo. `replaced: true` in the response confirms it. The PSA row on that side
is not touched.

- `POST /api/card-images/remove` `{ card_id, side }` deletes the upload for
  that side. A slab then falls back to its PSA scan.
- `POST /api/card-images/swap` `{ card_id }` swaps the upload sides. A lone
  front becomes a back. PSA rows are untouched.

Front and back can finalize at the same time. None of this is tied to the
card editor's Save button.

## PSA scans — one card at a time

```
cd web
npx tsx scripts/psa-pull-one.ts --card-id 104 --dry-run      # reads the card, no PSA call
npx tsx scripts/psa-pull-one.ts --card-id 104 --front-only   # one call, one image
```

- **Token and env.** Needs `PSA_API_TOKEN` (server-only) plus the Supabase URL
  and service-role key, read from `web/.env.local`. With no token it stops
  before any network call.
- **Local only by default.** It refuses a non-local Supabase URL unless
  `--allow-remote` is passed.
- **One PSA call per run.** It makes one `GetImagesByCertNumber` call
  (`Authorization: bearer …`) and never calls `GetByCertNumber`.
- **Image storage.** It downloads the images into the bucket (no hotlinking)
  and does not send the token to the image host.
- **Existing rows.** It keeps an existing PSA row unless `--replace-psa` is
  given, and never touches uploads.
- **Rate limits.** 429 stops the run. PSA does not publish its limits, so the
  report prints any rate-limit headers the response carries.
- **Card checks.** It refuses raw cards and non-PSA slabs.

There is no bulk mode. A routine for the remaining slabs is separate, later
work.

## Phase 2 (eBay listing executor)

```ts
const imgs = await listingImagesForCard(createAdminClient(), cardId);
if (!imgs.publishable) throw …;                    // no front
const bytes = await listingImageBytes(db, imgs.front!);
// → Media API createImageFromFile (multipart), EPS URLs front first, then back.
```

Do not use `createImageFromUrl` with signed URLs, or Trading
`UploadSiteHostedPictures`, which was decommissioned on 2026-09-30.

// Magic-byte sniffing and lossless metadata stripping for card photos.
//
// Originals that are already JPEG / PNG / WEBP are stored as uploaded — the
// pixels are never recompressed. What we must not store is EXIF (GPS,
// device serials), XMP and comments. Those live in their own container
// segments, so they can be dropped at the byte level without touching the
// image data. Pure: no sharp, no I/O.

export type SniffedType = "jpeg" | "png" | "webp" | "heic";

export const SNIFFED_MIME: Record<Exclude<SniffedType, "heic">, string> = {
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
};
export const SNIFFED_EXT: Record<Exclude<SniffedType, "heic">, string> = { jpeg: "jpg", png: "png", webp: "webp" };

const ascii = (b: Uint8Array, at: number, len: number) => String.fromCharCode(...b.subarray(at, at + len));

// ISO-BMFF brands that are HEVC-coded HEIF (what iPhones write). AVIF
// brands are deliberately absent: Daisy's list is JPG/PNG/HEIC/WEBP.
const HEIC_BRANDS = new Set(["heic", "heix", "hevc", "hevx", "heim", "heis", "hevm", "hevs", "mif1", "msf1"]);

/** Identify the file by its bytes. Content-Type is never trusted. */
export function sniffImageType(b: Uint8Array): SniffedType | null {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg";
  if (b.length >= 8 && b[0] === 0x89 && ascii(b, 1, 3) === "PNG" && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return "png";
  if (b.length >= 12 && ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WEBP") return "webp";
  if (b.length >= 12 && ascii(b, 4, 4) === "ftyp") {
    const major = ascii(b, 8, 4);
    if (major === "avif" || major === "avis") return null;
    if (HEIC_BRANDS.has(major)) return "heic";
    // mif1 files list their real codec in the compatible brands.
    const boxLen = (b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3];
    for (let i = 16; i + 4 <= Math.min(boxLen, b.length); i += 4) {
      const brand = ascii(b, i, 4);
      if (brand === "heic" || brand === "heix" || brand === "hevc") return "heic";
    }
  }
  return null;
}

export class MalformedImage extends Error {}

// ------------------------------------------------------------------- JPEG
// Keep: APP0 (JFIF), APP2 ICC_PROFILE, APP14 (Adobe colour transform), and
// every non-APP segment. Drop: APP1 (EXIF / XMP), other APP2 (MPF), APP3–13,
// APP15, COM, and anything after EOI (iPhone MPF secondary images, which
// carry their own EXIF).
export function stripJpegMetadata(b: Uint8Array): Uint8Array {
  const out: Uint8Array[] = [b.subarray(0, 2)];
  let i = 2;
  while (i < b.length) {
    if (b[i] !== 0xff) throw new MalformedImage("JPEG: expected a marker");
    let m = b[i + 1];
    while (m === 0xff) { i++; m = b[i + 1]; } // fill bytes
    if (m === 0xd9) { out.push(Uint8Array.of(0xff, 0xd9)); break; }
    if ((m >= 0xd0 && m <= 0xd7) || m === 0x01) { out.push(b.subarray(i, i + 2)); i += 2; continue; }
    if (i + 4 > b.length) throw new MalformedImage("JPEG: truncated segment");
    const len = (b[i + 2] << 8) | b[i + 3];
    const end = i + 2 + len;
    if (len < 2 || end > b.length) throw new MalformedImage("JPEG: bad segment length");
    const seg = b.subarray(i, end);
    const isApp = m >= 0xe0 && m <= 0xef;
    const keep = !isApp
      ? m !== 0xfe
      : m === 0xe0 || m === 0xee || (m === 0xe2 && ascii(b, i + 4, 12) === "ICC_PROFILE\0");
    if (keep) out.push(seg);
    i = end;
    if (m === 0xda) {
      // Entropy-coded data runs to the next real marker (not stuffing 00,
      // not RSTn). Progressive files have several scans; the loop resumes.
      let j = i;
      while (j + 1 < b.length && !(b[j] === 0xff && b[j + 1] !== 0x00 && !(b[j + 1] >= 0xd0 && b[j + 1] <= 0xd7))) j++;
      if (j + 1 >= b.length) throw new MalformedImage("JPEG: no EOI");
      out.push(b.subarray(i, j));
      i = j;
    }
  }
  return concat(out);
}

// -------------------------------------------------------------------- PNG
const PNG_DROP = new Set(["eXIf", "tEXt", "iTXt", "zTXt", "tIME"]);

export function stripPngMetadata(b: Uint8Array): Uint8Array {
  const out: Uint8Array[] = [b.subarray(0, 8)];
  let i = 8;
  while (i + 12 <= b.length) {
    const len = ((b[i] << 24) >>> 0) + (b[i + 1] << 16) + (b[i + 2] << 8) + b[i + 3];
    const type = ascii(b, i + 4, 4);
    const end = i + 12 + len;
    if (end > b.length) throw new MalformedImage("PNG: bad chunk length");
    if (!PNG_DROP.has(type)) out.push(b.subarray(i, end));
    i = end;
    if (type === "IEND") return concat(out);
  }
  throw new MalformedImage("PNG: no IEND");
}

// ------------------------------------------------------------------- WEBP
export function stripWebpMetadata(b: Uint8Array): Uint8Array {
  const chunks: Uint8Array[] = [];
  let i = 12;
  while (i + 8 <= b.length) {
    const fourcc = ascii(b, i, 4);
    const size = b[i + 4] | (b[i + 5] << 8) | (b[i + 6] << 16) | ((b[i + 7] << 24) >>> 0);
    const end = i + 8 + size + (size & 1);
    if (i + 8 + size > b.length) throw new MalformedImage("WEBP: bad chunk length");
    if (fourcc !== "EXIF" && fourcc !== "XMP ") {
      const c = b.slice(i, Math.min(end, b.length));
      if (fourcc === "VP8X") c[8] &= ~(0x08 | 0x04); // clear EXIF and XMP flags
      chunks.push(c);
    }
    i = end;
  }
  const body = concat(chunks);
  const head = new Uint8Array(12);
  head.set(b.subarray(0, 12));
  const riff = body.length + 4;
  head[4] = riff & 0xff; head[5] = (riff >> 8) & 0xff; head[6] = (riff >> 16) & 0xff; head[7] = (riff >>> 24) & 0xff;
  return concat([head, body]);
}

export function stripMetadata(b: Uint8Array, type: Exclude<SniffedType, "heic">): Uint8Array {
  return type === "jpeg" ? stripJpegMetadata(b) : type === "png" ? stripPngMetadata(b) : stripWebpMetadata(b);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

// TS mirror of sealed_product_key(text) (schema/034):
//   lower(regexp_replace(btrim(p), '\s+', ' ', 'g'))
// Pure, client-safe. MUST produce the same string as the SQL function;
// scripts/sealed-images-verify.ts checks parity against the database.
//
// Matching details (measured on the local ICU en_US.UTF-8 database):
// - btrim() with no second argument strips only ' ', not tabs or NBSP.
// - Postgres' \s is not JS's \s: it also matches U+001C–U+001F and U+0085
//   and does NOT match U+FEFF. WS below is Postgres' exact set (BMP).
// - lower() under ICU and String#toLowerCase agree on accents, ß, final
//   sigma and dotted İ (i̇) for the cases tested.

const WS = /[\t\n\v\f\r\u001c-\u001f \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/g;

export function sealedProductKey(name: string): string {
  return name.replace(/^ +| +$/g, "").replace(WS, " ").toLowerCase();
}

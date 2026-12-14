// heic-decode ships no types. Only the single-image decode is used
// (lib/card-images/process.ts, lib/sealed-images/process.ts).
declare module "heic-decode" {
  type Decoded = { width: number; height: number; data: Uint8ClampedArray };
  function decode(opts: { buffer: ArrayBufferLike | Uint8Array }): Promise<Decoded>;
  export default decode;
}

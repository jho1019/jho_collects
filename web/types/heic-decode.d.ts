// heic-decode ships no types. Only the single-image decode is used
// (lib/sealed-images/process.ts; same file as PR #55).
declare module "heic-decode" {
  type Decoded = { width: number; height: number; data: Uint8ClampedArray };
  function decode(opts: { buffer: ArrayBufferLike | Uint8Array }): Promise<Decoded>;
  export default decode;
}

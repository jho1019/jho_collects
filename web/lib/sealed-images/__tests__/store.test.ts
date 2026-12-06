import { describe, expect, it } from "vitest";
import { deleteSealedLot, deleteSealedUnit } from "@/lib/sealedWrites";
import { BAD_TYPE_OR_SIZE } from "@/lib/sealed-images/constants";
import {
  finalizeSealedImage, loadDisplayImages, removeSealedImage, setHideStock, signIncoming, storeProcessedSealed,
} from "@/lib/sealed-images/store";
import { processSealedImage } from "@/lib/sealed-images/process";
import { incomingPath } from "@/lib/sealed-images/validate";
import { fakeDb, makeImage } from "./fixtures";

const U = "aaaaaaaa-0000-4000-8000-00000000000a";
const IN1 = "11111111-1111-4111-8111-111111111111";
const IN2 = "22222222-2222-4222-8222-222222222222";
const N1 = "33333333-3333-4333-8333-333333333333";
const N2 = "44444444-4444-4444-8444-444444444444";
const LOT = "55555555-5555-4555-8555-555555555555";
const KEY = "2026 bowman football mega box";

const unit = (o: Record<string, unknown> = {}) => ({
  id: 1, lot_id: LOT, product_name: "2026 Bowman Football Mega Box", product_key: KEY, hide_stock_image: false,
  status: "held", category: "business", intent: null, year: "2026", manufacturer: "Topps", sport: "football",
  product_type: "mega", acquisition_cost: "30.00", acquired_on: "2026-11-20", location: null, exited_on: null, opened_on: null, listed_on: null,
  ...o,
});
const stockRow = { id: 9, product_key: KEY, source: "stock", storage_path: `${U}/sealed/stock/s.webp`, thumb_path: `${U}/sealed/stock/s_t.webp`, width: 600, height: 600 };
const stockObjects = { [stockRow.storage_path]: new Uint8Array([1]), [stockRow.thumb_path]: new Uint8Array([1]) };

describe("sign", () => {
  it("signs an upload URL into <uid>/sealed/incoming/<uuid>", async () => {
    const f = fakeDb();
    const r = await signIncoming(f.db, U, IN1);
    expect(r).toEqual({ ok: true, value: { path: `${U}/sealed/incoming/${IN1}`, token: "tok", signedUrl: expect.stringContaining(IN1) } });
  });
});

describe("finalize", () => {
  it("stores main + thumb as the upload, deletes incoming, stock untouched, returns the upload as the image", async () => {
    const inc = incomingPath(U, IN1);
    const f = fakeDb({ sealed_products: [unit()], sealed_images: [{ ...stockRow }], objects: { ...stockObjects, [inc]: await makeImage("jpeg", { exif: true }) } });
    const r = await finalizeSealedImage(f.db, { userId: U, productKey: "  2026 Bowman  FOOTBALL Mega Box", incomingPath: inc, uuid: N1 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toMatchObject({ productKey: KEY, replaced: false, width: 480, height: 600 });
    expect(r.value.image).toEqual({ source: "upload", thumbUrl: expect.stringContaining(`${N1}_t.webp`), mainUrl: expect.stringContaining(`${N1}.webp`) });
    expect([...f.objects.keys()].sort()).toEqual([`${U}/sealed/upload/${N1}.webp`, `${U}/sealed/upload/${N1}_t.webp`, stockRow.storage_path, stockRow.thumb_path].sort());
    expect(f.images().find((x) => x.source === "stock")).toEqual(stockRow);
    const rpc = f.log.find((l) => l.op === "rpc:put_sealed_image")!.args as Record<string, unknown>;
    expect(rpc).toMatchObject({ p_product_key: KEY, p_source: "upload", p_source_url: null });
    expect(rpc).not.toHaveProperty("p_user_id"); // session client: auth.uid()
  });

  it("replace: the old upload's objects are deleted, same row", async () => {
    const f = fakeDb({ sealed_products: [unit()], objects: { [incomingPath(U, IN1)]: await makeImage("jpeg") } });
    const a = await finalizeSealedImage(f.db, { userId: U, productKey: KEY, incomingPath: incomingPath(U, IN1), uuid: N1 });
    f.objects.set(incomingPath(U, IN2), await makeImage("png"));
    const b = await finalizeSealedImage(f.db, { userId: U, productKey: KEY, incomingPath: incomingPath(U, IN2), uuid: N2 });
    expect(a.ok && b.ok && b.value.replaced && a.value.id === b.value.id).toBe(true);
    expect([...f.objects.keys()].sort()).toEqual([`${U}/sealed/upload/${N2}.webp`, `${U}/sealed/upload/${N2}_t.webp`]);
    expect(f.images()).toHaveLength(1);
  });

  it("a bad file is refused (415) and its incoming object dropped", async () => {
    const inc = incomingPath(U, IN1);
    const f = fakeDb({ sealed_products: [unit()], objects: { [inc]: new TextEncoder().encode("GIF89a") } });
    expect(await finalizeSealedImage(f.db, { userId: U, productKey: KEY, incomingPath: inc })).toEqual({ ok: false, status: 415, error: BAD_TYPE_OR_SIZE, code: "bad_type" });
    expect(f.objects.size).toBe(0);
  });

  it("a product the caller has no unit of is 404; another user's incoming path is 400", async () => {
    const f = fakeDb({ sealed_products: [unit()] });
    expect(await finalizeSealedImage(f.db, { userId: U, productKey: "nope", incomingPath: incomingPath(U, IN1) })).toMatchObject({ ok: false, status: 404 });
    expect(await finalizeSealedImage(f.db, { userId: U, productKey: KEY, incomingPath: incomingPath("bbbbbbbb-0000-4000-8000-00000000000b", IN1) })).toMatchObject({ ok: false, status: 400 });
  });

  it("rpc failure removes the just-uploaded objects and keeps incoming for a retry", async () => {
    const inc = incomingPath(U, IN1);
    const f = fakeDb({ sealed_products: [unit()], objects: { [inc]: await makeImage("jpeg") } });
    f.fail.rpc = "put_sealed_image";
    expect((await finalizeSealedImage(f.db, { userId: U, productKey: KEY, incomingPath: inc })).ok).toBe(false);
    expect([...f.objects.keys()]).toEqual([inc]);
  });
});

describe("stock via storeProcessedSealed", () => {
  it("records source_url, replaces the old stock objects", async () => {
    const f = fakeDb({ sealed_images: [{ ...stockRow }], objects: { ...stockObjects } });
    const image = await processSealedImage(await makeImage("webp"));
    const r = await storeProcessedSealed(f.db, { userId: U, productKey: KEY, source: "stock", image, sourceUrl: "https://example.test/p", uuid: N1 });
    expect(r.ok && r.value.replaced).toBe(true);
    expect(f.images()[0]).toMatchObject({ source_url: "https://example.test/p", storage_path: `${U}/sealed/stock/${N1}.webp` });
    expect(f.objects.has(stockRow.storage_path)).toBe(false);
  });
});

describe("remove", () => {
  it("deletes only the upload row + objects; stock stays", async () => {
    const upRow = { id: 10, product_key: KEY, source: "upload", storage_path: `${U}/sealed/upload/u.webp`, thumb_path: `${U}/sealed/upload/u_t.webp`, width: 1, height: 1 };
    const f = fakeDb({ sealed_images: [{ ...stockRow }, upRow], objects: { ...stockObjects, [upRow.storage_path]: new Uint8Array([1]), [upRow.thumb_path]: new Uint8Array([1]) } });
    const r = await removeSealedImage(f.db, { productKey: KEY, source: "upload" });
    expect(r).toMatchObject({ ok: true, value: { removed: true } });
    expect(f.images()).toEqual([stockRow]);
    expect([...f.objects.keys()].sort()).toEqual([stockRow.storage_path, stockRow.thumb_path].sort());
  });
});

describe("orphan cleanup on delete", () => {
  const upRow = () => ({ id: 10, product_key: KEY, source: "upload", storage_path: `${U}/sealed/upload/u.webp`, thumb_path: `${U}/sealed/upload/u_t.webp`, width: 1, height: 1 });
  const objs = () => ({ ...stockObjects, [`${U}/sealed/upload/u.webp`]: new Uint8Array([1]), [`${U}/sealed/upload/u_t.webp`]: new Uint8Array([1]) });

  it("deleting a unit while another of the product remains keeps the upload", async () => {
    const f = fakeDb({ sealed_products: [unit({ id: 1 }), unit({ id: 2, lot_id: null })], sealed_images: [upRow(), { ...stockRow }], objects: objs() });
    expect(await deleteSealedUnit(f.db, 1)).toMatchObject({ ok: true, deleted: 1 });
    expect(f.images()).toHaveLength(2);
  });

  it("deleting the last lot of a product removes the upload (row + objects); stock stays", async () => {
    const f = fakeDb({ sealed_products: [unit({ id: 1 }), unit({ id: 2 })], sealed_images: [upRow(), { ...stockRow }], objects: objs() });
    expect(await deleteSealedLot(f.db, LOT)).toMatchObject({ ok: true, deleted: 2 });
    expect(f.images()).toEqual([stockRow]);
    expect([...f.objects.keys()].sort()).toEqual([stockRow.storage_path, stockRow.thumb_path].sort());
  });

  it("a storage failure never fails the delete", async () => {
    const f = fakeDb({ sealed_products: [unit({ id: 1 })], sealed_images: [upRow()], objects: objs() });
    f.fail.remove = true;
    expect(await deleteSealedUnit(f.db, 1)).toMatchObject({ ok: true, deleted: 1 });
  });
});

describe("hide stock", () => {
  it("a lot goes through updateSealedLot: every unit gets the flag", async () => {
    const f = fakeDb({ sealed_products: [unit({ id: 1 }), unit({ id: 2 })] });
    expect(await setHideStock(f.db, { lotId: LOT }, true)).toEqual({ ok: true, value: { updated: 2 } });
    expect((f.tables.sealed_products as { hide_stock_image: boolean }[]).every((u) => u.hide_stock_image)).toBe(true);
    const upd = f.writes.filter((w) => w.op === "update");
    expect(upd).toHaveLength(1);
    expect(upd[0].patch).toEqual({ hide_stock_image: true });
    // Again: nothing changed is still ok.
    expect(await setHideStock(f.db, { lotId: LOT }, true)).toEqual({ ok: true, value: { updated: 0 } });
  });

  it("legacy lot-less units by id", async () => {
    const f = fakeDb({ sealed_products: [unit({ id: 7, lot_id: null })] });
    expect(await setHideStock(f.db, { unitIds: [7] }, true)).toEqual({ ok: true, value: { updated: 1 } });
  });
});

describe("loadDisplayImages", () => {
  it("one group per lot / lot-less unit; precedence + hide; signed URLs in ONE call", async () => {
    const otherKey = "2025 donruss football hobby box";
    const upRow = { id: 10, product_key: otherKey, source: "upload", storage_path: `${U}/sealed/upload/u.webp`, thumb_path: `${U}/sealed/upload/u_t.webp`, width: 1, height: 1 };
    const stock2 = { ...stockRow, id: 11, product_key: otherKey, storage_path: `${U}/sealed/stock/d.webp`, thumb_path: `${U}/sealed/stock/d_t.webp` };
    const f = fakeDb({ sealed_images: [{ ...stockRow }, upRow, stock2] });
    const units = [
      { id: 1, lot_id: LOT, product_key: KEY, hide_stock_image: false },
      { id: 2, lot_id: LOT, product_key: KEY, hide_stock_image: true }, // not every unit hidden → shown
      { id: 3, lot_id: "L2", product_key: KEY, hide_stock_image: true }, // hidden lot → none
      { id: 4, lot_id: null, product_key: otherKey, hide_stock_image: true }, // upload ignores hide
      { id: 5, lot_id: null, product_key: "no photo", hide_stock_image: false },
    ];
    const m = await loadDisplayImages(f.db, units);
    expect(m.get(LOT)).toEqual({ source: "stock", thumbUrl: expect.stringContaining("s_t.webp"), mainUrl: expect.stringContaining("s.webp") });
    expect(m.get("L2")).toBeNull();
    expect(m.get("unit-4")).toMatchObject({ source: "upload" });
    expect(m.get("unit-5")).toBeNull();
    const signs = f.log.filter((l) => l.op === "createSignedUrls");
    expect(signs).toHaveLength(1);
    expect(signs[0].args).toMatchObject({ ttl: 3600 });
    expect((signs[0].args as { paths: string[] }).paths).toHaveLength(4);
  });

  it("no units → no reads, no signing", async () => {
    const f = fakeDb();
    expect((await loadDisplayImages(f.db, [])).size).toBe(0);
    expect(f.log).toHaveLength(0);
  });
});

import { describe, expect, it } from "vitest";
import { main, parseArgs } from "../../../scripts/ebay-listings-sync.mjs";

const SECRET = "super-secret-key-value";
const BASE = "https://jho-collects.vercel.app";

function io(response: () => Promise<Response>) {
  const out: string[] = [];
  const err: string[] = [];
  const calls: { url: string; init: RequestInit }[] = [];
  return {
    out, err, calls,
    io: {
      fetch: async (url: string, init: RequestInit) => { calls.push({ url, init }); return response(); },
      log: (s: string) => out.push(s),
      err: (s: string) => err.push(s),
    },
  };
}

const okBody = {
  dry_run: true, complete: true, ended_refused: null, wrote: false,
  counts: { active: 151, inserts: 151, updates: 0, linked: 3, pc_linked: 1 },
  sample: { inserts: [{ listing_id: "236259224022", title: "2006 TOPPS FINEST MICKEY MANTLE", sku: "S-1" }] },
  durations_ms: { fetch: 1200, plan: 2, write: 0 },
};

describe("ebay-listings-sync CLI", () => {
  it("parses args: default dry run, --apply, --help, unknown", () => {
    expect(parseArgs([])).toEqual({ help: false, apply: false });
    expect(parseArgs(["--apply"])).toEqual({ help: false, apply: true });
    expect(parseArgs(["--help"])).toMatchObject({ help: true });
    expect(parseArgs(["--force"])).toEqual({ error: "unknown argument: --force" });
  });

  it("dry run by default; sends the key as x-api-key; prints counts only (no titles, ids, skus or key)", async () => {
    const t = io(async () => Response.json(okBody));
    const code = await main([], { BASE_URL: `${BASE}/`, SHOTIME_API_KEY: SECRET }, t.io);
    expect(code).toBe(0);
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0].url).toBe(`${BASE}/api/ebay/listings/sync?dry_run=true&sample=0`);
    expect(t.calls[0].init.method).toBe("POST");
    expect((t.calls[0].init.headers as Record<string, string>)["x-api-key"]).toBe(SECRET);
    const printed = [...t.out, ...t.err].join("\n");
    expect(printed).toContain("DRY RUN");
    expect(printed).toContain("inserts: 151");
    expect(printed).not.toContain(SECRET);
    expect(printed).not.toMatch(/MANTLE|236259224022|S-1/);
  });

  it("--apply asks for dry_run=false", async () => {
    const t = io(async () => Response.json({ ...okBody, dry_run: false }));
    expect(await main(["--apply"], { BASE_URL: BASE, SHOTIME_API_KEY: SECRET }, t.io)).toBe(0);
    expect(t.calls[0].url).toContain("dry_run=false");
    expect(t.out.join("\n")).toContain("APPLIED");
  });

  it("exit 2 on missing env or bad args, without any request", async () => {
    const t = io(async () => Response.json(okBody));
    expect(await main([], { SHOTIME_API_KEY: SECRET }, t.io)).toBe(2);
    expect(await main([], { BASE_URL: BASE }, t.io)).toBe(2);
    expect(await main([], { BASE_URL: "http://evil.example", SHOTIME_API_KEY: SECRET }, t.io)).toBe(2);
    expect(await main(["--nope"], { BASE_URL: BASE, SHOTIME_API_KEY: SECRET }, t.io)).toBe(2);
    expect(t.calls).toHaveLength(0);
    expect(t.err.join("\n")).not.toContain(SECRET);
  });

  it("exit 1 on HTTP error (prints status + code only), network error, or a bad body", async () => {
    const e1 = io(async () => Response.json({ error: { code: "unauthorized", message: "missing or invalid x-api-key" } }, { status: 401 }));
    expect(await main([], { BASE_URL: BASE, SHOTIME_API_KEY: SECRET }, e1.io)).toBe(1);
    expect(e1.err.join("\n")).toContain("HTTP 401 (unauthorized)");
    const e2 = io(async () => { throw new Error(`connect ECONNREFUSED with ${SECRET}`); });
    expect(await main([], { BASE_URL: BASE, SHOTIME_API_KEY: SECRET }, e2.io)).toBe(1);
    expect(e2.err.join("\n")).not.toContain(SECRET);
    const e3 = io(async () => new Response("<html>", { status: 200 }));
    expect(await main([], { BASE_URL: BASE, SHOTIME_API_KEY: SECRET }, e3.io)).toBe(1);
  });
});

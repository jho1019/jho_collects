import { describe, expect, it, vi } from "vitest";

// proxy.ts matcher: which paths go through updateSession (login redirect).
// Next compiles the matcher with path-to-regexp; for this single
// "/(<regex>)" source that is equivalent to an anchored RegExp of the inner
// pattern.
vi.mock("@/lib/supabase/session", () => ({ updateSession: async () => new Response(null) }));
const { config } = await import("@/proxy");

const src = config.matcher[0];
const re = new RegExp(`^${src}$`);
const proxied = (path: string) => re.test(path);

describe("proxy matcher", () => {
  it("is a single anchored-able pattern", () => {
    expect(config.matcher).toHaveLength(1);
    expect(src.startsWith("/(")).toBe(true);
  });
  it("excludes the machine-facing /api/buying/* and /api/ebay/*", () => {
    for (const p of ["/api/buying", "/api/buying/", "/api/buying/comps", "/api/buying/comps/x",
      "/api/ebay", "/api/ebay/", "/api/ebay/listings/sync", "/api/ebay/oauth/start"]) {
      expect(proxied(p), p).toBe(false);
    }
  });
  it("still proxies lookalikes and the /buying page", () => {
    for (const p of ["/buying", "/buying/x", "/api/buyingx", "/api/buying-list", "/api/ebayx", "/api/other",
      "/", "/dashboard", "/login", "/xapi/buying"]) {
      expect(proxied(p), p).toBe(true);
    }
  });
  it("excludes Next internals and static assets", () => {
    for (const p of ["/_next/static/chunk.js", "/_next/image", "/favicon.ico", "/a/b.png", "/x.svg", "/y.webp"]) {
      expect(proxied(p), p).toBe(false);
    }
  });
});

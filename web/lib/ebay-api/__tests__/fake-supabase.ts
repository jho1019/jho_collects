import type { SupabaseClient } from "@supabase/supabase-js";

// In-memory stand-in for the Supabase client: enough of the PostgREST query
// builder (select / eq / neq / in / order / range / limit / single, insert,
// update, upsert) to run the listing-sync and listing-actions repos against
// real filtering. Every write is recorded so tests can assert WHICH tables
// were written and with what bounds. Not a database: constraints are only
// what a test injects through `rejectInsert`.

export type Row = Record<string, unknown>;
type Filter = [op: "eq" | "neq" | "in", col: string, v: unknown];

export interface WriteLog {
  table: string;
  op: "insert" | "update" | "upsert" | "delete";
  rows?: Row[];
  patch?: Row;
  filters?: Filter[];
  onConflict?: string;
}

export interface FakeOptions {
  /** Return a Postgres-style error to refuse one inserted row. */
  rejectInsert?: (table: string, row: Row, all: Row[]) => { code: string; message: string } | null;
}

export function fakeSupabase(tables: Record<string, Row[]>, opts: FakeOptions = {}) {
  const writes: WriteLog[] = [];
  const reads: { table: string; filters: Filter[] }[] = [];
  let nextId = 1000;

  const matches = (r: Row, fs: Filter[]) => fs.every(([op, c, v]) =>
    op === "eq" ? r[c] === v : op === "neq" ? r[c] !== v : (v as unknown[]).includes(r[c]));

  function from(table: string) {
    const filters: Filter[] = [];
    let mode: "select" | "insert" | "update" | "upsert" | "delete" = "select";
    let payload: Row[] = [];
    let patch: Row = {};
    let onConflict: string | undefined;
    let wantCount = false;
    let returning = false;
    let single: "none" | "single" | "maybe" = "none";
    let range: [number, number] | null = null;
    let limit: number | null = null;
    let order: { col: string; asc: boolean } | null = null;

    const t = () => (tables[table] ??= []);

    const run = () => {
      if (mode === "insert") {
        const rows = payload;
        for (const r of rows) {
          const err = opts.rejectInsert?.(table, r, t());
          if (err) return { data: null, error: err, count: null };
        }
        const inserted = rows.map((r) => ({ id: nextId++, ...r }));
        t().push(...inserted);
        writes.push({ table, op: "insert", rows });
        const data = returning ? (single !== "none" ? inserted[0] : inserted) : null;
        return { data, error: null, count: null };
      }
      if (mode === "upsert") {
        const keys = (onConflict ?? "id").split(",");
        for (const r of payload) {
          const hit = t().find((x) => keys.every((k) => x[k] !== null && x[k] !== undefined && x[k] === r[k]));
          if (hit) Object.assign(hit, r);
          else t().push({ id: nextId++, ...r });
        }
        writes.push({ table, op: "upsert", rows: payload, onConflict });
        return { data: null, error: null, count: null };
      }
      if (mode === "update" || mode === "delete") {
        const hit = t().filter((r) => matches(r, filters));
        if (mode === "update") for (const r of hit) Object.assign(r, patch);
        else tables[table] = t().filter((r) => !hit.includes(r));
        writes.push({ table, op: mode, patch: mode === "update" ? patch : undefined, filters: [...filters] });
        return { data: returning ? hit : null, error: null, count: null };
      }
      reads.push({ table, filters: [...filters] });
      let rows = t().filter((r) => matches(r, filters));
      if (order) {
        const { col, asc } = order;
        rows = [...rows].sort((a, b) => ((a[col] as number) > (b[col] as number) ? 1 : -1) * (asc ? 1 : -1));
      }
      const count = rows.length;
      if (range) rows = rows.slice(range[0], range[1] + 1);
      if (limit !== null) rows = rows.slice(0, limit);
      const data = single === "none" ? rows : rows[0] ?? null;
      return { data, error: null, count: wantCount ? count : null };
    };

    const b = {
      select: (_cols?: string, o?: { count?: string }) => {
        if (mode !== "select") returning = true;
        if (o?.count) wantCount = true;
        return b;
      },
      eq: (c: string, v: unknown) => (filters.push(["eq", c, v]), b),
      neq: (c: string, v: unknown) => (filters.push(["neq", c, v]), b),
      in: (c: string, v: unknown[]) => (filters.push(["in", c, v]), b),
      order: (col: string, o?: { ascending?: boolean }) => ((order = { col, asc: o?.ascending !== false }), b),
      range: (a: number, z: number) => ((range = [a, z]), b),
      limit: (n: number) => ((limit = n), b),
      single: () => ((single = "single"), b),
      maybeSingle: () => ((single = "maybe"), b),
      insert: (rows: Row | Row[]) => ((mode = "insert"), (payload = Array.isArray(rows) ? rows : [rows]), b),
      upsert: (rows: Row | Row[], o?: { onConflict?: string }) => ((mode = "upsert"), (payload = Array.isArray(rows) ? rows : [rows]), (onConflict = o?.onConflict), b),
      update: (p: Row) => ((mode = "update"), (patch = p), b),
      delete: () => ((mode = "delete"), b),
      then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve().then(run).then(res, rej),
    };
    return b;
  }

  const db = {
    from,
    rpc: async () => ({ data: null, error: { message: "rpc not faked" } }),
    auth: { admin: { listUsers: async () => ({ data: { users: [] }, error: null }) } },
  } as unknown as SupabaseClient;
  return { db, tables, writes, reads };
}

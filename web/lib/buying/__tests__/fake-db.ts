// Minimal PostgREST-ish fake for lib/buying. Supports select/eq/in/order/
// limit/single, insert, update. `migrated: false` makes any select or write
// naming a 036 column fail with 42703, like prod before 036.

type Row = Record<string, unknown>;
const EXT = ["max_buy_price", "source_url", "notion_page_id"];

export function fakeDb(tables: Record<string, Row[]>, opts: { migrated?: boolean; failInsertOnce?: { code: string; message: string } } = {}) {
  const migrated = opts.migrated ?? true;
  let failInsert = opts.failInsertOnce ?? null;
  let nextId = 500;
  const log: { table: string; op: string; cols?: string; filters?: [string, unknown][]; payload?: Row }[] = [];

  function from(table: string) {
    let op: "select" | "insert" | "update" = "select";
    let cols = "*";
    let payload: Row = {};
    const eqs: [string, unknown][] = [];
    const ins: [string, unknown[]][] = [];
    const orders: [string, boolean][] = [];
    let lim: number | null = null;
    let single = false;

    const missing = () => {
      const names = [...cols.split(",").map((c) => c.trim()), ...Object.keys(payload)];
      const bad = !migrated && names.find((n) => EXT.includes(n));
      return bad ? { code: "42703", message: `column ${table}.${bad} does not exist` } : null;
    };
    const project = (r: Row) => {
      if (cols === "*") return { ...r };
      const o: Row = {};
      for (const c of cols.split(",").map((s) => s.trim())) o[c] = r[c] ?? null;
      return o;
    };
    const run = () => {
      log.push({ table, op, cols, filters: [...eqs], payload: op === "select" ? undefined : payload });
      const err = missing();
      if (err) return { data: null, error: err };
      const t = (tables[table] ??= []);
      const match = (r: Row) => eqs.every(([c, v]) => r[c] === v) && ins.every(([c, vs]) => vs.includes(r[c]));
      let out: Row[];
      if (op === "insert") {
        if (failInsert) { const e = failInsert; failInsert = null; return { data: null, error: e }; }
        const r = { id: nextId++, created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, nextId)).toISOString(), notes: null, ...payload };
        t.push(r);
        out = [r];
      } else if (op === "update") {
        if (eqs.length === 0) throw new Error("UPDATE without WHERE");
        out = t.filter(match);
        out.forEach((r) => Object.assign(r, payload));
      } else {
        out = t.filter(match);
        for (const [c, asc] of [...orders].reverse()) {
          out = [...out].sort((a, b) => (a[c]! < b[c]! ? -1 : a[c]! > b[c]! ? 1 : 0) * (asc ? 1 : -1));
        }
        if (lim !== null) out = out.slice(0, lim);
      }
      const data = out.map(project);
      return single ? (data.length === 1 ? { data: data[0], error: null } : { data: null, error: { code: "PGRST116", message: "no rows" } }) : { data, error: null };
    };
    const b = {
      select(c = "*") { cols = c; return b; },
      insert(r: Row) { op = "insert"; payload = r; return b; },
      update(p: Row) { op = "update"; payload = p; return b; },
      eq(c: string, v: unknown) { eqs.push([c, v]); return b; },
      in(c: string, v: unknown[]) { ins.push([c, v]); return b; },
      order(c: string, o?: { ascending?: boolean }) { orders.push([c, o?.ascending ?? true]); return b; },
      limit(n: number) { lim = n; return b; },
      single() { single = true; return b; },
      then<T>(res: (v: ReturnType<typeof run>) => T, rej?: (e: unknown) => T) {
        try { return Promise.resolve(run()).then(res, rej); } catch (e) { return Promise.reject(e).then(res, rej); }
      },
    };
    return b;
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { db: { from } as any, tables, log };
}

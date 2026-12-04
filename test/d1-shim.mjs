// Minimal stand-in for Cloudflare D1 backed by Node's built-in SQLite, for tests only.
import { DatabaseSync } from 'node:sqlite';
export function makeD1() {
  const db = new DatabaseSync(':memory:');
  const prepare = (sql) => {
    let args = [];
    const o = {
      bind(...a) { args = a.map((v) => (v === undefined ? null : v)); return o; },
      async run() { const r = db.prepare(sql).run(...args); return { success: true, meta: { changes: Number(r.changes) } }; },
      async first() { return db.prepare(sql).get(...args) ?? null; },
      async all() { return { results: db.prepare(sql).all(...args) }; },
    };
    return o;
  };
  return { prepare, async batch(list) { const out = []; for (const s of list) out.push(await s.run()); return out; } };
}

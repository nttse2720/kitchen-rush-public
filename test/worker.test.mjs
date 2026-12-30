import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { cleanRound, cleanSave, checkName, ratingFor } from '../src/worker.js';
import { makeD1 } from './d1-shim.mjs';

const ORIGIN = 'https://kr.test';
const env = () => ({ DB: makeD1(), GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'sec', ADMIN_TOKEN: 'adm' });
const b64u = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const realFetch = globalThis.fetch;
function mockGoogle() {
  globalThis.fetch = async (u, o) => {
    if (String(u).startsWith('https://oauth2.googleapis.com/token')) {
      const code = new URLSearchParams(o.body).get('code');
      const id_token = ['h', b64u({ iss: 'https://accounts.google.com', aud: 'cid', sub: 'sub-' + code, exp: Date.now() / 1000 + 3600 }), 's'].join('.');
      return new Response(JSON.stringify({ id_token }), { status: 200 });
    }
    return realFetch(u, o);
  };
}
class Client {
  constructor(e) { this.env = e; this.jar = {}; }
  async call(path, { method = 'GET', body, headers = {} } = {}) {
    const cookie = Object.entries(this.jar).map(([k, v]) => `${k}=${v}`).join('; ');
    const req = new Request(ORIGIN + path, { method, headers: { cookie, ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined, redirect: 'manual' });
    const res = await worker.fetch(req, this.env, {});
    res.headers.getSetCookie().forEach((c) => { const [kv] = c.split(';'); const i = kv.indexOf('='); const v = kv.slice(i + 1); if (/Max-Age=0/.test(c)) delete this.jar[kv.slice(0, i)]; else this.jar[kv.slice(0, i)] = v; });
    return res;
  }
  async json(path, o) { const r = await this.call(path, o); return { status: r.status, j: await r.json().catch(() => ({})) }; }
  async login(code) {
    const s = await this.call('/auth/google');
    const state = new URL(s.headers.get('location')).searchParams.get('state');
    const cb = await this.call(`/auth/google/callback?code=${code}&state=${state}`);
    return cb;
  }
}
const humanRound = (o = {}) => ({ n: 1, secs: 120, stars: 3, served: 14, failed: 0, burns: 0, cold: 0, opm: 7, cps: 6.2, peakCps: 8, chops: 90, wpm: 58, acc: 96, react: 1.4, cmds: 70, peakOrd: 4, peakSt: 4, util: 42, idle: 3, perfectTakes: 4, takeAvg: 0.9, apm: 90, combo: 14, tips: 90, cash: 520, ...o });
const saveOf = (served = 20, cfg = {}) => ({ money: 100, shifts: 3, lv: { knife: 1 }, dishes: { salad: 1 }, own: {}, ach: { first: 1 }, cfg: { skin: 's2', hair: 'h2', hat: 'toque', hatColor: 'white', jacket: 'red', apron: 'none', acc: 'none', patch: 'first', ...cfg }, stats: { served, earned: 500, burns: 0, best: 5, fast: 2, clean: 0, gourmet: 0, perfect: 0 }, hist: [] });

test('name rules', () => {
  assert.equal(checkName('Chef  Bob').name, 'Chef Bob');
  for (const bad of ['ab', 'a'.repeat(17), '-bad', 'bad-', 'x<script>', 'Admin', 'Claude']) assert.equal(checkName(bad).ok, false, bad);
});
test('round plausibility', () => {
  assert.equal(typeof cleanRound(humanRound()), 'object');
  assert.equal(typeof cleanRound(humanRound({ react: 0.1 })), 'string');           // superhuman reactions
  assert.equal(typeof cleanRound(humanRound({ wpm: 500 })), 'string');
  assert.equal(typeof cleanRound(humanRound({ cps: 40 })), 'string');
  assert.equal(typeof cleanRound(humanRound({ served: 60, opm: 30 })), 'string');
  assert.equal(typeof cleanRound(humanRound({ opm: 12 })), 'string');              // opm must match served/secs
  assert.equal(typeof cleanRound(humanRound({ secs: 10 })), 'string');
});
test('rating combines prestige and skill', () => {
  assert.equal(ratingFor(0, []), 0);
  assert.ok(ratingFor(120, [500, 600, 700]) > ratingFor(60, [500, 600, 700]));
  assert.ok(ratingFor(500, []) >= 1000);
});

test('full account lifecycle, boards and protections', async () => {
  mockGoogle();
  const e = env();
  const a = new Client(e), b = new Client(e), anon = new Client(e);

  assert.equal((await anon.json('/api/config')).j.google, true);
  assert.equal((await anon.json('/api/me')).j.signedIn, false);
  assert.equal((await anon.json('/api/sync', { method: 'POST', body: {} })).status, 401);

  // bad state is rejected
  const bad = await anon.call('/auth/google/callback?code=x&state=nope');
  assert.match(bad.headers.get('location'), /auth=failed/);

  const cb = await a.login('alice');
  assert.match(cb.headers.get('location'), /auth=ok/);
  assert.ok(a.jar['__Host-kr_session']);
  const me = await a.json('/api/me');
  assert.equal(me.j.signedIn, true); assert.equal(me.j.name, null);

  // cannot sync before naming
  assert.equal((await a.json('/api/sync', { method: 'POST', body: { save: saveOf(), baseVer: 0 } })).status, 403);

  // names: validation, claim, uniqueness (case-insensitive)
  assert.equal((await a.json('/api/name', { method: 'POST', body: { name: 'x' } })).status, 400);
  assert.equal((await a.json('/api/name', { method: 'POST', body: { name: 'Alice' } })).status, 200);
  await b.login('bob');
  assert.equal((await b.json('/api/name-check?name=ALICE')).j.ok, false);
  assert.equal((await b.json('/api/name', { method: 'POST', body: { name: 'aLiCe' } })).status, 409);
  assert.equal((await b.json('/api/name', { method: 'POST', body: { name: 'Bobby' } })).status, 200);
  assert.equal((await a.json('/api/name', { method: 'POST', body: { name: 'Alicia' } })).status, 200);       // first rename ok
  assert.equal((await a.json('/api/name', { method: 'POST', body: { name: 'Alice2' } })).status, 429);       // cooldown
  await a.json('/api/name', { method: 'POST', body: { name: 'Alicia' } });

  // sync + accepted round
  let r = await a.json('/api/sync', { method: 'POST', body: { save: saveOf(60), baseVer: 0, round: humanRound() } });
  assert.equal(r.status, 200); assert.equal(r.j.accepted, true); assert.ok(r.j.rating > 0);
  const aVer = r.j.ver;
  // a second round immediately is refused (rounds cannot arrive faster than they take to play)
  await new Promise((res) => setTimeout(res, 1600));
  r = await a.json('/api/sync', { method: 'POST', body: { save: saveOf(60), baseVer: aVer, round: humanRound({ n: 2 }) } });
  assert.equal(r.j.accepted, false); assert.match(r.j.reason, /quickly/);
  // implausible round is refused but the save still syncs
  await new Promise((res) => setTimeout(res, 1600));
  r = await a.json('/api/sync', { method: 'POST', body: { save: saveOf(60), baseVer: r.j.ver, round: humanRound({ react: 0.05 }) } });
  assert.equal(r.status, 200); assert.equal(r.j.accepted, false);
  // stale version -> conflict returns the cloud save
  await new Promise((res) => setTimeout(res, 1600));
  r = await a.json('/api/sync', { method: 'POST', body: { save: saveOf(10), baseVer: 0 } });
  assert.equal(r.status, 409); assert.equal(r.j.save.stats.served, 60);

  // Bob: a weaker player, with a typing-focused round
  let br = await b.json('/api/sync', { method: 'POST', body: { save: saveOf(20, { jacket: 'navy', hat: 'crown' }), baseVer: 0, round: humanRound({ wpm: 90, acc: 98, opm: 6, served: 12, combo: 12, peakOrd: 6 }) } });
  assert.equal(br.j.accepted, true);

  // public boards need no login
  const board = async (q) => (await anon.json('/api/leaderboard?' + q)).j.rows;
  const rating = await board('board=rating');
  assert.deepEqual(rating.map((x) => x.name), ['Alicia', 'Bobby']);
  assert.equal(rating[0].cfg.jacket, 'red'); assert.equal(rating[1].cfg.hat, 'crown');   // outfit snapshot lives server-side
  assert.equal(rating[0].ri, 2);                                                         // 60 dishes = Sous Chef
  assert.deepEqual((await board('board=prestige')).map((x) => x.name), ['Alicia', 'Bobby']);
  assert.deepEqual((await board('board=wpm')).map((x) => x.name), ['Bobby', 'Alicia']);
  assert.deepEqual((await board('board=multi&period=week')).map((x) => x.name), ['Bobby', 'Alicia']);
  assert.equal((await anon.json('/api/leaderboard?board=nope')).status, 400);
  const mine = (await a.json('/api/leaderboard?board=opm')).j;
  assert.equal(mine.me.pos, 1);

  // public chef card
  const card = (await anon.json('/api/player?name=bobby')).j;
  assert.equal(card.name, 'Bobby'); assert.equal(card.best.rounds, 1); assert.equal(card.best.wpm, 90);
  assert.equal(card.land, 1); assert.equal(card.restaurants, 0);
  assert.equal((await anon.json('/api/player?name=nobody')).status, 404);

  // CSRF-style origin check
  assert.equal((await a.json('/api/name', { method: 'POST', body: { name: 'Hacker' }, headers: { origin: 'https://evil.example' } })).status, 403);

  // hostile snapshot is cleaned: script in cfg dropped, unknown keys removed
  const evil = saveOf(5, { hat: '<img src=x onerror=1>', patch: 'x' }); evil.__proto__x = 1; evil.lv = { '../../x': 3, knife: 99 };
  const cur = (await a.json('/api/me')).j.ver;
  await new Promise((res) => setTimeout(res, 1600));
  await a.json('/api/sync', { method: 'POST', body: { save: evil, baseVer: cur } });
  const saved = (await a.json('/api/me')).j.save;
  assert.equal(saved.cfg.hat, ''); assert.deepEqual(saved.lv, { knife: 3 });

  // moderation: banned players vanish from boards and are signed out
  assert.equal((await anon.json('/api/admin/ban', { method: 'POST', body: { name: 'Bobby' } })).status, 401);
  assert.equal((await anon.json('/api/admin/ban', { method: 'POST', body: { name: 'Bobby' }, headers: { authorization: 'Bearer adm' } })).status, 200);
  assert.deepEqual((await board('board=rating')).map((x) => x.name), ['Alicia']);
  assert.equal((await b.json('/api/me')).j.signedIn, false);

  // logout
  await a.json('/auth/logout', { method: 'POST' });
  assert.equal((await a.json('/api/me')).j.signedIn, false);
  globalThis.fetch = realFetch;
});

test('daily challenge: times, penalties, friends board', async () => {
  mockGoogle();
  const e = env();
  const day = new Date().toISOString().slice(0, 10);
  const mk = async (code, name) => {
    const c = new Client(e); await c.login(code);
    assert.equal((await c.json('/api/name', { method: 'POST', body: { name } })).status, 200);
    return c;
  };
  const a = await mk('da', 'Alice Cook'), b = await mk('db', 'Bob Baker'), c = await mk('dc', 'Cara Chef');
  const m = (o = {}) => ({ secs: 120, burns: 0, cold: 0, cps: 5, wpm: 50, acc: 95, apm: 80, actions: 160, ...o });

  // guests can read but not submit
  const guest = new Client(e);
  assert.equal((await guest.json('/api/daily?day=' + day)).status, 200);
  assert.equal((await guest.json('/api/daily', { method: 'POST', body: { day, recipe: 'lasagna', m: m() } })).status, 401);

  // validation
  assert.equal((await a.json('/api/daily', { method: 'POST', body: { day, recipe: 'lasagna', m: m({ secs: 3 }) } })).status, 400);
  assert.equal((await a.json('/api/daily', { method: 'POST', body: { day: '2020-01-01', recipe: 'x', m: m() } })).status, 400);
  assert.equal((await a.json('/api/daily', { method: 'POST', body: { day, recipe: 'x', m: m({ wpm: 400 }) } })).status, 400);

  // penalties are computed on the server: 120 + 2*10 + 1*8 = 148
  const r1 = await a.json('/api/daily', { method: 'POST', body: { day, recipe: 'lasagna', m: m({ burns: 2, cold: 1 }) } });
  assert.equal(r1.status, 200); assert.equal(r1.j.score, 148); assert.equal(r1.j.pos, 1);
  assert.equal((await b.json('/api/daily', { method: 'POST', body: { day, recipe: 'lasagna', m: m({ secs: 100 }) } })).j.pos, 1);
  assert.equal((await c.json('/api/daily', { method: 'POST', body: { day, recipe: 'lasagna', m: m({ secs: 200 }) } })).j.pos, 3);

  // only a faster time replaces the stored best, and resubmitting too fast is refused
  const slow = await a.json('/api/daily', { method: 'POST', body: { day, recipe: 'lasagna', m: m({ secs: 400 }) } });
  assert.equal(slow.status, 429);

  const all = await a.json('/api/daily?day=' + day);
  assert.deepEqual(all.j.rows.map((r) => r.name), ['Bob Baker', 'Alice Cook', 'Cara Chef']);
  assert.equal(all.j.me.score, 148); assert.equal(all.j.rows[0].wpm, 50);

  // friends: exact names, not self, board filters to me + friends
  assert.equal((await a.json('/api/friends', { method: 'POST', body: { name: 'Alice Cook' } })).status, 400);
  assert.equal((await a.json('/api/friends', { method: 'POST', body: { name: 'Nobody' } })).status, 404);
  const add = await a.json('/api/friends', { method: 'POST', body: { name: 'Cara Chef' } });
  assert.deepEqual(add.j.friends.map((f) => f.name), ['Cara Chef']);
  const fr = await a.json('/api/daily?day=' + day + '&scope=friends');
  assert.deepEqual(fr.j.rows.map((r) => r.name), ['Alice Cook', 'Cara Chef']);
  assert.equal((await b.json('/api/daily?day=' + day + '&scope=friends')).j.rows.length, 1); // Bob follows nobody
  const rm = await a.json('/api/friends/remove', { method: 'POST', body: { name: 'Cara Chef' } });
  assert.equal(rm.j.friends.length, 0);
  globalThis.fetch = realFetch;
});

test('daily challenge: late submissions go to a separate board', async () => {
  mockGoogle();
  const e = env();
  const mk = async (code, name) => { const c = new Client(e); await c.login(code); await c.json('/api/name', { method: 'POST', body: { name } }); return c; };
  const a = await mk('la', 'Late Lia'), b = await mk('lb', 'Early Eli');
  const past = new Date(Date.now() - 3 * 864e5).toISOString().slice(0, 10);
  const today = new Date().toISOString().slice(0, 10);
  const m = (o = {}) => ({ secs: 120, burns: 0, cold: 0, cps: 5, wpm: 50, acc: 95, apm: 80, actions: 160, ...o });
  const r = await a.json('/api/daily', { method: 'POST', body: { day: past, recipe: 'lasagna', m: m() } });
  assert.equal(r.status, 200); assert.equal(r.j.late, true); assert.equal(r.j.pos, 1);
  const r2 = await b.json('/api/daily', { method: 'POST', body: { day: past, recipe: 'lasagna', m: m({ secs: 90 }) } });
  assert.equal(r2.j.pos, 1); assert.equal(r2.j.total, 2);
  assert.equal((await a.json('/api/daily?day=' + past + '&board=late')).j.rows.length, 2);
  assert.equal((await a.json('/api/daily?day=' + past)).j.rows.length, 0);
  assert.equal((await a.json('/api/daily?day=' + today + '&board=late')).j.rows.length, 0);
  const t1 = await a.json('/api/daily', { method: 'POST', body: { day: today, recipe: 'lasagna', m: m() } });
  assert.equal(t1.j.late, false);
  assert.equal((await a.json('/api/daily?day=' + today)).j.rows.length, 1);
  assert.equal((await a.json('/api/daily', { method: 'POST', body: { day: '2020-01-01', recipe: 'x', m: m() } })).status, 400);
});

test('cleanSave keeps the custom menu and per-dish profit stats', () => {
  const c = cleanSave({ money: 5, lv: { planner: 1 }, menu: ['salad', 'eggs', 'BAD!', 7], dn: { salad: 4, 'x y': 2 }, de: { salad: 90 }, ds: { salad: 30 }, cfg: {}, stats: {}, hist: [] });
  assert.deepEqual(c.menu, ['salad', 'eggs']);
  assert.deepEqual(c.dn, { salad: 4 });
  assert.equal(c.de.salad, 90); assert.equal(c.ds.salad, 30); assert.equal(c.lv.planner, 1);
  assert.equal(cleanSave({ money: 1, cfg: {}, stats: {}, hist: [] }).menu, null);
});

test('cleanSave keeps daily dishes added to the menu', () => {
  const c = cleanSave({ money: 1, dx: { d20261209: 1, bad: 1, d2026: 1 }, menu: ['d20261209'], cfg: {}, stats: {}, hist: [] });
  assert.deepEqual(c.dx, { d20261209: 1 });
  assert.deepEqual(c.menu, ['d20261209']);
});

test('daily day follows the player timezone, not UTC', async () => {
  mockGoogle();
  const e = env();
  const a = new Client(e); await a.login('tzz'); await a.json('/api/name', { method: 'POST', body: { name: 'Zone Zed' } });
  const m = { secs: 120, burns: 0, cold: 0, cps: 5, wpm: 50, acc: 95, apm: 80, actions: 160 };
  const dayFor = (tz) => new Date(Date.now() - tz * 60000).toISOString().slice(0, 10);
  const east = dayFor(-840), west = dayFor(720);   // UTC+14 and UTC-12 calendar days right now
  // each player may submit for their own "today" as an on-time run
  let n = 0;
  for (const tz of [-840, 0, 720]) {
    const a = new Client(e); await a.login('tz' + n); await a.json('/api/name', { method: 'POST', body: { name: 'Zone ' + 'ABC'[n++] } });
    const r = await a.json('/api/daily', { method: 'POST', body: { day: dayFor(tz), tz, recipe: 'lasagna', m } });
    assert.equal(r.status, 200); assert.equal(r.j.late, false);
  }
  // a player in UTC-12 cannot see a day that has not started for them yet
  if (east !== west) assert.equal((await a.json('/api/daily?day=' + east + '&tz=720')).status, 400);
  assert.equal((await a.json('/api/daily?day=' + east + '&tz=-840')).status, 200);
});

test('old UTC-dated daily runs are moved to the local play date', async () => {
  mockGoogle();
  const e = env();
  const a = new Client(e); await a.login('mig'); await a.json('/api/name', { method: 'POST', body: { name: 'Mover Mo' } });
  const m = { secs: 120, burns: 0, cold: 0, cps: 5, wpm: 50, acc: 95, apm: 80, actions: 160 };
  const dayFor = (tz) => new Date(Date.now() - tz * 60000).toISOString().slice(0, 10);
  const utc = dayFor(0), tz = [720, -840].find((z) => dayFor(z) !== utc);
  // a run filed the old way: UTC date, as the old client sent it
  assert.equal((await a.json('/api/daily', { method: 'POST', body: { day: utc, tz: 0, recipe: 'lasagna', m } })).status, 200);
  const r1 = await a.json('/api/daily/migrate', { method: 'POST', body: { tz } });
  assert.equal(r1.j.moved, 1);
  assert.ok((await a.json('/api/daily?day=' + dayFor(tz) + '&tz=' + tz)).j.me);
  assert.equal((await a.json('/api/daily/migrate', { method: 'POST', body: { tz } })).j.moved, 0);
});

test('restaurant environment and ads are cleaned', async () => {
  const { cleanSave } = await import('../src/worker.js');
  const now = Date.now();
  const r = cleanSave({ rest: { list: [{ id: 'a1', env: 'beach', am: 9, mk: { social: now + 1000, hack: 5, radio: 'x' } }, { id: 'a2', env: 'moon' }] } }).rest.list;
  assert.equal(r[0].env, 'beach'); assert.equal(r[0].am, 3); assert.deepEqual(Object.keys(r[0].mk), ['social']);
  assert.equal(r[1].env, 'downtown'); assert.deepEqual(r[1].mk, {});
});
test('restaurant icons and home name are cleaned', async () => {
  const { cleanSave } = await import('../src/worker.js');
  const rest = cleanSave({ rest: { homeName: "  Mom's <b>Place</b> ", homeIcon: '🍕', list: [{ id: 'a1', icon: '🍣' }, { id: 'a2', icon: '<script>' }] } }).rest;
  assert.equal(rest.homeName, "Mom's bPlaceb"); assert.equal(rest.homeIcon, '🍕');
  assert.equal(rest.list[0].icon, '🍣'); assert.equal(rest.list[1].icon, '');
});
test('plot environments apply to restaurants', async () => {
  const { cleanSave } = await import('../src/worker.js');
  const rest = cleanSave({ rest: { envs: ['beach', 'moon', 'desert'], list: Array.from({ length: 9 }, (_, i) => ({ id: 'a' + i, env: 'mountain' })) } }).rest;
  assert.deepEqual(rest.envs, ['beach', null, 'desert']);
  assert.equal(rest.list[0].env, 'beach'); assert.equal(rest.list[7].env, 'beach'); assert.equal(rest.list[8].env, 'mountain');
});
test('restaurants survive save cleaning', async () => {
  const { cleanSave } = await import('../src/worker.js');
  const r = cleanSave({ money: 5, rest: { list: [{ id: 'r1abc', name: 'Rush <b>Bistro</b>', menu: ['salad', 'x y'], chef: 9, eq: 2, cond: 50.5, t: 1700000000000, cash: 12.5, tot: 100, ev: { k: 'fire', at: 5 } }] } }).rest.list[0];
  assert.equal(r.name, 'Rush bBistrob'); assert.deepEqual(r.menu, ['salad']); assert.equal(r.chef, 5); assert.equal(r.eq, 2); assert.equal(r.ev.k, 'fire');
  assert.deepEqual(cleanSave({ money: 1 }).rest, { list: [], envs: [], homeName: '', homeIcon: '', land: 1 });
  assert.equal(cleanSave({ rest: { list: [], land: 99 } }).rest.land, 5);
  assert.equal(cleanSave({ rest: { list: Array.from({ length: 9 }, (_, i) => ({ id: 'a' + i })), land: 1 } }).rest.land, 2);
});

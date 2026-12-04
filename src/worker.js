/**
 * Kitchen Rush backend (Cloudflare Worker + D1).
 *
 * Routes (everything else is served as static files from /public):
 *   GET  /auth/google            start Google sign-in
 *   GET  /auth/google/callback   finish sign-in, create session
 *   POST /auth/logout            end session
 *   GET  /api/config             which sign-in options are configured
 *   GET  /api/me                 current player + cloud save (or {signedIn:false})
 *   GET  /api/name-check?name=   is a chef name valid and free?
 *   POST /api/name               claim / change chef name
 *   POST /api/sync               save chef snapshot (+ optionally submit a round)
 *   GET  /api/leaderboard        public boards
 *   GET  /api/player?name=       public chef card
 *   POST /api/admin/ban          moderation (needs ADMIN_TOKEN secret)
 *
 * The chef's state (outfit, rank, stats, upgrades, history) lives in the
 * database. The only thing a browser keeps is an opaque login token cookie.
 */

/* ---------------- constants shared with the game ---------------- */
const RANK_AT = [0, 15, 50, 120, 250, 500]; // lifetime dishes needed for each prestige rank
const SESSION_MS = 30 * 24 * 3600 * 1000;
const WEEK_MS = 7 * 24 * 3600 * 1000;
const NAME_COOLDOWN_MS = 7 * 24 * 3600 * 1000;
const MAX_BODY = 80 * 1024;
const MAX_ROUNDS_KEPT = 400;
const RESERVED = ['admin', 'administrator', 'moderator', 'mod', 'staff', 'support', 'system', 'claude', 'anthropic', 'kitchen rush', 'kitchenrush', 'guest', 'chef', 'null', 'undefined'];

const rankOf = (served) => { let r = 0; RANK_AT.forEach((d, i) => { if (served >= d) r = i; }); return r; };

/* ---------------- small helpers ---------------- */
const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const sha256 = async (s) => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
const rand = (n = 32) => hex(crypto.getRandomValues(new Uint8Array(n)));
const json = (o, status = 200, headers = {}) =>
  new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers } });
const fail = (status, error, msg) => json({ error, msg: msg || error }, status);
const num = (v, min, max) => { v = Number(v); return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : null; };
const int = (v, min, max) => { const n = num(v, min, max); return n == null ? null : Math.floor(n); };
const nowMs = () => Date.now();

function parseCookies(req) {
  const out = {};
  (req.headers.get('cookie') || '').split(/;\s*/).forEach((p) => {
    const i = p.indexOf('=');
    if (i > 0) out[p.slice(0, i)] = decodeURIComponent(p.slice(i + 1));
  });
  return out;
}
const isSecure = (url) => url.protocol === 'https:';
const cname = (url, base) => (isSecure(url) ? '__Host-' + base : base);
function setCookie(url, base, value, maxAge) {
  return `${cname(url, base)}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${isSecure(url) ? '; Secure' : ''}`;
}
function redirect(to, cookies = []) {
  const h = new Headers({ location: to, 'cache-control': 'no-store' });
  cookies.forEach((c) => h.append('set-cookie', c));
  return new Response(null, { status: 302, headers: h });
}
function b64urlDecode(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return decodeURIComponent(escape(atob(s)));
}

/* ---------------- database ---------------- */
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS players(id INTEGER PRIMARY KEY AUTOINCREMENT, provider TEXT NOT NULL, sub_hash TEXT NOT NULL, name TEXT COLLATE NOCASE, name_changed_at INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, last_seen INTEGER NOT NULL DEFAULT 0, banned INTEGER NOT NULL DEFAULT 0, save_json TEXT, ver INTEGER NOT NULL DEFAULT 0, served INTEGER NOT NULL DEFAULT 0, rank_idx INTEGER NOT NULL DEFAULT 0, rating INTEGER NOT NULL DEFAULT 0, chef_json TEXT, last_sync INTEGER NOT NULL DEFAULT 0, last_round_ts INTEGER NOT NULL DEFAULT 0)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS players_name ON players(name COLLATE NOCASE)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS players_ident ON players(provider, sub_hash)`,
  `CREATE INDEX IF NOT EXISTS players_rating ON players(rating)`,
  `CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY, player_id INTEGER NOT NULL, expires INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS sessions_exp ON sessions(expires)`,
  `CREATE TABLE IF NOT EXISTS rounds(id INTEGER PRIMARY KEY AUTOINCREMENT, player_id INTEGER NOT NULL, ts INTEGER NOT NULL, n INTEGER, secs INTEGER, served INTEGER, score REAL, opm REAL, wpm REAL, acc REAL, cps REAL, chops INTEGER, peak_ord INTEGER, util REAL, combo INTEGER, stars INTEGER, metrics_json TEXT)`,
  `CREATE INDEX IF NOT EXISTS rounds_player ON rounds(player_id, ts)`,
  `CREATE INDEX IF NOT EXISTS rounds_ts ON rounds(ts)`,
];
let schemaReady = null;
function ensureSchema(env) {
  if (!schemaReady) {
    schemaReady = env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s))).catch((e) => { schemaReady = null; throw e; });
  }
  return schemaReady;
}

/* ---------------- names ---------------- */
function checkName(raw) {
  const name = String(raw ?? '').trim().replace(/\s+/g, ' ');
  if (name.length < 3 || name.length > 16) return { ok: false, msg: 'Use 3 to 16 characters.' };
  if (!/^[A-Za-z0-9][A-Za-z0-9 _-]*[A-Za-z0-9]$/.test(name)) return { ok: false, msg: 'Letters, numbers, spaces, - and _ only, starting and ending with a letter or number.' };
  if (RESERVED.includes(name.toLowerCase())) return { ok: false, msg: 'That name is reserved.' };
  return { ok: true, name };
}

/* ---------------- sessions / auth ---------------- */
async function getPlayer(req, env, url) {
  const tok = parseCookies(req)[cname(url, 'kr_session')];
  if (!tok) return null;
  const h = await sha256(tok);
  const row = await env.DB.prepare(
    'SELECT p.* FROM sessions s JOIN players p ON p.id = s.player_id WHERE s.token_hash = ? AND s.expires > ?'
  ).bind(h, nowMs()).first();
  return row && !row.banned ? row : null;
}
async function newSession(env, playerId) {
  const tok = rand(32);
  await env.DB.prepare('INSERT INTO sessions(token_hash, player_id, expires) VALUES(?,?,?)').bind(await sha256(tok), playerId, nowMs() + SESSION_MS).run();
  // opportunistic cleanup of expired sessions
  await env.DB.prepare('DELETE FROM sessions WHERE expires < ?').bind(nowMs()).run();
  return tok;
}

function googleStart(env, url) {
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) {
    return new Response('Sign-in is not configured on this site yet.', { status: 503 });
  }
  const state = rand(16);
  const q = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: url.origin + '/auth/google/callback',
    response_type: 'code',
    scope: 'openid', // only a stable account id; no email or profile is requested
    state,
    prompt: 'select_account',
  });
  return redirect('https://accounts.google.com/o/oauth2/v2/auth?' + q, [setCookie(url, 'kr_oauth', state, 600)]);
}

async function googleCallback(req, env, url) {
  const clear = setCookie(url, 'kr_oauth', '', 0);
  const state = url.searchParams.get('state');
  const code = url.searchParams.get('code');
  if (!code || !state || state !== parseCookies(req)[cname(url, 'kr_oauth')]) return redirect('/?auth=failed', [clear]);
  try {
    const r = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: env.GOOGLE_CLIENT_ID,
        client_secret: env.GOOGLE_CLIENT_SECRET,
        redirect_uri: url.origin + '/auth/google/callback',
        grant_type: 'authorization_code',
      }),
    });
    if (!r.ok) return redirect('/?auth=failed', [clear]);
    // The ID token comes straight from Google's token endpoint over TLS, so claims are checked
    // rather than re-verifying the signature (permitted by OpenID Connect Core 3.1.3.7).
    const { id_token } = await r.json();
    const claims = JSON.parse(b64urlDecode(String(id_token).split('.')[1]));
    const okIss = claims.iss === 'https://accounts.google.com' || claims.iss === 'accounts.google.com';
    if (!okIss || claims.aud !== env.GOOGLE_CLIENT_ID || !claims.sub || claims.exp * 1000 < nowMs()) return redirect('/?auth=failed', [clear]);

    await ensureSchema(env);
    const subHash = await sha256('google:' + claims.sub); // we store a hash, never the raw Google id
    let p = await env.DB.prepare('SELECT id, banned FROM players WHERE provider = ? AND sub_hash = ?').bind('google', subHash).first();
    if (!p) {
      await env.DB.prepare('INSERT INTO players(provider, sub_hash, created_at, last_seen) VALUES(?,?,?,?)').bind('google', subHash, nowMs(), nowMs()).run();
      p = await env.DB.prepare('SELECT id, banned FROM players WHERE provider = ? AND sub_hash = ?').bind('google', subHash).first();
    }
    if (p.banned) return redirect('/?auth=banned', [clear]);
    const tok = await newSession(env, p.id);
    return redirect('/?auth=ok', [clear, setCookie(url, 'kr_session', tok, SESSION_MS / 1000)]);
  } catch (e) {
    return redirect('/?auth=failed', [clear]);
  }
}

/* ---------------- sanitising what the browser sends ---------------- */
const ID = /^[a-z0-9]{0,12}$/;
const KEY = /^[a-z]{2,12}$/;
function cleanMap(o, valMax, keyRe, maxKeys) {
  const out = {};
  if (!o || typeof o !== 'object') return out;
  Object.keys(o).slice(0, maxKeys).forEach((k) => {
    if (keyRe.test(k)) { const v = int(o[k], 0, valMax); if (v != null) out[k] = v; }
  });
  return out;
}
const HIST_NUM = ['n', 'when', 'secs', 'stars', 'served', 'failed', 'burns', 'cold', 'opm', 'avgOrder', 'fastest', 'cps', 'peakCps', 'chops', 'wpm', 'acc', 'react', 'cmds', 'peakOrd', 'peakSt', 'util', 'idle', 'perfectTakes', 'takeAvg', 'apm', 'combo', 'tips', 'cash'];
function cleanSave(s) {
  if (!s || typeof s !== 'object') return null;
  const cfgIn = s.cfg && typeof s.cfg === 'object' ? s.cfg : {};
  const cfg = {};
  ['skin', 'hair', 'hat', 'hatColor', 'jacket', 'apron', 'acc', 'patch'].forEach((k) => {
    cfg[k] = typeof cfgIn[k] === 'string' && ID.test(cfgIn[k]) ? cfgIn[k] : '';
  });
  const st = s.stats && typeof s.stats === 'object' ? s.stats : {};
  const stats = {};
  ['served', 'earned', 'burns', 'best', 'fast', 'clean', 'gourmet', 'perfect'].forEach((k) => { stats[k] = int(st[k], 0, 1e7) ?? 0; });
  const hist = (Array.isArray(s.hist) ? s.hist : []).slice(-40).map((h) => {
    const o = {};
    HIST_NUM.forEach((k) => { const v = h && h[k] == null ? null : num(h && h[k], -1e9, 1e9); o[k] = v; });
    return o;
  });
  return {
    money: int(s.money, 0, 1e8) ?? 0,
    shifts: int(s.shifts, 0, 5000) ?? 0,
    lv: cleanMap(s.lv, 3, KEY, 30),
    dishes: cleanMap(s.dishes, 1, KEY, 30),
    own: cleanMap(s.own, 1, /^[a-z]{2,10}:[a-z0-9]{1,12}$/, 120),
    ach: cleanMap(s.ach, 1, KEY, 40),
    cfg, stats, hist,
  };
}

/* ---------------- rounds: plausibility + scoring ---------------- */
function roundScore(m) {
  const wpmPart = (m.wpm || 0) * Math.pow((m.acc == null ? 0 : m.acc) / 100, 2) * 1.2;
  const s = m.served * 10 + Math.min(m.opm, 12) * 25 + wpmPart + (m.cps || 0) * 10 + m.peakOrd * 15 + m.stars * 40 - m.burns * 25 - m.failed * 30 - m.cold * 15;
  return Math.max(0, Math.round(s));
}
/** Returns a clean round object, or a string explaining why it was rejected. */
function cleanRound(r) {
  if (!r || typeof r !== 'object') return 'No round data.';
  const g = (k, a, b) => (r[k] == null ? null : num(r[k], a, b));
  const m = {
    n: int(r.n, 0, 1e6) ?? 0, secs: int(r.secs, 0, 1e5), stars: int(r.stars, 0, 3), served: int(r.served, 0, 1000),
    failed: int(r.failed, 0, 1000), burns: int(r.burns, 0, 1000), cold: int(r.cold, 0, 1000),
    opm: g('opm', 0, 100), cps: g('cps', 0, 100), peakCps: g('peakCps', 0, 100), chops: int(r.chops, 0, 1e5),
    wpm: g('wpm', 0, 1e4), acc: g('acc', 0, 100), react: g('react', 0, 1e3), cmds: int(r.cmds, 0, 1e5),
    peakOrd: int(r.peakOrd, 0, 100), peakSt: int(r.peakSt, 0, 100), util: g('util', 0, 100), idle: g('idle', 0, 100),
    takeAvg: g('takeAvg', 0, 1e3), apm: g('apm', 0, 1e5), combo: int(r.combo, 0, 1000), tips: g('tips', 0, 1e6), cash: g('cash', -1e6, 1e7),
    perfectTakes: int(r.perfectTakes, 0, 1000),
  };
  for (const k of ['secs', 'stars', 'served', 'failed', 'burns', 'cold', 'opm', 'chops', 'cmds', 'peakOrd', 'peakSt', 'util', 'idle', 'apm', 'combo']) {
    if (m[k] == null) return `Missing ${k}.`;
  }
  // Humanly-possible limits. These stop obvious tampering; they cannot stop a careful cheater.
  if (m.secs < 40 || m.secs > 400) return 'Round length out of range.';
  const mins = m.secs / 60;
  if (m.served > Math.floor(mins * 14) + 2) return 'Too many orders for the round length.';
  if (Math.abs(m.opm - m.served / mins) > 0.2) return 'Orders per minute does not match dishes served.';
  if (m.wpm != null && (m.wpm > 200 || m.acc == null)) return 'Typing speed out of range.';
  if (m.cps != null && m.cps > 13) return 'Chop speed out of range.';
  if (m.peakCps != null && m.peakCps > 16) return 'Chop speed out of range.';
  if (m.chops > 14 * m.secs) return 'Too many chop taps.';
  if (m.react != null && m.cmds >= 3 && m.react < 0.25) return 'Command response time out of range.';
  if (m.takeAvg != null && m.takeAvg < 0.12) return 'Take-out reaction out of range.';
  if (m.peakOrd > 8 || m.peakSt > 14) return 'Multitasking out of range.';
  if (m.combo > m.served) return 'Combo larger than dishes served.';
  if (m.apm > 700) return 'Action rate out of range.';
  if (m.tips != null && m.tips > m.served * 80) return 'Tips out of range.';
  if (m.cash > m.served * 400 + 50) return 'Earnings out of range.';
  m.score = roundScore(m);
  return m;
}

function ratingFor(served, topScores) {
  const ri = rankOf(served);
  const lo = RANK_AT[ri], hi = RANK_AT[ri + 1];
  const progress = hi ? Math.floor(((served - lo) / (hi - lo)) * 199) : Math.min(199, Math.floor((served - lo) / 5));
  const skill = topScores.length ? Math.round(topScores.reduce((a, b) => a + b, 0) / topScores.length) : 0;
  return ri * 200 + progress + skill;
}

/* ---------------- handlers ---------------- */
async function handleMe(env, p) {
  const pos = p.name ? (await env.DB.prepare('SELECT COUNT(*)+1 AS c FROM players WHERE banned=0 AND name IS NOT NULL AND rating > ?').bind(p.rating).first()).c : null;
  return json({ signedIn: true, name: p.name, ver: p.ver, save: p.save_json ? JSON.parse(p.save_json) : null, rating: p.rating, pos });
}

async function handleName(req, env, p) {
  let body; try { body = await req.json(); } catch { return fail(400, 'bad_json'); }
  const c = checkName(body.name);
  if (!c.ok) return fail(400, 'invalid', c.msg);
  if (p.name && p.name.toLowerCase() === c.name.toLowerCase()) {
    if (p.name === c.name) return json({ name: p.name });
  } else if (p.name && nowMs() - p.name_changed_at < NAME_COOLDOWN_MS) {
    const days = Math.ceil((NAME_COOLDOWN_MS - (nowMs() - p.name_changed_at)) / 86400000);
    return fail(429, 'cooldown', `You can change your name again in ${days} day${days > 1 ? 's' : ''}.`);
  }
  try {
    // The first claim does not start the cooldown, so a typo in a brand new name can be fixed once.
    await env.DB.prepare('UPDATE players SET name = ?, name_changed_at = ? WHERE id = ?').bind(c.name, p.name ? nowMs() : 0, p.id).run();
  } catch (e) {
    return fail(409, 'taken', 'That name is already taken.');
  }
  return json({ name: c.name });
}

async function handleSync(req, env, p) {
  if (!p.name) return fail(403, 'name', 'Pick a chef name first.');
  const raw = await req.text();
  if (raw.length > MAX_BODY) return fail(413, 'too_big');
  let body; try { body = JSON.parse(raw); } catch { return fail(400, 'bad_json'); }
  const t = nowMs();
  if (t - p.last_sync < 1500) return fail(429, 'slow_down', 'Syncing too fast.');
  const save = cleanSave(body.save);
  if (!save) return fail(400, 'bad_save');

  // Two devices may have saved in between: the client must be based on the current version.
  if (int(body.baseVer, 0, 1e9) !== p.ver && p.save_json) {
    return json({ error: 'conflict', ver: p.ver, save: JSON.parse(p.save_json) }, 409);
  }

  // Prestige comes from lifetime dishes served. Clamp it to what is humanly possible for the shifts played.
  const served = Math.min(save.stats.served, 5000, Math.max(1, save.shifts) * 30);
  const ri = rankOf(served);

  let accepted = null, reason = null;
  if (body.round != null) {
    const m = cleanRound(body.round);
    if (typeof m === 'string') { accepted = false; reason = m; }
    else if (t - p.last_round_ts < m.secs * 700) { accepted = false; reason = 'Rounds submitted too quickly.'; }
    else {
      await env.DB.prepare(
        'INSERT INTO rounds(player_id, ts, n, secs, served, score, opm, wpm, acc, cps, chops, peak_ord, util, combo, stars, metrics_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
      ).bind(p.id, t, m.n, m.secs, m.served, m.score, m.opm, m.wpm, m.acc, m.cps, m.chops, m.peakOrd, m.util, m.combo, m.stars, JSON.stringify(m)).run();
      await env.DB.prepare('DELETE FROM rounds WHERE player_id = ? AND id NOT IN (SELECT id FROM rounds WHERE player_id = ? ORDER BY id DESC LIMIT ?)').bind(p.id, p.id, MAX_ROUNDS_KEPT).run();
      accepted = true;
      p.last_round_ts = t;
    }
  }

  const top = (await env.DB.prepare('SELECT score FROM rounds WHERE player_id = ? ORDER BY score DESC LIMIT 3').bind(p.id).all()).results.map((r) => r.score);
  const rating = ratingFor(served, top);
  const ver = p.ver + 1;
  await env.DB.prepare(
    'UPDATE players SET save_json=?, ver=?, served=?, rank_idx=?, rating=?, chef_json=?, last_sync=?, last_seen=?, last_round_ts=? WHERE id=?'
  ).bind(JSON.stringify(save), ver, served, ri, rating, JSON.stringify({ cfg: save.cfg, ri }), t, t, p.last_round_ts, p.id).run();
  const pos = (await env.DB.prepare('SELECT COUNT(*)+1 AS c FROM players WHERE banned=0 AND name IS NOT NULL AND rating > ?').bind(rating).first()).c;
  return json({ ver, accepted, reason, rating, pos });
}

/* Per-round boards: each player's single best round for the metric. */
const ROUND_BOARDS = {
  opm: { col: 'opm', sub: 'served', where: '' },
  wpm: { col: 'wpm', sub: 'acc', where: 'AND r.acc >= 90' }, // typing only counts when accurate
  cps: { col: 'cps', sub: 'chops', where: 'AND r.chops >= 15' },
  multi: { col: 'peak_ord', sub: 'util', where: '', tie: ', r.util DESC' },
  combo: { col: 'combo', sub: 'served', where: '' },
};
async function handleLeaderboard(env, url, me) {
  const board = url.searchParams.get('board') || 'rating';
  const week = url.searchParams.get('period') === 'week';
  const since = week ? nowMs() - WEEK_MS : 0;
  let rows = [], myPos = null, myVal = null;
  const shape = (r, i) => {
    let chef = {}; try { chef = JSON.parse(r.chef_json || '{}'); } catch {}
    return { pos: i + 1, name: r.name, ri: r.rank_idx, cfg: chef.cfg || {}, v: r.v, sub: r.sub ?? null };
  };
  if (board === 'rating') {
    const q = await env.DB.prepare('SELECT name, rank_idx, chef_json, rating AS v, served AS sub FROM players WHERE banned=0 AND name IS NOT NULL AND rating > 0 ORDER BY rating DESC, id LIMIT 50').all();
    rows = q.results.map(shape);
    if (me && me.name) { myVal = me.rating; myPos = (await env.DB.prepare('SELECT COUNT(*)+1 AS c FROM players WHERE banned=0 AND name IS NOT NULL AND rating > ?').bind(me.rating).first()).c; }
  } else if (board === 'prestige') {
    const q = await env.DB.prepare('SELECT name, rank_idx, chef_json, served AS v, rating AS sub FROM players WHERE banned=0 AND name IS NOT NULL AND served > 0 ORDER BY rank_idx DESC, served DESC, id LIMIT 50').all();
    rows = q.results.map(shape);
    if (me && me.name) { myVal = me.served; myPos = (await env.DB.prepare('SELECT COUNT(*)+1 AS c FROM players WHERE banned=0 AND name IS NOT NULL AND (rank_idx > ? OR (rank_idx = ? AND served > ?))').bind(me.rank_idx, me.rank_idx, me.served).first()).c; }
  } else if (ROUND_BOARDS[board]) {
    const b = ROUND_BOARDS[board];
    const q = await env.DB.prepare(
      `SELECT p.name, p.rank_idx, p.chef_json, p.id AS pid, t.v, t.sub FROM (
         SELECT r.player_id AS pid, r.${b.col} AS v, r.${b.sub} AS sub,
                ROW_NUMBER() OVER (PARTITION BY r.player_id ORDER BY r.${b.col} DESC${b.tie || ''}, r.ts) AS rn
         FROM rounds r WHERE r.ts >= ? AND r.${b.col} IS NOT NULL ${b.where}
       ) t JOIN players p ON p.id = t.pid
       WHERE t.rn = 1 AND p.banned = 0 AND p.name IS NOT NULL
       ORDER BY t.v DESC, p.id LIMIT 200`
    ).bind(since).all();
    const all = q.results;
    rows = all.slice(0, 50).map(shape);
    if (me) { const i = all.findIndex((r) => r.pid === me.id); if (i >= 0) { myPos = i + 1; myVal = all[i].v; } }
  } else return fail(400, 'bad_board');
  return json({ board, period: week ? 'week' : 'all', rows, me: myPos ? { pos: myPos, v: myVal } : null });
}

async function handlePlayer(env, url) {
  const name = String(url.searchParams.get('name') || '').trim();
  const p = await env.DB.prepare('SELECT * FROM players WHERE name = ? AND banned = 0').bind(name).first();
  if (!p) return fail(404, 'not_found');
  const best = await env.DB.prepare(
    `SELECT COUNT(*) AS rounds, MAX(score) AS score, MAX(opm) AS opm, MAX(CASE WHEN acc >= 90 THEN wpm END) AS wpm,
            MAX(CASE WHEN chops >= 15 THEN cps END) AS cps, MAX(peak_ord) AS peak_ord, MAX(combo) AS combo FROM rounds WHERE player_id = ?`
  ).bind(p.id).first();
  let save = {}; try { save = JSON.parse(p.save_json || '{}'); } catch {}
  const pos = (await env.DB.prepare('SELECT COUNT(*)+1 AS c FROM players WHERE banned=0 AND name IS NOT NULL AND rating > ?').bind(p.rating).first()).c;
  let chef = {}; try { chef = JSON.parse(p.chef_json || '{}'); } catch {}
  return json({
    name: p.name, ri: p.rank_idx, cfg: chef.cfg || {}, rating: p.rating, pos, served: p.served,
    since: p.created_at, shifts: save.shifts || 0, ach: Object.keys(save.ach || {}), best,
  });
}

async function handleBan(req, env) {
  const auth = req.headers.get('authorization') || '';
  if (!env.ADMIN_TOKEN || auth !== 'Bearer ' + env.ADMIN_TOKEN) return fail(401, 'unauthorized');
  let b; try { b = await req.json(); } catch { return fail(400, 'bad_json'); }
  const r = await env.DB.prepare('UPDATE players SET banned = ? WHERE name = ?').bind(b.banned === false ? 0 : 1, String(b.name || '')).run();
  if (b.banned !== false) await env.DB.prepare('DELETE FROM sessions WHERE player_id IN (SELECT id FROM players WHERE name = ?)').bind(String(b.name || '')).run();
  return json({ ok: true, changed: r.meta ? r.meta.changes : null });
}

/* ---------------- router ---------------- */
export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const path = url.pathname;
    try {
      if (!path.startsWith('/api/') && !path.startsWith('/auth/')) {
        return env.ASSETS ? env.ASSETS.fetch(req) : new Response('Not found', { status: 404 });
      }
      if (req.method === 'POST') {
        const origin = req.headers.get('origin');
        if (origin && origin !== url.origin) return fail(403, 'bad_origin'); // CSRF guard on top of SameSite cookies
      }
      if (path === '/auth/google' && req.method === 'GET') return googleStart(env, url);
      if (path === '/auth/google/callback' && req.method === 'GET') return googleCallback(req, env, url);
      if (path === '/api/config') return json({ google: !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET) });

      await ensureSchema(env);
      const player = await getPlayer(req, env, url);

      if (path === '/auth/logout' && req.method === 'POST') {
        const tok = parseCookies(req)[cname(url, 'kr_session')];
        if (tok) await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256(tok)).run();
        return json({ ok: true }, 200, { 'set-cookie': setCookie(url, 'kr_session', '', 0) });
      }
      if (path === '/api/leaderboard' && req.method === 'GET') return handleLeaderboard(env, url, player);
      if (path === '/api/player' && req.method === 'GET') return handlePlayer(env, url);
      if (path === '/api/admin/ban' && req.method === 'POST') return handleBan(req, env);
      if (path === '/api/name-check' && req.method === 'GET') {
        const c = checkName(url.searchParams.get('name'));
        if (!c.ok) return json({ ok: false, msg: c.msg });
        const hit = await env.DB.prepare('SELECT id FROM players WHERE name = ?').bind(c.name).first();
        const mine = hit && player && hit.id === player.id;
        return json({ ok: !hit || mine, msg: !hit || mine ? 'Looks good!' : 'That name is already taken.' });
      }

      if (path === '/api/me' && req.method === 'GET') return player ? handleMe(env, player) : json({ signedIn: false });
      if (!player) return fail(401, 'auth', 'Please sign in.');
      if (path === '/api/name' && req.method === 'POST') return handleName(req, env, player);
      if (path === '/api/sync' && req.method === 'POST') return handleSync(req, env, player);
      return fail(404, 'not_found');
    } catch (e) {
      return fail(500, 'server', 'Something went wrong.');
    }
  },
};

export { cleanRound, cleanSave, checkName, roundScore, ratingFor, rankOf };

/**
 * Kitchen Rush backend (Cloudflare Worker + D1).
 *
 * Routes (everything else is served as static files from /public):
 *   GET  /auth/google            start Google sign-in
 *   GET  /auth/google/callback   finish sign-in, create session
 *   GET  /auth/apple             start Sign in with Apple
 *   GET  /auth/apple/callback    finish Apple sign-in
 *   POST /auth/logout            end session
 *   GET  /api/config             which sign-in options are configured
 *   GET  /api/me                 current player + cloud save (or {signedIn:false})
 *   GET  /api/name-check?name=   is a chef name valid and free?
 *   POST /api/name               claim / change chef name
 *   POST /api/sync               save chef snapshot (+ optionally submit a round)
 *   GET  /api/leaderboard        public boards
 *   GET  /api/player?name=       public chef card
 *   GET  /api/daily?day=&scope=  daily challenge board (all or friends)
 *   POST /api/daily              submit a daily challenge time
 *   POST /api/friends[/remove]   follow / unfollow a chef by exact name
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
  `CREATE TABLE IF NOT EXISTS daily(player_id INTEGER NOT NULL, day TEXT NOT NULL, recipe TEXT, secs REAL, burns INTEGER, cold INTEGER, score REAL NOT NULL, tries INTEGER NOT NULL DEFAULT 1, ts INTEGER NOT NULL, metrics_json TEXT, PRIMARY KEY(player_id, day))`,
  `CREATE INDEX IF NOT EXISTS daily_day ON daily(day, score)`,
  `CREATE TABLE IF NOT EXISTS daily_late(player_id INTEGER NOT NULL, day TEXT NOT NULL, recipe TEXT, secs REAL, burns INTEGER, cold INTEGER, score REAL NOT NULL, tries INTEGER NOT NULL DEFAULT 1, ts INTEGER NOT NULL, metrics_json TEXT, PRIMARY KEY(player_id, day))`,
  `CREATE INDEX IF NOT EXISTS daily_late_day ON daily_late(day, score)`,
  `CREATE TABLE IF NOT EXISTS friends(player_id INTEGER NOT NULL, friend_id INTEGER NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(player_id, friend_id))`,
];
const schemaReady = new WeakMap(); // one migration per database binding
function ensureSchema(env) {
  let p = schemaReady.get(env.DB);
  if (!p) {
    p = env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s))).catch((e) => { schemaReady.delete(env.DB); throw e; });
    schemaReady.set(env.DB, p);
  }
  return p;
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

    return await finishLogin(env, url, 'google', claims.sub, clear);
  } catch (e) {
    return redirect('/?auth=failed', [clear]);
  }
}

async function finishLogin(env, url, provider, sub, clear) {
  await ensureSchema(env);
  const subHash = await sha256(provider + ':' + sub); // we store a hash, never the raw provider id
  let p = await env.DB.prepare('SELECT id, banned FROM players WHERE provider = ? AND sub_hash = ?').bind(provider, subHash).first();
  if (!p) {
    await env.DB.prepare('INSERT INTO players(provider, sub_hash, created_at, last_seen) VALUES(?,?,?,?)').bind(provider, subHash, nowMs(), nowMs()).run();
    p = await env.DB.prepare('SELECT id, banned FROM players WHERE provider = ? AND sub_hash = ?').bind(provider, subHash).first();
  }
  if (p.banned) return redirect('/?auth=banned', [clear]);
  const tok = await newSession(env, p.id);
  return redirect('/?auth=ok', [clear, setCookie(url, 'kr_session', tok, SESSION_MS / 1000)]);
}

/* ---- Sign in with Apple. The client secret is a short-lived ES256 JWT signed with the .p8 key. ---- */
const appleReady = (env) => !!(env.APPLE_CLIENT_ID && env.APPLE_TEAM_ID && env.APPLE_KEY_ID && env.APPLE_PRIVATE_KEY);
function b64urlEnc(buf) {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = ''; b.forEach((c) => { s += String.fromCharCode(c); });
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function appleSecret(env) {
  const pem = String(env.APPLE_PRIVATE_KEY).replace(/\\n/g, '\n').replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const enc = (o) => b64urlEnc(new TextEncoder().encode(JSON.stringify(o)));
  const now = Math.floor(nowMs() / 1000);
  const head = enc({ alg: 'ES256', kid: env.APPLE_KEY_ID, typ: 'JWT' });
  const body = enc({ iss: env.APPLE_TEAM_ID, iat: now, exp: now + 600, aud: 'https://appleid.apple.com', sub: env.APPLE_CLIENT_ID });
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(head + '.' + body));
  return head + '.' + body + '.' + b64urlEnc(sig);
}
function appleStart(env, url) {
  if (!appleReady(env)) return new Response('Apple sign-in is not configured on this site yet.', { status: 503 });
  const state = rand(16);
  const q = new URLSearchParams({
    client_id: env.APPLE_CLIENT_ID,
    redirect_uri: url.origin + '/auth/apple/callback',
    response_type: 'code',
    state, // no scope on purpose: only the stable account id, no name or email
  });
  return redirect('https://appleid.apple.com/auth/authorize?' + q, [setCookie(url, 'kr_oauth', state, 600)]);
}
async function appleCallback(req, env, url) {
  const clear = setCookie(url, 'kr_oauth', '', 0);
  const state = url.searchParams.get('state');
  const code = url.searchParams.get('code');
  if (!appleReady(env) || !code || !state || state !== parseCookies(req)[cname(url, 'kr_oauth')]) return redirect('/?auth=failed', [clear]);
  try {
    const r = await fetch('https://appleid.apple.com/auth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: env.APPLE_CLIENT_ID,
        client_secret: await appleSecret(env),
        redirect_uri: url.origin + '/auth/apple/callback',
        grant_type: 'authorization_code',
      }),
    });
    if (!r.ok) return redirect('/?auth=failed', [clear]);
    const { id_token } = await r.json(); // straight from Apple's token endpoint over TLS (OIDC Core 3.1.3.7)
    const claims = JSON.parse(b64urlDecode(String(id_token).split('.')[1]));
    if (claims.iss !== 'https://appleid.apple.com' || claims.aud !== env.APPLE_CLIENT_ID || !claims.sub || claims.exp * 1000 < nowMs()) return redirect('/?auth=failed', [clear]);
    return await finishLogin(env, url, 'apple', claims.sub, clear);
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
const LV_MAX = { combo: 5, ninja: 4, hours: 5, prem: 8, star: 25 };
function cleanSave(s) {
  if (!s || typeof s !== 'object') return null;
  const cfgIn = s.cfg && typeof s.cfg === 'object' ? s.cfg : {};
  const cfg = {};
  ['gender', 'style', 'stache', 'beard', 'lashes', 'shadow', 'lip', 'skin', 'hair', 'hat', 'hatColor', 'jacket', 'apron', 'acc', 'patch', 'kitchen', 'wall', 'pet'].forEach((k) => {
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
    lv: Object.fromEntries(Object.entries(cleanMap(s.lv, 99, KEY, 30)).map(([k, v]) => [k, Math.min(v, LV_MAX[k] || 3)])),
    dishes: cleanMap(s.dishes, 1, KEY, 30),
    own: cleanMap(s.own, 1, /^[a-z]{2,10}:[a-z0-9]{1,12}$/, 120),
    ach: cleanMap(s.ach, 1, KEY, 40),
    cfg, stats, hist,
    menu: Array.isArray(s.menu) ? s.menu.filter((x) => typeof x === 'string' && /^[a-z0-9]{1,12}$/.test(x)).slice(0, 140) : null,
    dn: cleanMap(s.dn, 1e7, /^[a-z0-9]{1,12}$/, 120),
    de: cleanMap(s.de, 1e9, /^[a-z0-9]{1,12}$/, 120),
    ds: cleanMap(s.ds, 1e9, /^[a-z0-9]{1,12}$/, 120),
    dx: cleanMap(s.dx, 1, /^d\d{8}$/, 120),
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


/* ---------------- daily challenge ---------------- */
async function smallBody(req) { const raw = await req.text(); if (raw.length > 4096) throw new Error('too big'); return raw; }
const BURN_PENALTY = 10, COLD_PENALTY = 8; // seconds added to the final time
const MAX_FRIENDS = 50;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const utcDay = (t = nowMs()) => new Date(t).toISOString().slice(0, 10);
const MIN_DAILY_SECS = 25, MAX_DAILY_SECS = 3600;

function dailyMetrics(m) {
  if (!m || typeof m !== 'object') return 'Missing result.';
  const secs = num(m.secs, 0, 1e5);
  if (secs == null || secs < MIN_DAILY_SECS || secs > MAX_DAILY_SECS) return 'That time is not possible.';
  const burns = int(m.burns, 0, 60), cold = int(m.cold, 0, 60);
  if (burns == null || cold == null) return 'Bad penalty counts.';
  const g = (k, lo, hi) => (m[k] == null ? null : num(m[k], lo, hi));
  const o = { secs: Math.round(secs * 10) / 10, burns, cold, cps: g('cps', 0, 30), wpm: g('wpm', 0, 250), acc: g('acc', 0, 100), apm: g('apm', 0, 600), actions: int(m.actions, 0, 5000) ?? 0 };
  if (o.wpm != null && (o.wpm > 200 || o.acc == null)) return 'Typing speed out of range.';
  if (o.cps != null && o.cps > 14) return 'Chop speed out of range.';
  o.score = Math.round((o.secs + burns * BURN_PENALTY + cold * COLD_PENALTY) * 10) / 10;
  return o;
}

const LATE_DAYS = 14, GRACE_MS = 20 * 60 * 1000;
// Daily days follow the player's own calendar day. tz is Date.getTimezoneOffset() (minutes, west positive).
const tzOf = (v) => { const n = Math.trunc(Number(v)); return Number.isFinite(n) && n >= -840 && n <= 720 ? n : 0; };
const localDayAt = (t, tz) => utcDay(t - tz * 60000);
const tableFor = (late) => (late ? 'daily_late' : 'daily');
async function dailyRows(env, day, ids, late) {
  const where = ids ? `AND d.player_id IN (${ids.map(() => '?').join(',') || 'NULL'})` : '';
  const q = await env.DB.prepare(
    `SELECT d.player_id AS pid, d.score, d.secs, d.burns, d.cold, d.tries, d.recipe, d.metrics_json, p.name, p.rank_idx, p.chef_json
     FROM ${tableFor(late)} d JOIN players p ON p.id = d.player_id
     WHERE d.day = ? AND p.banned = 0 AND p.name IS NOT NULL ${where}
     ORDER BY d.score ASC, d.ts ASC LIMIT 200`
  ).bind(day, ...(ids || [])).all();
  return q.results.map((r, i) => {
    let chef = {}, m = {}; try { chef = JSON.parse(r.chef_json || '{}'); } catch {} try { m = JSON.parse(r.metrics_json || '{}'); } catch {}
    return { pos: i + 1, pid: r.pid, name: r.name, ri: r.rank_idx, cfg: chef.cfg || {}, score: r.score, secs: r.secs, burns: r.burns, cold: r.cold, tries: r.tries, recipe: r.recipe,
      cps: m.cps ?? null, wpm: m.wpm ?? null, acc: m.acc ?? null, apm: m.apm ?? null, actions: m.actions ?? null };
  });
}
async function friendList(env, me) {
  const q = await env.DB.prepare(
    'SELECT p.id, p.name, p.rank_idx, p.chef_json FROM friends f JOIN players p ON p.id = f.friend_id WHERE f.player_id = ? AND p.banned = 0 AND p.name IS NOT NULL ORDER BY p.name COLLATE NOCASE'
  ).bind(me.id).all();
  return q.results.map((r) => { let chef = {}; try { chef = JSON.parse(r.chef_json || '{}'); } catch {} return { id: r.id, name: r.name, ri: r.rank_idx, cfg: chef.cfg || {} }; });
}
async function handleDailyGet(env, url, me) {
  const tz = tzOf(url.searchParams.get('tz')), now = nowMs();
  const day = url.searchParams.get('day') || localDayAt(now, tz);
  if (!DAY_RE.test(day) || day > localDayAt(now, tz) || day < localDayAt(now - LATE_DAYS * 24 * 3600 * 1000, tz)) return fail(400, 'bad_day');
  const scope = url.searchParams.get('scope') === 'friends' ? 'friends' : 'all';
  let friends = [], ids = null;
  if (me && me.name) {
    friends = await friendList(env, me);
    if (scope === 'friends') ids = [me.id, ...friends.map((f) => f.id)];
  }
  if (scope === 'friends' && !ids) return json({ day, scope, rows: [], me: null, friends, signedIn: !!me });
  const late = url.searchParams.get('board') === 'late';
  if (late && day >= localDayAt(now - GRACE_MS, tz)) return json({ day, scope, board: 'late', rows: [], me: null, friends: friends.map(({ id, ...f }) => f), signedIn: !!(me && me.name) });
  const all = await dailyRows(env, day, ids, late);
  const mine = me ? all.find((r) => r.pid === me.id) : null;
  const strip = ({ pid, ...r }) => r;
  return json({ day, scope, board: late ? 'late' : 'ontime', rows: all.slice(0, 50).map(strip), me: mine ? strip(mine) : null, friends: friends.map(({ id, ...f }) => f), signedIn: !!(me && me.name) });
}
async function handleDailyPost(req, env, p) {
  if (!p.name) return fail(409, 'name', 'Pick a chef name first.');
  let body; try { body = JSON.parse(await smallBody(req)); } catch { return fail(400, 'bad_json'); }
  const day = String(body.day || '');
  const t = nowMs(), tz = tzOf(body.tz);
  if (!DAY_RE.test(day) || day > localDayAt(t, tz) || day < localDayAt(t - LATE_DAYS * 24 * 3600 * 1000, tz)) return fail(400, 'stale_day', 'That daily challenge is too old.');
  const late = day !== localDayAt(t, tz) && day !== localDayAt(t - GRACE_MS, tz);
  const T = tableFor(late);
  const m = dailyMetrics(body.m);
  if (typeof m === 'string') return fail(400, 'implausible', m);
  const recipe = /^[a-z0-9_]{1,30}$/.test(String(body.recipe || '')) ? body.recipe : '';
  const prev = await env.DB.prepare(`SELECT score, tries, ts FROM ${T} WHERE player_id = ? AND day = ?`).bind(p.id, day).first();
  if (prev && t - prev.ts < MIN_DAILY_SECS * 1000) return fail(429, 'slow_down', 'Submitted too quickly.');
  let best = true;
  const mj = JSON.stringify({ cps: m.cps, wpm: m.wpm, acc: m.acc, apm: m.apm, actions: m.actions });
  if (!prev) {
    await env.DB.prepare(`INSERT INTO ${T}(player_id, day, recipe, secs, burns, cold, score, tries, ts, metrics_json) VALUES(?,?,?,?,?,?,?,?,?,?)`).bind(p.id, day, recipe, m.secs, m.burns, m.cold, m.score, 1, t, mj).run();
  } else if (m.score < prev.score) {
    await env.DB.prepare(`UPDATE ${T} SET recipe=?, secs=?, burns=?, cold=?, score=?, tries=tries+1, ts=?, metrics_json=? WHERE player_id=? AND day=?`).bind(recipe, m.secs, m.burns, m.cold, m.score, t, mj, p.id, day).run();
  } else {
    best = false;
    await env.DB.prepare(`UPDATE ${T} SET tries=tries+1, ts=? WHERE player_id=? AND day=?`).bind(t, p.id, day).run();
  }
  const bestScore = best ? m.score : prev.score;
  const pos = (await env.DB.prepare(`SELECT COUNT(*)+1 AS c FROM ${T} d JOIN players q ON q.id = d.player_id WHERE d.day = ? AND q.banned = 0 AND q.name IS NOT NULL AND d.score < ?`).bind(day, bestScore).first()).c;
  const total = (await env.DB.prepare(`SELECT COUNT(*) AS c FROM ${T} d JOIN players q ON q.id = d.player_id WHERE d.day = ? AND q.banned = 0 AND q.name IS NOT NULL`).bind(day).first()).c;
  return json({ ok: true, late, best, score: m.score, bestScore, pos, total });
}
/* Runs saved before the local-day change were filed under the UTC date of the run. Move each one to the date it was
   played in the player's own time zone. Safe to repeat: rows already on their local date are left alone. */
async function handleDailyMigrate(req, env, p) {
  let body; try { body = JSON.parse(await smallBody(req)); } catch { return fail(400, 'bad_json'); }
  const tz = tzOf(body.tz);
  const rows = (await env.DB.prepare('SELECT day, score, ts FROM daily WHERE player_id = ?').bind(p.id).all()).results;
  const todo = rows.filter((r) => utcDay(r.ts) === r.day && localDayAt(r.ts, tz) !== r.day);
  todo.sort((a, b) => (tz > 0 ? a.day.localeCompare(b.day) : b.day.localeCompare(a.day)));
  let moved = 0;
  for (const r of todo) {
    const to = localDayAt(r.ts, tz);
    const there = await env.DB.prepare('SELECT score FROM daily WHERE player_id = ? AND day = ?').bind(p.id, to).first();
    if (!there) await env.DB.prepare('UPDATE daily SET day = ? WHERE player_id = ? AND day = ?').bind(to, p.id, r.day).run();
    else {
      if (r.score < there.score) await env.DB.prepare('DELETE FROM daily WHERE player_id = ? AND day = ?').bind(p.id, to).run(), await env.DB.prepare('UPDATE daily SET day = ? WHERE player_id = ? AND day = ?').bind(to, p.id, r.day).run();
      else await env.DB.prepare('DELETE FROM daily WHERE player_id = ? AND day = ?').bind(p.id, r.day).run();
    }
    moved++;
  }
  return json({ ok: true, moved });
}
async function handleFriends(req, env, p, remove) {
  if (!p.name) return fail(409, 'name', 'Pick a chef name first.');
  let body; try { body = JSON.parse(await smallBody(req)); } catch { return fail(400, 'bad_json'); }
  const name = String(body.name || '').trim();
  const f = await env.DB.prepare('SELECT id, name FROM players WHERE name = ? AND banned = 0').bind(name).first();
  if (!f) return fail(404, 'not_found', 'No chef with that exact name.');
  if (f.id === p.id) return fail(400, 'self', 'That is you!');
  if (remove) {
    await env.DB.prepare('DELETE FROM friends WHERE player_id = ? AND friend_id = ?').bind(p.id, f.id).run();
  } else {
    const n = (await env.DB.prepare('SELECT COUNT(*) AS c FROM friends WHERE player_id = ?').bind(p.id).first()).c;
    if (n >= MAX_FRIENDS) return fail(400, 'limit', 'Friend list is full.');
    await env.DB.prepare('INSERT OR IGNORE INTO friends(player_id, friend_id, created_at) VALUES(?,?,?)').bind(p.id, f.id, nowMs()).run();
  }
  return json({ ok: true, friends: (await friendList(env, p)).map(({ id, ...x }) => x) });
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
      if (path === '/auth/apple' && req.method === 'GET') return appleStart(env, url);
      if (path === '/auth/apple/callback' && req.method === 'GET') return appleCallback(req, env, url);
      if (path === '/api/config') return json({ google: !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET), apple: appleReady(env) });

      await ensureSchema(env);
      const player = await getPlayer(req, env, url);

      if (path === '/auth/logout' && req.method === 'POST') {
        const tok = parseCookies(req)[cname(url, 'kr_session')];
        if (tok) await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256(tok)).run();
        return json({ ok: true }, 200, { 'set-cookie': setCookie(url, 'kr_session', '', 0) });
      }
      if (path === '/api/leaderboard' && req.method === 'GET') return handleLeaderboard(env, url, player);
      if (path === '/api/player' && req.method === 'GET') return handlePlayer(env, url);
      if (path === '/api/daily' && req.method === 'GET') return handleDailyGet(env, url, player);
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
      if (path === '/api/daily' && req.method === 'POST') return handleDailyPost(req, env, player);
      if (path === '/api/daily/migrate' && req.method === 'POST') return handleDailyMigrate(req, env, player);
      if (path === '/api/friends' && req.method === 'POST') return handleFriends(req, env, player, false);
      if (path === '/api/friends/remove' && req.method === 'POST') return handleFriends(req, env, player, true);
      return fail(404, 'not_found');
    } catch (e) {
      return fail(500, 'server', 'Something went wrong.');
    }
  },
};

export { cleanRound, cleanSave, checkName, roundScore, ratingFor, rankOf, dailyMetrics, utcDay };

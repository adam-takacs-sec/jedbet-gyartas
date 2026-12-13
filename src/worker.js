import { computeMaturity, hoursToTarget, maturityInit, maturityAdd, maturityResult } from './maturity.js';
import { TEMPLATES, PANEL_TEMPLATES, TZ, HttpError, bad, notFound, json, body, num, str, localDate, localDateTime, localToIso } from './util.js';
import { routeNap, HOURS_SQL, ensureBoxFree } from './napi.js';
import { routeNow } from './now.js';
import { BOX_DEFAULTS, cleanSettings, decide, phaseAt, PHASE_NAMES, coolStartMs } from './box.js';
import { livePage } from './live.js';

// ---------------------------------------------------------------------------
// Beállítások
// ---------------------------------------------------------------------------
export { TEMPLATES } from './util.js';
const POUR_STATUSES = ['Kötés alatt', 'Raktározott', 'Lefoglalt', 'Beépítve', 'Selejt'];
const PALLET_STATUSES = ['Raktáron', 'Lefoglalt', 'Kiszállítva', 'Selejt'];
const MATERIALS = { cement: 'Cement', viz: 'Víz', kavics: 'Kavics', folyosito: 'Folyósító', kalcidur: 'Kalcidur' };
const SITE = { lat: 47.65, lon: 17.92 }; // Bana
// Okos dugaljak: azonosító → meta kulcs előtag (a fűtőé a korábbi „heater”, hogy megmaradjon az állapota).
const PLUGS = { futo: 'heater', venti: 'fan' };

// ---------------------------------------------------------------------------
// Belépő
// ---------------------------------------------------------------------------
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      // doboz.jedbet.xyz: csak az élő nézet, semmi más (/<kulcs> és /<kulcs>/data).
      if (url.hostname === LIVE_HOST) {
        const m = url.pathname.match(/^\/([\w-]{8,64})(\/data)?\/?$/);
        if (request.method !== 'GET' || !m) return new Response('Nem található.', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
        if (!(await liveKeyOk(env.DB, m[1]))) {
          return m[2] ? json({ error: 'forbidden' }, 403) : new Response('Ez a link nem érvényes.', { status: 403, headers: { 'content-type': 'text/plain; charset=utf-8' } });
        }
        return m[2] ? json(await liveData(env.DB, url.searchParams.get('since'))) : livePage();
      }
      // Élő nézet a családnak: saját kulccsal, a Pi tokenje nélkül.
      if (url.pathname === '/device/elo' || url.pathname === '/device/elo/data') {
        if (request.method !== 'GET') return json({ error: 'method' }, 405);
        if (!(await liveKeyOk(env.DB, url.searchParams.get('k')))) {
          return url.pathname === '/device/elo' ? new Response('Ez a link nem érvényes.', { status: 403 }) : json({ error: 'forbidden' }, 403);
        }
        return url.pathname === '/device/elo' ? livePage() : json(await liveData(env.DB, url.searchParams.get('since')));
      }
      if (url.pathname.startsWith('/device/')) {
        if (!deviceAuthorized(request, env)) return json({ error: 'unauthorized' }, 401);
        return await routeDevice(request, env, url);
      }
      if (url.pathname.startsWith('/api/')) {
        const user = await accessUser(request, env);
        if (!user) return json({ error: 'unauthorized' }, 401);
        return await routeApi(request, env, url, user);
      }
      return env.ASSETS.fetch(request);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      console.error(e);
      return json({ error: 'Szerverhiba' }, 500);
    }
  },

  // 10 percenként: a Nubila-állomás hőmérsékletét eltároljuk, mint egy „levegő” szenzort.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(logStation(env));
  },
};

const STATION_SENSOR = 'nubila-allomas';
const LIVE_HOST = 'doboz.jedbet.xyz';
const liveUrl = (key) => `https://${LIVE_HOST}/${key}`;

// A saját állomás legfrissebb mérése az eszköz sorozatszáma alapján:
//   GET https://api.nubila.ai/api/v1/weather/device/{SN}?limit=1   (Authorization: Bearer <token>)
// A token a Nubila-fiók bejelentkezési tokenje (JWT, kb. 90 napig él), ezért a lejáratát is visszaadjuk.
// Token: ha NUBILA_EMAIL + NUBILA_PASSWORD titok van, a Worker maga jelentkezik be
// (POST /api/v1/login), és a tokent a D1 meta táblában tartja, amíg le nem jár.
// Ha csak NUBILA_TOKEN van, azt használja (ilyenkor kb. 90 naponta cserélni kell).
async function nubilaToken(env, { force = false } = {}) {
  const valid = (t) => t && (!jwtExp(t) || Date.parse(jwtExp(t)) > Date.now() + 3600_000);
  const canLogin = env.NUBILA_EMAIL && env.NUBILA_PASSWORD;
  if (!force) {
    const row = await env.DB.prepare(`SELECT value FROM meta WHERE key = 'nubila_token'`).first().catch(() => null);
    if (row && valid(row.value)) return row.value;
    if (!canLogin && valid((env.NUBILA_TOKEN || '').trim())) return env.NUBILA_TOKEN.trim();
  }
  if (!canLogin) return (env.NUBILA_TOKEN || '').trim() || null;
  const res = await fetch('https://api.nubila.ai/api/v1/login', {
    method: 'POST', headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify({ email: env.NUBILA_EMAIL, password: env.NUBILA_PASSWORD }),
  }).catch(() => null);
  if (!res || !res.ok) { console.warn('Nubila login sikertelen', res && res.status); return null; }
  const token = findJwt(await res.json().catch(() => null));
  if (!token) { console.warn('Nubila login: nincs token a válaszban'); return null; }
  await env.DB.prepare(`INSERT INTO meta (key, value) VALUES ('nubila_token', ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(token).run();
  return token;
}

function findJwt(v) {
  if (typeof v === 'string') return /^eyJ[\w-]+\.[\w-]+\.[\w-]+$/.test(v) ? v : null;
  if (v && typeof v === 'object') for (const x of Object.values(v)) { const t = findJwt(x); if (t) return t; }
  return null;
}

async function fetchNubila(env) {
  const sn = (env.NUBILA_DEVICE_SN || '').trim();
  if (!sn) return { error: 'Nincs beállítva a NUBILA_DEVICE_SN' };
  let token = await nubilaToken(env);
  if (!token) return { error: 'Nincs Nubila-belépés (NUBILA_EMAIL + NUBILA_PASSWORD) vagy -token' };
  // A „limit” paramétert a Nubila figyelmen kívül hagyja, és a listát NEM időrendben adja
  // (hőmérséklet szerint rendezve jön), ezért mindent lekérünk, és mi rendezzük idő szerint.
  const url = `https://api.nubila.ai/api/v1/weather/device/${encodeURIComponent(sn)}?limit=50`;
  let res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } }).catch(() => null);
  if (res && res.status === 401) {
    const fresh = await nubilaToken(env, { force: true });
    if (fresh && fresh !== token) {
      token = fresh;
      res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } }).catch(() => null);
    }
  }
  const token_expires = env.NUBILA_EMAIL && env.NUBILA_PASSWORD ? null : jwtExp(token);
  if (!res || !res.ok) {
    return { error: res ? (res.status === 401 ? 'A Nubila elutasította a belépést' : `Nubila hiba (${res.status})`) : 'Nubila nem elérhető', token_expires };
  }
  const body = await res.json().catch(() => null);
  const raw = Array.isArray(body?.data) ? body.data : Array.isArray(body) ? body : body?.data ? [body.data] : [];
  const n = (v) => (v === undefined || v === null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
  const list = raw
    .filter((d) => d && Number.isFinite(Number(d.temperature)) && !Number.isNaN(Date.parse(d.created_at)))
    .map((d) => ({
      temp: Number(d.temperature), humidity: n(d.humidity), wind_speed: n(d.wind_speed),
      wind_direction: n(d.wind_direction), pressure: n(d.pressure), rain: n(d.rain),
      ts: new Date(d.created_at).toISOString(),
    }))
    .sort((a, b) => (a.ts < b.ts ? 1 : -1)); // legfrissebb elöl
  if (!list.length) return { error: 'Nubila: nincs mérés a válaszban', token_expires };
  return { ...list[0], history: list, token_expires };
}

function jwtExp(token) {
  try {
    const p = JSON.parse(b64urlText(token.split('.')[1]));
    return p.exp ? new Date(p.exp * 1000).toISOString() : null;
  } catch { return null; }
}

async function logStation(env) {
  const w = await fetchNubila(env);
  if (!w || w.error) { if (w) console.warn(w.error); return; }
  // Az állomás kiesés után csomagban tölt fel, ezért a válasz összes mérését mentjük
  // (az utolsó 6 órából), az állomás saját idejével, másodpercre kerekítve; a kettőzést a
  // (sensor_id, ts) kulcs kiszűri.
  const since = Date.now() - 6 * 3600000;
  const rows = w.history.filter((x) => Date.parse(x.ts) >= since);
  if (!rows.length) { console.warn('Nubila: nincs friss mérés, utolsó:', w.ts); return; }
  await env.DB.batch([
    env.DB.prepare(`INSERT OR IGNORE INTO sensors (id, label, role) VALUES (?, 'Nubila állomás', 'air')`).bind(STATION_SENSOR),
    ...rows.map((x) => {
      const ts = new Date(x.ts); ts.setUTCMilliseconds(0);
      return env.DB.prepare('INSERT OR IGNORE INTO readings (sensor_id, ts, temp) VALUES (?,?,?)')
        .bind(STATION_SENSOR, ts.toISOString(), Math.round(x.temp * 100) / 100);
    }),
  ]);
}

// ---------------------------------------------------------------------------
// Hitelesítés
// ---------------------------------------------------------------------------
// Böngésző: Cloudflare Access JWT (Cf-Access-Jwt-Assertion) ellenőrzése.
// Hibás vagy hiányzó beállításnál zárva marad (fail closed).
let jwksCache = { at: 0, keys: null };

async function accessUser(request, env) {
  if (env.DEV_NO_AUTH === '1') return { email: 'dev@local' };
  const team = env.ACCESS_TEAM_DOMAIN; // pl. jedbet.cloudflareaccess.com
  const aud = env.ACCESS_AUD;
  if (!team || !aud) return null;
  const token = request.headers.get('cf-access-jwt-assertion');
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  let header, payload;
  try {
    header = JSON.parse(b64urlText(parts[0]));
    payload = JSON.parse(b64urlText(parts[1]));
  } catch { return null; }
  if (header.alg !== 'RS256') return null;
  const now = Date.now() / 1000;
  if (!payload.exp || payload.exp < now) return null;
  if (payload.nbf && payload.nbf > now + 60) return null;
  if (payload.iss !== `https://${team}`) return null;
  const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!auds.includes(aud)) return null;

  const key = await accessKey(team, header.kid);
  if (!key) return null;
  const ok = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5', key, b64urlBytes(parts[2]),
    new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  return ok ? { email: payload.email || '' } : null;
}

async function accessKey(team, kid) {
  if (!jwksCache.keys || Date.now() - jwksCache.at > 3600_000 || !jwksCache.keys[kid]) {
    const res = await fetch(`https://${team}/cdn-cgi/access/certs`);
    if (!res.ok) return null;
    const { keys = [] } = await res.json();
    const out = {};
    for (const jwk of keys) {
      out[jwk.kid] = await crypto.subtle.importKey(
        'jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    }
    jwksCache = { at: Date.now(), keys: out };
  }
  return jwksCache.keys[kid] || null;
}

function b64urlBytes(s) {
  const b = atob(s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '='));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}
const b64urlText = (s) => new TextDecoder().decode(b64urlBytes(s));

// Pi: Authorization: Bearer <DEVICE_TOKEN>
function deviceAuthorized(request, env) {
  const expected = env.DEVICE_TOKEN;
  if (!expected || expected.length < 24) return false;
  const got = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  if (got.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < got.length; i++) diff |= got.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

// ---------------------------------------------------------------------------
// Böngészős API
// ---------------------------------------------------------------------------
async function routeApi(request, env, url, user) {
  const db = env.DB;
  const m = request.method;
  const p = url.pathname.replace(/\/+$/, '');
  let r;

  if (p === '/api/me' && m === 'GET') return json(user);
  const napRes = await routeNap(request, env, url, user, p, m);
  if (napRes) return napRes;
  if (p.startsWith('/api/now')) {
    const nowRes = await routeNow(request, env, url, user, p, m, { runStatusMany, startBox, stopBox, boxState, createPallets, topUpPallet, getMeta, defaultDemoldAt });
    if (nowRes) return nowRes;
  }

  if (p === '/api/config' && m === 'GET') {
    return json({ templates: TEMPLATES, panelTemplates: PANEL_TEMPLATES, statuses: POUR_STATUSES, palletStatuses: PALLET_STATUSES });
  }

  // --- Keverés ---
  if (p === '/api/mixes' && m === 'GET') {
    const limit = Math.min(num(url.searchParams.get('limit'), 'limit', { min: 1, def: 10 }), 100);
    const { results } = await db.prepare(
      `SELECT m.*, (SELECT COUNT(*) FROM pours WHERE mix_id = m.id) AS pour_count
       FROM mixes m ORDER BY m.id DESC LIMIT ?`).bind(limit).all();
    return json(results);
  }
  if (p === '/api/mixes' && m === 'POST') {
    const b = await body(request);
    const v = {};
    for (const k of Object.keys(MATERIALS)) v[k] = num(b[k], k, { min: 0, max: 100000, def: 0 });
    const roskadas = num(b.roskadas, 'roskadas', { min: 0, max: 1000, def: 0 });
    const terules = num(b.terules, 'terules', { min: 0, max: 2000, def: 0 });
    const note = str(b.note, 'megjegyzés');
    const stmts = [
      db.prepare(`INSERT INTO mixes (cement, viz, kavics, folyosito, kalcidur, roskadas, terules, note, created_by)
                  VALUES (?,?,?,?,?,?,?,?,?) RETURNING id`)
        .bind(v.cement, v.viz, v.kavics, v.folyosito, v.kalcidur, roskadas, terules, note, user.email),
      ...Object.entries(MATERIALS).map(([k, name]) =>
        db.prepare('UPDATE stock SET quantity = quantity - ? WHERE material = ?').bind(v[k], name)),
    ];
    const res = await db.batch(stmts);
    const id = res[0].results[0].id;
    const { results: low } = await db.prepare('SELECT material, quantity, unit FROM stock WHERE quantity < 0').all();
    return json({ mix_id: id, negative_stock: low });
  }

  // --- Öntés / darab ---
  if (p === '/api/pours' && m === 'GET') {
    const mixId = url.searchParams.get('mix_id');
    const status = url.searchParams.get('status');
    let q = 'SELECT id, mix_id, serial, template, extra_water_dl, status, note, created_at FROM pours';
    const where = [], args = [];
    if (mixId) { where.push('mix_id = ?'); args.push(num(mixId, 'mix_id')); }
    if (status) { where.push('status = ?'); args.push(status); }
    if (where.length) q += ' WHERE ' + where.join(' AND ');
    q += ' ORDER BY id DESC LIMIT 500';
    const { results } = await db.prepare(q).bind(...args).all();
    return json(results);
  }
  if (p === '/api/pours' && m === 'POST') {
    const b = await body(request);
    const mixId = num(b.mix_id, 'mix_id', { min: 1 });
    const template = str(b.template, 'sablon', { required: true, max: 60 });
    if (!TEMPLATES.includes(template)) bad('Ismeretlen sablon');
    const extra = num(b.extra_water_dl, 'extra víz', { min: 0, max: 100, def: 0 });
    const note = str(b.note, 'megjegyzés');
    const mix = await db.prepare('SELECT id FROM mixes WHERE id = ?').bind(mixId).first();
    if (!mix) bad('Nincs ilyen keverés');
    const day = localDate(new Date()).replace(/-/g, '');
    // Egyedi sorszám; ütközésnél (két egyidejű mentés) újrapróbál.
    for (let attempt = 0; attempt < 5; attempt++) {
      const { n } = await db.prepare(`SELECT COUNT(*) AS n FROM pours WHERE serial LIKE ?`)
        .bind(`JED-${day}-%`).first();
      const serial = `JED-${day}-${String(n + 1 + attempt).padStart(3, '0')}`;
      try {
        const row = await db.prepare(
          `INSERT INTO pours (mix_id, serial, template, extra_water_dl, note, created_by)
           VALUES (?,?,?,?,?,?) RETURNING id, serial, created_at`)
          .bind(mixId, serial, template, extra, note, user.email).first();
        return json({ ...row, mix_id: mixId, template, label_time: localDateTime(new Date()) });
      } catch (e) {
        if (!String(e).includes('UNIQUE')) throw e;
      }
    }
    throw new HttpError(409, 'Nem sikerült sorszámot adni, próbáld újra');
  }
  if ((r = p.match(/^\/api\/pours\/(\d+)$/)) && m === 'PATCH') {
    const b = await body(request);
    const status = str(b.status, 'státusz', { required: true });
    if (!POUR_STATUSES.includes(status)) bad('Ismeretlen státusz');
    const res = await db.prepare('UPDATE pours SET status = ? WHERE id = ?').bind(status, +r[1]).run();
    if (!res.meta.changes) notFound();
    return json({ ok: true });
  }
  if ((r = p.match(/^\/api\/pours\/(\d+)\/print$/)) && m === 'POST') {
    const b = await body(request);
    const png = decodePng(b.png_base64);
    const pour = await db.prepare('SELECT id FROM pours WHERE id = ?').bind(+r[1]).first();
    if (!pour) notFound();
    const row = await db.prepare('INSERT INTO print_jobs (pour_id, png) VALUES (?, ?) RETURNING id')
      .bind(+r[1], png).first();
    return json({ print_job_id: row.id });
  }

  // --- Raklapok ---
  if (p === '/api/pallets' && m === 'GET') {
    const status = url.searchParams.get('status');
    const { results } = await db.prepare(
      `SELECT pl.*, r.name AS run_name FROM pallets pl LEFT JOIN curing_runs r ON r.id = pl.run_id
       ${status ? 'WHERE pl.status = ?' : ''} ORDER BY pl.id DESC LIMIT 500`).bind(...(status ? [status] : [])).all();
    return json(results);
  }
  if (p === '/api/pallets/lookup' && m === 'GET') {
    const q = str(url.searchParams.get('q'), 'sorszám', { required: true, max: 40 }).toUpperCase();
    const pallet = await db.prepare('SELECT * FROM pallets WHERE upper(serial) = ?').bind(q).first();
    if (!pallet) notFound();
    let run = null;
    if (pallet.run_id) {
      const r0 = await db.prepare('SELECT * FROM curing_runs WHERE id = ?').bind(pallet.run_id).first();
      if (r0) run = await runStatus(db, { ...r0, ended_at: r0.ended_at && r0.ended_at < pallet.demolded_at ? r0.ended_at : pallet.demolded_at }, true, { useCache: false });
    }
    const { results: prints } = await db.prepare(
      'SELECT id, status, error, created_at FROM print_jobs WHERE pallet_id = ? ORDER BY id').bind(pallet.id).all();
    return json({ pallet, run, prints });
  }
  if ((r = p.match(/^\/api\/curing\/(\d+)\/pallets$/)) && m === 'POST') {
    const b = await body(request);
    const run = await db.prepare('SELECT * FROM curing_runs WHERE id = ?').bind(+r[1]).first();
    if (!run) notFound();
    const [row] = await createPallets(db, run, [{ template: b.template, count: b.panel_count, note: b.note }], b.demolded_at, user);
    return json(row);
  }
  if ((r = p.match(/^\/api\/pallets\/(\d+)$/)) && m === 'PATCH') {
    const b = await body(request);
    const cur = await db.prepare('SELECT * FROM pallets WHERE id = ?').bind(+r[1]).first();
    if (!cur) notFound();
    const status = b.status === undefined ? cur.status : str(b.status, 'státusz');
    if (!PALLET_STATUSES.includes(status)) bad('Ismeretlen státusz');
    const note = b.note === undefined ? cur.note : str(b.note, 'megjegyzés');
    await db.prepare('UPDATE pallets SET status = ?, note = ? WHERE id = ?').bind(status, note, cur.id).run();
    return json({ ok: true });
  }
  // A címkét a Pi rajzolja ki élesen (Pillow, élsimítás nélkül). Az adatok az adatbázisból jönnek,
  // a böngésző csak a QR-kód mintáját küldi.
  if ((r = p.match(/^\/api\/pallets\/(\d+)\/print$/)) && m === 'POST') {
    const b = await body(request);
    const pl = await db.prepare('SELECT * FROM pallets WHERE id = ?').bind(+r[1]).first();
    if (!pl) notFound();
    const qr = Array.isArray(b.qr) ? b.qr : [];
    if (!qr.length || qr.length > 177 || qr.some((row) => typeof row !== 'string' || row.length !== qr.length || /[^01]/.test(row))) {
      bad('Hibás QR-minta');
    }
    const spec = {
      kind: 'pallet', serial: pl.serial, template: pl.template, panel_count: pl.panel_count,
      poured: localDateTime(new Date(pl.poured_at)), demolded: localDateTime(new Date(pl.demolded_at)), qr,
    };
    const row = await db.prepare(`INSERT INTO print_jobs (pallet_id, png, spec) VALUES (?, X'', ?) RETURNING id`)
      .bind(pl.id, JSON.stringify(spec)).first();
    return json({ print_job_id: row.id });
  }

  // --- Készlet ---
  if (p === '/api/inventory' && m === 'GET') {
    const [{ results: stock }, { results: products }] = await db.batch([
      db.prepare('SELECT material, quantity, unit FROM stock ORDER BY rowid'),
      db.prepare(`SELECT status, template, SUM(panel_count) AS count, COUNT(*) AS pallets FROM pallets
                  GROUP BY status, template ORDER BY template, status`),
    ]);
    return json({ stock, products });
  }
  if (p === '/api/stock' && m === 'POST') {
    const b = await body(request);
    const material = str(b.material, 'anyag', { required: true });
    const delta = num(b.delta, 'mennyiség', { min: -1e6, max: 1e6 });
    const res = await db.prepare('UPDATE stock SET quantity = quantity + ? WHERE material = ?')
      .bind(delta, material).run();
    if (!res.meta.changes) notFound();
    return json({ ok: true });
  }

  // --- Munkák ---
  if (p === '/api/jobs' && m === 'GET') {
    const [{ results }, { results: stages }, { results: sums }] = await db.batch([
      db.prepare(`SELECT j.*, (SELECT COALESCE(SUM(length_m),0) FROM job_stages WHERE job_id = j.id) AS total_m
       FROM jobs j ORDER BY (j.status = 'Aktív') DESC, j.id DESC`),
      db.prepare('SELECT id, job_id, stage_name, length_m, template, turn, side, from_m, done_manual, heading, anchor_id, anchor_end, done_map FROM job_stages ORDER BY id'),
      db.prepare(`${DONE_SQL} GROUP BY job_id, stage_id`),
    ]);
    return json(results.map((j) => {
      const st = allocateDone(stages.filter((x) => x.job_id === j.id), sums.filter((x) => x.job_id === j.id));
      return { ...j, plot: parsePlot(j.plot), stages: st, done_m: st.reduce((a, x) => a + x.done_m, 0) };
    }));
  }
  if (p === '/api/jobs' && m === 'POST') {
    const b = await body(request);
    const row = await db.prepare(
      `INSERT INTO jobs (name, client_name, phone, location, deadline) VALUES (?,?,?,?,?) RETURNING id`)
      .bind(str(b.name, 'projekt neve', { required: true, max: 120 }), str(b.client_name, 'megrendelő', { max: 120 }),
        str(b.phone, 'telefon', { max: 40 }), str(b.location, 'helyszín', { max: 200 }),
        str(b.deadline, 'határidő', { max: 20 })).first();
    return json({ job_id: row.id });
  }
  if ((r = p.match(/^\/api\/jobs\/(\d+)$/)) && m === 'PATCH') {
    const b = await body(request);
    const cur = await db.prepare('SELECT * FROM jobs WHERE id = ?').bind(+r[1]).first();
    if (!cur) notFound();
    const status = b.status === undefined ? cur.status : str(b.status, 'státusz', { required: true });
    if (!['Aktív', 'Befejezett'].includes(status)) bad('Ismeretlen státusz');
    const f = (k, name, max) => (b[k] === undefined ? cur[k] : str(b[k], name, { max, required: k === 'name' }));
    const plot = b.plot === undefined ? cur.plot : b.plot === null ? null : JSON.stringify(validPlot(b.plot));
    await db.prepare('UPDATE jobs SET status = ?, name = ?, client_name = ?, phone = ?, location = ?, deadline = ?, plot = ? WHERE id = ?')
      .bind(status, f('name', 'projekt neve', 120), f('client_name', 'megrendelő', 120), f('phone', 'telefon', 40),
        f('location', 'helyszín', 200), f('deadline', 'határidő', 20), plot, cur.id).run();
    return json({ ok: true });
  }
  if ((r = p.match(/^\/api\/jobs\/(\d+)\/stages$/)) && m === 'POST') {
    const b = await body(request);
    const v = stageFields(b, {});
    const row = await db.prepare(`INSERT INTO job_stages (job_id, stage_name, length_m, template, note, turn, side, from_m, heading, anchor_id, anchor_end)
      VALUES (?,?,?,?,?,?,?,?,?,?,?) RETURNING id`).bind(+r[1], v.stage_name, v.length_m, v.template, v.note, v.turn, v.side, v.from_m,
      v.heading, v.anchor_id, v.anchor_end).first();
    return json({ ok: true, stage_id: row.id });
  }
  // Részleges módosítás: csak a megadott mezők változnak (pl. csak a kézi „idáig kész”).
  if ((r = p.match(/^\/api\/stages\/(\d+)$/)) && m === 'PATCH') {
    const b = await body(request);
    const cur = await db.prepare('SELECT * FROM job_stages WHERE id = ?').bind(+r[1]).first();
    if (!cur) notFound();
    const v = stageFields(b, cur);
    if (b.done_map !== undefined) {
      if (b.done_map === null) v.done_map = null;
      else {
        const n = spansOf(v.length_m);
        if (typeof b.done_map !== 'string' || !new RegExp(`^[01]{${n + 1}}\\|[01]{${n}}$`).test(b.done_map)) bad('Hibás jelölés');
        v.done_map = b.done_map;
      }
    } else v.done_map = cur.done_map && cur.length_m === v.length_m ? cur.done_map : null; // hosszváltozásnál a jelölés elévül
    if (b.done_manual !== undefined) {
      v.done_manual = b.done_manual === null || b.done_manual === '' ? null : num(b.done_manual, 'kész hossz', { min: 0, max: 5000 });
      if (v.done_manual !== null) v.done_manual = Math.min(v.done_manual, v.length_m);
    } else v.done_manual = cur.done_manual;
    if (v.anchor_id === cur.id) v.anchor_id = null;
    if (b.done_manual !== undefined && b.done_map === undefined) v.done_map = null; // kézi hossz vagy napi lap: a jelölés törlődik
    await db.prepare(`UPDATE job_stages SET stage_name = ?, length_m = ?, template = ?, note = ?, turn = ?, side = ?, from_m = ?, done_manual = ?,
      heading = ?, anchor_id = ?, anchor_end = ?, done_map = ? WHERE id = ?`).bind(v.stage_name, v.length_m, v.template, v.note, v.turn, v.side, v.from_m,
      v.done_manual, v.heading, v.anchor_id, v.anchor_end, v.done_map, cur.id).run();
    return json({ ok: true });
  }
  if ((r = p.match(/^\/api\/stages\/(\d+)$/)) && m === 'DELETE') {
    const del = await db.prepare('SELECT * FROM job_stages WHERE id = ?').bind(+r[1]).first();
    if (del) await db.prepare('UPDATE job_stages SET anchor_id = ?, anchor_end = ? WHERE anchor_id = ?')
      .bind(del.anchor_id, del.anchor_end, del.id).run();
    await db.batch([
      db.prepare('UPDATE tasks SET stage_id = NULL WHERE stage_id = ?').bind(+r[1]),
      db.prepare('DELETE FROM job_stages WHERE id = ?').bind(+r[1]),
    ]);
    return json({ ok: true });
  }
  if ((r = p.match(/^\/api\/jobs\/(\d+)\/summary$/)) && m === 'GET') {
    return json(await jobSummary(db, +r[1]));
  }

  // --- Okos dugaljak (Shelly a Pi-n keresztül): fűtő, ventilátor ---
  if (p === '/api/plugs' && m === 'GET') return json(await plugsState(db));
  if ((r = p.match(/^\/api\/plugs\/(\w+)$/)) && m === 'POST') {
    const key = PLUGS[r[1]];
    if (!key) notFound();
    const b = await body(request);
    if (typeof b.on !== 'boolean') bad('Érvénytelen érték: on');
    // Kézi kapcsolás: az automatika leáll, különben a következő körben felülírná.
    if ((await getMeta(db, 'box_control'))?.run_id) await stopBox(db, user.email, false);
    await setMeta(db, `${key}_desired`, { on: b.on, at: new Date().toISOString(), by: user.email });
    return json(await plugsState(db));
  }

  // --- Élő nézet link (családnak) ---
  if (p === '/api/live-link' && m === 'GET') {
    const k = await getMeta(db, 'live_key');
    return json({ url: k ? liveUrl(k.key) : null });
  }
  if (p === '/api/live-link' && m === 'POST') {
    const b = await body(request);
    if (b.disable === true) { await db.prepare(`DELETE FROM meta WHERE key = 'live_key'`).run(); return json({ url: null }); }
    // Rövid, de kitalálhatatlan kulcs: 10 karakter a-z, A-Z, 0-9 közül (~59 bit).
    const ABC = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let key = '';
    while (key.length < 10) {
      const b = crypto.getRandomValues(new Uint8Array(1))[0];
      if (b < 256 - (256 % ABC.length)) key += ABC[b % ABC.length];
    }
    await setMeta(db, 'live_key', { key, at: new Date().toISOString(), by: user.email });
    return json({ url: liveUrl(key) });
  }

  // --- Kötődoboz automatika ---
  if (p === '/api/box' && m === 'GET') return json(await boxState(db));
  if (p === '/api/box/overview' && m === 'GET') return json(await boxOverview(db));
  if (p === '/api/box/demold-default' && m === 'POST') {
    const b = await body(request);
    const t = str(b.time, 'időpont', { required: true, max: 5 });
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) bad('Érvénytelen időpont (ÓÓ:PP)');
    await setMeta(db, 'demold_default', { time: t });
    return json({ time: t });
  }
  if (p === '/api/sensors/layout' && m === 'POST') {
    const b = await body(request);
    const cur = (await getMeta(db, 'sensor_layout')) || {};
    const id = str(b.sensor_id, 'szenzor', { required: true, max: 64 });
    if (b.pos === null) delete cur[id];
    else {
      const c = (v, n) => num(v, n, { min: 0, max: 1 });
      cur[id] = { x: c(b.pos?.x, 'x'), y: c(b.pos?.y, 'y'), z: c(b.pos?.z, 'z') };
    }
    await setMeta(db, 'sensor_layout', cur);
    return json(cur);
  }
  if (p === '/api/box/settings' && m === 'POST') {
    const b = await body(request);
    let s;
    try { s = cleanSettings(b, await getMeta(db, 'box_settings') || BOX_DEFAULTS); } catch (e) { bad(e.message); }
    await setMeta(db, 'box_settings', s);
    return json(await boxState(db));
  }
  if (p === '/api/box/start' && m === 'POST') {
    const b = await body(request);
    const run = await db.prepare('SELECT id FROM curing_runs WHERE id = ? AND ended_at IS NULL')
      .bind(num(b.run_id, 'kötés', { min: 1 })).first();
    if (!run) bad('Nincs ilyen nyitott kötés');
    await startBox(db, run.id, user.email, b.cool_at ? coolAtValue(b.cool_at) : null);
    return json(await boxState(db));
  }
  if (p === '/api/box/cool-at' && m === 'POST') {
    const b = await body(request);
    const ctl = await getMeta(db, 'box_control');
    if (!ctl?.run_id) bad('Nincs automatikus vezérlés');
    if (ctl.cool_started_at) bad('A hűtés már elindult');
    await setMeta(db, 'box_control', { ...ctl, cool_at: b.cool_at ? coolAtValue(b.cool_at) : null, cool_at_by: user.email });
    return json(await boxState(db));
  }
  if (p === '/api/box/cool' && m === 'POST') {
    const ctl = await getMeta(db, 'box_control');
    if (!ctl?.run_id) bad('Nincs automatikus vezérlés');
    if (ctl.cool_started_at) bad('A hűtés már elindult');
    await setMeta(db, 'box_control', { ...ctl, cool_started_at: new Date().toISOString(), cool_base: null, cool_by: user.email });
    return json(await boxState(db));
  }
  if (p === '/api/box/stop' && m === 'POST') {
    await stopBox(db, user.email, true);
    return json(await boxState(db));
  }

  // --- Szenzorok, érlelés ---
  if (p === '/api/sensors' && m === 'GET') {
    const { results } = await db.prepare(
      `SELECT s.*, (SELECT temp FROM readings WHERE sensor_id = s.id ORDER BY ts DESC LIMIT 1) AS last_temp,
              (SELECT ts FROM readings WHERE sensor_id = s.id ORDER BY ts DESC LIMIT 1) AS last_ts
       FROM sensors s
       ORDER BY (s.id = '${STATION_SENSOR}'), CASE s.role WHEN 'air' THEN 0 WHEN 'floor' THEN 1 ELSE 2 END, s.label`).all();
    const hb = await db.prepare(`SELECT value FROM meta WHERE key = 'device_heartbeat'`).first();
    return json({ sensors: results.map((s) => ({ ...s, last_temp: s.last_temp === null ? null : s.last_temp + s.offset_c })),
      device: hb ? JSON.parse(hb.value) : null });
  }
  if ((r = p.match(/^\/api\/sensors\/([\w-]+)$/)) && m === 'PATCH') {
    const b = await body(request);
    const role = str(b.role, 'szerep', { required: true });
    if (!['specimen', 'air', 'floor'].includes(role)) bad('Ismeretlen szerep');
    const color = b.color === undefined || b.color === null || b.color === '' ? null : String(b.color);
    if (color !== null && !/^#[0-9a-fA-F]{6}$/.test(color)) bad('Érvénytelen szín');
    await db.prepare('UPDATE sensors SET label = ?, role = ?, offset_c = ?, active = ?, color = ? WHERE id = ?')
      .bind(str(b.label, 'név', { required: true, max: 60 }), role,
        num(b.offset_c, 'eltolás', { min: -5, max: 5, def: 0 }), b.active === false ? 0 : 1, color, r[1]).run();
    return json({ ok: true });
  }
  if (p === '/api/curing' && m === 'GET') {
    const { results } = await db.prepare(
      `SELECT r.*, (SELECT SUM(done_qty) FROM tasks WHERE run_id = r.id AND kind = 'ontes') AS poured_count,
         (SELECT COALESCE(SUM(count),0) FROM pallet_parts WHERE run_id = r.id) AS demolded_count,
         (SELECT MIN(demolded_at) FROM pallet_parts WHERE run_id = r.id) AS first_demold,
         (SELECT MIN(te_at_demold) FROM pallets WHERE run_id = r.id) AS te_at_demold
       FROM curing_runs r ORDER BY (r.ended_at IS NULL) DESC, r.id DESC LIMIT 30`).all();
    return json(await runStatusMany(db, results, false));
  }
  if (p === '/api/curing' && m === 'POST') {
    const b = await body(request);
    const ids = Array.isArray(b.sensor_ids) ? b.sensor_ids.map(String) : [];
    if (!ids.length) bad('Válassz legalább egy szenzort');
    const known = await db.prepare(`SELECT id FROM sensors WHERE id IN (${ids.map(() => '?').join(',')})`)
      .bind(...ids).all();
    if (known.results.length !== ids.length) bad('Ismeretlen szenzor');
    const started = b.started_at ? new Date(b.started_at) : new Date();
    if (Number.isNaN(started.getTime())) bad('Érvénytelen kezdési idő');
    await ensureBoxFree(db, { close: true });
    const row = await db.prepare(
      `INSERT INTO curing_runs (name, mix_id, sensor_ids, started_at, target_te_h, note)
       VALUES (?,?,?,?,?,?) RETURNING id`)
      .bind(str(b.name, 'név', { required: true, max: 120 }), b.mix_id ? num(b.mix_id, 'mix_id', { min: 1 }) : null,
        JSON.stringify(ids), started.toISOString(), num(b.target_te_h, 'cél', { min: 1, max: 2000, def: 48 }),
        str(b.note, 'megjegyzés')).first();
    if (b.auto === true) await startBox(db, row.id, user.email);
    return json({ run_id: row.id });
  }
  if ((r = p.match(/^\/api\/curing\/(\d+)$/)) && m === 'GET') {
    const run = await db.prepare('SELECT * FROM curing_runs WHERE id = ?').bind(+r[1]).first();
    if (!run) notFound();
    return json(await runStatus(db, run, true));
  }
  if ((r = p.match(/^\/api\/curing\/(\d+)$/)) && m === 'PATCH') {
    const b = await body(request);
    if (b.end === true) {
      await db.prepare(`UPDATE curing_runs SET ended_at = ? WHERE id = ? AND ended_at IS NULL`)
        .bind(new Date().toISOString(), +r[1]).run();
      if ((await getMeta(db, 'box_control'))?.run_id === +r[1]) await stopBox(db, user.email, true);
    }
    if (b.target_te_h !== undefined) {
      await db.prepare('UPDATE curing_runs SET target_te_h = ? WHERE id = ?')
        .bind(num(b.target_te_h, 'cél', { min: 1, max: 2000 }), +r[1]).run();
    }
    return json({ ok: true });
  }
  if ((r = p.match(/^\/api\/print-jobs\/(\d+)$/)) && m === 'GET') {
    const job = await db.prepare('SELECT id, status, error, attempts, updated_at FROM print_jobs WHERE id = ?').bind(+r[1]).first();
    if (!job) notFound();
    return json(job);
  }
  if (p === '/api/print-jobs' && m === 'GET') {
    const { results } = await db.prepare(
      `SELECT pj.id, pj.status, pj.error, pj.attempts, pj.created_at, pj.updated_at, COALESCE(pl.serial, p.serial) AS serial
       FROM print_jobs pj LEFT JOIN pours p ON p.id = pj.pour_id LEFT JOIN pallets pl ON pl.id = pj.pallet_id
       ORDER BY pj.id DESC LIMIT 20`).all();
    return json(results);
  }

  // Mért adat a saját Nubila-állomásról; előrejelzés (fagyjelzés) az Open-Meteóból.
  if (p === '/api/weather' && m === 'GET') {
    const [station, fc] = await Promise.all([
      fetchNubila(env),
      fetch(`https://api.open-meteo.com/v1/forecast?latitude=${SITE.lat}&longitude=${SITE.lon}` +
        `&hourly=temperature_2m&forecast_days=4&timezone=${encodeURIComponent(TZ)}`,
        { cf: { cacheTtl: 600, cacheEverything: true } }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
    ]);
    // A következő 72 óra (a mostani órától), helyi idő szerint; a legalacsonyabb érték és mikor lesz.
    const nowLocal = localDate(new Date()) + 'T' + new Date().toLocaleTimeString('en-GB', { timeZone: TZ, hour: '2-digit', hour12: false }) + ':00';
    const hours = (fc?.hourly?.time || []).map((t, i) => ({ t, v: fc.hourly.temperature_2m[i] }))
      .filter((x) => x.t >= nowLocal && Number.isFinite(x.v)).slice(0, 72);
    const temps = hours.map((x) => x.v);
    const minH = hours.length ? hours.reduce((a, x) => (x.v < a.v ? x : a)) : null;
    if (station.error && !temps.length) throw new HttpError(502, station.error);
    return json({
      station: station.error ? null : { ...station, history: undefined },
      station_error: station.error || null,
      token_expires: station.token_expires || null,
      min_next_72h: minH ? minH.v : null,
      min_at: minH ? minH.t : null, // helyi idő, pl. 2026-12-15T05:00
    });
  }

  notFound();
}

function decodePng(b64) {
  if (typeof b64 !== 'string' || b64.length > 400_000) bad('Hibás címkekép');
  const clean = b64.replace(/^data:image\/png;base64,/, '');
  let bytes;
  try { bytes = Uint8Array.from(atob(clean), (c) => c.charCodeAt(0)); } catch { bad('Hibás címkekép'); }
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length < 8 || sig.some((v, i) => bytes[i] !== v)) bad('A címke nem PNG');
  return bytes;
}

// Telepített hossz szakaszonként: a szakaszhoz kötött telepítések, a szakasz nélküliek pedig sorban töltik fel
// a szakaszokat (az elsőtől kezdve), legfeljebb a szakasz hosszáig.
// Ha a szakasznál kézzel be van állítva a kész hossz (done_manual), az az érvényes; a napi lap ettől még számol (done_auto).
function allocateDone(stages, sums) {
  const by = Object.fromEntries(sums.filter((x) => x.stage_id).map((x) => [x.stage_id, x.m]));
  let free = sums.filter((x) => !x.stage_id || !stages.some((st) => st.id === x.stage_id)).reduce((a, x) => a + x.m, 0);
  return stages.map((st) => {
    let d = Math.min(st.length_m, by[st.id] || 0);
    const add = Math.min(st.length_m - d, free);
    d += add; free -= add;
    const mapped = mapMeters(st.done_map, st.length_m);
    const manual = mapped !== null || (st.done_manual !== null && st.done_manual !== undefined);
    return { ...st, done_auto: d, done_m: mapped !== null ? mapped : manual ? Math.min(st.done_manual, st.length_m) : d, manual };
  });
}

// Elemenkénti jelölésből a kész hossz: a kész panelek oszlopközeinek összege (az utolsó köz lehet rövidebb).
function mapMeters(map, L) {
  if (!map || typeof map !== 'string' || !map.includes('|')) return null;
  const panels = map.split('|')[1];
  let m = 0;
  for (let j = 0; j < panels.length; j++) if (panels[j] === '1') m += Math.max(0, Math.min(L, (j + 1) * 2) - j * 2);
  return m;
}
const spansOf = (L) => Math.max(1, Math.ceil(L / 2 - 1e-9));

function parsePlot(s) { try { return s ? JSON.parse(s) : null; } catch { return null; } }
// Telek: { unit: 'm', points: [[x, y], …] } méterben (3–60 pont); a régi formátum [lat, lng] pontokkal is elfogadott.
function validPlot(p) {
  if (!p || !Array.isArray(p.points) || p.points.length < 3 || p.points.length > 60) bad('A telekhez legalább 3 sarokpont kell');
  // unit: 'm' = helyi méteres koordináták (a rajzolóból); egyébként régi térképes [szélesség, hosszúság].
  if (p.unit === 'm') {
    const points = p.points.map((q) => {
      if (!Array.isArray(q) || q.length !== 2) bad('Hibás telekpont');
      const [x, y] = q.map(Number);
      if (!(Math.abs(x) < 10000 && Math.abs(y) < 10000)) bad('Hibás telekpont');
      return [Math.round(x * 100) / 100, Math.round(y * 100) / 100];
    });
    return { unit: 'm', points };
  }
  const points = p.points.map((q) => {
    if (!Array.isArray(q) || q.length !== 2) bad('Hibás telekpont');
    const [la, ln] = q.map(Number);
    if (!(la > -90 && la < 90 && ln > -180 && ln < 180)) bad('Hibás telekpont');
    return [Math.round(la * 1e7) / 1e7, Math.round(ln * 1e7) / 1e7];
  });
  const lengths = {};
  for (const [k, v] of Object.entries(p.lengths || {})) {
    const i = Number(k), n = Number(v);
    if (Number.isInteger(i) && i >= 0 && i < points.length && n > 0 && n < 5000) lengths[i] = Math.round(n * 100) / 100;
  }
  return { points, lengths };
}
function stageFields(b, cur) {
  const pick = (k) => (b[k] === undefined ? cur[k] : b[k]);
  const template = str(pick('template'), 'minta', { required: true });
  if (!PANEL_TEMPLATES.includes(template)) bad('Ismeretlen minta');
  const side = pick('side');
  return {
    stage_name: str(pick('stage_name'), 'szakasz neve', { required: true, max: 120 }),
    length_m: num(pick('length_m'), 'hossz', { min: 0.5, max: 5000 }),
    template, note: str(pick('note'), 'megjegyzés'),
    turn: num(pick('turn'), 'fordulás', { min: -180, max: 180, def: 90 }),
    side: side === null || side === '' || side === undefined ? null : num(side, 'oldal', { min: 0, max: 59 }),
    from_m: num(pick('from_m'), 'kezdés', { min: 0, max: 5000, def: 0 }),
    heading: pick('heading') === null || pick('heading') === '' || pick('heading') === undefined ? null : ((num(pick('heading'), 'irány', { min: -360, max: 720 }) % 360) + 360) % 360,
    anchor_id: pick('anchor_id') === null || pick('anchor_id') === '' || pick('anchor_id') === undefined ? null : num(pick('anchor_id'), 'csatlakozás', { min: 1 }),
    anchor_end: pick('anchor_end') === 'start' ? 'start' : 'end',
  };
}
const DONE_SQL = `SELECT job_id, stage_id, SUM(done_qty) AS m FROM tasks WHERE kind = 'telepites' AND done_qty IS NOT NULL`;

// Munka anyagigénye: 2 m = 1 oszlopköz = 4 panel; szakaszonként 2 végoszlop.
async function jobSummary(db, jobId) {
  const [{ results: rawStages }, { results: sums }] = await db.batch([
    db.prepare('SELECT * FROM job_stages WHERE job_id = ? ORDER BY id').bind(jobId),
    db.prepare(`${DONE_SQL} AND job_id = ? GROUP BY job_id, stage_id`).bind(jobId),
  ]);
  const stages = allocateDone(rawStages, sums);
  const need = { 'Végoszlop': 0, 'Középoszlop': 0 };
  const details = stages.map((s) => {
    const spans = Math.max(1, Math.ceil(s.length_m / 2 - 1e-9));
    const veg = 2, kozep = spans - 1, panels = spans * 4;
    need['Végoszlop'] += veg;
    need['Középoszlop'] += kozep;
    need[s.template] = (need[s.template] || 0) + panels;
    return { ...s, spans, veg, kozep, panels };
  });
  const { results: stock } = await db.prepare(
    `SELECT template, SUM(panel_count) AS n FROM pallets WHERE status = 'Raktáron' GROUP BY template`).all();
  const have = Object.fromEntries(stock.map((x) => [x.template, x.n]));
  const summary = Object.entries(need).filter(([, n]) => n > 0).map(([item, needed]) => ({
    item, needed, in_stock: have[item] || 0, missing: Math.max(0, needed - (have[item] || 0)),
  }));
  const [prog, labor, { results: days }] = await db.batch([
    db.prepare(`SELECT COALESCE(SUM(done_qty),0) AS done_m FROM tasks WHERE job_id = ? AND kind = 'telepites'`).bind(jobId),
    db.prepare(`SELECT COALESCE(SUM(${HOURS_SQL}),0) AS hours, COALESCE(SUM(amount),0) AS cost, COUNT(DISTINCT day) AS days
                FROM work_logs WHERE job_id = ?`).bind(jobId),
    db.prepare(`SELECT t.day, SUM(t.done_qty) AS done_m,
                  (SELECT GROUP_CONCAT(w.name, ', ') FROM work_logs l JOIN workers w ON w.id = l.worker_id
                   WHERE l.job_id = t.job_id AND l.day = t.day) AS workers
                FROM tasks t WHERE t.job_id = ? AND t.kind = 'telepites' AND t.done_qty IS NOT NULL
                GROUP BY t.day ORDER BY t.day`).bind(jobId),
  ]).then((r) => [r[0].results[0], r[1].results[0], r[2]]);
  const total_m = stages.reduce((a, s) => a + s.length_m, 0);
  return { stages: details, summary, install: { total_m, done_m: details.reduce((a, x) => a + x.done_m, 0), auto_m: prog.done_m, hours: labor.hours, cost: labor.cost, work_days: labor.days, days } };
}

// Meglévő (nem teli) raklap kiegészítése egy kötésből. A raklap sorszáma marad, a darabszám nő.
async function topUpPallet(db, run, palletId, count, user) {
  const n = num(count, 'darabszám', { min: 1, max: 200 });
  if (!Number.isInteger(n)) bad('A darabszám egész szám legyen');
  const pl = await db.prepare('SELECT * FROM pallets WHERE id = ?').bind(num(palletId, 'raklap', { min: 1 })).first();
  if (!pl) bad('Nincs ilyen raklap');
  if (pl.status !== 'Raktáron') bad(`${pl.serial} nem raktáron van, nem egészíthető ki`);
  const now = new Date().toISOString();
  const note = `${pl.note ? pl.note + ' · ' : ''}+${n} db ${localDate(new Date()).slice(5).replace('-', '.')}.`;
  const [row] = await db.batch([
    db.prepare('UPDATE pallets SET panel_count = panel_count + ?, note = ? WHERE id = ? RETURNING *').bind(n, note.slice(0, 500), pl.id),
    db.prepare('INSERT INTO pallet_parts (pallet_id, run_id, count, demolded_at, created_by) VALUES (?,?,?,?,?)').bind(pl.id, run.id, n, now, user.email),
  ]);
  return { ...row.results[0], topped: n };
}

// Raklapok rögzítése egy kötésből (egy vagy több egyszerre). A kiforgatáskori érettségről
// pillanatképet teszünk el, hogy a raklap adata később se változzon.
async function createPallets(db, run, items, demoldedAt, user) {
  const clean = items.map((it) => {
    const template = str(it.template, 'minta', { required: true, max: 60 });
    if (!TEMPLATES.includes(template)) bad('Ismeretlen minta');
    const count = num(it.count, 'darabszám', { min: 1, max: 200 });
    if (!Number.isInteger(count)) bad('A darabszám egész szám legyen');
    return { template, count, note: str(it.note, 'megjegyzés') };
  });
  if (!clean.length) bad('Nincs mit rögzíteni');
  if (clean.length > 30) bad('Egyszerre legfeljebb 30 raklap');
  const demolded = demoldedAt ? new Date(demoldedAt) : new Date();
  if (Number.isNaN(demolded.getTime()) || demolded.toISOString() < run.started_at) bad('Érvénytelen kiforgatási idő');
  const st = await runStatus(db, { ...run, ended_at: demolded.toISOString() }, false, { useCache: false });
  const gov = st.sensors.find((x) => x.sensor_id === st.governing_sensor);
  const specimens = st.sensors.filter((x) => x.role === 'specimen' && x.min_temp !== null);
  const minTemp = specimens.length ? Math.min(...specimens.map((x) => x.min_temp)) : null;
  const day = localDate(demolded).slice(2).replace(/-/g, '');
  const label = { poured: localDateTime(new Date(run.started_at)), demolded: localDateTime(demolded) };
  const out = [];
  for (const it of clean) {
    let row = null;
    for (let attempt = 0; attempt < 5 && !row; attempt++) {
      const { n } = await db.prepare('SELECT COUNT(*) AS n FROM pallets WHERE serial LIKE ?').bind(`JB-${day}-%`).first();
      const serial = `JB-${day}-${String(n + 1 + attempt).padStart(2, '0')}`;
      try {
        row = await db.prepare(
          `INSERT INTO pallets (serial, run_id, template, panel_count, poured_at, demolded_at, note,
             te_at_demold, ns_at_demold, min_temp, governing_sensor, created_by)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?) RETURNING *`)
          .bind(serial, run.id, it.template, it.count, run.started_at, demolded.toISOString(), it.note,
            gov ? gov.eq_age_h : null, gov ? gov.nurse_saul : null, minTemp, gov ? gov.label : null, user.email).first();
      } catch (e) {
        if (!String(e).includes('UNIQUE')) throw e;
      }
    }
    if (!row) throw new HttpError(409, 'Nem sikerült sorszámot adni, próbáld újra');
    await db.prepare('INSERT INTO pallet_parts (pallet_id, run_id, count, demolded_at, created_by) VALUES (?,?,?,?,?)')
      .bind(row.id, run.id, it.count, demolded.toISOString(), user.email).run();
    out.push({ ...row, label });
  }
  return out;
}

// A kötés állapota szenzoronként. Alapból a run_sensor_cache-ből folytatja a számítást, így
// csak az utolsó feldolgozott mérés utáni újakat olvassa (D1 napi sorolvasási keret!).
// useCache: false, ha a kötést más végidővel számoljuk (raklap kiforgatáskori pillanatképe).
async function runStatus(db, run, withSeries, opts = {}) {
  return (await runStatusMany(db, [run], withSeries, opts))[0];
}

const ROLE_ORDER = { air: 0, floor: 1 };
const sensorOrder = (a, b) =>
  (a.id === STATION_SENSOR) - (b.id === STATION_SENSOR) ||
  (ROLE_ORDER[a.role] ?? 2) - (ROLE_ORDER[b.role] ?? 2) ||
  (a.label < b.label ? -1 : a.label > b.label ? 1 : 0);

// Több kötés egyszerre, összesen legfeljebb 3 D1-hívással (a Free csomagban egy kérés legfeljebb
// 50 D1-lekérdezést indíthat; a db.batch() egynek számít). Kötésenként külön lekérdezésekkel a
// kötéslista már 7-8 kötésnél elérné a korlátot.
async function runStatusMany(db, runs, withSeries, { useCache = true } = {}) {
  if (!runs.length) return [];
  const idsOf = runs.map((r) => JSON.parse(r.sensor_ids));
  const allIds = [...new Set(idsOf.flat())];
  const cacheRunIds = useCache ? runs.map((r) => r.id).filter(Boolean) : [];
  const first = [allIds.length
    ? db.prepare(`SELECT * FROM sensors WHERE id IN (${allIds.map(() => '?').join(',')})`).bind(...allIds)
    : db.prepare('SELECT * FROM sensors WHERE 0')];
  if (cacheRunIds.length) {
    first.push(db.prepare(`SELECT * FROM run_sensor_cache WHERE run_id IN (${cacheRunIds.map(() => '?').join(',')})`).bind(...cacheRunIds));
  }
  const [sensRes, cacheRes] = await db.batch(first);
  const sensorById = new Map(sensRes.results.map((x) => [x.id, x]));
  const cache = new Map((cacheRes?.results || []).map((c) => [`${c.run_id}|${c.sensor_id}`, c]));

  // 1. Minden (kötés, szenzor) párhoz az állapot és a lekérdezendő új mérések.
  const jobs = [];
  runs.forEach((run, i) => {
    const end = run.ended_at || new Date().toISOString();
    const sensors = idsOf[i].map((id) => sensorById.get(id)).filter(Boolean).sort(sensorOrder);
    for (const s of sensors) {
      const c = cache.get(`${run.id}|${s.id}`);
      let st = null;
      if (c && c.started_at === run.started_at && c.offset_c === s.offset_c && (!c.last_ts || c.last_ts <= end)) {
        try { st = JSON.parse(c.state); } catch { st = null; }
      }
      const fresh = !st;
      if (fresh) st = maturityInit(run.started_at);
      const from = st.last ? st.last.ts : null;
      jobs.push({ i, run, s, st, fresh, end, stmt: db.prepare(from
        ? 'SELECT ts, temp FROM readings WHERE sensor_id = ? AND ts > ? AND ts <= ? ORDER BY ts'
        : 'SELECT ts, temp FROM readings WHERE sensor_id = ? AND ts >= ? AND ts <= ? ORDER BY ts')
        .bind(s.id, from || run.started_at, end) });
    }
  });
  const readRes = jobs.length ? await db.batch(jobs.map((j) => j.stmt)) : [];

  // 2. Számítás, és a változott állapotok visszaírása egy csomagban.
  const outs = runs.map(() => []);
  const writes = [];
  jobs.forEach((j, k) => {
    const { run, s, st, fresh, end } = j;
    const added = maturityAdd(st, readRes[k].results.map((x) => ({ ts: x.ts, temp: x.temp + s.offset_c })),
      { endTs: end, seriesStepMin: useCache ? 4 : 0 });
    if (useCache && run.id && (fresh || added)) {
      writes.push(db.prepare(`INSERT INTO run_sensor_cache (run_id, sensor_id, started_at, offset_c, last_ts, state)
        VALUES (?,?,?,?,?,?) ON CONFLICT(run_id, sensor_id) DO UPDATE SET started_at = excluded.started_at,
        offset_c = excluded.offset_c, last_ts = excluded.last_ts, state = excluded.state`)
        .bind(run.id, s.id, run.started_at, s.offset_c, st.last ? st.last.ts : null, JSON.stringify(st)));
    }
    const mt = maturityResult(st);
    const item = {
      sensor_id: s.id, label: s.label, role: s.role, color: s.color || null,
      nurse_saul: mt.nurseSaul, eq_age_h: mt.eqAgeH, elapsed_h: mt.elapsedH,
      covered_h: mt.coveredH, gaps: mt.gaps, min_temp: mt.minTemp,
      last_temp: mt.lastTemp, last_ts: mt.lastTs,
      hours_left: s.id !== STATION_SENSOR ? hoursToTarget(mt.eqAgeH, run.target_te_h, mt.lastTemp) : null,
    };
    if (withSeries) item.series = thin(mt.series, 600);
    outs[j.i].push(item);
  });
  if (writes.length) await db.batch(writes);
  return runs.map((run, i) => runSummary(run, idsOf[i], outs[i]));
}

function runSummary(run, ids, out) {
  // A döntést a legkevésbé érett próbatest adja. Ha a kötésben nincs próbatest, a doboz
  // leghidegebb (legkevésbé érett) levegő-szenzora; a kültéri állomás sosem.
  let specimens = out.filter((x) => x.role === 'specimen' && x.last_ts);
  const airFallback = !specimens.length;
  if (airFallback) specimens = out.filter((x) => x.role === 'air' && x.sensor_id !== STATION_SENSOR && x.last_ts);
  const governing = specimens.length ? specimens.reduce((a, b) => (a.eq_age_h <= b.eq_age_h ? a : b)) : null;
  const ready = governing ? governing.eq_age_h >= run.target_te_h : false;
  const coldest = specimens.length ? Math.min(...specimens.map((x) => x.min_temp)) : null;
  const frost = !ready && coldest !== null ? (coldest < 0 ? 'fagy' : coldest < 5 ? 'hideg' : null) : null;
  return {
    ...run, sensor_ids: ids, sensors: out,
    governing_sensor: governing ? governing.sensor_id : null,
    eq_age_h: governing ? governing.eq_age_h : 0,
    progress: governing ? Math.min(1, governing.eq_age_h / run.target_te_h) : 0,
    hours_left: governing ? governing.hours_left : null,
    ready, frost, air_fallback: airFallback && !!governing,
  };
}

function thin(series, max) {
  if (series.length <= max) return series;
  const step = series.length / max;
  const out = [];
  for (let i = 0; i < max; i++) out.push(series[Math.floor(i * step)]);
  out.push(series[series.length - 1]);
  return out;
}

// ---------------------------------------------------------------------------
// Pi végpontok
// ---------------------------------------------------------------------------
async function routeDevice(request, env, url) {
  const db = env.DB;
  const p = url.pathname.replace(/\/+$/, '');
  const m = request.method;
  let r;

  if (p === '/device/readings' && m === 'POST') {
    const b = await body(request);
    const list = Array.isArray(b.readings) ? b.readings.slice(0, 5000) : [];
    const valid = list.filter((x) => typeof x.sensor_id === 'string' && /^[\w-]{4,40}$/.test(x.sensor_id) &&
      Number.isFinite(x.temp) && x.temp > -55 && x.temp < 125 && !Number.isNaN(Date.parse(x.ts)));
    // Ismeretlen szenzort is felveszünk, hogy egy új DS18B20 magától megjelenjen.
    const newIds = [...new Set(valid.map((x) => x.sensor_id))];
    const stmts = newIds.map((id) =>
      db.prepare(`INSERT OR IGNORE INTO sensors (id, label) VALUES (?, ?)`).bind(id, `Új szenzor ${id.slice(-4)}`));
    for (const x of valid) {
      stmts.push(db.prepare('INSERT OR IGNORE INTO readings (sensor_id, ts, temp) VALUES (?,?,?)')
        .bind(x.sensor_id, new Date(x.ts).toISOString(), Math.round(x.temp * 1000) / 1000));
    }
    stmts.push(db.prepare(`INSERT INTO meta (key, value) VALUES ('device_heartbeat', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(JSON.stringify({
      at: new Date().toISOString(), status: typeof b.status === 'object' ? b.status : {},
    })));
    // Ha utólag (a Pi pufferéből) régebbi mérés érkezik, mint amit egy kötés érettségi
    // állapota már feldolgozott, azt az állapotot eldobjuk: a következő lekérés újraszámolja.
    const oldest = {};
    for (const x of valid) {
      const ts = new Date(x.ts).toISOString();
      if (!oldest[x.sensor_id] || ts < oldest[x.sensor_id]) oldest[x.sensor_id] = ts;
    }
    for (const [sid, ts] of Object.entries(oldest)) {
      stmts.push(db.prepare('DELETE FROM run_sensor_cache WHERE sensor_id = ? AND last_ts > ?').bind(sid, ts));
    }
    for (let i = 0; i < stmts.length; i += 400) await db.batch(stmts.slice(i, i + 400));
    return json({ accepted: valid.length, rejected: list.length - valid.length });
  }

  // A Pi 10 mp-enként jelenti a dugaljak állapotát, és válaszul megkapja, mi a kért állapot.
  // Új ügynök: /device/plugs { futo: {...}, venti: {...} }; régi ügynök: /device/heater {...} (csak fűtő).
  if ((p === '/device/plugs' || p === '/device/heater') && m === 'POST') {
    const b = await body(request);
    const reports = p === '/device/heater' ? { futo: b } : b;
    // Ha egy kötés vezérli a dobozt, itt döntünk (10 mp-enként), és ez írja a kért állapotot.
    let local = { active: false };
    try { local = (await boxTick(db)) || { active: false }; } catch (e) { console.error('boxTick', e); local = null; }
    const out = {};
    for (const [id, key] of Object.entries(PLUGS)) {
      const x = reports[id];
      if (x && typeof x === 'object') {
        const next = {
          on: typeof x.on === 'boolean' ? x.on : null,
          apower: Number.isFinite(x.apower) ? x.apower : null,
          error: str(x.error, 'hiba', { max: 300 }),
          at: new Date().toISOString(),
        };
        // Csak változáskor (vagy percenként) írjuk: a Pi 10 mp-enként jelent.
        const prev = await getMeta(db, `${key}_actual`);
        if (next.on !== null && (!prev || prev.on !== next.on)) {
          await db.prepare('INSERT INTO plug_log (plug, on_state, ts) VALUES (?,?,?)').bind(key, next.on ? 1 : 0, next.at).run()
            .catch((e) => console.warn('plug_log', e));
        }
        const same = prev && prev.on === next.on && prev.error === next.error &&
          Math.abs((prev.apower ?? 0) - (next.apower ?? 0)) < 20 && Date.now() - Date.parse(prev.at) < 60000;
        if (!same) await setMeta(db, `${key}_actual`, next);
      }
      out[id] = !!(await getMeta(db, `${key}_desired`))?.on;
    }
    if (local) out.local = local;  // hiba esetén nincs: a Pi a korábbi mentett állapotot tartja
    return json(p === '/device/heater' ? { on: out.futo } : out);
  }

  if (p === '/device/print-jobs/next' && m === 'GET') {
    // A 2 percnél régebben „nyomtatás alatt” ragadt munkát újra kiadjuk (max. 3 próba).
    const job = await db.prepare(
      `UPDATE print_jobs SET status = 'printing', attempts = attempts + 1,
         updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now')
       WHERE id = (SELECT id FROM print_jobs
                   WHERE (status = 'pending' OR (status = 'printing' AND updated_at < strftime('%Y-%m-%dT%H:%M:%SZ','now','-2 minutes')))
                     AND attempts < 3 ORDER BY id LIMIT 1)
       RETURNING id, png, spec`).first();
    if (!job) return new Response(null, { status: 204 });
    if (job.spec) return json({ id: job.id, spec: JSON.parse(job.spec) });
    const bytes = new Uint8Array(job.png);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return json({ id: job.id, png_base64: btoa(bin) });
  }
  if ((r = p.match(/^\/device\/print-jobs\/(\d+)$/)) && m === 'POST') {
    const b = await body(request);
    await db.prepare(`UPDATE print_jobs SET status = ?, error = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now')
                      WHERE id = ?`)
      .bind(b.ok ? 'done' : 'error', str(b.error, 'hiba', { max: 500 }), +r[1]).run();
    return json({ ok: true });
  }
  notFound();
}


// ---------------------------------------------------------------------------
// Fűtés
// ---------------------------------------------------------------------------
async function getMeta(db, key) {
  const row = await db.prepare('SELECT value FROM meta WHERE key = ?').bind(key).first();
  return row ? JSON.parse(row.value) : null;
}
async function setMeta(db, key, value) {
  await db.prepare(`INSERT INTO meta (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(key, JSON.stringify(value)).run();
}
async function plugsState(db) {
  const out = {};
  for (const [id, key] of Object.entries(PLUGS)) {
    const [desired, actual] = await Promise.all([getMeta(db, `${key}_desired`), getMeta(db, `${key}_actual`)]);
    out[id] = { desired: desired || { on: false }, actual };
  }
  return out;
}


// ---------------------------------------------------------------------------
// Kötődoboz automatika (lásd src/box.js)
// ---------------------------------------------------------------------------
const READY_CHECK_MIN = 5;

async function boxSettings(db) {
  return { ...BOX_DEFAULTS, ...(await getMeta(db, 'box_settings') || {}) };
}

async function startBox(db, runId, by, coolAt = null) {
  await setMeta(db, 'box_control', { run_id: runId, at: new Date().toISOString(), by, cool_started_at: null, cool_at: coolAt });
}

// Időre kért hűtés: mikorra legyen a doboz levegője cool_end_c. Jövőbeli, legfeljebb 7 nap.
function coolAtValue(v) {
  const t = Date.parse(v);
  if (!Number.isFinite(t)) bad('Érvénytelen időpont');
  if (t <= Date.now()) bad('Az időpont legyen a jövőben');
  if (t > Date.now() + 7 * 86400000) bad('Legfeljebb 7 nappal későbbi időpont');
  return new Date(t).toISOString();
}

async function stopBox(db, by, allOff) {
  const ctl = await getMeta(db, 'box_control') || {};
  await setMeta(db, 'box_control', { ...ctl, run_id: null, stopped_at: new Date().toISOString(), stopped_by: by });
  if (allOff) {
    const at = new Date().toISOString();
    for (const key of Object.values(PLUGS)) await setMeta(db, `${key}_desired`, { on: false, at, by });
  }
}

// A doboz levegő-szenzorai: a kötés levegő szerepű szenzorai, a kültéri állomás nélkül.
// Ha a kötésben nincs ilyen, az összes aktív doboz-levegőszenzor.
async function boxAirReadings(db, run) {
  const { results: all } = await db.prepare(
    `SELECT id, offset_c FROM sensors WHERE role = 'air' AND active = 1 AND id != ?`).bind(STATION_SENSOR).all();
  const inRun = new Set(JSON.parse(run.sensor_ids));
  let use = all.filter((x) => inRun.has(x.id));
  if (!use.length) use = all;
  // Egy csomagban (egy D1-hívás), hogy sok szenzornál se közelítsük az 50 lekérdezés/kérés korlátot.
  const res = use.length ? await db.batch(use.map((x) =>
    db.prepare('SELECT ts, temp FROM readings WHERE sensor_id = ? ORDER BY ts DESC LIMIT 1').bind(x.id))) : [];
  const out = [];
  use.forEach((x, i) => {
    const r = res[i].results[0];
    if (r) out.push({ sensor_id: x.id, ts: r.ts, temp: r.temp + x.offset_c });
  });
  out.sensors = use;  // a vezérelt szenzorok az eltolásukkal (a Pi helyi tartalékvezérléséhez)
  return out;
}

// A box_control-t csak akkor írjuk vissza, ha a döntés vagy az állapot változott, különben
// percenként egyszer (a D1 napi írási kerete miatt; a Pi 10 mp-enként hívja).
const ctlKey = (c) => JSON.stringify({ ...c, last: c.last ? { phase: c.last.phase, target: c.last.target, heater: c.last.heater, fan: c.last.fan } : null });

async function boxTick(db) {
  const ctl = await getMeta(db, 'box_control');
  if (!ctl?.run_id) return null;
  const prevKey = ctlKey(ctl);
  const prevAt = ctl.last?.at ? Date.parse(ctl.last.at) : 0;
  const run = await db.prepare('SELECT * FROM curing_runs WHERE id = ?').bind(ctl.run_id).first();
  if (!run || run.ended_at) { await stopBox(db, 'auto', true); return null; }
  const s = await boxSettings(db);
  const now = Date.now();
  const nowIso = new Date(now).toISOString();

  // A küszöb elérését ritkábban nézzük (a teljes idősort számolja).
  if (!ctl.cool_started_at && (!ctl.ready_checked_at || now - Date.parse(ctl.ready_checked_at) > READY_CHECK_MIN * 60000)) {
    const st = await runStatus(db, run, false);
    ctl.ready_checked_at = nowIso;
    ctl.progress = st.progress;
    if (st.ready && !ctl.cool_at) ctl.cool_started_at = nowIso;
  }
  // Időre kért hűtés: cool_at − cool_h-kor indul, a küszöbtől függetlenül.
  if (!ctl.cool_started_at && ctl.cool_at && now >= coolStartMs(ctl.cool_at, s)) ctl.cool_started_at = nowIso;

  const air = await boxAirReadings(db, run);
  // A hűtés kezdő értéke: az indulás pillanatában mért levegő-átlag.
  if (ctl.cool_started_at && (ctl.cool_base === undefined || ctl.cool_base === null)) {
    const fr = air.filter((x) => now - Date.parse(x.ts) <= 3 * 60000);
    ctl.cool_base = fr.length ? Math.round((fr.reduce((a, x) => a + x.temp, 0) / fr.length) * 10) / 10 : null;
  }
  const heaterDesired = await getMeta(db, 'heater_desired');
  const fanDesired = await getMeta(db, 'fan_desired');
  // A felfűtés az első olyan körben indul, amikor a várakozás már letelt: ekkortól és a
  // leghidegebb pont akkori hőmérsékletétől emelkedik a cél óránként ramp_c_per_h-val.
  if (!ctl.ramp_started_at && !ctl.cool_started_at && (now - Date.parse(run.started_at)) / 3600000 >= s.delay_h) {
    const fresh = air.filter((x) => now - Date.parse(x.ts) <= 3 * 60000);
    ctl.ramp_started_at = nowIso;
    ctl.ramp_base = fresh.length ? Math.round(Math.min(...fresh.map((x) => x.temp)) * 10) / 10 : null;
  }
  const d = decide({ s, startedAt: run.started_at, now, coolStartedAt: ctl.cool_started_at,
    rampStartedAt: ctl.ramp_started_at || null, rampBase: ctl.ramp_base ?? null, coolBase: ctl.cool_base ?? null,
    air, heaterWasOn: !!heaterDesired?.on, fanWasOn: !!fanDesired?.on, heaterChangedAt: heaterDesired?.at || null });

  if (!!heaterDesired?.on !== d.heater) await setMeta(db, 'heater_desired', { on: d.heater, at: nowIso, by: 'auto' });
  if (!!fanDesired?.on !== d.fan) await setMeta(db, 'fan_desired', { on: d.fan, at: nowIso, by: 'auto' });
  const prevLastAt = ctl.last?.at;
  ctl.last = { ...d, at: nowIso };
  if (ctlKey(ctl) !== prevKey || now - prevAt >= 60000) await setMeta(db, 'box_control', ctl);
  else ctl.last.at = prevLastAt;
  // A Pi ezt elmenti, és ha a szerver nem elérhető (nincs net, D1-keret, hiba), ugyanezzel a
  // logikával maga vezérli tovább a dobozt (pi/jedbet_agent.py, local_control).
  return {
    active: true, run_id: run.id, started_at: run.started_at, settings: s,
    ramp_started_at: ctl.ramp_started_at || null, ramp_base: ctl.ramp_base ?? null,
    cool_started_at: ctl.cool_started_at || null,
    sensors: Object.fromEntries(air.sensors.map((x) => [x.id, x.offset_c])),
  };
}

// Alap kiforgatási idő: a beállított óra (alapból 08:00) a következő napon; ha az 8 órán belül
// lenne, egy nappal később. Öntés lezárásakor erre áll az időre kért hűtés.
async function defaultDemoldAt(db) {
  const time = (await getMeta(db, 'demold_default'))?.time || '08:00';
  const shift = (d, n) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
  let day = shift(localDate(new Date()), 1);
  let iso = localToIso(day, time);
  if (Date.parse(iso) < Date.now() + 8 * 3600000) { day = shift(day, 1); iso = localToIso(day, time); }
  return iso;
}

// A Kötés fül egy hívásban: a doboz állapota, a dobozban lévő kötés idősorral, a fűtés/ventilátor
// kapcsolásai, a tervezett célgörbe (a jövőre is) és az előrejelzés a kiforgatásra.
async function boxOverview(db) {
  const [box, ctl, s, demoldDefault, layout] = await Promise.all([boxState(db), getMeta(db, 'box_control'),
    boxSettings(db), getMeta(db, 'demold_default'), getMeta(db, 'sensor_layout')]);
  const runRow = box.active
    ? await db.prepare('SELECT * FROM curing_runs WHERE id = ?').bind(box.run.id).first()
    : await db.prepare('SELECT * FROM curing_runs WHERE ended_at IS NULL ORDER BY started_at DESC LIMIT 1').first();
  const plugs = Object.fromEntries(await Promise.all(Object.values(PLUGS).map(async (k) => [k, await getMeta(db, `${k}_actual`)])));
  const base = { box, plugs, settings: s, demold_default: demoldDefault?.time || '08:00', layout: layout || {} };
  if (!runRow) return { ...base, run: null };

  const run = await runStatus(db, runRow, true);
  const { results: pour } = await db.prepare(
    `SELECT template, SUM(done_qty) AS n FROM tasks WHERE run_id = ? AND kind = 'ontes' GROUP BY template`).bind(run.id).all();
  const from = run.started_at;
  const [{ results: log }, before] = await db.batch([
    db.prepare('SELECT plug, on_state, ts FROM plug_log WHERE ts >= ? ORDER BY ts').bind(from),
    db.prepare(`SELECT plug, on_state, ts FROM plug_log WHERE ts < ? AND id IN (SELECT MAX(id) FROM plug_log WHERE ts < ? GROUP BY plug)`).bind(from, from),
  ]);
  // Kapcsolási sávok: [from, to] amikor a fűtő / ventilátor be volt kapcsolva.
  const bands = { heater: [], fan: [] };
  for (const k of ['heater', 'fan']) {
    let onSince = before.results.find((x) => x.plug === k)?.on_state ? from : null;
    for (const e of log.filter((x) => x.plug === k)) {
      if (e.on_state && !onSince) onSince = e.ts;
      if (!e.on_state && onSince) { bands[k].push([onSince, e.ts]); onSince = null; }
    }
    if (onSince) bands[k].push([onSince, plugs[k]?.on ? new Date().toISOString() : (plugs[k]?.at || new Date().toISOString())]);
  }

  // Előrejelzés: a döntő szenzor mostani üteméből (a mostani hőmérséklettel) mikor éri el a küszöböt.
  const now = Date.now();
  const active = box.active && box.run?.id === run.id;
  const coolStart = active && ctl?.cool_started_at ? Date.parse(ctl.cool_started_at)
    : active && ctl?.cool_at ? coolStartMs(ctl.cool_at, s) : null;
  const readyAt = run.ready ? now : run.hours_left !== null ? now + run.hours_left * 3600000 : null;
  let progressAtCool = null;
  if (coolStart && !run.ready && run.hours_left) {
    const rate = (run.target_te_h - run.eq_age_h) / run.hours_left; // egyenértékű óra / óra
    progressAtCool = Math.min(1, (run.eq_age_h + rate * Math.max(0, coolStart - now) / 3600000) / run.target_te_h);
  } else if (run.ready) progressAtCool = 1;

  // Célgörbe 10 percenként az automatika indulásától a tervezett végéig (cool_at), a jövő is.
  const goal = [];
  if (active) {
    const end = ctl.cool_at ? Date.parse(ctl.cool_at) + 30 * 60000 : now + 2 * 3600000;
    const autoFrom = Math.max(Date.parse(ctl.at), Date.parse(run.started_at));
    for (let t = autoFrom; t <= end; t += 10 * 60000) {
      const coolS = ctl.cool_started_at ? Date.parse(ctl.cool_started_at) : coolStart;
      const cooling = coolS !== null && t >= coolS;
      const rampOn = ctl.ramp_started_at ? t >= Date.parse(ctl.ramp_started_at) : t >= Date.parse(run.started_at) + s.delay_h * 3600000;
      const g = phaseAt({ s, startedAt: run.started_at, now: t,
        coolStartedAt: cooling ? new Date(coolS).toISOString() : null,
        rampStartedAt: rampOn ? (ctl.ramp_started_at || new Date(Date.parse(run.started_at) + s.delay_h * 3600000).toISOString()) : null,
        rampBase: ctl.ramp_base ?? null, coolBase: ctl.cool_base ?? (cooling ? s.hold_c : null) });
      goal.push({ ts: new Date(t).toISOString(), g: g.target, phase: g.phase, future: t > now });
    }
  }
  // A fázisok kezdete (múlt és terv), a fázissorhoz.
  const phases = {};
  for (const x of goal) if (!phases[x.phase]) phases[x.phase] = x.ts;
  if (active) {
    phases.varakozas = run.started_at;
    if (ctl.ramp_started_at) phases.felfutes = ctl.ramp_started_at;
    if (ctl.cool_started_at || coolStart) phases.hutes = ctl.cool_started_at || new Date(coolStart).toISOString();
    if (ctl.cool_at) phases.kesz = ctl.cool_at;
  }
  return {
    ...base, run: { ...run, poured: Object.fromEntries(pour.map((x) => [x.template, x.n])) }, bands, goal, phases,
    forecast: { ready_at: readyAt ? new Date(readyAt).toISOString() : null, cool_start_at: coolStart ? new Date(coolStart).toISOString() : null,
      demold_at: active ? ctl.cool_at || null : null, progress_at_cool: progressAtCool },
  };
}

async function boxState(db) {
  const [ctl, settings] = await Promise.all([getMeta(db, 'box_control'), boxSettings(db)]);
  let run = null;
  if (ctl?.run_id) run = await db.prepare('SELECT id, name, started_at FROM curing_runs WHERE id = ?').bind(ctl.run_id).first();
  return {
    active: !!ctl?.run_id, run, settings, defaults: BOX_DEFAULTS,
    cool_started_at: ctl?.cool_started_at || null, progress: ctl?.progress ?? null,
    cool_at: ctl?.run_id ? ctl.cool_at || null : null,
    cool_start_at: ctl?.run_id && ctl.cool_at ? new Date(coolStartMs(ctl.cool_at, settings)).toISOString() : null,
    ramp_started_at: ctl?.run_id ? ctl.ramp_started_at || null : null, ramp_base: ctl?.run_id ? ctl.ramp_base ?? null : null,
    last: ctl?.run_id ? ctl.last || null : null,
    phase_name: ctl?.run_id && ctl.last ? PHASE_NAMES[ctl.last.phase] : null,
    stopped_at: ctl?.stopped_at || null, stopped_by: ctl?.stopped_by || null,
  };
}


// ---------------------------------------------------------------------------
// Élő nézet (src/live.js)
// ---------------------------------------------------------------------------
async function liveKeyOk(db, k) {
  if (typeof k !== 'string' || k.length < 8 || k.length > 64) return false;
  const want = (await getMeta(db, 'live_key'))?.key;
  if (!want || want.length !== k.length) return false;
  let diff = 0;
  for (let i = 0; i < k.length; i++) diff |= k.charCodeAt(i) ^ want.charCodeAt(i);
  return diff === 0;
}

// since: az élő nézet a már meglévő grafikon utolsó pontjának idejét küldi, és csak az azóta
// eltelt perceket kapja meg (delta: true). Enélkül fél percenként 6 órányi mérést olvasnánk.
async function liveData(db, since = null) {
  const ctl = await getMeta(db, 'box_control');
  const active = !!ctl?.run_id;
  const run = active ? await db.prepare('SELECT * FROM curing_runs WHERE id = ?').bind(ctl.run_id).first() : null;
  const { results: sensors } = await db.prepare(
    `SELECT id, offset_c FROM sensors WHERE role = 'air' AND active = 1 AND id != ?`).bind(STATION_SENSOR).all();
  const ids = run ? new Set(JSON.parse(run.sensor_ids)) : null;
  let box = ids ? sensors.filter((x) => ids.has(x.id)) : [];
  if (!box.length) box = sensors;
  const off = Object.fromEntries(box.map((x) => [x.id, x.offset_c]));

  const windowStart = new Date(Date.now() - 6 * 3600000).toISOString();
  const sinceMs = since ? Date.parse(since) : NaN;
  // Az utolsó 2 percet újrakérjük: lehet, hogy egy perc mérései még nem érkeztek be mind.
  let delta = Number.isFinite(sinceMs) && sinceMs > Date.parse(windowStart) && sinceMs <= Date.now();
  let from = delta ? new Date(Math.floor(sinceMs / 60000) * 60000 - 2 * 60000).toISOString() : windowStart;
  let rows = [];
  if (box.length) {
    ({ results: rows } = await db.prepare(
      `SELECT sensor_id, ts, temp FROM readings WHERE sensor_id IN (${box.map(() => '?').join(',')}) AND ts >= ? ORDER BY ts`)
      .bind(...box.map((x) => x.id), from).all());
    // Ha az utolsó percekben nem jött mérés, a teljes ablakot adjuk (a legutolsó ismert értékkel).
    if (delta && !rows.length) {
      delta = false;
      ({ results: rows } = await db.prepare(
        `SELECT sensor_id, ts, temp FROM readings WHERE sensor_id IN (${box.map(() => '?').join(',')}) AND ts >= ? ORDER BY ts`)
        .bind(...box.map((x) => x.id), windowStart).all());
    }
  }
  // Percenkénti átlag a doboz szenzoraiból.
  const byMin = new Map();
  for (const r of rows) {
    const k = r.ts.slice(0, 16);
    const a = byMin.get(k) || { ts: r.ts, sum: 0, n: 0, vals: [] };
    const v = r.temp + (off[r.sensor_id] || 0);
    a.sum += v; a.n += 1; a.vals.push(v);
    byMin.set(k, a);
  }
  const mins = [...byMin.values()];
  const r1 = (x) => Math.round(x * 10) / 10;
  // A cél, ahogy az automatika akkor számolta (a mostani beállításokkal visszaszámolva),
  // csak az automatika indulása óta.
  const s = active ? await boxSettings(db) : null;
  const autoFrom = active ? Date.parse(ctl.at) : Infinity;
  const goalAt = (iso) => {
    const t = Date.parse(iso);
    if (!run || t < autoFrom) return null;
    const cool = ctl.cool_started_at && t >= Date.parse(ctl.cool_started_at) ? ctl.cool_started_at : null;
    const rampOn = ctl.ramp_started_at && t >= Date.parse(ctl.ramp_started_at);
    const g = phaseAt({ s, startedAt: run.started_at, now: t, coolStartedAt: cool,
      rampStartedAt: rampOn ? ctl.ramp_started_at : null, rampBase: rampOn ? ctl.ramp_base ?? null : null,
      coolBase: ctl.cool_base ?? null }).target;
    return g === null ? null : r1(g);
  };
  let series = mins.map((a) => ({ ts: a.ts, t: r1(a.sum / a.n), g: goalAt(a.ts) }));
  if (!delta && series.length > 180) series = thin(series, 180);
  const last = mins[mins.length - 1] || null;
  const stale = !last || Date.now() - Date.parse(last.ts) > 5 * 60000;

  let progress = ctl?.progress ?? null, hours_left = null, ready = false;
  if (run) {
    const st = await runStatus(db, run, false);
    progress = st.progress; hours_left = st.hours_left; ready = st.ready;
  }
  const outside = await db.prepare(
    `SELECT temp, ts FROM readings WHERE sensor_id = ? ORDER BY ts DESC LIMIT 1`).bind(STATION_SENSOR).first();
  const l = active ? ctl.last || {} : {};
  return {
    active, phase: l.phase || null, target: l.target ?? null,
    heater: !!(active && l.heater), fan: !!(active && l.fan),
    temp: last ? r1(last.sum / last.n) : null, min: last ? r1(Math.min(...last.vals)) : null,
    max: last ? r1(Math.max(...last.vals)) : null, temp_at: last ? last.ts : null, stale,
    progress, hours_left, ready,
    outside: outside && Date.now() - Date.parse(outside.ts) < 2 * 3600000 ? outside.temp : null,
    series, delta,
  };
}

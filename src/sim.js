// Teszt mód (jedbet.xyz/teszt): külön D1 (DB_TEST), a Pi és a nyomtató sosem kapcsolódik hozzá.
// /teszt/api/sim/reset   – az éles adatok átmásolása a teszt adatbázisba (mérések nélkül), és szimulált mérések
// /teszt/api/sim/advance – „eltelt X óra”: a nyitott kötés kezdete X órával korábbra kerül, a mérések újragenerálódnak
import { json, body, num, bad } from './util.js';

const COPY = ['workers', 'jobs', 'job_sections', 'job_payments', 'sensors', 'mixes', 'curing_runs', 'tasks', 'days',
  'work_logs', 'payments', 'pallets', 'pallet_parts', 'stock', 'meta'];
const SKIP_META = new Set(['live_key', 'nubila_token']);
const shiftIso = (iso, h) => (iso ? new Date(Date.parse(iso) - h * 3600000).toISOString() : iso);

// A D1 nem engedi a pragma_table_info() függvényt, a PRAGMA table_info utasítást igen (egy csomagban).
async function columns(db) {
  const res = await db.batch(COPY.map((t) => db.prepare(`PRAGMA table_info(${t})`)));
  return Object.fromEntries(COPY.map((t, i) => [t, res[i].results.map((r) => r.name)]));
}

// Szimulált mérések a nyitott kötésekhez: 1 óra várakozás ~15 °C, felfűtés 15 °C/óra, tartás ~36 °C.
async function fillReadings(db, h) {
  const { results: runs } = await db.prepare('SELECT * FROM curing_runs WHERE ended_at IS NULL').all();
  const { results: sensors } = await db.prepare(`SELECT id, role FROM sensors WHERE active = 1 AND id != 'nubila-allomas'`).all();
  const stmts = [db.prepare('DELETE FROM readings'), db.prepare('DELETE FROM run_sensor_cache'), db.prepare('DELETE FROM plug_log')];
  const rows = [], plugs = [];
  const now = Date.now();
  for (const run of runs) {
    const start = Date.parse(run.started_at);
    let heat = null;
    for (let t = start; t <= now; t += 10 * 60000) {
      const hh = (t - start) / 3600000;
      const air = hh < 1 ? 15 : Math.min(36, 15 + 15 * (hh - 1));
      sensors.forEach((s, i) => {
        const v = s.role === 'floor' ? 12 + (air - 12) * 0.55 : air + (i % 2 ? -1 : 1.5) + Math.sin(t / 900000 + i) * 0.6;
        rows.push([s.id, new Date(t).toISOString(), Math.round(v * 100) / 100]);
      });
      const on = hh >= 1 && Math.floor(t / (20 * 60000)) % 2 === 0;
      if (on !== heat) { plugs.push(['heater', on ? 1 : 0, new Date(t).toISOString()]); heat = on; }
    }
  }
  for (let i = 0; i < rows.length; i += 33) {
    const ch = rows.slice(i, i + 33);
    stmts.push(db.prepare(`INSERT OR IGNORE INTO readings (sensor_id, ts, temp) VALUES ${ch.map(() => '(?,?,?)').join(',')}`).bind(...ch.flat()));
  }
  for (let i = 0; i < plugs.length; i += 33) {
    const ch = plugs.slice(i, i + 33);
    stmts.push(db.prepare(`INSERT INTO plug_log (plug, on_state, ts) VALUES ${ch.map(() => '(?,?,?)').join(',')}`).bind(...ch.flat()));
  }
  const at = new Date().toISOString();
  const lastHeat = plugs.length ? !!plugs[plugs.length - 1][1] : false;
  const meta = { device_heartbeat: { at, status: { sensors_on_bus: sensors.length, sim: true } },
    heater_actual: { on: lastHeat, apower: lastHeat ? 2000 : 0, error: '', at }, fan_actual: { on: false, apower: 0, error: '', at } };
  for (const [k, v] of Object.entries(meta)) {
    stmts.push(db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(k, JSON.stringify(v)));
  }
  await db.batch(stmts);
  return { runs: runs.length, readings: rows.length };
}

export async function routeSim(request, env, url, user, h) {
  const p = url.pathname, m = request.method;
  if (!env.TEST) bad('Csak teszt módban');
  const db = env.DB;
  if (p === '/api/sim/reset' && m === 'POST') {
    const prod = env.DB_PROD;
    const [pc, tc] = await Promise.all([columns(prod), columns(db)]);
    const sel = await prod.batch(COPY.map((t) => prod.prepare(`SELECT * FROM ${t}`)));
    const stmts = [db.prepare('PRAGMA defer_foreign_keys = on'), db.prepare('DELETE FROM print_jobs'), db.prepare('DELETE FROM pours'),
      db.prepare('DELETE FROM job_stages'), ...[...COPY].reverse().map((t) => db.prepare(`DELETE FROM ${t}`))];
    let n = 0;
    COPY.forEach((t, k) => {
      const cols = (pc[t] || []).filter((c) => (tc[t] || []).includes(c));
      let list = sel[k].results;
      if (t === 'meta') list = list.filter((r) => !SKIP_META.has(r.key));
      const per = Math.max(1, Math.floor(100 / cols.length));
      for (let i = 0; i < list.length; i += per) {
        const ch = list.slice(i, i + per);
        stmts.push(db.prepare(`INSERT INTO ${t} (${cols.join(',')}) VALUES ${ch.map(() => `(${cols.map(() => '?').join(',')})`).join(',')}`)
          .bind(...ch.flatMap((r) => cols.map((c) => r[c] ?? null))));
        n += ch.length;
      }
    });
    await db.batch(stmts);
    const f = await fillReadings(db, h);
    return json({ ok: true, copied: n, ...f });
  }
  if (p === '/api/sim/advance' && m === 'POST') {
    const b = await body(request);
    const hrs = num(b.hours, 'óra', { min: 0.5, max: 72 });
    const { results: runs } = await db.prepare('SELECT id, started_at FROM curing_runs WHERE ended_at IS NULL').all();
    if (!runs.length) bad('Nincs nyitott kötés a teszt adatbázisban');
    const stmts = [];
    for (const r of runs) {
      stmts.push(db.prepare('UPDATE curing_runs SET started_at = ? WHERE id = ?').bind(shiftIso(r.started_at, hrs), r.id));
      stmts.push(db.prepare(`UPDATE tasks SET started_at = CASE WHEN started_at IS NULL THEN NULL ELSE strftime('%Y-%m-%dT%H:%M:%fZ', started_at, ?) END,
        ended_at = CASE WHEN ended_at IS NULL THEN NULL ELSE strftime('%Y-%m-%dT%H:%M:%fZ', ended_at, ?) END WHERE run_id = ?`)
        .bind(`-${hrs * 60} minutes`, `-${hrs * 60} minutes`, r.id));
    }
    await db.batch(stmts);
    const ctl = await h.getMeta(db, 'box_control');
    if (ctl?.run_id) {
      for (const k of ['at', 'ramp_started_at', 'cool_started_at', 'ready_checked_at']) if (ctl[k]) ctl[k] = shiftIso(ctl[k], hrs);
      await h.setMeta(db, 'box_control', ctl);
    }
    const f = await fillReadings(db, h);
    if (ctl?.run_id) await h.boxTick(db).catch(() => null);
    return json({ ok: true, hours: hrs, ...f });
  }
  return json({ error: 'Nem található' }, 404);
}

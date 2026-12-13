// „Most” képernyő: a napi munka egyetlen helyen, mindig a következő lépéssel.
//   reggel: kiforgatás (a kötésből javasolt raklapokkal) → öntés indítása → öntés kész (darab mintánként)
//   → ebből magától indul a kötés és a doboz automatikája.
import { TEMPLATES, PANEL_TEMPLATES, bad, json, body, num, localDate, localDateTime } from './util.js';
import { createRun, ensureBoxFree, TASK_ORDER } from './napi.js';

export const ELEMENT_VALUE_FT = 6000;      // egy öntött elem értéke
export const WEEK_GOAL_FT = 750000;        // heti cél
export const PALLET_FULL = 12;            // ennyi panel fér egy raklapra

const addDays = (day, n) => {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const mondayOf = (day) => {
  const dow = (new Date(`${day}T12:00:00Z`).getUTCDay() + 6) % 7; // hétfő = 0
  return addDays(day, -dow);
};
const isPost = (t) => t.endsWith('oszlop');

async function openPour(db) {
  return db.prepare(`SELECT * FROM tasks WHERE kind = 'ontes' AND status = 'folyamatban' ORDER BY started_at DESC, id DESC LIMIT 1`).first();
}

// h: a worker.js segédfüggvényei (runStatusMany, startBox, boxState, createPallets, stopBox, getMeta)
export async function routeNow(request, env, url, user, p, m, h) {
  const db = env.DB;
  let r;

  if (p === '/api/now' && m === 'GET') {
    const today = localDate(new Date());
    const from = mondayOf(today), to = addDays(from, 6);
    const [{ results: runs }, { results: weekTasks }, pour, { results: lastTpl }, tasks] = await db.batch([
      db.prepare('SELECT * FROM curing_runs WHERE ended_at IS NULL ORDER BY started_at'),
      db.prepare(`SELECT day, SUM(done_qty) AS n FROM tasks WHERE kind = 'ontes' AND day >= ? AND day <= ? GROUP BY day`).bind(from, to),
      db.prepare(`SELECT * FROM tasks WHERE kind = 'ontes' AND status = 'folyamatban' ORDER BY started_at DESC, id DESC LIMIT 1`),
      db.prepare(`SELECT template FROM tasks WHERE kind = 'ontes' AND done_qty > 0 AND template IS NOT NULL ORDER BY id DESC LIMIT 40`),
      db.prepare(`SELECT t.*, j.name AS job_name, st.stage_name FROM tasks t LEFT JOIN jobs j ON j.id = t.job_id
        LEFT JOIN job_stages st ON st.id = t.stage_id
        WHERE t.day = ? OR (t.day < ? AND t.day >= ? AND t.status = 'terv' AND t.unplanned = 0)
        ORDER BY t.day, ${TASK_ORDER}`).bind(today, today, addDays(today, -14)),
    ]).then((res) => [res[0], res[1], res[2].results[0] || null, res[3], res[4].results]);

    let runList = [];
    if (runs.length) {
      const ids = runs.map((x) => x.id);
      const qs = ids.map(() => '?').join(',');
      const [{ results: poured }, { results: demolded }] = await db.batch([
        db.prepare(`SELECT run_id, template, SUM(done_qty) AS n FROM tasks WHERE kind = 'ontes' AND run_id IN (${qs}) GROUP BY run_id, template`).bind(...ids),
        db.prepare(`SELECT pp.run_id, p.template, SUM(pp.count) AS n FROM pallet_parts pp JOIN pallets p ON p.id = pp.pallet_id
          WHERE pp.run_id IN (${qs}) GROUP BY pp.run_id, p.template`).bind(...ids),
      ]);
      const st = await h.runStatusMany(db, runs, false);
      runList = st.map((s) => {
        const pr = Object.fromEntries(poured.filter((x) => x.run_id === s.id && x.template).map((x) => [x.template, x.n]));
        const dm = Object.fromEntries(demolded.filter((x) => x.run_id === s.id).map((x) => [x.template, x.n]));
        const pouredTotal = Object.values(pr).reduce((a, x) => a + x, 0);
        const demTotal = Object.values(dm).reduce((a, x) => a + x, 0);
        return {
          id: s.id, name: s.name, started_at: s.started_at, ready: s.ready, progress: s.progress,
          hours_left: s.hours_left, eq_age_h: s.eq_age_h, target_te_h: s.target_te_h, frost: s.frost,
          poured: pr, demolded: dm, poured_total: pouredTotal, demolded_total: demTotal,
          remaining: Object.fromEntries(Object.entries(pr).map(([t, n]) => [t, Math.max(0, n - (dm[t] || 0))]).filter(([, n]) => n > 0)),
        };
      });
    }

    const days = [];
    for (let d = from; d <= to; d = addDays(d, 1)) days.push({ day: d, poured: weekTasks.find((x) => x.day === d)?.n || 0 });
    const weekPoured = days.reduce((a, x) => a + x.poured, 0);
    // A legtöbbet használt panelminta (az öntés kész ablak ezt teszi előre).
    const freq = {};
    for (const { template } of lastTpl) if (!isPost(template)) freq[template] = (freq[template] || 0) + 1;
    const favorite = Object.entries(freq).sort((a, b) => b[1] - a[1])[0]?.[0] || PANEL_TEMPLATES[0];

    return json({
      today, now: new Date().toISOString(),
      pour: pour ? { id: pour.id, started_at: pour.started_at, day: pour.day } : null,
      runs: runList,
      box: await h.boxState(db),
      week: { from, to, days, poured: weekPoured, value: weekPoured * ELEMENT_VALUE_FT, goal: WEEK_GOAL_FT, element_value: ELEMENT_VALUE_FT },
      open_pallets: (await db.prepare(`SELECT id, serial, template, panel_count FROM pallets
        WHERE status = 'Raktáron' AND panel_count < ? AND template NOT LIKE '%oszlop' ORDER BY id`).bind(PALLET_FULL).all()).results,
      pallet_full: PALLET_FULL,
      tasks: tasks.filter((t) => t.day === today), overdue: tasks.filter((t) => t.day < today),
      templates: TEMPLATES, panel_templates: PANEL_TEMPLATES, favorite,
    });
  }

  // Öntés indítása: ha van mára tervezett öntés, azt indítja, különben új feladatot nyit.
  if (p === '/api/now/pour-start' && m === 'POST') {
    const b = await body(request);
    if (await openPour(db)) bad('Már folyik egy öntés. Előbb zárd le.');
    await ensureBoxFree(db);
    const at = b.at ? new Date(b.at) : new Date();
    if (Number.isNaN(at.getTime()) || at > new Date(Date.now() + 5 * 60000)) bad('Érvénytelen kezdési idő');
    const day = localDate(at);
    const planned = await db.prepare(`SELECT id FROM tasks WHERE day = ? AND kind = 'ontes' AND status IN ('terv','nem') ORDER BY sort, id LIMIT 1`).bind(day).first();
    const stmts = [db.prepare(`INSERT INTO days (day, started_at) VALUES (?, ?) ON CONFLICT(day) DO UPDATE SET started_at = COALESCE(days.started_at, excluded.started_at)`)
      .bind(day, at.toISOString())];
    if (planned) {
      stmts.push(db.prepare(`UPDATE tasks SET status = 'folyamatban', started_at = ? WHERE id = ?`).bind(at.toISOString(), planned.id));
    } else {
      const fav = await db.prepare(`SELECT template FROM tasks WHERE kind = 'ontes' AND template NOT LIKE '%oszlop' ORDER BY id DESC LIMIT 1`).first();
      stmts.push(db.prepare(`INSERT INTO tasks (day, kind, template, unit, status, unplanned, started_at, sort)
        VALUES (?, 'ontes', ?, 'db', 'folyamatban', 1, ?, (SELECT COALESCE(MAX(sort),0)+1 FROM tasks WHERE day = ?))`)
        .bind(day, fav?.template || PANEL_TEMPLATES[0], at.toISOString(), day));
    }
    await db.batch(stmts);
    return json({ ok: true, started_at: at.toISOString() });
  }

  // Öntés kész: darab mintánként → feladat(ok) lezárva, új kötés a szokásos szenzorokkal, doboz automatika.
  if (p === '/api/now/pour-cancel' && m === 'POST') {
    const t = await openPour(db);
    if (!t) bad('Nincs folyamatban lévő öntés');
    if (t.unplanned) await db.prepare('DELETE FROM tasks WHERE id = ?').bind(t.id).run();
    else await db.prepare(`UPDATE tasks SET status = 'terv', started_at = NULL WHERE id = ?`).bind(t.id).run();
    return json({ ok: true });
  }
  if (p === '/api/now/pour-finish' && m === 'POST') {
    const b = await body(request);
    const t = await openPour(db);
    if (!t) bad('Nincs folyamatban lévő öntés');
    const counts = [];
    for (const [tpl, v] of Object.entries(b.counts || {})) {
      if (!TEMPLATES.includes(tpl)) bad('Ismeretlen minta');
      const n = num(v, 'darab', { min: 0, max: 500 });
      if (!Number.isInteger(n)) bad('A darabszám egész szám legyen');
      if (n > 0) counts.push([tpl, n]);
    }
    if (!counts.length) bad('Írd be, mennyit öntöttetek');
    const end = new Date();
    const total = counts.reduce((a, [, n]) => a + n, 0);
    const panels = counts.filter(([x]) => !isPost(x)).reduce((a, [, n]) => a + n, 0);
    const posts = total - panels;
    const name = `${localDateTime(end).slice(5).trim()} · ${[panels && `${panels} panel`, posts && `${posts} oszlop`].filter(Boolean).join(' + ')}`;
    if (b.curing !== false) await ensureBoxFree(db, { close: true });
    const runId = b.curing === false ? null : await createRun(db, { name, startedAt: end.toISOString(), target: 48 });

    // A futó feladat kapja a fő (legnagyobb) mintát; a többi mintához a mai tervezett öntést használjuk, ha van, különben új sor.
    counts.sort((a, c) => (a[0] === t.template ? -1 : c[0] === t.template ? 1 : c[1] - a[1]));
    const { results: planned } = await db.prepare(`SELECT * FROM tasks WHERE day = ? AND kind = 'ontes' AND status IN ('terv','nem') AND id != ?`).bind(t.day, t.id).all();
    const statusOf = (pl, n) => (pl === null || n >= pl ? 'kesz' : n > 0 ? 'reszben' : 'nem');
    const stmts = [];
    counts.forEach(([tpl, n], i) => {
      if (i === 0) {
        stmts.push(db.prepare(`UPDATE tasks SET template = ?, done_qty = ?, status = ?, ended_at = ?, run_id = ? WHERE id = ?`)
          .bind(tpl, n, statusOf(t.planned_qty, n), end.toISOString(), runId, t.id));
        return;
      }
      const pl = planned.find((x) => x.template === tpl);
      if (pl) {
        planned.splice(planned.indexOf(pl), 1);
        stmts.push(db.prepare(`UPDATE tasks SET done_qty = ?, status = ?, started_at = ?, ended_at = ?, run_id = ? WHERE id = ?`)
          .bind(n, statusOf(pl.planned_qty, n), t.started_at, end.toISOString(), runId, pl.id));
      } else {
        stmts.push(db.prepare(`INSERT INTO tasks (day, kind, template, done_qty, unit, status, unplanned, started_at, ended_at, run_id, sort)
          VALUES (?, 'ontes', ?, ?, 'db', 'kesz', 1, ?, ?, ?, (SELECT COALESCE(MAX(sort),0)+1 FROM tasks WHERE day = ?))`)
          .bind(t.day, tpl, n, t.started_at, end.toISOString(), runId, t.day));
      }
    });
    await db.batch(stmts);
    let auto = false;
    // A doboz automatikája indul, és az időre kért hűtés az alap kiforgatási időre áll (pl. holnap 8:00).
    if (runId && b.auto !== false) { await h.startBox(db, runId, user.email, await h.defaultDemoldAt(db)); auto = true; }
    return json({ ok: true, run_id: runId, auto, total, value: total * ELEMENT_VALUE_FT });
  }

  // Kiforgatás egy lépésben: raklapok (panel) és darabok (oszlop) egyszerre; ha minden kint van, a kötés lezárul.
  if ((r = p.match(/^\/api\/now\/demold\/(\d+)$/)) && m === 'POST') {
    const b = await body(request);
    const run = await db.prepare('SELECT * FROM curing_runs WHERE id = ?').bind(+r[1]).first();
    if (!run) bad('Nincs ilyen kötés');
    if (run.ended_at) bad('Ez a kötés már le van zárva');
    const items = Array.isArray(b.items) ? b.items : [];
    // Először a meglévő, nem teli raklapok kiegészítése, utána az új raklapok.
    const topped = [];
    for (const x of items.filter((i) => i.pallet_id)) topped.push(await h.topUpPallet(db, run, x.pallet_id, x.count, user));
    const fresh = items.filter((i) => !i.pallet_id);
    const created = fresh.length ? await h.createPallets(db, run, fresh.map((x) => ({ template: x.template, count: x.count, note: '' })), null, user) : [];
    const rows = [...topped, ...created];
    if (!rows.length) bad('Nincs mit rögzíteni');
    // A mára tervezett kiforgatás feladat magától pipálódik (a minta szerint, ha meg van adva).
    const today = localDate(new Date());
    const { results: dTasks } = await db.prepare(`SELECT * FROM tasks WHERE day = ? AND kind = 'kiforgatas' AND status IN ('terv','folyamatban','reszben') ORDER BY sort, id`).bind(today).all();
    const upd = [];
    for (const t of dTasks) {
      const n = rows.filter((x) => !t.template || x.template === t.template).reduce((a, x) => a + (x.topped ?? x.panel_count), 0);
      if (!n) continue;
      const done = (t.done_qty || 0) + n;
      upd.push(db.prepare(`UPDATE tasks SET done_qty = ?, status = ?, ended_at = ? WHERE id = ?`)
        .bind(done, t.planned_qty === null || done >= t.planned_qty ? 'kesz' : 'reszben', new Date().toISOString(), t.id));
      if (!t.template) break; // egy általános kiforgatás feladat viszi az összeset
    }
    if (upd.length) await db.batch(upd);
    let closed = false;
    if (b.close) {
      await db.prepare('UPDATE curing_runs SET ended_at = ? WHERE id = ? AND ended_at IS NULL').bind(new Date().toISOString(), run.id).run();
      if ((await h.getMeta(db, 'box_control'))?.run_id === run.id) await h.stopBox(db, user.email, true);
      closed = true;
    }
    return json({ pallets: rows, topped: topped.length, created: created.length, closed });
  }

  return null;
}

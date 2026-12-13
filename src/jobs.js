// Munkák: egy ügyfél útja az érdeklődéstől a kifizetésig.
//   Érdeklődő → Felmérés → Ajánlat kiment → Megrendelve → Telepítés → Kész (fizetve, ha az egyenleg 0) / Elveszett
// Felmérés = szakaszlista (kerítés vagy kapunyílás, hosszal); ebből jön az anyagigény és az ár.
import { bad, notFound, json, body, num, str, localDate } from './util.js';

export const PHASES = {
  erdeklodo: 'Érdeklődő', felmeres: 'Felmérés', ajanlat: 'Ajánlat kiment', megrendelve: 'Megrendelve',
  telepites: 'Telepítés', kesz: 'Kész', elveszett: 'Elveszett',
};
export const SOURCES = ['Ajánló', 'TÜZÉP', 'Facebook', 'Weboldal', 'Ismerős', 'Egyéb'];
export const PAYMENT_KINDS = { eloleg: 'Előleg', reszlet: 'Részlet', vegosszeg: 'Végösszeg' };
export const PANEL_TPL = 'Rakottkő';
const BAY_M = 2;            // egy oszlopköz 2 m
const PANELS_PER_BAY = 4;   // 2 m magas kerítés = 4 panel egymás fölött
const MATERIAL_PER_M = 3000; // anyagköltség becslés folyóméterenként
const DAY_ELEMENTS = 25;     // egy öntési nap: 20 panel + 5 oszlop

// Anyagigény a szakaszokból. Minden kerítésszakasz két végoszloppal zár; ha „sarokkal csatlakozik”
// az előző kerítésszakaszhoz, a közös sarkon egy oszlop van (végoszlopnak számoljuk).
export function calcSections(sections) {
  const out = []; let prevFence = false;
  const tot = { fm: 0, bays: 0, panels: 0, kozep: 0, veg: 0, corners: 0, cut: [] };
  for (const s of sections) {
    if (s.kind !== 'kerites') { out.push({ ...s }); prevFence = false; continue; }
    const L = s.length_m;
    const bays = Math.max(1, Math.ceil(L / BAY_M - 1e-9));
    const last = Math.round((L - BAY_M * (bays - 1)) * 100) / 100;   // az utolsó mező szélessége
    const corner = !!s.corner && prevFence;
    const veg = corner ? 1 : 2;
    const row = { ...s, bays, panels: bays * PANELS_PER_BAY, kozep: bays - 1, veg, corner, last_bay_m: last, cut: last < BAY_M - 0.005 };
    tot.fm += L; tot.bays += bays; tot.panels += row.panels; tot.kozep += row.kozep; tot.veg += veg;
    if (corner) tot.corners += 1;
    if (row.cut) tot.cut.push({ name: s.name, width_m: last });
    out.push(row); prevFence = true;
  }
  tot.fm = Math.round(tot.fm * 100) / 100;
  return { sections: out, total: tot };
}

function money(job, fm, payments, labor) {
  const total = Math.max(0, Math.round(fm * job.price_per_m - (job.discount_ft || 0)));
  const paid = payments.reduce((a, p) => a + p.amount, 0);
  const referral = job.referrer ? Math.round(fm * (job.referral_per_m || 0)) : 0;
  const material = Math.round(fm * MATERIAL_PER_M);
  return { fm, total, paid, balance: total - paid, referral, material, labor_cost: labor.cost, labor_hours: labor.hours,
    margin: total - material - referral - labor.cost };
}

const jobFields = (b, cur = {}) => {
  const v = { ...cur };
  const s = (k, n, max, req) => { if (b[k] !== undefined) v[k] = str(b[k], n, { max, required: req }); };
  s('name', 'ügyfél neve', 120, true); s('phone', 'telefon', 40); s('location', 'helyszín', 200);
  s('referrer', 'ajánló', 120); s('next_step', 'következő lépés', 200); s('note', 'megjegyzés', 1000);
  if (b.source !== undefined) { v.source = str(b.source, 'forrás', { max: 40 }); if (v.source && !SOURCES.includes(v.source)) bad('Ismeretlen forrás'); }
  if (b.phase !== undefined) { if (!PHASES[b.phase]) bad('Ismeretlen állapot'); v.phase = b.phase; }
  const d = (k) => { if (b[k] !== undefined) { const x = str(b[k], k, { max: 10 }); if (x && !/^\d{4}-\d{2}-\d{2}$/.test(x)) bad('Érvénytelen dátum'); v[k] = x; } };
  d('next_date'); d('survey_date');
  const n = (k, name, lo, hi) => { if (b[k] !== undefined) v[k] = b[k] === '' || b[k] === null ? (k === 'est_length_m' ? null : 0) : num(b[k], name, { min: lo, max: hi }); };
  n('est_length_m', 'becsült hossz', 0, 10000); n('price_per_m', 'ár / m', 0, 1e6); n('discount_ft', 'kedvezmény', 0, 1e8); n('referral_per_m', 'jutalék / m', 0, 1e5);
  return v;
};

async function jobDetail(db, id) {
  const job = await db.prepare('SELECT * FROM jobs WHERE id = ?').bind(id).first();
  if (!job) notFound();
  const [{ results: sections }, { results: payments }, labor, { results: installs }, { results: stock }, { results: reserved }] = await db.batch([
    db.prepare('SELECT * FROM job_sections WHERE job_id = ? ORDER BY sort, id').bind(id),
    db.prepare('SELECT * FROM job_payments WHERE job_id = ? ORDER BY day, id').bind(id),
    db.prepare(`SELECT COALESCE(SUM(amount),0) AS cost, COUNT(DISTINCT day) AS days,
      COALESCE(SUM(CASE WHEN start_time IS NOT NULL AND end_time IS NOT NULL THEN
        max(0, (CAST(substr(end_time,1,2) AS INTEGER)*60 + CAST(substr(end_time,4,2) AS INTEGER)) - (CAST(substr(start_time,1,2) AS INTEGER)*60 + CAST(substr(start_time,4,2) AS INTEGER)) - break_min) / 60.0 ELSE 0 END),0) AS hours
      FROM work_logs WHERE job_id = ?`).bind(id),
    db.prepare(`SELECT id, day, planned_qty, done_qty, status FROM tasks WHERE job_id = ? AND kind = 'telepites' ORDER BY day`).bind(id),
    db.prepare(`SELECT template, SUM(panel_count) AS n FROM pallets WHERE status = 'Raktáron' AND job_id IS NULL GROUP BY template`),
    db.prepare(`SELECT id, serial, template, panel_count, status FROM pallets WHERE job_id = ? AND status != 'Kiszállítva' ORDER BY id`).bind(id),
  ]);
  const calc = calcSections(sections);
  const fm = calc.total.fm || job.est_length_m || 0;
  const m = money(job, fm, payments, labor.results[0]);
  const need = calc.total.fm ? { [PANEL_TPL]: calc.total.panels, 'Középoszlop': calc.total.kozep, 'Végoszlop': calc.total.veg } : null;
  let material = null;
  if (need) {
    const free = Object.fromEntries(stock.map((x) => [x.template, x.n]));
    const res = {};
    for (const p of reserved) res[p.template] = (res[p.template] || 0) + p.panel_count;
    material = Object.entries(need).map(([item, n]) => ({ item, need: n, reserved: res[item] || 0, free: free[item] || 0,
      missing: Math.max(0, n - (res[item] || 0) - (free[item] || 0)), missing_if_reserved_only: Math.max(0, n - (res[item] || 0)) }));
  }
  const missingTotal = material ? material.reduce((a, x) => a + x.missing, 0) : 0;
  const installed = installs.reduce((a, t) => a + (t.done_qty || 0), 0);
  return { job, sections: calc.sections, total: calc.total, money: m, payments, installs, installed_m: installed,
    material, reserved, pour_days: Math.ceil(missingTotal / DAY_ELEMENTS) };
}

// A lista egy lekérdezés-csomagban: munkánként a felmért hossz, a befizetések és a telepített méter.
async function jobList(db) {
  const [{ results: jobs }, { results: secs }, { results: pays }, { results: inst }, { results: labor }] = await db.batch([
    db.prepare('SELECT * FROM jobs ORDER BY id DESC'),
    db.prepare('SELECT * FROM job_sections ORDER BY job_id, sort, id'),
    db.prepare('SELECT job_id, SUM(amount) AS paid FROM job_payments GROUP BY job_id'),
    db.prepare(`SELECT job_id, SUM(done_qty) AS m FROM tasks WHERE kind = 'telepites' AND job_id IS NOT NULL GROUP BY job_id`),
    db.prepare('SELECT job_id, SUM(amount) AS cost FROM work_logs WHERE job_id IS NOT NULL GROUP BY job_id'),
  ]);
  return jobs.map((j) => {
    const calc = calcSections(secs.filter((s) => s.job_id === j.id));
    const fm = calc.total.fm || j.est_length_m || 0;
    const payments = [{ amount: pays.find((x) => x.job_id === j.id)?.paid || 0 }];
    const m = money(j, fm, payments, { cost: labor.find((x) => x.job_id === j.id)?.cost || 0, hours: 0 });
    return { ...j, measured: !!calc.total.fm, fm, total: m.total, paid: m.paid, balance: m.balance,
      installed_m: inst.find((x) => x.job_id === j.id)?.m || 0, stages: [] };
  });
}

// Befejezett = elveszett, vagy kész és ki van fizetve. (A napi lap az „Aktív” munkákat kínálja telepítéshez.)
async function syncStatus(db, id) {
  const d = await jobDetail(db, id);
  const done = d.job.phase === 'elveszett' || (d.job.phase === 'kesz' && d.money.balance <= 0);
  await db.prepare('UPDATE jobs SET status = ? WHERE id = ?').bind(done ? 'Befejezett' : 'Aktív', id).run();
}

export async function routeJobs(request, env, url, user, p, m) {
  const db = env.DB;
  let r;
  if (p === '/api/jobs/config' && m === 'GET') {
    return json({ phases: PHASES, sources: SOURCES, paymentKinds: PAYMENT_KINDS, panelTemplate: PANEL_TPL,
      defaults: { price_per_m: 30000, referral_per_m: 1000 }, today: localDate(new Date()) });
  }
  if (p === '/api/jobs' && m === 'GET') return json(await jobList(db));
  if (p === '/api/jobs' && m === 'POST') {
    const v = jobFields(await body(request), { phase: 'erdeklodo', source: '', referrer: '', next_step: '', next_date: '', note: '',
      survey_date: '', phone: '', location: '', est_length_m: null, price_per_m: 30000, discount_ft: 0, referral_per_m: 1000 });
    if (!v.name) bad('Hiányzik: ügyfél neve');
    const row = await db.prepare(`INSERT INTO jobs (name, client_name, phone, location, phase, source, referrer, est_length_m, price_per_m,
        discount_ft, referral_per_m, next_step, next_date, survey_date, note) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id`)
      .bind(v.name, v.name, v.phone, v.location, v.phase, v.source, v.referrer, v.est_length_m, v.price_per_m, v.discount_ft,
        v.referral_per_m, v.next_step, v.next_date, v.survey_date, v.note).first();
    return json({ job_id: row.id });
  }
  if ((r = p.match(/^\/api\/jobs\/(\d+)$/)) && m === 'GET') return json(await jobDetail(db, +r[1]));
  if ((r = p.match(/^\/api\/jobs\/(\d+)$/)) && m === 'PATCH') {
    const cur = await db.prepare('SELECT * FROM jobs WHERE id = ?').bind(+r[1]).first();
    if (!cur) notFound();
    const v = jobFields(await body(request), cur);
    await db.prepare(`UPDATE jobs SET name=?, client_name=?, phone=?, location=?, phase=?, source=?, referrer=?, est_length_m=?, price_per_m=?,
        discount_ft=?, referral_per_m=?, next_step=?, next_date=?, survey_date=?, note=? WHERE id = ?`)
      .bind(v.name, v.name, v.phone, v.location, v.phase, v.source, v.referrer, v.est_length_m, v.price_per_m, v.discount_ft,
        v.referral_per_m, v.next_step, v.next_date, v.survey_date, v.note, cur.id).run();
    await syncStatus(db, cur.id);
    return json(await jobDetail(db, cur.id));
  }
  if ((r = p.match(/^\/api\/jobs\/(\d+)$/)) && m === 'DELETE') {
    const id = +r[1];
    await db.batch([
      db.prepare(`UPDATE pallets SET job_id = NULL, status = CASE WHEN status = 'Lefoglalt' THEN 'Raktáron' ELSE status END WHERE job_id = ?`).bind(id),
      db.prepare('UPDATE tasks SET job_id = NULL, stage_id = NULL WHERE job_id = ?').bind(id),
      db.prepare('UPDATE work_logs SET job_id = NULL WHERE job_id = ?').bind(id),
      db.prepare('DELETE FROM job_sections WHERE job_id = ?').bind(id),
      db.prepare('DELETE FROM job_payments WHERE job_id = ?').bind(id),
      db.prepare('DELETE FROM job_stages WHERE job_id = ?').bind(id),
      db.prepare('DELETE FROM jobs WHERE id = ?').bind(id),
    ]);
    return json({ ok: true });
  }
  // Szakaszok: az egész lista egyben (sorrend is), így a felmérés egy mentés.
  if ((r = p.match(/^\/api\/jobs\/(\d+)\/sections$/)) && m === 'PUT') {
    const id = +r[1];
    if (!(await db.prepare('SELECT id FROM jobs WHERE id = ?').bind(id).first())) notFound();
    const b = await body(request);
    const list = Array.isArray(b.sections) ? b.sections : [];
    if (list.length > 60) bad('Legfeljebb 60 szakasz');
    const rows = list.map((s, i) => {
      const kind = s.kind === 'nyilas' ? 'nyilas' : 'kerites';
      return { name: str(s.name, 'szakasz neve', { max: 80 }) || (kind === 'nyilas' ? 'Kapu' : `${i + 1}. szakasz`), kind,
        length_m: num(s.length_m, 'hossz', { min: 0.1, max: 2000 }), corner: s.corner ? 1 : 0 };
    });
    await db.batch([
      db.prepare('DELETE FROM job_sections WHERE job_id = ?').bind(id),
      ...rows.map((s, i) => db.prepare('INSERT INTO job_sections (job_id, sort, name, kind, length_m, corner) VALUES (?,?,?,?,?,?)')
        .bind(id, i, s.name, s.kind, s.length_m, s.corner)),
    ]);
    await syncStatus(db, id);
    return json(await jobDetail(db, id));
  }
  if ((r = p.match(/^\/api\/jobs\/(\d+)\/payments$/)) && m === 'POST') {
    const id = +r[1];
    const b = await body(request);
    const kind = str(b.kind, 'típus', { required: true });
    if (!PAYMENT_KINDS[kind]) bad('Ismeretlen befizetés');
    const day = b.day ? str(b.day, 'nap', { max: 10 }) : localDate(new Date());
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) bad('Érvénytelen dátum');
    await db.prepare('INSERT INTO job_payments (job_id, day, amount, kind, note) VALUES (?,?,?,?,?)')
      .bind(id, day, num(b.amount, 'összeg', { min: 1, max: 1e9 }), kind, str(b.note, 'megjegyzés')).run();
    await syncStatus(db, id);
    return json(await jobDetail(db, id));
  }
  if ((r = p.match(/^\/api\/job-payments\/(\d+)$/)) && m === 'DELETE') {
    const pay = await db.prepare('SELECT job_id FROM job_payments WHERE id = ?').bind(+r[1]).first();
    if (!pay) notFound();
    await db.prepare('DELETE FROM job_payments WHERE id = ?').bind(+r[1]).run();
    await syncStatus(db, pay.job_id);
    return json(await jobDetail(db, pay.job_id));
  }
  // Lefoglalás: szabad raktári raklapok a munkához, amíg az igény meg nincs (egész raklapok).
  if ((r = p.match(/^\/api\/jobs\/(\d+)\/reserve$/)) && m === 'POST') {
    const id = +r[1];
    const d = await jobDetail(db, id);
    if (!d.material) bad('Előbb vidd fel a felmérést (szakaszok)');
    const { results: free } = await db.prepare(`SELECT id, template, panel_count FROM pallets WHERE status = 'Raktáron' AND job_id IS NULL ORDER BY id`).all();
    const stmts = [];
    for (const x of d.material) {
      let left = x.need - x.reserved;
      for (const p of free.filter((f) => f.template === x.item)) {
        if (left <= 0) break;
        stmts.push(db.prepare(`UPDATE pallets SET job_id = ?, status = 'Lefoglalt' WHERE id = ?`).bind(id, p.id));
        left -= p.panel_count;
      }
    }
    if (!stmts.length) bad('Nincs szabad raklap a raktárban ehhez a munkához');
    await db.batch(stmts);
    return json(await jobDetail(db, id));
  }
  if ((r = p.match(/^\/api\/jobs\/(\d+)\/unreserve$/)) && m === 'POST') {
    const id = +r[1];
    await db.prepare(`UPDATE pallets SET job_id = NULL, status = 'Raktáron' WHERE job_id = ? AND status = 'Lefoglalt'`).bind(id).run();
    return json(await jobDetail(db, id));
  }
  return null;
}

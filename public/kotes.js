// Kötés fül: egy doboz, egy kötés.
//   1. A doboz most (fázissor, nagy számok, fűtés/ventilátor)   2. Kiforgatás időpontja + előrejelzés
//   3. Egy grafikon (hőmérsékletek, célgörbe, fűtés sávok, kötés %)   4. A doboz rajza a szenzorokkal
//   5. Előzmények táblázatban   6. Beállítások egy fogaskerék alatt
import { $, $$, esc, fmt, hhmm, ago, api, toast } from './lib.js';

const ks = { data: null, sensors: [], chart: null, histChart: null, hooks: {} };
const STATION = 'nubila-allomas';
const PHASES = [['varakozas', 'Várakozás'], ['felfutes', 'Felfűtés'], ['tartas', 'Tartás'], ['hutes', 'Hűtés'], ['kesz', 'Kész']];
const ROLE_HU = { air: 'levegő', floor: 'padló', specimen: 'beton' };
const SENSOR_COLORS = ['#d62828', '#3d8fd1', '#d99a1e', '#2e9e5b', '#9b59b6', '#8f9296'];
const BOX_FIELDS = [
  ['delay_h', 'Várakozás öntés után (óra)', 0, 24], ['min_c', 'Fagyvédelem: legalább (°C)', 0, 25],
  ['ramp_c_per_h', 'Felfűtés (°C/óra)', 1, 30], ['hold_c', 'Tartás (°C)', 15, 45],
  ['max_air_c', 'Legmelegebb pont max. (°C)', 25, 60], ['hyst_c', 'Hiszterézis (°C)', 0.2, 5],
  ['min_cycle_min', 'Fűtő min. be/ki idő (perc)', 0, 30],
  ['cool_h', 'Hűtés hossza (óra)', 0, 6], ['cool_end_c', 'Levegő a hűtés végén (°C)', 0, 30],
];
// Elhelyezés: x bal→jobb, y elöl→hátul, z padló→plafon (0–1).
const POS_X = [['0.15', 'bal'], ['0.5', 'közép'], ['0.85', 'jobb']];
const POS_Y = [['0.12', 'elöl'], ['0.5', 'közép'], ['0.88', 'hátul']];
const POS_Z = [['0', 'padló'], ['0.25', 'lent'], ['0.55', 'középen'], ['0.9', 'fent']];

const today0 = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d; };
function when(iso) {
  if (!iso) return '–';
  const d = new Date(iso);
  const diff = Math.round((new Date(d).setHours(0, 0, 0, 0) - today0()) / 86400000);
  const day = diff === 0 ? '' : diff === 1 ? 'holnap ' : diff === -1 ? 'tegnap ' : d.toLocaleDateString('hu-HU', { weekday: 'short' }) + ' ';
  return `${day}${hhmm(iso)}`;
}
const toLocalInput = (iso) => { if (!iso) return ''; const d = new Date(iso); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 16); };
const tempColor = (t) => {
  if (t === null || t === undefined) return '#5c5f63';
  const x = Math.max(0, Math.min(1, (t - 5) / 37)); // 5 °C kék … 42 °C piros
  return `hsl(${Math.round(210 - 210 * x)} 70% 50%)`;
};

export function initKotes(hooks) {
  ks.hooks = hooks;
  $('#tab-erleles').addEventListener('click', onClick);
  $('#tab-erleles').addEventListener('submit', onSubmit);
  $('#k-settings').addEventListener('click', onClick);
  $('#k-settings').addEventListener('submit', onSubmit);
  $('#k-run-dialog').addEventListener('close', () => { ks.histChart?.destroy(); ks.histChart = null; });
  setInterval(() => { if (!$('#tab-erleles').hidden && !document.hidden && !$('#k-settings').open) loadKotes(); }, 20000);
}

export async function loadKotes() {
  const [d, s, hist] = await Promise.all([api('/api/box/overview'), api('/api/sensors', { quiet: true }).catch(() => ({ sensors: [] })),
    api('/api/curing', { quiet: true }).catch(() => [])]);
  ks.data = d; ks.sensors = s.sensors || []; ks.device = s.device;
  renderHero(d);
  renderDemold(d);
  renderChart(d);
  renderMap(d);
  renderHistory(hist);
}

// ---------------------------------------------------------------- 1. A doboz most
function boxAir() {
  const air = ks.sensors.filter((x) => x.active && x.role === 'air' && x.id !== STATION && x.last_temp !== null && Date.now() - Date.parse(x.last_ts) < 20 * 60000);
  return air.map((x) => x.last_temp);
}
function renderHero(d) {
  const b = d.box, r = d.run, l = b.last || {};
  const air = boxAir();
  const airTxt = air.length ? (air.length > 1 ? `${fmt(Math.min(...air), 1)}–${fmt(Math.max(...air), 1)}` : fmt(air[0], 1)) : '–';
  const spec = ks.sensors.filter((x) => x.active && x.role === 'specimen' && x.last_temp !== null);
  const pct = r ? Math.round(r.progress * 100) : null;
  const cur = b.active ? (l.phase || 'varakozas') : null;
  const idx = PHASES.findIndex(([k]) => k === cur);
  const heater = d.plugs.heater, fan = d.plugs.fan;
  const plugOld = (p) => !p || Date.now() - Date.parse(p.at) > 150000;
  const dot = (name, p, id) => `<button class="kdot ${p?.on ? 'on' : ''}" data-plug="${id}" data-on="${p?.on ? 1 : 0}" type="button" title="Kézi kapcsolás">
      <i></i>${name}: <b>${p?.on ? 'BE' : 'KI'}</b>${p?.on && p.apower ? ` <small>${fmt(p.apower, 0)} W</small>` : ''}</button>`;
  const content = r ? (Object.keys(r.poured || {}).length ? Object.entries(r.poured).map(([t, n]) => `${n} ${t.toLowerCase()}`).join(' + ') : r.name) : null;
  const piOld = !ks.device || Date.now() - Date.parse(ks.device.at) > 12 * 60000;
  $('#k-hero').innerHTML = `
    <div class="card-head"><div><h2>A doboz most</h2>
      <div class="muted small">${r ? `${esc(content)} · öntve ${when(r.started_at)} · ${Math.round((Date.now() - Date.parse(r.started_at)) / 3600000)} órája` : 'Üres a doboz. A kötés az öntés lezárásakor indul (Most fül).'}</div></div>
      <button class="btn sm" data-act="settings" type="button" aria-label="Beállítások">⚙<span class="hide-sm"> Beállítások</span></button></div>
    ${piOld ? `<p class="kwarn">⚠ A Pi ${ks.device ? ago(ks.device.at) : 'még nem'} jelentkezett. Amíg nincs mérés, a fűtő biztonságból ki van kapcsolva.</p>` : ''}
    ${b.active ? `<ol class="kphases">${PHASES.map(([k, name], i) => `<li class="${i < idx ? 'done' : i === idx ? 'cur' : ''}">
        <b>${name}</b><span>${d.phases?.[k] ? (i <= idx ? '' : '~') + when(d.phases[k]) : ''}</span></li>`).join('')}</ol>`
      : r ? `<p class="muted small">Az automatika nem fut, a fűtést kézzel kapcsolod. <button class="btn sm primary" data-act="auto-start" data-run="${r.id}" type="button">Automatika indítása</button></p>` : ''}
    <div class="kstats">
      <div><span>Levegő</span><b>${airTxt}<small> °C</small></b><em>${air.length > 1 ? 'leghidegebb–legmelegebb' : '&nbsp;'}</em></div>
      <div><span>Cél</span><b>${b.active && l.target !== null && l.target !== undefined ? fmt(l.target, 0) : '–'}<small> °C</small></b><em>${b.active ? esc(b.phase_name || '') : 'kézi'}</em></div>
      <div><span>Beton</span><b>${spec.length ? fmt(Math.min(...spec.map((x) => x.last_temp)), 1) : '–'}<small> °C</small></b><em>${spec.length ? 'próbatest' : 'nincs beton-szenzor'}</em></div>
      <div><span>Kötés</span><b>${pct === null ? '–' : pct}<small>%</small></b><em>${r ? (r.ready ? 'kiforgatható' : r.hours_left !== null ? `kb. ${fmt(r.hours_left, 0)} óra még` : '') : '&nbsp;'}</em>
        ${pct !== null ? `<div class="bar sm ${r.ready ? 'done' : ''}"><i style="width:${Math.min(100, pct)}%"></i></div>` : ''}</div>
    </div>
    <div class="kplugs">${dot('Fűtés', heater, 'futo')}${dot('Ventilátor', fan, 'venti')}
      ${plugOld(heater) ? '<span class="neg small">⚠ a dugaljak állapota régi</span>' : ''}
      ${b.active && l.reason ? `<span class="muted small kreason">${esc(l.reason)}</span>` : ''}</div>
    ${b.active ? `<div class="row-btns"><button class="btn sm ghost" data-act="auto-stop" type="button">Automatika leállítása</button></div>` : ''}`;
}

// ---------------------------------------------------------------- 2. Kiforgatás
function renderDemold(d) {
  const el = $('#k-demold');
  const r = d.run, b = d.box, f = d.forecast || {};
  el.hidden = !r;
  if (!r) return;
  let state;
  if (r.ready) state = `<p class="kok">✓ A beton elérte a küszöböt, kiforgatható.</p>`;
  else if (!b.active) state = `<p class="muted">Automatika nélkül nincs tervezés. Várhatóan ${f.ready_at ? `<b>${when(f.ready_at)}</b>-kor` : 'később'} éri el a küszöböt.</p>`;
  else if (!f.demold_at) state = `<p class="muted">Nincs beállítva kiforgatási idő: a hűtés akkor indul, amikor a beton eléri a küszöböt${f.ready_at ? ` (várhatóan <b>${when(f.ready_at)}</b>)` : ''}.</p>`;
  else if ((f.progress_at_cool ?? 0) >= 1) state = `<p class="kok">✓ Időben kész lesz: a küszöböt várhatóan <b>${when(f.ready_at)}</b>-kor éri el, a hűtés <b>${when(f.cool_start_at)}</b>-kor indul.</p>`;
  else state = `<p class="kwarn">⚠ ${hhmm(f.demold_at)}-ra kb. <b>${Math.round((f.progress_at_cool || 0) * 100)}%</b> lesz. A mostani hőmérséklettel a küszöböt <b>${when(f.ready_at)}</b>-kor érné el. Tolj a kiforgatáson, vagy emeld a tartási hőt.</p>`;
  const cooling = !!b.cool_started_at;
  el.innerHTML = `<div class="card-head"><h2>Kiforgatás</h2>
      <button class="btn sm success" data-act="goto-most" type="button">Kiforgatás rögzítése →</button></div>
    ${b.active ? (cooling
      ? `<p>Hűtés folyik${f.demold_at ? `, a doboz <b>${when(f.demold_at)}</b>-ra hűl le ${fmt(d.settings.cool_end_c, 0)} °C-ra` : ''}.</p>`
      : `<form class="kdemold" data-form="cool-at"><label>Tervezett kiforgatás<input type="datetime-local" name="cool_at" value="${toLocalInput(f.demold_at)}" required></label>
          <button class="btn primary" type="submit">Beállít</button>
          ${f.demold_at ? `<span class="muted small">a hűtés ${when(f.cool_start_at)}-kor indul (${fmt(d.settings.cool_h, 0)} óra)</span>` : ''}</form>`) : ''}
    ${state}
    ${b.active && !cooling ? `<button class="btn sm ghost" data-act="cool-now" type="button">Hűtés indítása most</button>` : ''}`;
}

// ---------------------------------------------------------------- 3. Grafikon
// Egy grafikon: szenzorok hőmérséklete, célgörbe (a jövő szaggatva), fűtés/ventilátor sávok, kötés %.
function chartFor(canvas, run, { goal = [], bands = null, endAt = null } = {}) {
  const css = getComputedStyle(document.documentElement);
  const ink = css.getPropertyValue('--muted').trim(), grid = css.getPropertyValue('--line').trim();
  const start = Date.parse(run.started_at);
  const end = Math.max(endAt ? Date.parse(endAt) : 0, run.ended_at ? Date.parse(run.ended_at) : Date.now(), start + 3600000);
  const ds = [];
  run.sensors.forEach((s, i) => {
    if (s.sensor_id === STATION) return;
    const col = s.color || SENSOR_COLORS[i % SENSOR_COLORS.length];
    ds.push({ label: `${s.label} (${ROLE_HU[s.role] || s.role})`, data: smooth((s.series || []).map((p) => ({ x: Date.parse(p.ts), y: p.temp }))),
      borderColor: col, backgroundColor: col, borderWidth: 2, pointRadius: 0, yAxisID: 'y', borderDash: s.role === 'floor' ? [2, 3] : [] });
  });
  const past = goal.filter((g) => !g.future && g.g !== null).map((g) => ({ x: Date.parse(g.ts), y: g.g }));
  const fut = goal.filter((g, i) => (g.future || goal[i + 1]?.future) && g.g !== null).map((g) => ({ x: Date.parse(g.ts), y: g.g }));
  if (past.length) ds.push({ label: 'Cél', data: past, borderColor: ink, borderWidth: 1.5, pointRadius: 0, stepped: false, yAxisID: 'y' });
  if (fut.length) ds.push({ label: 'Terv', data: fut, borderColor: ink, borderWidth: 1.5, borderDash: [6, 5], pointRadius: 0, yAxisID: 'y' });
  const gov = run.sensors.find((s) => s.sensor_id === run.governing_sensor);
  if (gov?.series?.length) {
    ds.push({ label: 'Kötés %', data: gov.series.map((p) => ({ x: Date.parse(p.ts), y: Math.min(150, (p.te / run.target_te_h) * 100) })),
      borderColor: '#2e9e5b', borderWidth: 2.5, pointRadius: 0, yAxisID: 'y2', fill: false });
  }
  const bandPlugin = {
    id: 'bands',
    beforeDatasetsDraw(chart) {
      if (!bands) return;
      const { ctx, chartArea: a, scales: { x, y2 } } = chart;
      ctx.save();
      const draw = (list, color, top, h) => {
        ctx.fillStyle = color;
        for (const [f, t] of list) {
          const x1 = Math.max(a.left, x.getPixelForValue(Date.parse(f))), x2 = Math.min(a.right, x.getPixelForValue(Date.parse(t)));
          if (x2 > x1) ctx.fillRect(x1, top, Math.max(1, x2 - x1), h);
        }
      };
      draw(bands.heater || [], 'rgba(217,154,30,.13)', a.top, a.bottom - a.top);    // fűtés: halvány sáv
      draw(bands.heater || [], 'rgba(217,154,30,.9)', a.bottom - 6, 6);              // + csík alul
      draw(bands.fan || [], 'rgba(61,143,209,.9)', a.bottom - 12, 5);                // ventilátor csík
      // 100 % vonal
      const yy = y2.getPixelForValue(100);
      ctx.strokeStyle = 'rgba(46,158,91,.6)'; ctx.setLineDash([4, 4]); ctx.beginPath(); ctx.moveTo(a.left, yy); ctx.lineTo(a.right, yy); ctx.stroke();
      // most
      const nx = x.getPixelForValue(Date.now());
      if (nx > a.left && nx < a.right) { ctx.strokeStyle = 'rgba(214,40,40,.8)'; ctx.setLineDash([]); ctx.beginPath(); ctx.moveTo(nx, a.top); ctx.lineTo(nx, a.bottom); ctx.stroke(); }
      ctx.restore();
    },
  };
  const tick = (v) => {
    const d = new Date(v);
    return d.getHours() === 0 && d.getMinutes() === 0 ? d.toLocaleDateString('hu-HU', { weekday: 'short' }) : `${d.getHours()}:00`;
  };
  return new Chart(canvas, {
    type: 'line', data: { datasets: ds }, plugins: [bandPlugin],
    options: {
      responsive: true, maintainAspectRatio: false, animation: false, parsing: false,
      interaction: { mode: 'nearest', axis: 'x', intersect: false },
      scales: {
        x: { type: 'linear', min: start, max: end, grid: { color: grid }, ticks: { color: ink, stepSize: 3 * 3600000, callback: tick, maxRotation: 0 } },
        y: { grace: '8%', grid: { color: grid }, border: { display: false }, ticks: { color: ink, callback: (v) => `${v}°` } },
        y2: { position: 'right', min: 0, max: 150, grid: { display: false }, border: { display: false }, ticks: { color: '#2e9e5b', stepSize: 50, callback: (v) => `${v}%` } },
      },
      plugins: {
        legend: { display: window.innerWidth >= 600, position: 'bottom', labels: { color: ink, boxWidth: 14, boxHeight: 3, padding: 14 } },
        tooltip: { callbacks: {
          title: (it) => when(new Date(it[0].parsed.x).toISOString()),
          label: (c) => `${c.dataset.label}: ${fmt(c.parsed.y, c.dataset.yAxisID === 'y2' ? 0 : 1)}${c.dataset.yAxisID === 'y2' ? '%' : ' °C'}` } },
      },
    },
  });
}
function smooth(points, windowMs = 30 * 60000) {
  const out = []; let lo = 0, sum = 0;
  for (let i = 0; i < points.length; i++) {
    sum += points[i].y;
    while (points[i].x - points[lo].x > windowMs) { sum -= points[lo].y; lo++; }
    out.push({ x: points[i].x, y: sum / (i - lo + 1) });
  }
  return out;
}
function renderChart(d) {
  const card = $('#k-chart-card');
  card.hidden = !d.run;
  ks.chart?.destroy(); ks.chart = null;
  if (!d.run || typeof Chart === 'undefined') return;
  ks.chart = chartFor($('#k-chart'), d.run, { goal: d.goal, bands: d.bands, endAt: d.forecast?.demold_at });
}

// ---------------------------------------------------------------- 4. A doboz rajza
function renderMap(d) {
  const lay = d.layout || {};
  const list = ks.sensors.filter((s) => s.active && s.id !== STATION);
  const placed = list.filter((s) => lay[s.id]);
  const unplaced = list.filter((s) => !lay[s.id]);
  const W = 240, H = 240, SH = 130; // felülnézet 240×240, oldalnézet 240×130
  const stale = (s) => !s.last_ts || Date.now() - Date.parse(s.last_ts) > 20 * 60000;
  const dot = (s, cx, cy) => `<g class="kmap-dot ${stale(s) ? 'stale' : ''}">
      <circle cx="${cx}" cy="${cy}" r="15" fill="${tempColor(stale(s) ? null : s.last_temp)}" stroke="${esc(s.color || '#8f9296')}" stroke-width="4"/>
      <text x="${cx}" y="${cy + 4}" text-anchor="middle">${s.last_temp === null || stale(s) ? '?' : Math.round(s.last_temp)}</text></g>`;
  const top = placed.map((s) => dot(s, 20 + lay[s.id].x * (W - 40), 20 + (1 - lay[s.id].y) * (H - 40))).join('');
  const side = placed.map((s) => dot(s, 24 + lay[s.id].y * (W - 48), 26 + (1 - lay[s.id].z) * (SH - 48))).join('');
  const hasSpec = list.some((s) => s.role === 'specimen');
  $('#k-map').innerHTML = `<div class="card-head"><h2>Szenzorok a dobozban</h2><button class="btn sm ghost" data-act="settings" type="button">Elhelyezés, nevek →</button></div>
    ${hasSpec ? '' : '<p class="kwarn">Nincs betonba öntött szenzor: a kiforgatási döntés a levegőből becsült érték. A próbatest-szenzorok ide kerülnek majd.</p>'}
    <div class="kmap">
      <figure><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="A doboz felülnézetből">
        <rect x="6" y="6" width="${W - 12}" height="${H - 12}" rx="6" class="kbox"/>
        <text x="${W / 2}" y="${H - 10}" text-anchor="middle" class="klbl">elöl</text><text x="${W / 2}" y="18" text-anchor="middle" class="klbl">hátul</text>
        ${top}</svg><figcaption>Felülnézet</figcaption></figure>
      <figure><svg viewBox="0 0 ${W} ${SH}" role="img" aria-label="A doboz oldalnézetből">
        <rect x="6" y="6" width="${W - 12}" height="${SH - 12}" rx="6" class="kbox"/>
        <text x="14" y="20" class="klbl">elöl</text><text x="${W - 14}" y="20" text-anchor="end" class="klbl">hátul</text>
        ${side}</svg><figcaption>Oldalnézet</figcaption></figure>
      <ul class="klist">${list.map((s) => `<li class="${stale(s) ? 'stale' : ''}"><i style="background:${esc(s.color || '#8f9296')}"></i>
        <span>${esc(s.label)}<small>${ROLE_HU[s.role] || s.role}${s.role === 'air' ? ' · szabályoz' : ' · csak mér'}${lay[s.id] ? '' : ' · nincs elhelyezve'}</small></span>
        <b>${s.last_temp === null ? '–' : fmt(s.last_temp, 1) + ' °C'}</b>${stale(s) ? `<em>⚠ ${s.last_ts ? ago(s.last_ts) : 'nincs adat'}</em>` : ''}</li>`).join('')}</ul>
    </div>
    ${unplaced.length ? `<p class="muted small">${unplaced.length} szenzor nincs elhelyezve a rajzon. A Beállításokban adhatod meg, hol van.</p>` : ''}`;
}

// ---------------------------------------------------------------- 5. Előzmények
function renderHistory(runs) {
  ks.hist = runs;
  const rows = runs.filter((r) => r.ended_at || r.demolded_count).map((r) => {
    const h = r.first_demold ? (Date.parse(r.first_demold) - Date.parse(r.started_at)) / 3600000 : null;
    const te = r.te_at_demold !== null && r.te_at_demold !== undefined ? Math.round((r.te_at_demold / r.target_te_h) * 100) : null;
    const minT = Math.min(...r.sensors.filter((s) => s.sensor_id !== STATION && s.min_temp !== null).map((s) => s.min_temp));
    return `<tr data-run="${r.id}" tabindex="0">
      <td>${new Date(r.started_at).toLocaleString('hu-HU', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}</td>
      <td>${esc(r.name)}</td>
      <td class="num">${r.poured_count ?? '–'}</td>
      <td>${r.first_demold ? when(r.first_demold) : '–'}</td>
      <td class="num"><b>${h === null ? '–' : fmt(h, 0) + ' ó'}</b></td>
      <td class="num">${te === null ? '–' : te + '%'}</td>
      <td class="num">${Number.isFinite(minT) ? fmt(minT, 0) + ' °C' : '–'}</td></tr>`;
  });
  $('#k-hist tbody').innerHTML = rows.join('') || '<tr><td colspan="7" class="muted">Még nincs lezárt kötés.</td></tr>';
}
async function openRun(id) {
  const r = await api(`/api/curing/${id}`);
  $('#k-run-title').textContent = r.name;
  $('#k-run-dialog').showModal();
  ks.histChart?.destroy();
  ks.histChart = chartFor($('#k-run-chart'), r);
}

// ---------------------------------------------------------------- 6. Beállítások
async function openSettings() {
  const d = ks.data, s = d.settings;
  const lay = d.layout || {};
  const near = (list, v) => list.reduce((a, x) => (Math.abs(+x[0] - v) < Math.abs(+a[0] - v) ? x : a))[0];
  const sel = (name, list, v) => `<select name="${name}"><option value="">—</option>${list.map(([k, l]) => `<option value="${k}" ${v !== undefined && near(list, v) === k ? 'selected' : ''}>${l}</option>`).join('')}</select>`;
  $('#k-settings-body').innerHTML = `
    <h3>Automatika</h3>
    <form data-form="settings" class="form2">
      ${BOX_FIELDS.map(([k, l, lo, hi]) => `<label>${l}<input name="${k}" type="number" step="any" min="${lo}" max="${hi}" value="${s[k] ?? ''}"></label>`).join('')}
      <label>Alap kiforgatási idő (másnap)<input name="demold_default" type="time" value="${esc(d.demold_default)}"></label>
      <div class="row-btns full"><button class="btn primary" type="submit">Mentés</button><button class="btn" type="button" data-act="defaults">Alapértékek</button></div>
    </form>
    <p class="muted small">A fűtő a <b>leghidegebb</b> levegő-szenzort viszi a célra. Ha a legmelegebb eléri a maximumot, szünetel, és 2 °C-kal alatta indul újra. A fűtő legalább a „min. be/ki idő”-ig marad be vagy ki, kivéve túlmelegedésnél és mérés nélkül, akkor azonnal leáll. Öntés lezárásakor a kiforgatás az alap időre áll, a hűtés ennyivel előtte indul.</p>

    <h3>Szenzorok</h3>
    ${ks.sensors.filter((x) => x.id !== STATION).map((x) => `<form class="ksensor" data-form="sensor" data-id="${esc(x.id)}">
      <span class="id">${esc(x.id)}${x.last_temp !== null ? ` · most ${fmt(x.last_temp, 1)} °C` : ''}</span>
      <label>Név<input name="label" value="${esc(x.label)}" maxlength="60" required></label>
      <label>Szerep<select name="role">${['air', 'floor', 'specimen'].map((r) => `<option value="${r}" ${x.role === r ? 'selected' : ''}>${r === 'air' ? 'levegő (szabályoz)' : r === 'floor' ? 'padló (csak mér)' : 'beton (próbatest)'}</option>`).join('')}</select></label>
      <label>Eltolás (°C)<input name="offset_c" type="number" step="0.05" min="-5" max="5" value="${x.offset_c}"></label>
      <label>Szín<input name="color" type="color" value="${esc(x.color || '#8f9296')}"></label>
      <label>Oldalt${sel('px', POS_X, lay[x.id]?.x)}</label>
      <label>Mélyen${sel('py', POS_Y, lay[x.id]?.y)}</label>
      <label>Magasan${sel('pz', POS_Z, lay[x.id]?.z)}</label>
      <label class="check"><input type="checkbox" name="active" ${x.active ? 'checked' : ''}> aktív</label>
      <button class="btn sm" type="submit">Mentés</button></form>`).join('')}
    <p class="muted small">Eltolás: a jeges vizes (0 °C) próbánál mért érték ellentettje. Ha a szenzor 0 °C-on 0,4 °C-ot mutat, az eltolás −0,4.</p>

    <h3>Élő nézet a családnak</h3>
    <p class="muted small">Telefonra szabott, csak nézhető oldal belépés nélkül. Ha új linket kérsz, a régi megszűnik.</p>
    <div id="k-live" class="small"></div>
    <div class="row-btns"><button class="btn sm primary" data-act="live-new" type="button">Link létrehozása</button><button class="btn sm" data-act="live-copy" type="button" hidden>Másolás</button><button class="btn sm" data-act="live-off" type="button" hidden>Megszüntetés</button></div>

    <h3>Kézi kötés</h3>
    <p class="muted small">Csak ha az öntést nem a Most fülön zártad le. Minden aktív szenzorral indul.</p>
    <form data-form="manual-run" class="form2">
      <label>Név<input name="name" required maxlength="120" placeholder="pl. 12.14 rakottkő"></label>
      <label>Öntés vége<input name="started_at" type="datetime-local" value="${toLocalInput(new Date().toISOString())}"></label>
      <label class="check full"><input type="checkbox" name="auto" checked> A doboz fűtését ez a kötés vezérli</label>
      <div class="row-btns full"><button class="btn" type="submit">Kötés indítása</button></div>
    </form>`;
  renderLive((await api('/api/live-link')).url);
  $('#k-settings').showModal();
}
function renderLive(url) {
  ks.liveUrl = url;
  $('#k-live').innerHTML = url ? `<a href="${esc(url)}" target="_blank" rel="noopener" style="word-break:break-all">${esc(url)}</a>` : '<span class="muted">Nincs aktív link.</span>';
  $('[data-act="live-new"]').textContent = url ? 'Új link (a régi megszűnik)' : 'Link létrehozása';
  $('[data-act="live-copy"]').hidden = $('[data-act="live-off"]').hidden = !url;
}

// ---------------------------------------------------------------- események
async function onClick(e) {
  const b = e.target.closest('[data-act], [data-plug], tr[data-run]');
  if (!b) return;
  const act = b.dataset.act;
  if (b.matches('tr[data-run]')) return openRun(+b.dataset.run);
  if (b.dataset.plug) {
    const on = b.dataset.on !== '1';
    const name = b.dataset.plug === 'futo' ? 'a fűtést' : 'a ventilátort';
    const msg = ks.data.box.active ? `Kézzel ${on ? 'bekapcsolod' : 'kikapcsolod'} ${name}? Ezzel az automatika leáll.` : `Kézzel ${on ? 'bekapcsolod' : 'kikapcsolod'} ${name}?`;
    if (!confirm(msg)) return;
    await api(`/api/plugs/${b.dataset.plug}`, { method: 'POST', body: { on } });
    toast('Elküldve, a Pi 10 mp-en belül átállítja'); return loadKotes();
  }
  if (act === 'settings') return openSettings();
  if (act === 'close-settings') return $('#k-settings').close();
  if (act === 'goto-most') return ks.hooks.showTab?.('most');
  if (act === 'auto-start') {
    if (!confirm('Indítod az automatikus fűtést ezen a kötésen?')) return;
    await api('/api/box/start', { method: 'POST', body: { run_id: +b.dataset.run } }); toast('Automatika elindítva'); return loadKotes();
  }
  if (act === 'auto-stop') {
    if (!confirm('Leállítod az automatikát? A fűtő és a ventilátor kikapcsol.')) return;
    await api('/api/box/stop', { method: 'POST', body: {} }); toast('Automatika leállítva'); return loadKotes();
  }
  if (act === 'cool-now') {
    if (!confirm('Most indítod a szabályozott hűtést?')) return;
    await api('/api/box/cool', { method: 'POST', body: {} }); toast('Hűtés elindítva'); return loadKotes();
  }
  if (act === 'defaults') {
    const f = $('[data-form="settings"]');
    for (const [k] of BOX_FIELDS) if (ks.data.box.defaults?.[k] !== undefined) f[k].value = ks.data.box.defaults[k];
    f.demold_default.value = '08:00';
  }
  if (act === 'live-new') {
    if (ks.liveUrl && !confirm('Új linket kérsz? Akinek a régi megvan, annál nem fog működni.')) return;
    renderLive((await api('/api/live-link', { method: 'POST', body: {} })).url); toast('Link kész');
  }
  if (act === 'live-copy') { try { await navigator.clipboard.writeText(ks.liveUrl); toast('Link másolva'); } catch { prompt('Másold ki:', ks.liveUrl); } }
  if (act === 'live-off') {
    if (!confirm('Megszünteted a linket?')) return;
    renderLive((await api('/api/live-link', { method: 'POST', body: { disable: true } })).url); toast('Link megszüntetve');
  }
}
async function onSubmit(e) {
  const f = e.target.closest('form[data-form]');
  if (!f) return;
  e.preventDefault();
  const kind = f.dataset.form;
  if (kind === 'cool-at') {
    await api('/api/box/cool-at', { method: 'POST', body: { cool_at: new Date(f.cool_at.value).toISOString() } });
    toast('Kiforgatás időpontja beállítva'); return loadKotes();
  }
  if (kind === 'settings') {
    const body = Object.fromEntries(BOX_FIELDS.map(([k]) => [k, f[k].value]));
    await api('/api/box/settings', { method: 'POST', body });
    if (f.demold_default.value) await api('/api/box/demold-default', { method: 'POST', body: { time: f.demold_default.value } });
    toast('Beállítások mentve'); return loadKotes();
  }
  if (kind === 'sensor') {
    const id = f.dataset.id;
    await api(`/api/sensors/${encodeURIComponent(id)}`, { method: 'PATCH',
      body: { label: f.label.value, role: f.role.value, offset_c: f.offset_c.value, active: f.active.checked, color: f.color.value } });
    const pos = f.px.value && f.py.value && f.pz.value ? { x: +f.px.value, y: +f.py.value, z: +f.pz.value } : null;
    ks.data.layout = await api('/api/sensors/layout', { method: 'POST', body: { sensor_id: id, pos } });
    toast('Szenzor mentve'); return loadKotes();
  }
  if (kind === 'manual-run') {
    const ids = ks.sensors.filter((x) => x.active).map((x) => x.id);
    await api('/api/curing', { method: 'POST', body: { name: f.name.value, sensor_ids: ids, auto: f.auto.checked,
      started_at: f.started_at.value ? new Date(f.started_at.value).toISOString() : null } });
    $('#k-settings').close(); toast('Kötés elindítva'); return loadKotes();
  }
}

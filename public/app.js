// JEDBET gyártási felület

import { $, $$, esc, fmt, fmtTime, ago, api, toast, formData, ft, hhmm } from './lib.js';
import { initNap, loadNap, loadWorkers, openTaskForm } from './nap.js';
import { initJobs, loadJobs } from './munkak.js';
import { initMost, loadMost } from './most.js';

const state = { config: null, mix: null, mixes: [], sensors: [], charts: {}, selectedJob: null, openRun: null };

// --- Fülek ---
function showTab(name) {
  $$('.tabs button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === name)));
  $$('.tab').forEach((s) => (s.hidden = s.id !== `tab-${name}`));
  try { localStorage.setItem('tab', name); } catch {}
  ({ most: loadMost, nap: loadNap, munkasok: loadWorkers, gyartas: loadMixes, erleles: loadCuring, raktar: loadInventory, munkak: loadJobs })[name]?.();
}
$$('.tabs button').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));

// +/- gombok
document.addEventListener('click', (e) => {
  const b = e.target.closest('.qty button[data-step]');
  if (!b) return;
  const inp = b.parentElement.querySelector('input');
  inp.value = Math.max(0, (parseFloat(inp.value) || 0) + parseFloat(b.dataset.step));
});


// ===================================================================
// Gyártás
// ===================================================================
$('#mix-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const d = formData(e.target);
  const res = await api('/api/mixes', { method: 'POST', body: d });
  toast(`Keverés #${res.mix_id} rögzítve`);
  if (res.negative_stock?.length) {
    setTimeout(() => toast(`Negatív készlet: ${res.negative_stock.map((s) => s.material).join(', ')} – könyveld a bevételt a Raktár fülön.`, true), 2600);
  }
  e.target.note.value = '';
  await loadMixes();
  selectMix(res.mix_id);
});

async function loadMixes() {
  state.mixes = await api('/api/mixes?limit=15');
  const tb = $('#mix-table tbody');
  tb.innerHTML = state.mixes.map((m) => `
    <tr data-id="${m.id}" class="${state.mix === m.id ? 'selected' : ''}">
      <td>${m.id}</td><td>${fmtTime(m.created_at)}</td>
      <td class="num">${fmt(m.cement, 0)}</td><td class="num">${fmt(m.viz, 0)}</td><td class="num">${fmt(m.kavics, 0)}</td>
      <td class="num">${fmt(m.folyosito, 0)}</td><td class="num">${fmt(m.kalcidur, 0)}</td><td class="num">${fmt(m.roskadas, 0)}</td>
      <td class="num">${m.pour_count}</td>
      <td><button class="btn sm" data-select="${m.id}">Kiválaszt</button></td>
    </tr>`).join('') || '<tr><td colspan="10" class="muted">Még nincs keverés.</td></tr>';
  if (!state.mix && state.mixes.length) selectMix(state.mixes[0].id, false);
}
$('#mix-table').addEventListener('click', (e) => {
  const b = e.target.closest('[data-select]');
  if (b) selectMix(+b.dataset.select);
});

async function selectMix(id, scroll = true) {
  state.mix = id;
  const m = state.mixes.find((x) => x.id === id);
  $('#active-mix').innerHTML = m
    ? `Kiválasztva: <b>#${m.id}</b> · ${fmtTime(m.created_at)} · ${fmt(m.cement, 0)} kg cement, ${fmt(m.viz, 0)} l víz${m.note ? ' · ' + esc(m.note) : ''}`
    : `Kiválasztva: <b>#${id}</b>`;
  $('#pour-submit').disabled = false;
  $$('#mix-table tr').forEach((tr) => tr.classList.toggle('selected', +tr.dataset.id === id));
  await loadPoursOfMix();
  if (scroll && window.innerWidth < 860) $('#pour-card').scrollIntoView({ behavior: 'smooth' });
}

async function loadPoursOfMix() {
  if (!state.mix) return;
  const pours = await api(`/api/pours?mix_id=${state.mix}`);
  $('#pours-of-mix').innerHTML = pours.map((p) => `
    <div class="item"><span><b>${esc(p.serial)}</b> · ${esc(p.template)}${p.extra_water_dl ? ` · +${fmt(p.extra_water_dl, 0)} dl víz` : ''}</span>
    <button class="btn sm" data-reprint="${p.id}" data-serial="${esc(p.serial)}" data-template="${esc(p.template)}" data-time="${esc(p.created_at)}">Újranyomtat</button></div>`).join('');
}
$('#pours-of-mix').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-reprint]');
  if (!b) return;
  const time = new Date(b.dataset.time).toLocaleString('hu-HU', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  await sendLabel(+b.dataset.reprint, { serial: b.dataset.serial, template: b.dataset.template, mixId: state.mix, time });
});

$('#pour-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!state.mix) return;
  const f = e.target;
  const d = formData(f);
  $('#pour-submit').disabled = true;
  try {
    const p = await api('/api/pours', { method: 'POST', body: { mix_id: state.mix, template: d.template, extra_water_dl: d.extra_water_dl, note: d.note } });
    if (f.print.checked) await sendLabel(p.id, { serial: p.serial, template: p.template, mixId: state.mix, time: p.label_time });
    else toast(`${p.serial} mentve`);
    f.note.value = ''; f.extra_water_dl.value = 0;
    await loadPoursOfMix();
    loadMixes();
  } finally { $('#pour-submit').disabled = false; }
});

// --- Címke (384×240, fekete-fehér, a régi elrendezés szerint) ---
function drawLabel({ serial, template, mixId, time }) {
  const c = $('#label-canvas');
  const g = c.getContext('2d');
  const W = c.width, H = c.height;
  g.fillStyle = '#fff'; g.fillRect(0, 0, W, H);
  g.fillStyle = '#000'; g.strokeStyle = '#000';
  g.lineWidth = 3; g.strokeRect(5.5, 5.5, W - 11, H - 11);
  const font = (px) => `bold ${px}px "DejaVu Sans", Verdana, Arial, sans-serif`;
  g.textAlign = 'center'; g.textBaseline = 'middle';
  g.font = font(34); g.fillText('JEDBET Kft.', W / 2, 35);

  // QR
  const qr = qrcode(0, 'M'); qr.addData(serial); qr.make();
  const n = qr.getModuleCount(), size = 100, cell = Math.floor(size / (n + 2)) || 1, off = (size - cell * n) / 2;
  for (let r = 0; r < n; r++) for (let col = 0; col < n; col++) {
    if (qr.isDark(r, col)) g.fillRect(15 + off + col * cell, 80 + off + r * cell, cell, cell);
  }

  const x = 135, maxW = W - x - 15;
  g.textAlign = 'left'; g.textBaseline = 'top';
  g.font = font(16); g.fillText('sorszám:', x, 75);
  let px = 28; g.font = font(px);
  while (g.measureText(serial).width > maxW && px > 12) { px--; g.font = font(px); }
  g.fillText(serial, x, 92);
  g.font = font(16);
  g.fillText(`sablon: ${template}`, x, 130);
  g.fillText(`Recept ID: ${mixId}`, x, 155);
  g.fillText(`idő: ${time}`, x, 180);

  // 1 bites küszöbölés, hogy a hőnyomtató élesen nyomtasson
  const img = g.getImageData(0, 0, W, H);
  for (let i = 0; i < img.data.length; i += 4) {
    const v = img.data[i] * 0.3 + img.data[i + 1] * 0.59 + img.data[i + 2] * 0.11 < 140 ? 0 : 255;
    img.data[i] = img.data[i + 1] = img.data[i + 2] = v; img.data[i + 3] = 255;
  }
  g.putImageData(img, 0, 0);
  c.hidden = false;
  return c.toDataURL('image/png');
}

async function sendLabel(pourId, info) {
  const png = drawLabel(info);
  await api(`/api/pours/${pourId}/print`, { method: 'POST', body: { png_base64: png } });
  toast(`${info.serial} – címke a nyomtatási sorban`);
  setTimeout(loadStatus, 4000);
}

// ===================================================================
// Kötés
// ===================================================================
const ROLE_HU = { air: 'levegő', floor: 'padló', specimen: 'próbatest' };
async function loadSensors() {
  const { sensors, device } = await api('/api/sensors');
  state.sensors = sensors;
  $('#sensor-cards').innerHTML = sensors.filter((s) => s.active).map((s) => {
    const stale = !s.last_ts || Date.now() - Date.parse(s.last_ts) > 20 * 60000;
    return `<div class="sensor"><div class="l">${esc(s.label)} · ${ROLE_HU[s.role] || s.role}</div>
      <div class="t">${s.last_temp === null ? '–' : fmt(s.last_temp, 1) + ' °C'}</div>
      <div class="l ${stale ? 'neg' : ''}">${s.last_ts ? ago(s.last_ts) : 'nincs adat'}</div></div>`;
  }).join('') || '<p class="muted">Még nem jött adat a Pi-ről.</p>';

  $('#sensor-settings').innerHTML = sensors.map((s) => `
    <form class="sensor-row" data-id="${esc(s.id)}">
      <span class="id">${esc(s.id)}</span>
      <label>Név<input name="label" value="${esc(s.label)}" maxlength="60" required></label>
      <label>Szerep<select name="role"><option value="specimen" ${s.role === 'specimen' ? 'selected' : ''}>próbatest</option><option value="air" ${s.role === 'air' ? 'selected' : ''}>levegő</option><option value="floor" ${s.role === 'floor' ? 'selected' : ''}>padló (csak mérés)</option></select></label>
      <label>Eltolás (°C)<input name="offset_c" type="number" step="0.05" min="-5" max="5" value="${s.offset_c}"></label>
      <label>Szín<input name="color" type="color" value="${esc(s.color || '#8f9296')}"></label>
      <label class="check"><input type="checkbox" name="active" ${s.active ? 'checked' : ''}> aktív</label>
      <button class="btn sm" type="submit">Mentés</button>
    </form>`).join('');

  $('#run-sensors').innerHTML = sensors.filter((s) => s.active).map((s) =>
    `<label class="check"><input type="checkbox" name="sensor_ids" value="${esc(s.id)}" checked> ${esc(s.label)}${s.role !== 'specimen' ? ` (${ROLE_HU[s.role]})` : ''}</label>`).join('');
  return device;
}
$('#sensor-settings').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  await api(`/api/sensors/${encodeURIComponent(f.dataset.id)}`, { method: 'PATCH',
    body: { label: f.label.value, role: f.role.value, offset_c: f.offset_c.value, active: f.active.checked, color: f.color.value } });
  toast('Szenzor mentve'); loadCuring();
});

// --- Okos dugaljak: fűtő, ventilátor ---
const PLUG_NAMES = { futo: 'Fűtés', venti: 'Ventilátor' };
function renderPlugs(all) {
  state.plugs = all;
  for (const [id, h] of Object.entries(all)) {
    const want = !!h.desired?.on;
    const a = h.actual;
    const btn = $(`.plug-btn[data-plug="${id}"]`);
    if (!btn) continue;
    btn.disabled = false;
    btn.textContent = `${PLUG_NAMES[id]} ${want ? 'kikapcsolása' : 'bekapcsolása'}`;
    btn.className = 'btn plug-btn' + (want ? '' : ' primary');
    const parts = [`Kért: <b>${want ? 'BE' : 'KI'}</b>`];
    if (!a) parts.push('A Pi még nem jelentett.');
    else {
      const old = Date.now() - Date.parse(a.at) > 150000; // a szerver legfeljebb percenként írja
      parts.push(a.on === null ? 'Tényleges: ismeretlen' : `Tényleges: <b>${a.on ? 'BE' : 'KI'}</b>${a.on ? `, ${fmt(a.apower, 0)} W` : ''}`);
      if (old) parts.push(`<span class="neg">⚠ A Pi ${ago(a.at)} jelentett utoljára</span>`);
      if (a.error) parts.push(`<span class="neg">⚠ ${esc(a.error)}</span>`);
      if (!old && a.on !== null && a.on !== want) parts.push('(átállítás folyamatban…)');
    }
    $(`.plug-status[data-plug="${id}"]`).innerHTML = parts.join(' · ');
  }
}
async function loadPlugs() {
  try { renderPlugs(await api('/api/plugs', { quiet: true })); }
  catch { $$('.plug-status').forEach((el) => (el.textContent = 'Az állapot nem érhető el.')); }
}
$$('.plug-btn').forEach((btn) => btn.addEventListener('click', async () => {
  const id = btn.dataset.plug;
  const on = !state.plugs?.[id]?.desired?.on;
  if (state.box?.active && !confirm('Az automatika vezérli a dobozt. Kézi kapcsolással leáll az automatika. Folytatod?')) return;
  btn.disabled = true;
  try {
    renderPlugs(await api(`/api/plugs/${id}`, { method: 'POST', body: { on } }));
    toast(`${PLUG_NAMES[id]} ${on ? 'bekapcsolva' : 'kikapcsolva'}, a Pi 10 mp-en belül átállítja`);
    loadBox();
  } finally { btn.disabled = false; }
}));

// --- Kötődoboz automatika ---
const BOX_FIELDS = ['delay_h', 'min_c', 'ramp_c_per_h', 'hold_c', 'max_air_c', 'hyst_c', 'cool_h', 'cool_end_c'];
function renderBox(b) {
  state.box = b;
  $('#box-stop').hidden = !b.active;
  $('#box-cool').hidden = !b.active || !!b.cool_started_at;
  const ca = $('#box-coolat');
  ca.hidden = !b.active || !!b.cool_started_at;
  if (!ca.contains(document.activeElement)) ca.cool_at.value = b.cool_at ? toLocalInput(b.cool_at) : '';
  $('#box-coolat-clear').hidden = !b.cool_at;
  const f = $('#box-settings');
  if (!f.contains(document.activeElement)) for (const k of BOX_FIELDS) f[k].value = b.settings[k];
  let html;
  if (!b.active) {
    html = 'Ki van kapcsolva, a fűtést kézzel kapcsolod. Bekapcsolás: új kötésnél a jelölőnégyzettel, vagy egy nyitott kötésnél az „Automatika ezen a kötésen” gombbal.';
    if (b.stopped_at) html += `<br>Utoljára leállítva: ${fmtTime(b.stopped_at)}${b.stopped_by && b.stopped_by !== 'auto' ? ` (${esc(b.stopped_by)})` : ''}.`;
  } else {
    const l = b.last;
    const parts = [`Kötés: <b>${esc(b.run?.name || '#' + b.run?.id)}</b>`];
    if (!l) parts.push('Várom a Pi első jelentését (10 mp-en belül)…');
    else {
      const old = Date.now() - Date.parse(l.at) > 150000; // a szerver legfeljebb percenként írja
      parts.push(`Fázis: <b>${esc(b.phase_name)}</b>`);
      if (l.target !== null) parts.push(`Cél: <b>${fmt(l.target, 1)} °C</b>`);
      if (b.ramp_started_at && l.phase === 'felfutes') parts.push(`Felfűtés indult: ${hhmm(b.ramp_started_at)}${b.ramp_base !== null ? ` (${fmt(b.ramp_base, 1)} °C-ról)` : ''}`);
      parts.push(l.air_max === undefined || l.air_max === null || l.air_max === l.air
        ? `Levegő: <b>${l.air === null ? '–' : fmt(l.air, 1) + ' °C'}</b>`
        : `Levegő: <b>${fmt(l.air_min, 1)} – ${fmt(l.air_max, 1)} °C</b> (leghidegebb – legmelegebb)`);
      parts.push(`Fűtő: <b>${l.heater ? 'BE' : 'KI'}</b>, ventilátor: <b>${l.fan ? 'BE' : 'KI'}</b>`);
      if (b.progress !== null) parts.push(`Kötés: <b>${Math.min(100, Math.round(b.progress * 100))}%</b>`);
      if (b.cool_at && !b.cool_started_at) parts.push(`Időre kért hűtés: indul <b>${fmtTime(b.cool_start_at)}</b>, a doboz <b>${fmt(b.settings.cool_end_c, 0)} °C</b>-on <b>${fmtTime(b.cool_at)}</b>-ra`);
      const warn = /Nincs friss|Túlmeleg/.test(l.reason);
      parts.push(`<span class="${warn ? 'neg' : ''}">${warn ? '⚠ ' : ''}${esc(l.reason)}</span>`);
      if (old) parts.push(`<span class="neg">⚠ A Pi ${ago(l.at)} jelentett utoljára, az automatika addig nem lép</span>`);
    }
    html = parts.join(" · ");
  }
  $('#box-status').innerHTML = html;
  $$('[data-box-start]').forEach((x) => (x.hidden = b.active && b.run?.id === +x.dataset.boxStart));
}
async function loadBox() {
  try { renderBox(await api('/api/box', { quiet: true })); }
  catch { $('#box-status').textContent = 'Az automatika állapota nem érhető el.'; }
}
$('#box-cool').addEventListener('click', async () => {
  if (!confirm('Most indítod a szabályozott hűtést? A beállított idő alatt hűti le a dobozt, utána kész.')) return;
  renderBox(await api('/api/box/cool', { method: 'POST', body: {} })); toast('Hűtés elindítva');
});
function toLocalInput(iso) {
  const d = new Date(iso);
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 16);
}
$('#box-coolat').addEventListener('submit', async (e) => {
  e.preventDefault();
  const v = e.target.cool_at.value;
  if (!v) return;
  renderBox(await api('/api/box/cool-at', { method: 'POST', body: { cool_at: new Date(v).toISOString() } }));
  toast('Időre kért hűtés beállítva');
});
$('#box-coolat-clear').addEventListener('click', async () => {
  renderBox(await api('/api/box/cool-at', { method: 'POST', body: { cool_at: null } })); toast('Időre kért hűtés törölve');
});
$('#box-stop').addEventListener('click', async () => {
  if (!confirm('Leállítod az automatikát? A fűtő és a ventilátor kikapcsol.')) return;
  renderBox(await api('/api/box/stop', { method: 'POST', body: {} })); loadPlugs(); toast('Automatika leállítva');
});
$('#box-settings').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const body = Object.fromEntries(BOX_FIELDS.map((k) => [k, f[k].value]));
  renderBox(await api('/api/box/settings', { method: 'POST', body })); toast('Beállítások mentve');
});
// --- Élő nézet link ---
function renderLive(url) {
  state.liveUrl = url;
  $('#live-link').innerHTML = url ? `<a href="${esc(url)}" target="_blank" rel="noopener" style="word-break:break-all">${esc(url)}</a>` : '<span class="muted">Nincs aktív link.</span>';
  $('#live-new').textContent = url ? 'Új link (a régi megszűnik)' : 'Link létrehozása';
  $('#live-copy').hidden = $('#live-off').hidden = !url;
}
$('#live-box').addEventListener('toggle', async (e) => {
  if (e.target.open) renderLive((await api('/api/live-link')).url);
});
$('#live-new').addEventListener('click', async () => {
  if (state.liveUrl && !confirm('Új linket kérsz? Akinek a régi megvan, annál nem fog működni.')) return;
  renderLive((await api('/api/live-link', { method: 'POST', body: {} })).url); toast('Link kész');
});
$('#live-copy').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(state.liveUrl); toast('Link másolva'); }
  catch { prompt('Másold ki:', state.liveUrl); }
});
$('#live-off').addEventListener('click', async () => {
  if (!confirm('Megszünteted a linket? Utána senki nem látja az élő nézetet.')) return;
  renderLive((await api('/api/live-link', { method: 'POST', body: { disable: true } })).url); toast('Link megszüntetve');
});
$('#box-defaults').addEventListener('click', () => {
  const f = $('#box-settings');
  for (const k of BOX_FIELDS) f[k].value = state.box?.defaults?.[k] ?? '';
});

async function loadCuring() {
  loadPlugs();
  loadBox();
  await loadSensors();
  const [runs, pallets] = await Promise.all([api('/api/curing'), api('/api/pallets')]);
  state.pallets = pallets;
  const box = $('#runs');
  Object.values(state.charts).forEach((c) => c.destroy()); state.charts = {};
  if (!runs.length) { box.innerHTML = '<p class="muted">Nincs kötés. Öntés végén indíts egyet.</p>'; return; }
  box.innerHTML = runs.map(runHtml).join('');
  for (const r of runs) if (!r.ended_at || state.openRun === r.id) openRunChart(r.id);
}

const todayLocalInput = () => { const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 16); };

function simpleKv(r, gov) {
  const hours = (Date.parse(r.ended_at || new Date().toISOString()) - Date.parse(r.started_at)) / 3600000;
  return `<div class="kv big">
      <span>Kötés: <b>${Math.min(100, Math.round(r.progress * 100))}%</b></span>
      <span>Öntés óta: <b>${fmt(hours, 0)} óra</b></span>
      <span>Beton most: <b>${gov ? fmt(gov.last_temp, 1) + ' °C' : '–'}</b></span>
    </div>`;
}

function runHtml(r) {
  const badge = r.ended_at ? '<span class="badge ended">Lezárva</span>'
    : r.ready ? '<span class="badge ready">Kiforgatható</span>'
    : '<span class="badge wait">Kötés alatt</span>';
  const frost = r.frost === 'fagy' ? '<span class="badge fagy">Fagy volt! 0 °C alatt</span>'
    : r.frost === 'hideg' ? '<span class="badge hideg">5 °C alatt is járt</span>' : '';
  const gov = r.sensors.find((s) => s.sensor_id === r.governing_sensor);
  const gaps = r.sensors.flatMap((s) => s.gaps.map((g) => ({ ...g, label: s.label })));
  const left = r.ready ? 'elérte' : r.hours_left === null ? '–' : `kb. ${fmt(r.hours_left, 0)} óra (a mostani hőmérséklettel)`;
  const pals = (state.pallets || []).filter((p) => p.run_id === r.id);
  const total = r.demolded_count ?? pals.reduce((a, p) => a + p.panel_count, 0);
  return `<div class="run" data-run="${r.id}">
    <div class="run-head"><div><div class="run-title">${esc(r.name)}</div>
      <div class="muted small">Öntés vége: ${fmtTime(r.started_at)}${r.ended_at ? ` · lezárva: ${fmtTime(r.ended_at)}` : ''}</div></div>
      <div>${badge} ${frost}</div></div>
    <div class="bar ${r.ready ? 'done' : ''}"><i style="width:${Math.round(r.progress * 100)}%"></i></div>
    ${chartMode === 'simple' ? simpleKv(r, gov) : `<div class="kv">
      <span>Egyenértékű kor: <b>${fmt(r.eq_age_h, 1)} / ${fmt(r.target_te_h, 0)} óra</b></span>
      <span>Hátra: <b>${left}</b></span>
      <span>Döntő szenzor: <b>${gov ? esc(gov.label) : '–'}</b></span>
      ${r.sensors.map((s) => s.role !== 'specimen'
        ? `<span>${esc(s.label)} (${ROLE_HU[s.role] || s.role}): <b>${fmt(s.last_temp, 1)} °C</b> · min. ${fmt(s.min_temp, 1)} °C</span>`
        : `<span>${esc(s.label)}: <b>${fmt(s.last_temp, 1)} °C</b> · ${fmt(s.eq_age_h, 1)} ó · NS ${fmt(s.nurse_saul, 0)} °C·h</span>`).join('')}
    </div>`}
    ${r.air_fallback ? '<p class="small muted">Nincs próbatest-szenzor, ezért a doboz leghidegebb levegő-szenzora dönt. A beton a levegőnél lassabban melegszik, ezért ez becslés.</p>' : ''}
    ${gaps.length && chartMode === 'simple' ? '<p class="small neg">Volt adatkiesés; a részletes nézetben látszik, mikor.</p>' : ''}
    ${gaps.length && chartMode === 'detail' ? `<p class="small neg">Adatkiesés: ${gaps.map((g) => `${esc(g.label)} ${fmtTime(g.from)} – ${fmtTime(g.to)} (${g.minutes} perc)`).join('; ')}. Ezalatt az érettség nem nőtt, vagyis az érték óvatos.</p>` : ''}
    ${modeToggle()}
    <div class="chart-box"><canvas id="chart-${r.id}"></canvas></div>

    ${r.poured_count ? `<p class="small">Öntve: <b>${r.poured_count} db</b> · kiforgatva: <b>${total} db</b>${
      total < r.poured_count ? (r.ended_at ? ` · <span class="neg">hiányzik ${r.poured_count - total} db (selejt?)</span>` : ` · még ${r.poured_count - total} db a sablonban`) : ''}</p>` : ''}
    <h3>Raklapok ${pals.length ? `· ${pals.length} db, ${total} elem` : ''}</h3>
    <div class="list">${pals.map((p) => `<button class="item" data-open-serial="${esc(p.serial)}" type="button">
      <span><b>${esc(p.serial)}</b> · ${esc(p.template)} · ${p.panel_count} db</span>
      <span class="muted small">kiforgatva ${fmtTime(p.demolded_at)}</span></button>`).join('') || '<p class="muted small">Még nincs kiforgatott raklap.</p>'}</div>

    ${r.ended_at ? '' : `<form class="demold sub" data-demold="${r.id}" hidden>
      <div class="row3">
        <label>Minta<select name="template">${state.config.templates.map((t) => `<option ${t === state.lastTemplate ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select></label>
        <label>Darab a raklapon<span class="qty"><button type="button" data-step="-1">−</button><input name="panel_count" type="number" inputmode="numeric" min="1" step="1" value="${state.lastCount || 12}" required><button type="button" data-step="1">+</button></span></label>
        <label>Kiforgatás ideje<input name="demolded_at" type="datetime-local" value="${todayLocalInput()}"></label>
        <label class="span3">Megjegyzés<input name="note" maxlength="500"></label>
      </div>
      ${r.ready ? '' : '<p class="small neg">Figyelem: a beton még nem érte el a kiforgatási küszöböt.</p>'}
      <label class="check"><input type="checkbox" name="print" checked> Raklapcímke nyomtatása</label>
      <div class="row-btns"><button class="btn success" type="submit">Raklap rögzítése</button><button class="btn" type="button" data-demold-cancel>Mégse</button></div>
    </form>`}
    <div class="row-btns">
      ${r.ended_at ? '' : `<button class="btn primary sm" data-demold-open="${r.id}">Kiforgatás: új raklap</button>
      <button class="btn sm" data-box-start="${r.id}" ${state.box?.active && state.box.run?.id === r.id ? 'hidden' : ''}>Automatika ezen a kötésen</button>
      <button class="btn sm" data-end="${r.id}">Kötés lezárása</button>
      <button class="btn sm" data-target="${r.id}" data-current="${r.target_te_h}">Küszöb módosítása</button>`}
    </div></div>`;
}

// Nézet: 'simple' (kötés %) vagy 'detail' (hőmérsékletek + egyenértékű kor). Megjegyezzük.
let chartMode = 'simple';
try { chartMode = localStorage.getItem('chartMode') || 'simple'; } catch {}
const modeToggle = () => `<div class="seg" role="group" aria-label="Grafikon nézet">
  <button type="button" data-chart-mode="simple" aria-pressed="${chartMode === 'simple'}">Egyszerű</button>
  <button type="button" data-chart-mode="detail" aria-pressed="${chartMode === 'detail'}">Részletes</button></div>`;
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-chart-mode]');
  if (!b || b.dataset.chartMode === chartMode) return;
  chartMode = b.dataset.chartMode;
  try { localStorage.setItem('chartMode', chartMode); } catch {}
  $$('[data-chart-mode]').forEach((x) => x.setAttribute('aria-pressed', String(x.dataset.chartMode === chartMode)));
  if (!$('#tab-erleles').hidden) loadCuring();
  if (state.dialogRun && $('#pd-chart')) { state.dialogChart?.destroy(); state.dialogChart = curingChart($('#pd-chart'), state.dialogRun); }
});

function curingChart(canvas, r) {
  return chartMode === 'detail' ? curingChartDetail(canvas, r) : curingChartSimple(canvas, r);
}

function curingChartSimple(canvas, r) {
  const start = Date.parse(r.started_at);
  const gov = r.sensors.find((s) => s.sensor_id === r.governing_sensor) || r.sensors.find((s) => s.role === 'specimen');
  const series = (gov?.series || []).map((p) => ({ x: (Date.parse(p.ts) - start) / 3600000, y: (p.te / r.target_te_h) * 100 }));
  const last = series[series.length - 1];
  const ink = getComputedStyle(document.documentElement).getPropertyValue('--muted').trim();
  // A grafikon vége mindig a mostani idő (lezárt kötésnél / raklapnál a vége), így az egész eddigi út kitölti.
  const endMs = r.ended_at ? Date.parse(r.ended_at) : Date.now();
  const maxX = Math.max((endMs - start) / 3600000, last ? last.x : 0, 0.1);
  return new Chart(canvas, {
    type: 'line',
    data: { datasets: [{
      label: 'Kötés', data: series, borderColor: '#d62828', borderWidth: 3, pointRadius: 0,
      cubicInterpolationMode: 'monotone', fill: 'origin',
      backgroundColor: (ctx) => {
        const { chart } = ctx;
        if (!chart.chartArea) return 'rgba(214,40,40,.15)';
        const g = chart.ctx.createLinearGradient(0, chart.chartArea.top, 0, chart.chartArea.bottom);
        g.addColorStop(0, 'rgba(214,40,40,.35)'); g.addColorStop(1, 'rgba(214,40,40,0)');
        return g;
      },
    }] },
    options: {
      responsive: true, maintainAspectRatio: false, animation: false, parsing: false,
      interaction: { mode: 'nearest', axis: 'x', intersect: false },
      scales: {
        x: { type: 'linear', min: 0, max: maxX, grid: { display: false },
          title: { display: true, text: 'óra az öntés óta', color: ink },
          ticks: { color: ink, callback: (v) => (Number.isInteger(v) ? v : '') } },
        y: { min: 0, grace: '8%', border: { display: false }, ticks: { color: ink, callback: (v) => `${v}%` } },
      },
      plugins: {
        legend: { display: false },
        tooltip: { displayColors: false, callbacks: {
          title: (items) => `${fmt(items[0].parsed.x, 1)} óra az öntés óta`,
          label: (c) => `Kötés: ${Math.round(c.parsed.y)}%` } },
      },
    },
  });
}

// Mozgóátlag a megjelenítéshez (a DS18B20 0,06 °C-os lépései és a zaj ne fűrészfogként látszódjanak).
function smooth(points, windowH = 0.5) {
  const out = [];
  let lo = 0, sum = 0;
  for (let i = 0; i < points.length; i++) {
    sum += points[i].y;
    while (points[i].x - points[lo].x > windowH) { sum -= points[lo].y; lo++; }
    out.push({ x: points[i].x, y: sum / (i - lo + 1) });
  }
  return out;
}

const SENSOR_COLORS = ['#d62828', '#3d8fd1', '#2e9e5b', '#d99a1e', '#9b59b6', '#8f9296'];

// Részletes nézet: két grafikon egymás alatt, közös színekkel és egy jelmagyarázattal.
function curingChartDetail(canvas, r) {
  const start = Date.parse(r.started_at);
  const ink = getComputedStyle(document.documentElement).getPropertyValue('--muted').trim();
  const grid = getComputedStyle(document.documentElement).getPropertyValue('--line').trim();
  const endMs = r.ended_at ? Date.parse(r.ended_at) : Date.now();
  const maxX = Math.max((endMs - start) / 3600000, 0.1);
  const hx = (ts) => (Date.parse(ts) - start) / 3600000;
  const tempDs = [], teDs = [];
  r.sensors.forEach((s, i) => {
    const col = s.color || SENSOR_COLORS[i % SENSOR_COLORS.length];
    const pts = (s.series || []).map((p) => ({ x: hx(p.ts), y: p.temp }));
    tempDs.push({ label: s.role !== 'specimen' ? `${s.label} (${ROLE_HU[s.role] || s.role})` : s.label, data: smooth(pts), borderColor: col, backgroundColor: col,
      borderWidth: 2, pointRadius: 0, cubicInterpolationMode: 'monotone', borderDash: s.role === 'air' ? [6, 4] : s.role === 'floor' ? [2, 3] : [] });
    if (s.role === 'specimen') {
      teDs.push({ label: s.label, data: (s.series || []).map((p) => ({ x: hx(p.ts), y: p.te })), borderColor: col, backgroundColor: col,
        borderWidth: 2, pointRadius: 0, cubicInterpolationMode: 'monotone' });
    }
  });
  teDs.push({ label: 'Küszöb', data: [{ x: 0, y: r.target_te_h }, { x: maxX, y: r.target_te_h }], borderColor: ink,
    borderWidth: 1, borderDash: [4, 4], pointRadius: 0 });

  const base = (yTitle, extraY = {}) => ({
    responsive: true, maintainAspectRatio: false, animation: false, parsing: false,
    interaction: { mode: 'nearest', axis: 'x', intersect: false },
    scales: {
      x: { type: 'linear', min: 0, max: maxX, grid: { display: false },
        ticks: { color: ink, callback: (v) => (Number.isInteger(v) ? v : '') } },
      y: { grace: '10%', grid: { color: grid }, border: { display: false },
        title: { display: true, text: yTitle, color: ink }, ticks: { color: ink, maxTicksLimit: 6 }, ...extraY },
    },
  });

  const c1 = new Chart(canvas, {
    type: 'line', data: { datasets: tempDs },
    options: { ...base('°C'), plugins: {
      legend: { position: 'top', labels: { color: ink, boxWidth: 12, boxHeight: 3 } },
      tooltip: { callbacks: { title: (it) => `${fmt(it[0].parsed.x, 1)} óra`, label: (c) => `${c.dataset.label}: ${fmt(c.parsed.y, 1)} °C` } },
    } },
  });

  // A második grafikon a hőmérséklet alá kerül.
  const box = document.createElement('div');
  box.className = 'chart-box chart-box--sub';
  const cv2 = document.createElement('canvas');
  box.appendChild(cv2);
  canvas.parentElement.after(box);
  const o2 = base('egyenértékű kor (óra)', { min: 0, suggestedMax: r.target_te_h * 1.05 });
  o2.scales.x.title = { display: true, text: 'óra az öntés óta', color: ink };
  const c2 = new Chart(cv2, {
    type: 'line', data: { datasets: teDs },
    options: { ...o2, plugins: {
      legend: { display: false },
      tooltip: { callbacks: { title: (it) => `${fmt(it[0].parsed.x, 1)} óra`, label: (c) => `${c.dataset.label}: ${fmt(c.parsed.y, 1)} óra` } },
    } },
  });
  return { destroy() { c1.destroy(); c2.destroy(); box.remove(); } };
}

async function openRunChart(id) {
  const r = await api(`/api/curing/${id}`);
  const cv = document.getElementById(`chart-${id}`);
  if (!cv || typeof Chart === 'undefined') return;
  state.charts[id]?.destroy();
  state.charts[id] = curingChart(cv, r);
}

$('#runs').addEventListener('click', async (e) => {
  const end = e.target.closest('[data-end]');
  const tgt = e.target.closest('[data-target]');
  const open = e.target.closest('[data-demold-open]');
  const cancel = e.target.closest('[data-demold-cancel]');
  const serial = e.target.closest('[data-open-serial]');
  if (open) {
    const f = $(`form[data-demold="${open.dataset.demoldOpen}"]`);
    f.hidden = false; f.demolded_at.value = todayLocalInput(); f.panel_count.focus();
  }
  if (cancel) cancel.closest('form').hidden = true;
  const boxStart = e.target.closest('[data-box-start]');
  if (boxStart) {
    const msg = state.box?.active
      ? `Most a(z) „${state.box.run?.name}” kötés vezérli a dobozt. Átállítod erre?`
      : 'Indítod az automatikus fűtést ezen a kötésen?';
    if (confirm(msg)) {
      renderBox(await api('/api/box/start', { method: 'POST', body: { run_id: +boxStart.dataset.boxStart } }));
      toast('Automatika elindítva');
    }
  }
  if (serial) openPallet(serial.dataset.openSerial);
  if (end && confirm('Lezárod ezt a kötést? Utána nem számol tovább, és nem lehet hozzá raklapot rögzíteni.')) {
    await api(`/api/curing/${end.dataset.end}`, { method: 'PATCH', body: { end: true } }); loadCuring();
  }
  if (tgt) {
    const v = prompt('Új küszöb (egyenértékű kor, óra 20 °C-on):', tgt.dataset.current);
    if (v) { await api(`/api/curing/${tgt.dataset.target}`, { method: 'PATCH', body: { target_te_h: v.replace(',', '.') } }); loadCuring(); }
  }
});

$('#runs').addEventListener('submit', async (e) => {
  const f = e.target.closest('form[data-demold]');
  if (!f) return;
  e.preventDefault();
  const btn = f.querySelector('button[type="submit"]');
  btn.disabled = true;
  try {
    const p = await api(`/api/curing/${f.dataset.demold}/pallets`, { method: 'POST', body: {
      template: f.template.value, panel_count: parseInt(f.panel_count.value, 10), note: f.note.value,
      demolded_at: f.demolded_at.value ? new Date(f.demolded_at.value).toISOString() : null } });
    state.lastTemplate = p.template; state.lastCount = p.panel_count;
    if (f.print.checked) await printPalletLabel(p);
    else toast(`${p.serial} rögzítve`);
    await loadCuring();
  } finally { btn.disabled = false; }
});

$('#new-run-btn').addEventListener('click', async () => {
  const f = $('#run-form'); f.hidden = false;
  f.started_at.value = todayLocalInput();
  if (!state.mixes.length) state.mixes = await api('/api/mixes?limit=15').catch(() => []);
  $('#run-mix').innerHTML = '<option value="">—</option>' + state.mixes.map((m) => `<option value="${m.id}">#${m.id} · ${fmtTime(m.created_at)}</option>`).join('');
  $('#run-mix').closest('label').hidden = !state.mixes.length;
});
$('#run-cancel').addEventListener('click', () => ($('#run-form').hidden = true));
$('#run-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const ids = $$('input[name="sensor_ids"]:checked', f).map((x) => x.value);
  await api('/api/curing', { method: 'POST', body: {
    name: f.name.value, mix_id: f.mix_id.value || null, sensor_ids: ids, target_te_h: f.target_te_h.value, auto: f.auto.checked,
    started_at: f.started_at.value ? new Date(f.started_at.value).toISOString() : null } });
  f.hidden = true; f.reset(); toast('Kötés elindítva'); loadCuring();
});

// A címkét a Pi rajzolja ki (élesebb, mint a böngésző élsimított szövege);
// innen csak a QR-kód mintája megy, a többi adat az adatbázisból.
function qrMatrix(text) {
  const qr = qrcode(0, 'M'); qr.addData(text); qr.make();
  const n = qr.getModuleCount(), rows = [];
  for (let r = 0; r < n; r++) { let line = ''; for (let c = 0; c < n; c++) line += qr.isDark(r, c) ? '1' : '0'; rows.push(line); }
  return rows;
}

async function queuePalletLabel(p) {
  const { print_job_id: id } = await api(`/api/pallets/${p.id}/print`, { method: 'POST', body: { qr: qrMatrix(`${location.origin}/?s=${encodeURIComponent(p.serial)}`) } });
  return id;
}
// Figyeli a nyomtatási munkákat, amíg mind kész vagy hibás nem lesz (legfeljebb ~1,5 perc + 20 mp/címke).
async function watchPrintJobs(ids) {
  const res = new Map();
  const rounds = 30 + ids.length * 7;
  for (let i = 0; i < rounds && res.size < ids.length; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    for (const id of ids) {
      if (res.has(id)) continue;
      const j = await api(`/api/print-jobs/${id}`, { quiet: true }).catch(() => null);
      if (j && (j.status === 'done' || j.status === 'error')) res.set(id, j);
    }
  }
  return res;
}
async function printPalletLabel(p) {
  const id = await queuePalletLabel(p);
  toast(`${p.serial} – címke elküldve a Pi-nek…`);
  const j = (await watchPrintJobs([id])).get(id);
  if (!j) toast(`${p.serial} – a Pi nem jelzett vissza. Be van kapcsolva a Pi és a nyomtató?`, true);
  else if (j.status === 'done') toast(`${p.serial} – kinyomtatva`);
  else toast(`${p.serial} – nyomtatási hiba: ${(j.error || '').trim().split('\n').pop() || 'ismeretlen'}`, true);
  loadStatus();
}
async function printPalletLabels(list) {
  if (!list.length) return;
  if (list.length === 1) return printPalletLabel(list[0]);
  const jobs = [];
  for (const p of list) {
    try { jobs.push({ p, id: await queuePalletLabel(p) }); } catch { /* a hibát az api() már kiírta */ }
  }
  if (!jobs.length) return;
  toast(`${jobs.length} címke elküldve a Pi-nek, sorban nyomtatja…`);
  const res = await watchPrintJobs(jobs.map((x) => x.id));
  const ok = jobs.filter((x) => res.get(x.id)?.status === 'done');
  const failed = jobs.filter((x) => res.get(x.id)?.status === 'error').map((x) => x.p.serial);
  const missing = jobs.filter((x) => !res.has(x.id)).map((x) => x.p.serial);
  if (!failed.length && !missing.length) toast(`${ok.length} címke kinyomtatva`);
  else toast(`${ok.length}/${jobs.length} kész.${failed.length ? ' Hiba: ' + failed.join(', ') + '.' : ''}${missing.length ? ' Nem jelzett vissza: ' + missing.join(', ') + '.' : ''}`, true);
  loadStatus();
}

// --- Raklap-adatlap (keresés / QR) ---
$('#search-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const q = $('#search-input').value.trim();
  if (q) openPallet(q);
});
$('#pd-close').addEventListener('click', () => $('#pallet-dialog').close());
$('#pallet-dialog').addEventListener('close', () => {
  state.dialogChart?.destroy(); state.dialogChart = null;
  if (location.search.includes('s=') || location.hash.startsWith('#s=')) history.replaceState(null, '', location.pathname);
});

async function openPallet(serial) {
  let d;
  try { d = await api(`/api/pallets/lookup?q=${encodeURIComponent(serial)}`, { quiet: true }); }
  catch { toast(`Nincs ilyen raklap: ${serial}`, true); return; }
  const p = d.pallet, r = d.run;
  $('#pd-title').textContent = p.serial;
  const h = (p.te_at_demold === null ? null : p.te_at_demold);
  const lastPrint = d.prints[d.prints.length - 1];
  $('#pd-body').innerHTML = `
    <div class="kv">
      <span>Minta: <b>${esc(p.template)}</b></span>
      <span>Darab: <b>${p.panel_count}</b></span>
      <span>Státusz: <select id="pd-status">${state.config.palletStatuses.map((s) => `<option ${s === p.status ? 'selected' : ''}>${esc(s)}</option>`).join('')}</select></span>
      <span>Öntve: <b>${fmtTime(p.poured_at)}</b></span>
      <span>Kiforgatva: <b>${fmtTime(p.demolded_at)}</b></span>
      <span>Kötési idő: <b>${fmt((Date.parse(p.demolded_at) - Date.parse(p.poured_at)) / 3600000, 0)} óra</b></span>
      <span>Egyenértékű kor kiforgatáskor: <b>${h === null ? '–' : fmt(h, 1) + ' óra'}</b>${r && h !== null ? (h >= r.target_te_h ? ' <span class="badge ready">küszöb felett</span>' : ' <span class="badge hideg">küszöb alatt</span>') : ''}</span>
      <span>Nurse–Saul: <b>${p.ns_at_demold === null ? '–' : fmt(p.ns_at_demold, 0) + ' °C·h'}</b></span>
      <span>Legalacsonyabb hőm.: <b>${p.min_temp === null ? '–' : fmt(p.min_temp, 1) + ' °C'}</b>${p.min_temp !== null && p.min_temp < 0 ? ' <span class="badge fagy">fagy</span>' : p.min_temp !== null && p.min_temp < 5 ? ' <span class="badge hideg">5 °C alatt</span>' : ''}</span>
      <span>Döntő szenzor: <b>${esc(p.governing_sensor || '–')}</b></span>
      <span>Kötés: <b>${r ? esc(r.name) : '–'}</b></span>
      <span>Rögzítette: <b>${esc(p.created_by || '–')}</b></span>
    </div>
    <label>Megjegyzés<input id="pd-note" value="${esc(p.note)}" maxlength="500"></label>
    ${r ? `${modeToggle()}<div class="chart-box"><canvas id="pd-chart"></canvas></div><p class="muted small">A grafikon az öntéstől a kiforgatásig tart.</p>` : ''}
    <div class="row-btns">
      <button class="btn primary" id="pd-save" type="button">Mentés</button>
      <button class="btn" id="pd-print" type="button">Címke újranyomtatása</button>
      <span class="muted small">${lastPrint ? `Utolsó címke: ${fmtTime(lastPrint.created_at)} (${lastPrint.status === 'done' ? 'kinyomtatva' : lastPrint.status === 'error' ? 'hiba' : 'sorban'})` : 'Még nem volt nyomtatva.'}</span>
    </div>`;
  const dlg = $('#pallet-dialog');
  if (!dlg.open) dlg.showModal();
  history.replaceState(null, '', `?s=${encodeURIComponent(p.serial)}`);
  state.dialogRun = r;
  if (r && typeof Chart !== 'undefined') { state.dialogChart?.destroy(); state.dialogChart = curingChart($('#pd-chart'), r); }
  $('#pd-save').onclick = async () => {
    await api(`/api/pallets/${p.id}`, { method: 'PATCH', body: { status: $('#pd-status').value, note: $('#pd-note').value } });
    toast('Mentve'); if (!$('#tab-raktar').hidden) loadInventory();
  };
  $('#pd-print').onclick = () => printPalletLabel(p);
}

// ===================================================================
// Raktár
// ===================================================================
async function loadInventory() {
  const { stock, products } = await api('/api/inventory');
  $('#stock').innerHTML = `<table><tbody>${stock.map((s) => `<tr><td>${esc(s.material)}</td>
    <td class="num ${s.quantity < 0 ? 'neg' : ''}">${fmt(s.quantity, 0)} ${esc(s.unit)}</td></tr>`).join('')}</tbody></table>`;
  $('#stock-material').innerHTML = stock.map((s) => `<option>${esc(s.material)}</option>`).join('');

  const by = {};
  for (const p of products) (by[p.template] ||= {})[p.status] = p;
  const sts = state.config.palletStatuses;
  $('#products').innerHTML = `<div class="table-wrap"><table><thead><tr><th>Minta</th>${sts.map((s) => `<th class="num">${esc(s)}</th>`).join('')}</tr></thead>
    <tbody>${Object.keys(by).map((t) => `<tr><td>${esc(t)}</td>${sts.map((s) => {
      const x = by[t][s];
      return `<td class="num">${x ? `<b>${x.count}</b> <span class="muted small">(${x.pallets} rl.)</span>` : '0'}</td>`;
    }).join('')}</tr>`).join('')
      || `<tr><td colspan="${sts.length + 1}" class="muted">Még nincs raklap.</td></tr>`}</tbody></table></div>
    <p class="muted small">Darabszám, zárójelben a raklapok száma.</p>`;
  await loadPalletTable();
}
async function loadPalletTable() {
  const st = $('#pallet-filter').value;
  const pallets = await api('/api/pallets' + (st ? `?status=${encodeURIComponent(st)}` : ''));
  state.pallets = pallets;
  const visible = new Set(pallets.map((p) => p.id));
  for (const id of state.palletSel) if (!visible.has(id)) state.palletSel.delete(id);
  $('#pallet-table tbody').innerHTML = pallets.map((p) => `<tr class="${state.palletSel.has(p.id) ? 'checked' : ''}">
    <td class="sel"><input type="checkbox" data-pallet-sel="${p.id}" ${state.palletSel.has(p.id) ? 'checked' : ''} aria-label="${esc(p.serial)} kijelölése"></td>
    <td><button class="link" data-open-serial="${esc(p.serial)}">${esc(p.serial)}</button></td><td>${esc(p.template)}</td>
    <td class="num">${p.panel_count}</td><td>${fmtTime(p.poured_at)}</td><td>${fmtTime(p.demolded_at)}</td>
    <td><select data-pallet-status="${p.id}">${state.config.palletStatuses.map((s) => `<option ${s === p.status ? 'selected' : ''}>${esc(s)}</option>`).join('')}</select></td></tr>`).join('')
    || '<tr><td colspan="7" class="muted">Nincs találat.</td></tr>';
  updatePalletSel();
}
state.palletSel = new Set();
function updatePalletSel() {
  const n = state.palletSel.size, all = state.pallets?.length || 0;
  const b = $('#pallet-print-sel');
  b.disabled = !n;
  b.textContent = n ? `Kijelöltek nyomtatása (${n})` : 'Kijelöltek nyomtatása';
  const a = $('#pallet-sel-all');
  a.checked = all > 0 && n === all;
  a.indeterminate = n > 0 && n < all;
}
$('#pallet-sel-all').addEventListener('change', (e) => {
  state.palletSel = new Set(e.target.checked ? (state.pallets || []).map((p) => p.id) : []);
  $$('#pallet-table [data-pallet-sel]').forEach((c) => { c.checked = e.target.checked; c.closest('tr').classList.toggle('checked', e.target.checked); });
  updatePalletSel();
});
$('#pallet-print-sel').addEventListener('click', async (e) => {
  const list = (state.pallets || []).filter((p) => state.palletSel.has(p.id));
  if (!list.length) return;
  if (list.length > 1 && !confirm(`${list.length} címke nyomtatása?\n${list.map((p) => p.serial).join(', ')}`)) return;
  e.target.disabled = true;
  state.palletSel.clear(); loadPalletTable();
  await printPalletLabels(list);
});
$('#pallet-filter').addEventListener('change', loadPalletTable);
$('#pallet-table').addEventListener('change', async (e) => {
  const c = e.target.closest('[data-pallet-sel]');
  if (c) {
    const id = +c.dataset.palletSel;
    if (c.checked) state.palletSel.add(id); else state.palletSel.delete(id);
    c.closest('tr').classList.toggle('checked', c.checked);
    updatePalletSel(); return;
  }
  const s = e.target.closest('[data-pallet-status]');
  if (!s) return;
  await api(`/api/pallets/${s.dataset.palletStatus}`, { method: 'PATCH', body: { status: s.value } });
  toast('Státusz mentve'); loadInventory();
});
$('#pallet-table').addEventListener('click', (e) => {
  const b = e.target.closest('[data-open-serial]');
  if (b) openPallet(b.dataset.openSerial);
});
$('#stock-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  await api('/api/stock', { method: 'POST', body: formData(e.target) });
  e.target.delta.value = ''; toast('Könyvelve'); loadInventory();
});

// ===================================================================
// Állapotsor
// ===================================================================
async function loadStatus() {
  try {
    const [{ device }, jobs] = await Promise.all([api('/api/sensors', { quiet: true }), api('/api/print-jobs', { quiet: true })]);
    const pi = $('#st-pi');
    if (!device) { pi.textContent = 'Pi: még nem jelentkezett'; pi.className = 'pill bad'; }
    else {
      const min = (Date.now() - Date.parse(device.at)) / 60000;
      const bus = device.status?.sensors_on_bus;
      const noSensors = min < 12 && bus === 0;
      pi.textContent = noSensors ? 'Pi: online, de nem lát szenzort!' : `Pi: ${min < 12 ? 'online' : 'offline'} (${ago(device.at)})`;
      pi.className = 'pill ' + (noSensors ? 'warn' : min < 12 ? 'ok' : 'bad');
    }
    const pending = jobs.filter((j) => j.status === 'pending' || j.status === 'printing').length;
    // Csak a legutóbbi munka számít: egy régi hiba után sikeres nyomtatás már rendben van.
    const failed = jobs[0] && jobs[0].status === 'error' ? jobs[0] : null;
    const ps = $('#st-print');
    ps.hidden = !pending && !failed;
    ps.textContent = pending ? `Nyomtatásra vár: ${pending}` : failed ? `Nyomtatási hiba: ${failed.serial || ''}` : '';
    ps.className = 'pill ' + (failed && !pending ? 'bad' : 'warn');
  } catch {}
}
async function loadWeather() {
  try {
    const w = await api('/api/weather', { quiet: true });
    const el = $('#st-weather');
    const s = w.station;
    const parts = [];
    if (s) {
      parts.push(`Állomás: ${fmt(s.temp, 1)} °C`);
      if (s.humidity !== null) parts.push(`${fmt(s.humidity, 0)}%`);
      if (s.wind_speed !== null) parts.push(`szél ${fmt(s.wind_speed, 1)} m/s`);
      if (s.ts && Date.now() - Date.parse(s.ts) > 30 * 60000) parts.push(`⚠ utolsó mérés ${ago(s.ts)}`);
    } else {
      parts.push(`Állomás: ${w.station_error || 'nincs adat'}`);
    }
    const daysLeft = w.token_expires ? (Date.parse(w.token_expires) - Date.now()) / 86400000 : null;
    if (daysLeft !== null && daysLeft < 10) parts.push(daysLeft < 0 ? '⚠ Nubila-token lejárt' : `⚠ Nubila-token ${Math.ceil(daysLeft)} nap múlva lejár`);
    el.textContent = parts.join(' · ');
    el.title = s?.ts ? `Nubila mérés: ${fmtTime(s.ts)}` : '';
    // Sárga csak akkor, ha az állomással van gond; a hideg időjárás önmagában nem hiba.
    el.className = 'pill' + (!s || (daysLeft !== null && daysLeft < 10) ? ' warn' : '');

    // Az előrejelzés külön, semleges jelzés.
    const fc = $('#st-forecast');
    fc.hidden = w.min_next_72h === null;
    // Fagyjelzés a következő 3 napra (Open-Meteo előrejelzés, Bana): mikor lesz a leghidegebb.
    const when = (t) => {
      if (!t) return '';
      const d = new Date(`${t}:00`), h = d.getHours();
      const today = new Date(); today.setHours(0, 0, 0, 0);
      const diff = Math.round((new Date(d).setHours(0, 0, 0, 0) - today) / 86400000);
      const day = diff === 0 ? 'ma' : diff === 1 ? 'holnap' : ['vasárnap', 'hétfő', 'kedd', 'szerda', 'csütörtök', 'péntek', 'szombat'][d.getDay()];
      const part = h < 6 ? 'hajnal' : h < 10 ? 'reggel' : h < 13 ? 'délelőtt' : h < 18 ? 'délután' : 'este';
      return `${day} ${part}`;
    };
    const frost = w.min_next_72h !== null && w.min_next_72h < 0;
    fc.textContent = frost
      ? `❄ Fagy: ${when(w.min_at)}, ${fmt(w.min_next_72h, 0)} °C`
      : `Fagymentes 3 napig · leghidegebb ${fmt(w.min_next_72h, 0)} °C, ${when(w.min_at)}`;
    fc.title = `Előrejelzés (Bana, 3 nap): a leghidegebb ${fmt(w.min_next_72h, 1)} °C, ${when(w.min_at)} (${(w.min_at || '').replace('T', ' ')})`;
    fc.className = 'pill' + (frost ? ' warn' : '');
  } catch {}
}

// ===================================================================
(async function init() {
  state.config = await api('/api/config');
  $('#pour-template').innerHTML = state.config.templates.map((t) => `<option>${esc(t)}</option>`).join('');
  initJobs(state.config);
  $('#pallet-filter').innerHTML = '<option value="">Minden státusz</option>' + state.config.palletStatuses.map((s) => `<option>${esc(s)}</option>`).join('');
  await initNap(state.config);
  initMost({ printPalletLabels, showTab, openTaskForm });
  // Megnyitáskor mindig a Most fül (a ?tab=… felülírja, pl. a műhelykijelzőn).
  let tab = new URLSearchParams(location.search).get('tab') || 'most';
  if (!$(`.tabs button[data-tab="${tab}"]`) || $(`.tabs button[data-tab="${tab}"]`).hidden) tab = 'most';
  showTab(tab);
  // ?s=… (új címkék; a Cloudflare-belépés után is megmarad) vagy #s=… (régi címkék)
  const qs = new URLSearchParams(location.search).get('s');
  const m = qs ? [null, qs] : location.hash.match(/^#s=(.+)$/);
  if (m) openPallet(decodeURIComponent(m[1]));
  loadStatus(); loadWeather();
  setInterval(loadStatus, 30000);
  setInterval(() => { if (!$('#tab-erleles').hidden && !document.hidden) loadCuring(); }, 120000);
  setInterval(() => { if (!$('#tab-erleles').hidden && !document.hidden) { loadPlugs(); loadBox(); } }, 10000);
})();

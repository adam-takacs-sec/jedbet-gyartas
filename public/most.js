// „Most” fül: mindig a következő lépés egy nagy gombbal.
//   Kiforgatás (a kötésből javasolt raklapokkal) → Öntés indítása → Öntés kész (darab mintánként)
//   → magától indul a kötés és a doboz automatikája. Mellette a doboz és a heti cél.
import { $, $$, esc, fmt, ft, hhmm, ago, api, toast } from './lib.js';

const PALLET_SIZE = 12;
const DAY_GOAL = 25;
const st = { data: null, sensors: [], hooks: {} };
const isPost = (t) => t.endsWith('oszlop');
const dayName = (d) => ['H', 'K', 'Sze', 'Cs', 'P', 'Szo', 'V'][(new Date(`${d}T12:00:00Z`).getUTCDay() + 6) % 7];
const dur = (iso) => {
  const m = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000));
  return m < 60 ? `${m} perc` : `${Math.floor(m / 60)} ó ${m % 60} p`;
};
const sumObj = (o) => Object.values(o || {}).reduce((a, x) => a + x, 0);
const breakdown = (o) => {
  const panels = Object.entries(o || {}).filter(([t]) => !isPost(t));
  const posts = Object.entries(o || {}).filter(([t]) => isPost(t));
  return [...panels.map(([t, n]) => `${n} ${t.toLowerCase()}`), ...posts.map(([t, n]) => `${n} ${t.toLowerCase()}`)].join(' + ') || '–';
};

export function initMost(hooks) {
  st.hooks = hooks;
  $('#most-next').addEventListener('click', onNextClick);
  $('#most-box').addEventListener('click', onNextClick);
  $('#most-tasks').addEventListener('click', onTaskClick);
  document.addEventListener('tasks-changed', () => { if (!$('#tab-most').hidden) loadMost(); });
  initFinish();
  initDemold();
  setInterval(() => { if (!$('#tab-most').hidden && !document.hidden && !$('#finish-dialog').open && !$('#demold-dialog').open) loadMost(); }, 30000);
}

export async function loadMost() {
  const [d, s] = await Promise.all([api('/api/now'), api('/api/sensors', { quiet: true }).catch(() => ({ sensors: [] }))]);
  st.data = d; st.sensors = s.sensors || [];
  renderNext(d);
  renderTasks(d);
  renderBox(d.box);
  renderWeek(d.week);
}

// --- A következő lépés ---
function renderNext(d) {
  const cards = [];
  const ready = d.runs.filter((r) => sumObj(r.remaining) > 0 || !r.poured_total); // a dobozban van valami
  if (d.pour) {
    cards.push(`<div class="card step step-run">
      <div class="step-main"><div><div class="step-kicker">Öntés folyik</div>
        <div class="step-title">Indult ${hhmm(d.pour.started_at)} · ${dur(d.pour.started_at)}</div>
        <div class="muted small">Ha végeztetek, írd be, mennyit öntöttetek: a kötés és a doboz fűtése magától indul.</div></div>
        <button class="btn primary step-btn" data-act="finish" type="button">■ Öntés kész</button></div>
      <button class="btn ghost sm" data-act="pour-cancel" type="button">Mégse, nem öntöttünk</button></div>`);
  }
  for (const r of d.runs) {
    const rem = sumObj(r.remaining);
    const age = Math.round((Date.now() - Date.parse(r.started_at)) / 3600000);
    const what = r.poured_total ? esc(breakdown(r.remaining)) : `Kötés: ${esc(r.name)}`;
    const frost = r.frost ? ` · <span class="neg">${r.frost === 'fagy' ? 'fagyott!' : '5 °C alatt járt'}</span>` : '';
    if (r.poured_total && !rem) {
      cards.push(`<div class="card step step-quiet"><div class="step-main"><div><div class="step-kicker">Minden kint</div>
        <div class="step-title">${esc(r.name)}</div></div>
        <button class="btn step-btn" data-act="close-run" data-run="${r.id}" type="button">Kötés lezárása</button></div></div>`);
    } else if (r.ready) {
      cards.push(`<div class="card step step-ready">
        <div class="step-main"><div><div class="step-kicker">Kiforgatható</div>
          <div class="step-title">${what}</div>
          <div class="muted small">Öntve ${fmtDay(r.started_at)} · ${age} órája · elérte a küszöböt${frost}</div></div>
          <button class="btn success step-btn" data-act="demold" data-run="${r.id}" type="button">Kiforgatás</button></div>
        <div class="muted small step-note">Utána indíthatod az új öntést.</div></div>`);
    } else {
      const pct = Math.round(r.progress * 100);
      cards.push(`<div class="card step step-run">
        <div class="step-main"><div class="step-grow"><div class="step-kicker">Kötés alatt · ${pct}%</div>
          <div class="step-title">${what}</div>
          <div class="muted small">Öntve ${fmtDay(r.started_at)} · ${age} órája${r.hours_left !== null ? ` · kb. <b>${fmt(r.hours_left, 0)} óra</b> múlva forgatható ki` : ''}${frost}</div>
          <div class="bar"><i style="width:${pct}%"></i></div></div>
          <button class="btn ghost sm" data-act="demold" data-run="${r.id}" type="button">Kiforgatás most</button></div>
        <div class="muted small step-note">Új öntés a kiforgatás után indítható (egy doboz van).</div></div>`);
    }
  }
  if (!d.pour && !ready.length) {
    cards.push(`<div class="card step ${ready.length ? 'step-quiet' : 'step-idle'}">
      <div class="step-main"><div><div class="step-kicker">${ready.length ? 'Utána' : 'Következő'}</div>
        <div class="step-title">Öntés</div>
        <div class="muted small">Egy érintés: rögzíti a kezdést. A végén csak a darabszám kell.</div></div>
        <button class="btn ${ready.length ? '' : 'primary'} step-btn" data-act="pour-start" type="button">▶ Öntés indítása</button></div></div>`);
  }
  $('#most-next').innerHTML = cards.join('');
}

function fmtDay(iso) {
  return new Date(iso).toLocaleString('hu-HU', { weekday: 'short', hour: '2-digit', minute: '2-digit' });
}

async function onNextClick(e) {
  const b = e.target.closest('[data-act]');
  if (!b) return;
  const act = b.dataset.act;
  if (act === 'pour-start') {
    b.disabled = true;
    try { await api('/api/now/pour-start', { method: 'POST', body: {} }); toast('Öntés elindítva'); }
    finally { b.disabled = false; }
    loadMost();
  } else if (act === 'pour-cancel') {
    if (!confirm('Törlöd a mostani öntés kezdését?')) return;
    await api('/api/now/pour-cancel', { method: 'POST', body: {} }); loadMost();
  } else if (act === 'finish') openFinish();
  else if (act === 'demold') openDemold(+b.dataset.run);
  else if (act === 'close-run') {
    if (!confirm('Lezárod ezt a kötést? Ha ez vezérli a dobozt, a fűtés leáll.')) return;
    await api(`/api/curing/${b.dataset.run}`, { method: 'PATCH', body: { end: true } }); toast('Kötés lezárva'); loadMost();
  } else if (act === 'goto') st.hooks.showTab?.(b.dataset.tab);
}

// --- Mai feladatok ---
const KIND = { ontes: 'Öntés', kiforgatas: 'Kiforgatás', mosas: 'Mosás / zsaluzás', telepites: 'Telepítés', egyeb: 'Egyéb' };
function taskName(t) {
  if (t.kind === 'ontes' || (t.kind === 'kiforgatas' && t.template)) return `${KIND[t.kind]}: ${t.template}`;
  if (t.kind === 'telepites') return `Telepítés: ${t.job_name || '?'}${t.stage_name ? ' – ' + t.stage_name : ''}`;
  if (t.kind === 'egyeb') return t.title || 'Egyéb';
  return t.title ? `${KIND[t.kind]}: ${t.title}` : KIND[t.kind];
}
const qtyOf = (t) => {
  const u = t.unit ? ` ${t.unit}` : '';
  if (t.done_qty !== null && t.planned_qty !== null) return `${fmt(t.done_qty, 0)}/${fmt(t.planned_qty, 0)}${u}`;
  if (t.done_qty !== null) return `${fmt(t.done_qty, 0)}${u}`;
  if (t.planned_qty !== null) return `${fmt(t.planned_qty, 0)}${u}`;
  return '';
};
function renderTasks(d) {
  const row = (t, overdue) => {
    const done = t.status === 'kesz';
    const part = t.status === 'reszben';
    const auto = t.kind === 'ontes';
    const hint = auto ? (t.status === 'folyamatban' ? 'most öntitek' : done ? '' : 'az Öntés gombbal pipálódik')
      : t.kind === 'kiforgatas' && !done ? 'a Kiforgatás gombbal pipálódik' : '';
    const check = auto
      ? `<span class="tick ${done ? 'on' : part ? 'part' : ''}" aria-hidden="true">${done ? '✓' : part ? '½' : ''}</span>`
      : `<button class="tick ${done ? 'on' : part ? 'part' : ''}" data-tick="${t.id}" type="button" aria-label="${done ? 'Visszavonás' : 'Kész'}: ${esc(taskName(t))}">${done ? '✓' : part ? '½' : ''}</button>`;
    return `<div class="trow ${done ? 'done' : ''} ${overdue ? 'overdue' : ''}">
      ${check}
      <div class="trow-main"><b>${esc(taskName(t))}</b>${t.unplanned ? ' <span class="muted small">(plusz)</span>' : ''}
        <div class="muted small">${[overdue ? `<span class="neg">elmaradt · ${t.day.slice(5).replace('-', '.')}.</span>` : '', hint, t.note ? esc(t.note) : ''].filter(Boolean).join(' · ')}</div></div>
      <span class="trow-qty">${qtyOf(t)}</span>
      ${overdue ? `<span class="row-btns"><button class="btn sm" data-tick="${t.id}" type="button">Kész lett</button><button class="btn sm" data-today="${t.id}" type="button">Mára</button></span>`
        : `<button class="btn sm ghost" data-edit="${t.id}" type="button" aria-label="Szerkesztés">✎</button>`}
    </div>`;
  };
  const list = d.tasks;
  const doneN = list.filter((t) => t.status === 'kesz').length;
  $('#most-tasks').innerHTML = `<div class="card-head"><h2>Mai feladatok${list.length ? ` <span class="muted small">${doneN}/${list.length} kész</span>` : ''}</h2>
      <button class="btn sm" data-add type="button">+ Feladat</button></div>
    ${d.overdue.map((t) => row(t, true)).join('')}
    ${list.map((t) => row(t, false)).join('') || (d.overdue.length ? '' : '<p class="muted small">Mára nincs feladat. A Naptárban előre tervezhetsz.</p>')}`;
}
async function onTaskClick(e) {
  const b = e.target.closest('button');
  if (!b) return;
  const all = [...st.data.tasks, ...st.data.overdue];
  const t = all.find((x) => x.id === +(b.dataset.tick || b.dataset.today || b.dataset.edit));
  if (b.dataset.add !== undefined) return st.hooks.openTaskForm?.('plan', st.data.today);
  if (b.dataset.edit) return st.hooks.openTaskForm?.({ edit: t });
  if (b.dataset.today) {
    await api(`/api/tasks/${t.id}`, { method: 'PATCH', body: { day: st.data.today } }); toast('Áttéve mára'); return loadMost();
  }
  if (b.dataset.tick) {
    if (t.status === 'kesz') {
      await api(`/api/tasks/${t.id}`, { method: 'PATCH', body: { status: 'terv', done_qty: null } });
    } else {
      let body = { status: 'kesz' };
      if (t.planned_qty !== null && t.unit) {
        const v = prompt(`${taskName(t)}: mennyi lett kész (${t.unit})?`, fmt(t.planned_qty, 0));
        if (v === null) return;
        const n = parseFloat(String(v).replace(',', '.'));
        if (!Number.isFinite(n) || n < 0) { toast('Érvénytelen szám', true); return; }
        body = { status: n >= t.planned_qty ? 'kesz' : n > 0 ? 'reszben' : 'nem', done_qty: n };
      }
      await api(`/api/tasks/${t.id}`, { method: 'PATCH', body });
      toast('Kész ✓');
    }
    loadMost();
  }
}

// --- Kötődoboz ---
function renderBox(b) {
  const air = st.sensors.filter((s) => s.active && s.role === 'air' && s.id !== 'nubila-allomas' && s.last_temp !== null);
  const fresh = air.filter((s) => Date.now() - Date.parse(s.last_ts) < 20 * 60000);
  const temps = fresh.map((s) => s.last_temp);
  const tNow = temps.length ? (temps.length > 1 ? `${fmt(Math.min(...temps), 1)}–${fmt(Math.max(...temps), 1)}` : fmt(temps[0], 1)) : '–';
  const l = b.last || {};
  const dot = (on, name) => `<span class="dot ${on ? 'on' : ''}">${name}: <b>${on ? 'BE' : 'KI'}</b></span>`;
  $('#most-box').innerHTML = `
    <div class="card-head"><h2>Kötődoboz</h2><span class="badge ${b.active ? 'wait' : 'ended'}">${b.active ? esc(b.phase_name || 'automatika') : 'kézi'}</span></div>
    <div class="big-num">${tNow}<small> °C</small></div>
    <div class="muted small">levegő${fresh.length > 1 ? ' (leghidegebb – legmelegebb)' : ''}${l.target !== null && l.target !== undefined && b.active ? ` · cél <b>${fmt(l.target, 0)} °C</b>` : ''}</div>
    <div class="dots">${dot(b.active ? l.heater : false, 'Fűtés')}${dot(b.active ? l.fan : false, 'Ventilátor')}</div>
    ${!fresh.length ? '<p class="small neg">⚠ Nincs friss mérés a dobozból. Be van kapcsolva a Pi?</p>' : ''}
    ${b.active && b.run ? `<p class="muted small">${esc(b.run.name)}${b.cool_at && !b.cool_started_at ? ` · hűtés kész ${hhmm(b.cool_at)}-ra` : ''}</p>`
      : '<p class="muted small">Az automatika magától indul, amikor lezárod az öntést.</p>'}
    <button class="btn sm ghost" data-act="goto" data-tab="erleles" type="button">Részletek, kézi kapcsolás →</button>`;
}

// --- Heti cél ---
function renderWeek(w) {
  const pct = Math.min(100, Math.round((w.value / w.goal) * 100));
  const need = Math.max(0, Math.ceil((w.goal - w.value) / w.element_value));
  const max = Math.max(DAY_GOAL, ...w.days.map((x) => x.poured));
  const today = st.data.today;
  $('#most-week').innerHTML = `
    <div class="card-head"><h2>Heti cél</h2><span class="muted small">${w.from.slice(5).replace('-', '.')}. – ${w.to.slice(5).replace('-', '.')}.</span></div>
    <div class="big-num">${ft(w.value).replace(' Ft', '')}<small> / ${ft(w.goal)}</small></div>
    <div class="bar big ${pct >= 100 ? 'done' : ''}"><i style="width:${pct}%"></i></div>
    <div class="muted small"><b>${w.poured}</b> elem öntve${need ? ` · még <b>${need}</b> elem kell` : ' · <b>megvan!</b>'} · ${ft(w.element_value)}/elem</div>
    <div class="wk">${w.days.map((x) => `<div class="wk-day ${x.day === today ? 'today' : ''} ${x.day > today ? 'future' : ''}">
      <div class="wk-col"><i style="height:${Math.round((x.poured / max) * 100)}%" class="${x.poured >= DAY_GOAL ? 'ok' : ''}"></i><span class="wk-goal" style="bottom:${Math.round((DAY_GOAL / max) * 100)}%"></span></div>
      <b>${x.poured || ''}</b><span>${dayName(x.day)}</span></div>`).join('')}</div>`;
}

// --- Öntés kész ---
function initFinish() {
  const dlg = $('#finish-dialog');
  $('#finish-cancel').addEventListener('click', () => dlg.close());
  dlg.addEventListener('click', (e) => {
    const b = e.target.closest('[data-d]');
    if (!b) return;
    const inp = b.closest('.counter').querySelector('input');
    inp.value = Math.max(0, (parseInt(inp.value, 10) || 0) + +b.dataset.d);
    finishTotals();
  });
  dlg.addEventListener('input', finishTotals);
  $('#finish-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const counts = Object.fromEntries($$('#finish-rows input').map((i) => [i.name, parseInt(i.value, 10) || 0]));
    const auto = $('#finish-auto').checked;
    const btn = e.submitter || $('#finish-form button[type="submit"]');
    btn.disabled = true;
    try {
      const r = await api('/api/now/pour-finish', { method: 'POST', body: { counts, curing: auto ? true : false, auto } });
      dlg.close();
      toast(`${r.total} elem rögzítve (${ft(r.value)})${r.auto ? ' · kötés és fűtés indult' : ''}`);
      loadMost();
    } finally { btn.disabled = false; }
  });
}
function openFinish() {
  const d = st.data;
  const panels = [d.favorite, ...d.panel_templates.filter((t) => t !== d.favorite)];
  const posts = d.templates.filter(isPost);
  const row = (t, v) => `<div class="counter"><span class="counter-name">${esc(t)}</span>
    <button type="button" data-d="-5" aria-label="${esc(t)} mínusz 5">−5</button><button type="button" data-d="-1" aria-label="${esc(t)} mínusz 1">−</button>
    <input name="${esc(t)}" type="number" inputmode="numeric" min="0" step="1" value="${v}" aria-label="${esc(t)} darab">
    <button type="button" data-d="1" aria-label="${esc(t)} plusz 1">+</button><button type="button" data-d="5" aria-label="${esc(t)} plusz 5">+5</button></div>`;
  $('#finish-rows').innerHTML = `<div class="counter-group">Panel</div>${panels.map((t, i) => row(t, i === 0 ? 20 : 0)).join('')}
    <div class="counter-group">Oszlop</div>${posts.map((t) => row(t, 0)).join('')}`;
  $('#finish-auto').checked = true;
  finishTotals();
  $('#finish-dialog').showModal();
}
function finishTotals() {
  const n = $$('#finish-rows input').reduce((a, i) => a + (parseInt(i.value, 10) || 0), 0);
  $('#finish-total').innerHTML = `<b>${n}</b> elem · <b>${ft(n * st.data.week.element_value)}</b>`;
}

// --- Kiforgatás ---
let demoldRun = null;
function initDemold() {
  const dlg = $('#demold-dialog');
  $('#demold-cancel').addEventListener('click', () => dlg.close());
  dlg.addEventListener('click', (e) => {
    const add = e.target.closest('[data-add-pallet]');
    const del = e.target.closest('[data-del-row]');
    const step = e.target.closest('[data-d]');
    if (add) { $('#demold-rows').insertAdjacentHTML('beforeend', demoldRow(add.dataset.addPallet || st.data.favorite, PALLET_SIZE)); demoldTotals(); }
    if (del) { del.closest('.counter').remove(); demoldTotals(); }
    if (step) {
      const inp = step.closest('.counter').querySelector('input');
      inp.value = Math.max(0, (parseInt(inp.value, 10) || 0) + +step.dataset.d); demoldTotals();
    }
  });
  dlg.addEventListener('input', demoldTotals);
  dlg.addEventListener('change', demoldTotals);
  $('#demold-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const items = $$('#demold-rows .counter').map((c) => (c.dataset.pallet
      ? { pallet_id: +c.dataset.pallet, template: c.dataset.template, count: parseInt(c.querySelector('input').value, 10) || 0 }
      : { template: c.querySelector('select').value, count: parseInt(c.querySelector('input').value, 10) || 0 }))
      .filter((x) => x.count > 0);
    if (!items.length) { toast('Nincs mit rögzíteni', true); return; }
    const r = demoldRun;
    if (!r.ready && !confirm('A beton még nem érte el a kiforgatási küszöböt. Biztosan kiforgatod?')) return;
    const btn = e.submitter || $('#demold-form button[type="submit"]');
    btn.disabled = true;
    try {
      const res = await api(`/api/now/demold/${r.id}`, { method: 'POST', body: { items, close: $('#demold-close').checked } });
      $('#demold-dialog').close();
      const labels = res.pallets.filter((p) => !isPost(p.template));
      toast(`${res.created ? `${res.created} új tétel` : ''}${res.created && res.topped ? ' + ' : ''}${res.topped ? `${res.topped} raklap kiegészítve` : ''}${res.closed ? ', kötés lezárva' : ''}`);
      loadMost();
      if ($('#demold-print').checked && labels.length) await st.hooks.printPalletLabels?.(labels);
    } finally { btn.disabled = false; }
  });
}
// Meglévő, nem teli raklap kiegészítése: a minta adott, csak a darab állítható.
function topUpRow(p, n) {
  return `<div class="counter topup" data-pallet="${p.id}" data-template="${esc(p.template)}">
    <span class="topup-name"><b>${esc(p.serial)}</b> kiegészítése<br><span class="muted small">${esc(p.template)} · most ${p.panel_count} db van rajta</span></span>
    <span class="counter-tag">+ db</span>
    <button type="button" data-d="-1" aria-label="Kevesebb">−</button>
    <input type="number" inputmode="numeric" min="0" step="1" value="${n}" aria-label="Darab">
    <button type="button" data-d="1" aria-label="Több">+</button>
    <button type="button" class="x" data-del-row aria-label="Sor törlése">✕</button></div>`;
}
function demoldRow(tpl, n) {
  const post = isPost(tpl);
  return `<div class="counter">
    <select aria-label="Minta">${st.data.templates.map((t) => `<option ${t === tpl ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select>
    <span class="counter-tag">${post ? 'darab' : 'raklap'}</span>
    <button type="button" data-d="-1" aria-label="Kevesebb">−</button>
    <input type="number" inputmode="numeric" min="0" step="1" value="${n}" aria-label="Darab">
    <button type="button" data-d="1" aria-label="Több">+</button>
    <button type="button" class="x" data-del-row aria-label="Sor törlése">✕</button></div>`;
}
function openDemold(runId) {
  const r = st.data.runs.find((x) => x.id === runId);
  if (!r) return;
  demoldRun = r;
  const rows = [];
  const rem = r.poured_total ? r.remaining : { [st.data.favorite]: PALLET_SIZE };
  // Panelek 12-es raklapokra osztva, oszlopok mintánként egy sorban (címke nélkül).
  for (let [t, n] of Object.entries(rem).sort(([a], [b]) => isPost(a) - isPost(b))) {
    if (isPost(t)) { rows.push(demoldRow(t, n)); continue; }
    // Előbb a félig teli raklapok kiegészítése (ugyanabból a mintából), utána új raklapok.
    for (const p of (st.data.open_pallets || []).filter((x) => x.template === t)) {
      if (n <= 0) break;
      const add = Math.min(n, PALLET_SIZE - p.panel_count);
      if (add > 0) { rows.push(topUpRow(p, add)); n -= add; }
    }
    const full = Math.floor(n / PALLET_SIZE), rest = n % PALLET_SIZE;
    for (let i = 0; i < full; i++) rows.push(demoldRow(t, PALLET_SIZE));
    if (rest) rows.push(demoldRow(t, rest));
  }
  $('#demold-title').textContent = `Kiforgatás · öntve ${fmtDay(r.started_at)}`;
  $('#demold-info').innerHTML = r.poured_total
    ? `Sablonban: <b>${esc(breakdown(r.remaining))}</b>. Javaslat: előbb a félig teli raklapok kiegészítése, utána panel ${PALLET_SIZE}-esével új raklapra, oszlop darabra. Írd át, ha máshogy rakjátok.`
    : 'Ennél a kötésnél nincs rögzítve, mennyit öntöttetek. Add meg a raklapokat.';
  $('#demold-warn').hidden = r.ready;
  $('#demold-warn').textContent = r.ready ? '' : `Figyelem: még csak ${Math.round(r.progress * 100)}%${r.hours_left !== null ? `, kb. ${fmt(r.hours_left, 0)} óra van hátra` : ''}.`;
  $('#demold-rows').innerHTML = rows.join('');
  $('#demold-print').checked = true;
  demoldTotals();
  $('#demold-dialog').showModal();
}
function demoldTotals() {
  const rows = $$('#demold-rows .counter').map((c) => {
    const n = parseInt(c.querySelector('input').value, 10) || 0;
    if (c.dataset.pallet) return { t: c.dataset.template, n, topup: true };
    const t = c.querySelector('select').value;
    c.querySelector('.counter-tag').textContent = isPost(t) ? 'darab' : 'raklap';
    return { t, n };
  });
  const total = rows.reduce((a, x) => a + x.n, 0);
  const labels = rows.filter((x) => x.n > 0 && !isPost(x.t)).length; // a kiegészített raklap is új címkét kap (új darabszám)
  const r = demoldRun;
  const left = r?.poured_total ? sumObj(r.remaining) - total : null;
  const all = left !== null && left <= 0;
  $('#demold-close').checked = all;
  $('#demold-total').innerHTML = `<b>${total}</b> elem · <b>${labels}</b> raklapcímke${left !== null ? (left > 0 ? ` · ${left} db a sablonban marad` : ' · minden kint') : ''}`;
  $('#demold-submit').textContent = labels && $('#demold-print').checked ? `Rögzítés és ${labels} címke` : 'Rögzítés';
}

// Munkák fül: lista állapotok szerint + munka adatlapja (felmérés szakaszokkal, pénz, anyag, telepítés).
import { $, $$, esc, fmt, ft, api, toast } from './lib.js';

const js = { cfg: null, jobs: [], filter: 'aktiv', detail: null, editSections: null };
const ORDER = ['erdeklodo', 'felmeres', 'ajanlat', 'megrendelve', 'telepites', 'kesz', 'elveszett'];
const m2 = (v) => `${fmt(v, Number.isInteger(+v) ? 0 : 1)} m`;
const mFt = (v) => (Math.abs(v) >= 1e6 ? `${fmt(v / 1e6, 1)} M Ft` : ft(v));
const dayTxt = (d) => (d ? new Date(`${d}T12:00:00`).toLocaleDateString('hu-HU', { month: 'short', day: 'numeric', weekday: 'short' }) : '');
const isDone = (j) => j.phase === 'elveszett' || (j.phase === 'kesz' && j.balance <= 0);

export async function initJobs() {
  js.cfg = await api('/api/jobs/config');
  $('#tab-munkak').addEventListener('click', onClick);
  $('#tab-munkak').addEventListener('submit', onSubmit);
  $('#tab-munkak').addEventListener('input', onInput);
  $('#job-dialog').addEventListener('submit', onNewJob);
  $('#job-dialog').addEventListener('input', newJobPreview);
  $('#job-dialog [data-close-dialog]').addEventListener('click', () => $('#job-dialog').close());
  $('#job-form').source.innerHTML = `<option value="">—</option>${js.cfg.sources.map((s) => `<option>${esc(s)}</option>`).join('')}`;
}

export async function loadJobs() {
  js.jobs = await api('/api/jobs');
  if (js.detail) return openJob(js.detail.job.id);
  renderList();
}

// ------------------------------------------------------------ lista
function renderList() {
  $('#jobs-view').hidden = false; $('#job-view').hidden = true;
  const active = js.jobs.filter((j) => !isDone(j));
  const by = (ph) => active.filter((j) => j.phase === ph);
  $('#job-pipeline').innerHTML = ORDER.filter((p) => p !== 'elveszett').map((p) => {
    const list = by(p);
    const sum = list.reduce((a, j) => a + j.total, 0), len = list.reduce((a, j) => a + j.fm, 0);
    return `<button class="pipe ${js.filter === p ? 'on' : ''}" data-filter="${p}" type="button">
      <span>${esc(js.cfg.phases[p])}</span><b>${list.length}</b><small>${list.length ? `${m2(len)} · ${mFt(sum)}` : '–'}</small></button>`;
  }).join('');
  const open = active.reduce((a, j) => a + Math.max(0, j.balance), 0);
  const ordered = active.filter((j) => ['megrendelve', 'telepites', 'kesz'].includes(j.phase));
  $('#job-totals').innerHTML = `<span>Megrendelt, még nem fizetett: <b>${mFt(ordered.reduce((a, j) => a + Math.max(0, j.balance), 0))}</b></span>
    <span>Minden nyitott munka értéke: <b>${mFt(active.reduce((a, j) => a + j.total, 0))}</b></span>
    <span class="muted">Kintlévőség összesen: ${mFt(open)}</span>`;
  let list = js.filter === 'aktiv' ? active : js.filter === 'lezart' ? js.jobs.filter(isDone) : active.filter((j) => j.phase === js.filter);
  list = [...list].sort((a, b) => ORDER.indexOf(a.phase) - ORDER.indexOf(b.phase) || (a.next_date || '9').localeCompare(b.next_date || '9'));
  const today = js.cfg.today;
  $('#jobs').innerHTML = list.map((j) => {
    const late = j.next_date && j.next_date < today && !isDone(j);
    const money = j.phase === 'elveszett' ? '' : j.paid ? (j.balance <= 0 ? '<span class="badge ready">fizetve</span>' : `hátra <b>${mFt(j.balance)}</b>`) : `<b>${mFt(j.total)}</b>`;
    return `<button class="jrow" data-open="${j.id}" type="button">
      <span class="jrow-main"><b>${esc(j.name)}</b><small>${esc(j.location || '')}${j.source ? ` · ${esc(j.source)}${j.referrer ? `: ${esc(j.referrer)}` : ''}` : ''}</small></span>
      <span class="badge ph-${j.phase}">${esc(js.cfg.phases[j.phase])}</span>
      <span class="jrow-len">${j.fm ? (j.measured ? m2(j.fm) : `~${m2(j.fm)}`) : '–'}</span>
      <span class="jrow-money">${money}</span>
      <span class="jrow-next ${late ? 'neg' : ''}">${j.next_step ? esc(j.next_step) : ''}${j.next_date ? ` · ${dayTxt(j.next_date)}` : ''}</span></button>`;
  }).join('') || `<p class="muted">${js.filter === 'lezart' ? 'Nincs lezárt munka.' : 'Nincs ilyen munka. Új érdeklődőt a „+ Új munka” gombbal veszel fel.'}</p>`;
  $$('[data-filter-alt]').forEach((b) => b.classList.toggle('on', b.dataset.filterAlt === js.filter));
}

// ------------------------------------------------------------ új munka
function newJobPreview() {
  const f = $('#job-form');
  f.querySelector('[data-for="referrer"]').hidden = f.source.value !== 'Ajánló';
  const L = parseFloat(String(f.est_length_m.value).replace(',', '.'));
  $('#job-preview').innerHTML = L > 0 ? `Irányár: <b>${ft(L * js.cfg.defaults.price_per_m)}</b> (${fmt(js.cfg.defaults.price_per_m / 1000, 0)} e Ft/m)${f.source.value === 'Ajánló' ? ` · ajánlói jutalék ${ft(L * js.cfg.defaults.referral_per_m)}` : ''}` : '';
}
async function onNewJob(e) {
  e.preventDefault();
  const v = Object.fromEntries(new FormData(e.target).entries());
  const res = await api('/api/jobs', { method: 'POST', body: v });
  $('#job-dialog').close(); e.target.reset(); toast('Munka felvéve');
  js.jobs = await api('/api/jobs');
  openJob(res.job_id);
}

// ------------------------------------------------------------ adatlap
async function openJob(id) {
  const d = await api(`/api/jobs/${id}`);
  js.detail = d; js.editSections = null;
  renderJob();
}
function renderJob() {
  const d = js.detail, j = d.job, mo = d.money;
  $('#jobs-view').hidden = true; $('#job-view').hidden = false;
  const idx = ORDER.indexOf(j.phase);
  const today = js.cfg.today;
  $('#job-head').innerHTML = `
    <div class="card-head"><div><button class="btn sm ghost" data-act="back" type="button">← Munkák</button>
      <h2 class="jtitle">${esc(j.name)}</h2>
      <p class="muted small">${[j.location, j.phone ? `<a href="tel:${esc(j.phone.replace(/\s/g, ''))}">${esc(j.phone)}</a>` : '', j.source ? `${esc(j.source)}${j.referrer ? `: ${esc(j.referrer)}` : ''}` : ''].filter(Boolean).join(' · ')}</p></div>
      <button class="btn sm" data-act="edit-job" type="button">✎ Adatok</button></div>
    <ol class="jphases">${ORDER.filter((p) => p !== 'elveszett').map((p, i) => `<li><button type="button" data-phase="${p}" class="${p === j.phase ? 'cur' : i < idx && j.phase !== 'elveszett' ? 'done' : ''}">${esc(js.cfg.phases[p])}</button></li>`).join('')}
      <li><button type="button" data-phase="elveszett" class="lost ${j.phase === 'elveszett' ? 'cur' : ''}">Elveszett</button></li></ol>
    <form class="jnext" data-form="next">
      <label>Következő lépés<input name="next_step" value="${esc(j.next_step)}" maxlength="200" placeholder="pl. felmérés, visszahívni, ajánlatra vár"></label>
      <label>Mikor<input name="next_date" type="date" value="${esc(j.next_date)}"></label>
      <button class="btn" type="submit">Mentés</button>
      ${j.next_date && j.next_date < today ? '<span class="neg small">⚠ lejárt</span>' : ''}
    </form>
    ${j.note ? `<p class="small jnote">${esc(j.note)}</p>` : ''}`;
  renderSections();
  renderMoney();
  renderMaterial();
  renderInstall();
}

// --- Felmérés: szakaszok
function sectionRow(s, i) {
  return `<div class="srow" data-i="${i}">
    <select name="kind" aria-label="Típus"><option value="kerites" ${s.kind !== 'nyilas' ? 'selected' : ''}>Kerítés</option><option value="nyilas" ${s.kind === 'nyilas' ? 'selected' : ''}>Kapu (kimarad)</option></select>
    <input name="name" value="${esc(s.name || '')}" placeholder="pl. utcafront" maxlength="80" aria-label="Név">
    <span class="slen"><input name="length_m" type="number" inputmode="decimal" step="0.01" min="0.1" value="${s.length_m ?? ''}" placeholder="hossz" aria-label="Hossz (m)"><small>m</small></span>
    <label class="check small ${s.kind === 'nyilas' || i === 0 ? 'invisible' : ''}"><input type="checkbox" name="corner" ${s.corner ? 'checked' : ''}> sarokkal az előzőhöz</label>
    <button class="btn sm ghost" type="button" data-del-section="${i}" aria-label="Törlés">✕</button></div>`;
}
function renderSections() {
  const d = js.detail, t = d.total;
  const editing = !!js.editSections;
  const rows = editing ? js.editSections : d.sections;
  let body;
  if (editing) {
    body = `<div id="srows">${rows.map(sectionRow).join('')}</div>
      <div class="row-btns wrap"><button class="btn sm" type="button" data-add-section="kerites">+ Kerítésszakasz</button><button class="btn sm" type="button" data-add-section="nyilas">+ Kapu</button>
      <span class="spacer"></span><button class="btn" type="button" data-act="cancel-sections">Mégse</button><button class="btn primary" type="button" data-act="save-sections">Mentés</button></div>
      <p class="muted small">Sorban, ahogy körbejárod: minden kerítésszakasz két végoszloppal zár. Ha két szakasz sarokban találkozik, pipáld a „sarokkal” jelölőt: ott egy közös oszlop lesz. A kapu helye kimarad.</p>`;
  } else if (!rows.length) {
    body = `<p class="muted">Még nincs felmérés.${d.job.est_length_m ? ` Becsült hossz: ${m2(d.job.est_length_m)}.` : ''}</p>
      <button class="btn primary" type="button" data-act="edit-sections">Felmérés felvitele</button>`;
  } else {
    body = `<div class="table-wrap"><table class="stable"><thead><tr><th>Szakasz</th><th class="num">Hossz</th><th class="num">Mező</th><th class="num">Panel</th><th class="num">Közép</th><th class="num">Vég</th><th>Megjegyzés</th></tr></thead><tbody>
      ${rows.map((s) => s.kind === 'nyilas'
        ? `<tr class="muted"><td>${esc(s.name)}</td><td class="num">${m2(s.length_m)}</td><td colspan="5">kapu, kimarad</td></tr>`
        : `<tr><td>${esc(s.name)}</td><td class="num">${m2(s.length_m)}</td><td class="num">${s.bays}</td><td class="num">${s.panels}</td><td class="num">${s.kozep}</td><td class="num">${s.veg}</td>
          <td class="small">${[s.corner ? 'sarok az előzővel' : '', s.cut ? `<span class="warn-t">utolsó mező ${fmt(s.last_bay_m * 100, 0)} cm: 4 vágott panel</span>` : ''].filter(Boolean).join(' · ')}</td></tr>`).join('')}
      </tbody><tfoot><tr><th>Összesen</th><th class="num">${m2(t.fm)}</th><th class="num">${t.bays}</th><th class="num">${t.panels}</th><th class="num">${t.kozep}</th><th class="num">${t.veg}</th><th class="small">${t.corners ? `${t.corners} sarok` : ''}</th></tr></tfoot></table></div>
      <button class="btn sm" type="button" data-act="edit-sections">✎ Felmérés módosítása</button>`;
  }
  $('#job-sections').innerHTML = `<div class="card-head"><h2>Felmérés</h2>${t.fm ? `<span class="badge plan">${m2(t.fm)} kerítés</span>` : ''}</div>${body}`;
}

// --- Pénz
function renderMoney() {
  const d = js.detail, j = d.job, mo = d.money;
  const pk = js.cfg.paymentKinds;
  $('#job-money').innerHTML = `<div class="card-head"><h2>Pénz</h2>${mo.paid ? (mo.balance <= 0 ? '<span class="badge ready">kifizetve</span>' : `<span class="badge hideg">hátra ${ft(mo.balance)}</span>`) : ''}</div>
    <div class="jmoney">
      <div><span>Ár</span><b>${ft(mo.total)}</b><em>${m2(mo.fm)}${d.total.fm ? '' : ' (becsült)'} × ${ft(j.price_per_m)}${j.discount_ft ? ` − ${ft(j.discount_ft)} kedvezmény` : ''}</em></div>
      <div><span>Befizetve</span><b>${ft(mo.paid)}</b><em>${d.payments.length} tétel</em></div>
      <div><span>Hátralék</span><b class="${mo.balance > 0 ? '' : 'ok-t'}">${ft(Math.max(0, mo.balance))}</b><em>${mo.balance < 0 ? `túlfizetés ${ft(-mo.balance)}` : '&nbsp;'}</em></div>
      <div><span>Marad a munkán</span><b>${ft(mo.margin)}</b><em>anyag ~${ft(mo.material)} · bér ${ft(mo.labor_cost)}${mo.referral ? ` · jutalék ${ft(mo.referral)}` : ''}</em></div>
    </div>
    <form class="jprice" data-form="price">
      <label>Ár / m (Ft)<input name="price_per_m" type="number" min="0" step="100" value="${j.price_per_m}"></label>
      <label>Kedvezmény (Ft)<input name="discount_ft" type="number" min="0" step="1000" value="${j.discount_ft || 0}"></label>
      ${j.referrer ? `<label>Ajánlói jutalék / m<input name="referral_per_m" type="number" min="0" step="100" value="${j.referral_per_m}"></label>` : ''}
      <button class="btn" type="submit">Mentés</button></form>
    <h3>Befizetések</h3>
    <div class="list">${d.payments.map((p) => `<div class="item small"><span><b>${ft(p.amount)}</b> · ${esc(pk[p.kind])} · ${dayTxt(p.day)}${p.note ? ` · ${esc(p.note)}` : ''}</span>
      <button class="btn sm ghost" data-del-pay="${p.id}" type="button" aria-label="Törlés">✕</button></div>`).join('') || '<p class="muted small">Még nincs befizetés.</p>'}</div>
    <form class="jpay" data-form="pay">
      <label>Típus<select name="kind">${Object.entries(pk).map(([k, l]) => `<option value="${k}" ${k === (d.payments.length ? 'vegosszeg' : 'eloleg') ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>
      <label>Összeg (Ft)<input name="amount" type="number" min="1" step="1000" required value="${mo.balance > 0 && d.payments.length ? Math.round(mo.balance) : ''}"></label>
      <label>Nap<input name="day" type="date" value="${js.cfg.today}"></label>
      <button class="btn primary" type="submit">Befizetés rögzítése</button></form>
    <p class="muted small">„Marad a munkán” = ár − anyag (becslés: 3 000 Ft/m) − a munkára rögzített munkabér − ajánlói jutalék.</p>`;
}

// --- Anyag
function renderMaterial() {
  const d = js.detail;
  const el = $('#job-material');
  if (!d.material) { el.innerHTML = '<h2>Anyag</h2><p class="muted small">A felmérés után számolja ki, mennyi panel és oszlop kell, és mennyi van a raktárban.</p>'; return; }
  el.innerHTML = `<div class="card-head"><h2>Anyag</h2>${d.pour_days ? `<span class="badge hideg">kb. ${d.pour_days} öntési nap kell</span>` : '<span class="badge ready">raktárból megvan</span>'}</div>
    <div class="table-wrap"><table><thead><tr><th>Tétel</th><th class="num">Kell</th><th class="num">Lefoglalva</th><th class="num">Szabad raktáron</th><th class="num">Hiányzik</th></tr></thead><tbody>
      ${d.material.map((x) => `<tr><td>${esc(x.item)}</td><td class="num"><b>${x.need}</b></td><td class="num">${x.reserved}</td><td class="num">${x.free}</td><td class="num ${x.missing ? 'neg' : ''}"><b>${x.missing}</b></td></tr>`).join('')}
    </tbody></table></div>
    ${d.reserved.length ? `<p class="small">Lefoglalt raklapok: ${d.reserved.map((p) => `<b>${esc(p.serial)}</b> (${p.panel_count} db ${esc(p.template.toLowerCase())})`).join(', ')}</p>` : ''}
    <div class="row-btns wrap">${d.material.some((x) => x.free && x.reserved < x.need) ? '<button class="btn sm primary" type="button" data-act="reserve">Szabad raklapok lefoglalása</button>' : ''}
      ${d.reserved.length ? '<button class="btn sm" type="button" data-act="unreserve">Foglalás feloldása</button>' : ''}</div>
    <p class="muted small">Egy öntési nap 25 elem (20 panel + 5 oszlop). A lefoglalt raklapok a Raktárban „Lefoglalt” állapotban látszanak.</p>`;
}

// --- Telepítés
function renderInstall() {
  const d = js.detail;
  const total = d.total.fm || d.job.est_length_m || 0;
  const pct = total ? Math.min(100, Math.round((d.installed_m / total) * 100)) : 0;
  $('#job-install').innerHTML = `<div class="card-head"><h2>Telepítés</h2><span class="muted small">${m2(d.installed_m)} / ${m2(total)}</span></div>
    <div class="bar ${pct >= 100 ? 'done' : ''}"><i style="width:${pct}%"></i></div>
    <div class="list">${d.installs.map((t) => `<div class="item small"><span>${dayTxt(t.day)}</span><span>${t.done_qty !== null ? `<b>${m2(t.done_qty)}</b> kész` : `terv: ${t.planned_qty ? m2(t.planned_qty) : '–'}`}</span></div>`).join('') || '<p class="muted small">Még nincs telepítési nap.</p>'}</div>
    <form class="jpay" data-form="install">
      <label>Nap<input name="day" type="date" value="${js.cfg.today}" required></label>
      <label>Tervezett méter<input name="qty" type="number" min="0" step="0.5" placeholder="pl. 40"></label>
      <button class="btn" type="submit">+ Telepítési nap a Naptárba</button></form>
    <p class="muted small">A kész métert a Most fülön pipálva vagy a Naptárban írod be. A munkásokat a nap részleteinél rendelheted a munkához, abból jön a bér.</p>`;
}

// ------------------------------------------------------------ események
function readSections() {
  return $$('#srows .srow').map((r) => ({ kind: r.querySelector('[name="kind"]').value, name: r.querySelector('[name="name"]').value,
    length_m: r.querySelector('[name="length_m"]').value, corner: r.querySelector('[name="corner"]').checked }));
}
function onInput(e) {
  if (e.target.closest('#srows') && e.target.name === 'kind') { js.editSections = readSections(); renderSections(); }
}
async function onClick(e) {
  const b = e.target.closest('button');
  if (!b) return;
  const d = b.dataset;
  if (d.filter || d.filterAlt) { js.filter = js.filter === (d.filter || d.filterAlt) ? 'aktiv' : (d.filter || d.filterAlt); return renderList(); }
  if (b.id === 'job-new') { newJobPreview(); return $('#job-dialog').showModal(); }
  if (d.open) return openJob(+d.open);
  if (d.act === 'back') { js.detail = null; js.jobs = await api('/api/jobs'); return renderList(); }
  if (d.phase) {
    if (d.phase === js.detail.job.phase) return;
    js.detail = await api(`/api/jobs/${js.detail.job.id}`, { method: 'PATCH', body: { phase: d.phase } });
    toast(`Állapot: ${js.cfg.phases[d.phase]}`); return renderJob();
  }
  if (d.act === 'edit-sections') { js.editSections = js.detail.sections.map((s) => ({ ...s })); if (!js.editSections.length) js.editSections.push({ kind: 'kerites', name: '', length_m: '' }); return renderSections(); }
  if (d.act === 'cancel-sections') { js.editSections = null; return renderSections(); }
  if (d.addSection) { js.editSections = readSections(); js.editSections.push({ kind: d.addSection, name: d.addSection === 'nyilas' ? 'Kapu' : '', length_m: '', corner: false }); renderSections(); $$('#srows .srow input[name="length_m"]').pop()?.focus(); return; }
  if (d.delSection !== undefined) { js.editSections = readSections(); js.editSections.splice(+d.delSection, 1); return renderSections(); }
  if (d.act === 'save-sections') {
    const list = readSections().filter((s) => s.length_m !== '');
    js.detail = await api(`/api/jobs/${js.detail.job.id}/sections`, { method: 'PUT', body: { sections: list } });
    js.editSections = null; toast('Felmérés mentve');
    if (js.detail.job.phase === 'erdeklodo' || js.detail.job.phase === 'felmeres') toast('Felmérés mentve. Ha kiment az ajánlat, állítsd „Ajánlat kiment”-re.');
    return renderJob();
  }
  if (d.delPay) {
    if (!confirm('Törlöd ezt a befizetést?')) return;
    js.detail = await api(`/api/job-payments/${d.delPay}`, { method: 'DELETE' }); return renderJob();
  }
  if (d.act === 'reserve') { js.detail = await api(`/api/jobs/${js.detail.job.id}/reserve`, { method: 'POST', body: {} }); toast('Lefoglalva'); return renderJob(); }
  if (d.act === 'unreserve') { js.detail = await api(`/api/jobs/${js.detail.job.id}/unreserve`, { method: 'POST', body: {} }); toast('Foglalás feloldva'); return renderJob(); }
  if (d.act === 'edit-job') return editJob();
  if (d.act === 'delete-job') {
    if (!confirm(`Törlöd: ${js.detail.job.name}? A befizetések és a felmérés is törlődik. Nem vonható vissza.`)) return;
    await api(`/api/jobs/${js.detail.job.id}`, { method: 'DELETE' });
    $('#job-edit-dialog').close(); js.detail = null; toast('Munka törölve'); return loadJobs();
  }
}
function editJob() {
  const j = js.detail.job;
  const dlg = $('#job-edit-dialog');
  dlg.querySelector('form').innerHTML = `<div class="card-head"><h2>Adatok</h2><button class="btn sm" type="button" onclick="this.closest('dialog').close()">Mégse</button></div>
    <div class="form2">
      <label class="full">Ügyfél neve<input name="name" required maxlength="120" value="${esc(j.name)}"></label>
      <label>Telefon<input name="phone" type="tel" maxlength="40" value="${esc(j.phone)}"></label>
      <label>Helyszín<input name="location" maxlength="200" value="${esc(j.location)}"></label>
      <label>Honnan jött<select name="source"><option value="">—</option>${js.cfg.sources.map((s) => `<option ${s === j.source ? 'selected' : ''}>${esc(s)}</option>`).join('')}</select></label>
      <label>Ajánló neve<input name="referrer" maxlength="120" value="${esc(j.referrer)}"></label>
      <label>Becsült hossz (m)<input name="est_length_m" type="number" min="0" step="0.5" value="${j.est_length_m ?? ''}"></label>
      <label>Felmérés napja<input name="survey_date" type="date" value="${esc(j.survey_date)}"></label>
      <label class="full">Megjegyzés<textarea name="note" rows="3" maxlength="1000">${esc(j.note)}</textarea></label>
    </div>
    <div class="row-btns"><button class="btn primary" type="submit">Mentés</button><span class="spacer"></span><button class="btn ghost" type="button" data-act="delete-job">Munka törlése</button></div>`;
  dlg.querySelector('[data-act="delete-job"]').onclick = (e) => onClick(e);
  dlg.querySelector('form').onsubmit = async (e) => {
    e.preventDefault();
    js.detail = await api(`/api/jobs/${j.id}`, { method: 'PATCH', body: Object.fromEntries(new FormData(e.target).entries()) });
    dlg.close(); toast('Mentve'); renderJob();
  };
  dlg.showModal();
}
async function onSubmit(e) {
  const f = e.target.closest('form[data-form]');
  if (!f) return;
  e.preventDefault();
  const id = js.detail.job.id;
  const v = Object.fromEntries(new FormData(f).entries());
  if (f.dataset.form === 'next' || f.dataset.form === 'price') {
    js.detail = await api(`/api/jobs/${id}`, { method: 'PATCH', body: v }); toast('Mentve');
  } else if (f.dataset.form === 'pay') {
    js.detail = await api(`/api/jobs/${id}/payments`, { method: 'POST', body: v }); toast('Befizetés rögzítve');
  } else if (f.dataset.form === 'install') {
    await api('/api/tasks', { method: 'POST', body: { day: v.day, kind: 'telepites', job_id: id, planned_qty: v.qty } });
    js.detail = await api(`/api/jobs/${id}`); toast('Telepítési nap a Naptárban');
  }
  renderJob();
}

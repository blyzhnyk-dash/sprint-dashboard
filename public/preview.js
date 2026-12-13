// Preview of the proposed report: read-only, same data as the main report (Firestore), Ukrainian UI.
import { initializeApp } from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js';
import { getAuth, GoogleAuthProvider, signInWithPopup, onAuthStateChanged } from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js';
import { getFirestore, doc, getDoc } from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js';

const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const nf = new Intl.NumberFormat('uk-UA', { maximumFractionDigits: 1 });
const hrs = v => v == null ? '<span class="h na">—</span>' : nf.format(v) + ' год';
const jira = k => k ? `<a class="key" href="https://alliancedigital.atlassian.net/browse/${encodeURIComponent(k)}" target="_blank" rel="noopener">${esc(k)}</a>` : '<span class="key">без ID</span>';
const fmtDate = iso => iso ? new Date(iso).toLocaleDateString('uk-UA', { day: '2-digit', month: '2-digit' }) : '';

// ---- Status groups (proposal) --------------------------------------------------------
const GROUPS = {
  released: { label: 'В релізі', statuses: ['Done', 'Ready for release', 'Ready for pre-release', 'Ready for prod', 'Release', 'On prod'] },
  devdone: { label: 'Розробка готова', statuses: ['Review', 'Ready for testing', 'Testing', 'Ready for deploy', 'In Testing', 'Test on pre-release', 'Testing release', 'Ready for Auto Testing', 'Ready for manual Testing'] },
  progress: { label: 'В роботі', statuses: ['In Progress', 'Developing', 'Requirements testing', 'Analysis', 'Reopen', 'Reopened', 'Implementation', 'Redeveloping', 'Solution design', 'Writing requirements', 'Return'] },
  hold: { label: 'Hold', statuses: ['Hold', 'On hold'] },
  cancel: { label: 'Скасовано', statuses: ['Refusal', 'Cancel', 'Cancelled', 'Canceled'] },
  todo: { label: 'До роботи', statuses: [] },
};
const groupOf = s => Object.keys(GROUPS).find(g => GROUPS[g].statuses.includes(s)) || 'todo';
const chip = s => { const g = groupOf(s); return `<span class="chip g-${g}" title="Статус Jira: ${esc(s)}"><i></i>${esc(GROUPS[g].label)}</span>`; };
const SECTION_UK = { 'Релиз · Must': 'Must', 'Релиз · Should': 'Should', 'Релиз · Could': 'Could', 'Релиз · Задачи PO': 'Задачі PO', 'Релиз · Под вопросом': 'Під питанням', 'План · Story': 'Story', 'План · Технические задачи': 'Технічні задачі' };

// ---- Data ---------------------------------------------------------------------------
const app = initializeApp(window.FIREBASE_CONFIG), auth = getAuth(app), db = getFirestore(app);
let S = null; // snapshot
let rows = []; // enriched rows (records + adHoc), manual edits applied
let view = { tab: 'all', filter: 'all', q: '', open: new Set(), showEarlier: false };

function applyPatch(snap, patch) {
  const p = patch || {};
  const uid = r => 'team:' + r.team + '|' + (r.key ? 'key:' + r.key : 'title:' + r.section + '|' + r.name);
  const out = [];
  const base = [...snap.records.map(r => ({ ...r, _cat: 'records' })), ...snap.adHoc.map(r => ({ ...r, _cat: 'adHoc' })),
    ...(p.additions || []).filter(a => !a.period && a.category !== 'nextPlan' && a.category !== 'nextPlanAdHoc').map(a => ({ ...a, _cat: a.category === 'adHoc' ? 'adHoc' : 'records', _added: true, children: a.children || [] }))];
  for (const r0 of base) {
    const id = r0._manualId || uid(r0);
    if ((p.deleted || []).includes(id)) continue;
    const mod = (p.records || {})[id] || {};
    const r = { ...r0, ...mod, _id: id, _edited: Object.keys(mod).length > 0 };
    if (mod.category === 'adHoc') r._cat = 'adHoc';
    if (mod.category === 'records') r._cat = 'records';
    const cm = (p.children || {})[id] || {}, removed = (p.removedChildren || {})[id] || [];
    r.children = (r0.children || []).filter(c => !removed.includes('child:' + c.key)).map(c => ({ ...c, ...(cm['child:' + c.key] || {}) }))
      .concat(((p.extraChildren || {})[id] || []).map(c => ({ ...c, bucket: c.bucket || 'remaining' })));
    out.push(enrich(r));
  }
  return out;
}

function enrich(r) {
  const leavesAll = r.children?.length ? r.children : [{ key: r.key, status: r.status, jiraEstimate: r.jiraEstimate, bucket: r.reportBucket, inSprint: r.inSprint }];
  const leaves = leavesAll.filter(l => groupOf(l.status) !== 'cancel');
  const cnt = { earlier: 0, released: 0, devdone: 0, progress: 0, hold: 0, todo: 0 };
  for (const l of leaves) { if (l.bucket === 'previous') cnt.earlier++; else cnt[groupOf(l.status)]++; }
  const n = leaves.length || 1;
  const ready = cnt.earlier + cnt.released + cnt.devdone;
  const devReady = leaves.length > 0 && ready === leaves.length;
  const released = leaves.length > 0 && cnt.earlier + cnt.released === leaves.length;
  const started = leaves.some(l => !['todo', 'hold'].includes(groupOf(l.status)) || l.bucket === 'previous');
  // Hours done in this sprint (not earlier).
  const thisSprint = l => l.bucket === 'current' || l.bucket === 'undated_done';
  let doneH = null;
  if (r.children?.length) {
    const withEst = leaves.filter(l => l.jiraEstimate != null);
    // Story with its own estimate: split it by the share of tasks closed in this sprint (as in the main report).
    if (r.jiraEstimate != null && !r.estimateFromChildren) doneH = r.jiraEstimate * leaves.filter(thisSprint).length / n;
    else if (withEst.length) doneH = withEst.filter(thisSprint).reduce((s, l) => s + l.jiraEstimate, 0);
  } else if (r.jiraEstimate != null) doneH = thisSprint(leaves[0] || {}) ? r.jiraEstimate : 0;
  const isRel = !!r.release || String(r.section || '').startsWith('Релиз');
  const earlierOnly = !isRel && leaves.length > 0 && cnt.earlier === leaves.length;
  const risks = [];
  if (isRel && !devReady) { // finished work is not a risk, wherever it sits
    if (r.inSprint === false) risks.push('Не в спринті');
    if (!started) risks.push('Не розпочато');
    if (r.jiraEstimate == null) risks.push('Без оцінки');
    if (cnt.hold) risks.push('Hold');
  }
  return { ...r, leaves, cnt, n: leaves.length, ready, devReady, released, started, doneH, isRel, earlierOnly, risks, adhoc: r._cat === 'adHoc', late: !!r.addedLater };
}

// ---- Rendering helpers ------------------------------------------------------------------
const SEG = ['earlier', 'released', 'devdone', 'progress', 'hold', 'todo'];
function bar(cnt, total) {
  if (!total) return '<div class="bar"></div>';
  return '<div class="bar">' + SEG.filter(k => cnt[k]).map(k => `<span class="b-${k}" style="width:${(cnt[k] / total * 100).toFixed(2)}%"></span>`).join('') + '</div>';
}
const sumCnt = list => list.reduce((a, r) => { for (const k of SEG) a[k] += r.cnt[k]; return a; }, Object.fromEntries(SEG.map(k => [k, 0])));
const legend = () => `<div class="legend">
  <span><i class="b-earlier"></i>Зроблено до спринту</span><span><i class="b-released"></i>В релізі</span><span><i class="b-devdone"></i>Розробка готова</span>
  <span><i class="b-progress"></i>В роботі</span><span><i class="b-hold"></i>Hold</span><span><i class="b-todo"></i>До роботи</span></div>`;

function releaseCell(list) {
  if (!list.length) return '<span class="meta">—</span>';
  const byRow = { earlier: 0, released: list.filter(r => r.released).length, devdone: list.filter(r => r.devReady && !r.released).length, progress: list.filter(r => !r.devReady && r.started).length, hold: 0, todo: list.filter(r => !r.started).length };
  return `<div class="rel">${bar(byRow, list.length)}<div class="nums"><b>${list.filter(r => r.devReady).length}/${list.length}</b> розробка · <b>${list.filter(r => r.released).length}/${list.length}</b> в релізі</div></div>`;
}
function teamStats(team) {
  const tr = rows.filter(r => r.team === team);
  const visible = tr.filter(r => !r.earlierOnly);
  const plan = visible.filter(r => !r.isRel && !r.adhoc);
  const adhoc = visible.filter(r => r.adhoc);
  const est = list => list.reduce((s, r) => s + (r.jiraEstimate || 0), 0);
  const totalH = est(visible);
  const must = tr.filter(r => r.release === 'Must');
  let light = 'gray';
  if (must.length) light = must.some(r => r.risks.includes('Не в спринті') || r.risks.includes('Не розпочато')) ? 'red' : must.every(r => r.devReady) ? 'green' : 'amber';
  return { tr, visible, must, should: tr.filter(r => r.release === 'Should'), could: tr.filter(r => r.release === 'Could'), plan, adhoc,
    adhocH: est(adhoc), totalH, late: visible.filter(r => r.late), risks: visible.filter(r => r.risks.length), light };
}

// ---- Views -------------------------------------------------------------------------------
function renderTabs() {
  const t = S.teamOrder || Object.keys(S.teams);
  $('#tabs').innerHTML = `<button class="tab ${view.tab === 'all' ? 'on' : ''}" data-tab="all">Усі команди</button>` +
    t.map(k => { const st = teamStats(k); return `<button class="tab ${view.tab === k ? 'on' : ''}" data-tab="${k}"><span class="dot l-${st.light}"></span>${esc(S.teams[k])}</button>`; }).join('') +
    `<button class="tab ${view.tab === 'dq' ? 'on' : ''}" data-tab="dq">Якість даних</button>`;
  $('#tabs').querySelectorAll('[data-tab]').forEach(b => b.onclick = () => go(b.dataset.tab));
}
function go(tab) { view = { ...view, tab, filter: 'all', q: '', open: new Set(), showEarlier: false }; location.hash = tab === 'all' ? '' : (tab === 'dq' ? 'dq' : 'team=' + tab); render(); }

function renderOverview() {
  const t = S.teamOrder || Object.keys(S.teams);
  const body = t.map(k => {
    const s = teamStats(k);
    const planCnt = sumCnt(s.plan), planN = s.plan.reduce((n, r) => n + r.n, 0), planReady = s.plan.reduce((n, r) => n + r.ready, 0);
    return `<tr class="click" data-team="${k}">
      <td><span class="light l-${s.light}"></span><b>${esc(S.teams[k])}</b></td>
      <td>${releaseCell(s.must)}</td><td>${releaseCell(s.should)}</td><td>${releaseCell(s.could)}</td>
      <td class="rel">${bar(planCnt, planN)}<div class="nums"><b>${planN ? Math.round(planReady / planN * 100) : 0}%</b> задач розробка готова · ${s.plan.length} рядків</div></td>
      <td><span class="num">${s.adhoc.length}</span><div class="meta">${nf.format(s.adhocH)} год · ${s.totalH ? Math.round(s.adhocH / s.totalH * 100) : 0}% годин</div></td>
      <td><span class="pill-n ${s.late.length ? 'pill-late' : 'pill-zero'}">${s.late.length}</span></td>
      <td><span class="pill-n ${s.risks.length ? 'pill-risk' : 'pill-zero'}">${s.risks.length}</span></td></tr>`;
  }).join('');
  return `<h2>Стан спринту по командах</h2>
  <p class="lead">Головний екран для керівництва: чи встигаємо з релізом ${esc(S.release)} і на що пішов час. Колір біля команди — готовність Must: зелений — уся розробка готова, жовтий — частина ще в роботі, червоний — є Must не в спринті або не розпочаті.</p>
  ${legend()}
  <div class="panel"><table><thead><tr><th>Команда</th><th>Must</th><th>Should</th><th>Could</th><th>План спринту</th><th>Ad-hoc</th><th title="Потрапили в спринт пізніше ніж через добу після старту">Додано під час спринту</th><th>Ризики</th></tr></thead><tbody>${body}</tbody></table></div>
  <div class="explain" style="margin-top:16px"><b>Що тут нового.</b> Дві метрики готовності: «розробка готова» (Review, Ready for testing, Testing, Ready for deploy) і «в релізі» (Done, Ready for release / pre-release / prod). «Додано під час спринту» рахується з історії поля Sprint у Jira — без міток. Ризики рахуються лише для задач релізу.</div>`;
}

function taskRow(r) {
  const open = view.open.has(r._id);
  const tags = [
    ...r.risks.map(x => `<span class="tag t-risk">⚠ ${esc(x)}</span>`),
    r.late ? `<span class="tag t-late" title="Потрапила в спринт ${fmtDate(r.addedLater)}">＋ додано ${fmtDate(r.addedLater)}</span>` : '',
    r.release && r.adhocLabel ? '<span class="tag t-adhoc">ad-hoc</span>' : '',
    r.uncertain ? '<span class="tag t-info">під питанням</span>' : '',
    r.executorTeam ? `<span class="tag t-info">виконує ${esc(r.executorTeam)}</span>` : '',
    r.cnt.earlier && r.cnt.earlier === r.n ? '<span class="tag t-earlier">виконано раніше</span>' : '',
    r._edited || r._added ? '<span class="tag t-info">ручна правка</span>' : '',
    r.note ? `<span class="tag t-info">${esc(r.note)}</span>` : '',
  ].filter(Boolean).join('');
  const kids = r.children?.length;
  const main = `<tr class="task"><td>${kids ? `<button class="exp" data-open="${esc(r._id)}">${open ? '−' : '+'}</button>` : '<span style="display:inline-block;width:30px"></span>'}${jira(r.key)}<span class="name">${esc(r.name)}</span>${tags ? `<div class="tags" style="margin-left:30px">${tags}</div>` : ''}</td>
    <td>${chip(r.status)}</td>
    <td><div class="prog">${bar(r.cnt, r.n)}<span class="lbl">${kids ? r.ready + ' з ' + r.n : ''}</span></div></td>
    <td class="h">${hrs(r.jiraEstimate)}</td><td class="h">${r.doneH == null ? '<span class="na">—</span>' : nf.format(r.doneH) + ' год'}</td></tr>`;
  if (!open || !kids) return main;
  const now = r.children.filter(c => c.bucket !== 'previous'), before = r.children.length - now.length;
  return main + `<tr class="kids"><td colspan="5"><div class="in">${now.map(c => `<div class="kid"><div>${jira(c.key)} ${esc(c.name)}${c.team ? ` <span class="k">· ${esc(c.team)}</span>` : ''}${c.inSprint === false ? ' <span class="k">· поза спринтом</span>' : ''}</div><div>${chip(c.status)}</div><div class="h">${hrs(c.jiraEstimate)}</div></div>`).join('') || '<div class="kid"><div class="k">У цьому спринті задач немає</div></div>'}
    ${before ? `<div class="note-earlier">+${before} задач зроблено до спринту — темно-зелені в смузі, у списку не показані</div>` : ''}</div></td></tr>`;
}

function renderTeam(team) {
  const s = teamStats(team);
  const q = view.q.trim().toLowerCase();
  const pass = r => (view.filter === 'all' || (view.filter === 'risk' && r.risks.length) || (view.filter === 'late' && r.late) || (view.filter === 'adhoc' && r.adhoc)) &&
    (!q || [r.key, r.name, ...(r.children || []).flatMap(c => [c.key, c.name])].join(' ').toLowerCase().includes(q));
  const plans = S.releasePlans?.[team]?.goal;
  const card = (title, list) => `<div class="card"><h4>${title}</h4><div class="big">${list.filter(r => r.devReady).length}<small>/ ${list.length} розробка</small></div>${bar({ earlier: 0, released: list.filter(r => r.released).length, devdone: list.filter(r => r.devReady && !r.released).length, progress: list.filter(r => !r.devReady && r.started).length, hold: 0, todo: list.filter(r => !r.started).length }, list.length || 1)}<div class="sub">${list.filter(r => r.released).length} в релізі</div></div>`;
  const planCnt = sumCnt(s.plan), planN = s.plan.reduce((n, r) => n + r.n, 0), planReady = s.plan.reduce((n, r) => n + r.ready, 0);
  let html = `<h2><span class="light l-${s.light}"></span>${esc(S.teams[team])}</h2>
  <p class="lead">${esc(S.jiraSprints?.[team] || '')} · реліз ${esc(S.release)}${plans?.url ? ` · <a href="${esc(plans.url)}" target="_blank" rel="noopener">${esc(plans.name)} ↗</a>` : ' · план релізу для команди не знайдено'}</p>
  <div class="cards">${card('Must', s.must)}${card('Should', s.should)}${card('Could', s.could)}
   <div class="card"><h4>План спринту</h4><div class="big">${planN ? Math.round(planReady / planN * 100) : 0}%<small>${planReady} з ${planN} задач</small></div>${bar(planCnt, planN)}<div class="sub">${s.plan.length} рядків</div></div>
   <div class="card adhoc"><h4>Ad-hoc</h4><div class="big">${s.adhoc.length}<small>${nf.format(s.adhocH)} год</small></div><div class="sub">${s.totalH ? Math.round(s.adhocH / s.totalH * 100) : 0}% усіх годин спринту</div></div>
   <div class="card late"><h4>Додано під час спринту</h4><div class="big">${s.late.length}<small>з ${s.visible.length}</small></div><div class="sub">потрапили в спринт після старту</div></div>
   <div class="card ${s.risks.length ? 'risk' : ''}"><h4>Ризики релізу</h4><div class="big">${s.risks.length}</div><div class="sub">${[...new Set(s.risks.flatMap(r => r.risks))].join(' · ') || 'немає'}</div></div></div>
  ${legend()}
  <div class="toolbar">${[['all', 'Усі'], ['risk', '⚠ Тільки ризики'], ['late', '＋ Додано під час спринту'], ['adhoc', 'Ad-hoc']].map(([k, l]) => `<button class="fchip ${view.filter === k ? 'on' : ''}" data-filter="${k}">${l}</button>`).join('')}
   <input class="search" id="q" placeholder="Пошук за назвою або ключем Jira" value="${esc(view.q)}"><span class="spacer"></span><button class="btn" id="copyLink">🔗 Посилання на команду</button></div>`;

  const groups = [
    ['Реліз ' + S.release, 'grp', s.visible.filter(r => r.isRel), r => SECTION_UK[r.section] || r.release],
    ['Планові задачі спринту', 'grp', s.plan, r => SECTION_UK[r.section] || r.section],
    ['Позапланова робота / ad-hoc', 'grp adhoc', s.adhoc, () => null],
  ];
  let body = '';
  for (const [title, cls, list, subOf] of groups) {
    const shown = list.filter(pass);
    if (!shown.length) continue;
    body += `<tr class="${cls}"><td colspan="5">${esc(title)} · ${shown.length}</td></tr>`;
    let lastSub = null;
    for (const r of shown) { const sub = subOf(r); if (sub && sub !== lastSub) { body += `<tr class="sub-h"><td colspan="5">${esc(sub)}</td></tr>`; lastSub = sub; } body += taskRow(r); }
  }
  const earlier = s.tr.filter(r => r.earlierOnly && pass(r));
  if (earlier.length) body += `<tr class="grp muted"><td colspan="5"><button class="btn" id="toggleEarlier">${view.showEarlier ? '▾ Сховати' : '▸ Показати'}</button> Зроблено до спринту · ${earlier.length} <span style="text-transform:none;letter-spacing:0;font-weight:500">— не входять у звіт, зберігаються для історії</span></td></tr>` + (view.showEarlier ? earlier.map(taskRow).join('') : '');
  html += `<div class="panel"><table><thead><tr><th style="width:52%">Задача</th><th>Стан</th><th>Прогрес</th><th class="h">Оцінка</th><th class="h">Зроблено в спринті</th></tr></thead><tbody>${body || '<tr><td colspan="5" class="empty">За цим фільтром нічого немає</td></tr>'}</tbody></table></div>`;
  return html;
}

function renderDQ() {
  const t = S.teamOrder || Object.keys(S.teams);
  const off = S.offBoard || [], un = S.unassigned || [];
  const per = t.map(k => {
    const vis = rows.filter(r => r.team === k && !r.earlierOnly);
    const noEst = vis.filter(r => r.jiraEstimate == null);
    const kidsNoEst = vis.reduce((n, r) => n + (r.children || []).filter(c => c.bucket !== 'previous' && c.jiraEstimate == null).length, 0);
    return `<tr><td><b>${esc(S.teams[k])}</b></td><td>${noEst.length}</td><td>${kidsNoEst}</td><td>${off.filter(o => o.team === k).length}</td></tr>`;
  }).join('');
  const list = (title, items, fmt) => items.length ? `<h3>${title} · ${items.length}</h3><div class="panel" style="padding:10px 16px"><ul>${items.map(fmt).join('')}</ul></div>` : '';
  return `<h2>Якість даних Jira</h2><p class="lead">Окремий екран для тімлідів, а не для стейкхолдерів: що треба виправити в Jira, щоб звіт був точним.</p>
  <div class="panel"><table><thead><tr><th>Команда</th><th>Рядки без оцінки</th><th>Задачі без оцінки (у Story)</th><th>Немає на дошці команди</th></tr></thead><tbody>${per}</tbody></table></div>
  ${list('Задачі спринту з порожнім полем Team', un, x => `<li>${jira(x.key)} ${esc(x.name)} · ${esc(x.status)}${x.adhoc ? ' · <b>ad-hoc</b>' : ''}</li>`)}
  ${list('Прибрано зі звіту: немає на дошці своєї команди', off, x => `<li>${esc(S.teams[x.team] || x.team)}: ${jira(x.key)} ${esc(x.name)} · ${esc(x.status)}</li>`)}
  ${list('Попередження синхронізації', S.warnings || [], x => `<li>${esc(x)}</li>`)}`;
}

function render() {
  renderTabs();
  const m = $('#main');
  m.innerHTML = view.tab === 'all' ? renderOverview() : view.tab === 'dq' ? renderDQ() : renderTeam(view.tab);
  m.querySelectorAll('tr[data-team]').forEach(tr => tr.onclick = () => go(tr.dataset.team));
  m.querySelectorAll('[data-filter]').forEach(b => b.onclick = () => { view.filter = b.dataset.filter; render(); });
  m.querySelectorAll('[data-open]').forEach(b => b.onclick = () => { const id = b.dataset.open; view.open.has(id) ? view.open.delete(id) : view.open.add(id); render(); });
  const q = $('#q'); if (q) q.oninput = e => { view.q = e.target.value; const pos = e.target.selectionStart; render(); const n = $('#q'); n.focus(); n.setSelectionRange(pos, pos); };
  const te = $('#toggleEarlier'); if (te) te.onclick = () => { view.showEarlier = !view.showEarlier; render(); };
  const cl = $('#copyLink'); if (cl) cl.onclick = async () => { try { await navigator.clipboard.writeText(location.href); cl.textContent = '✓ Скопійовано'; } catch { cl.textContent = location.href; } };
}

async function boot() {
  const index = (await getDoc(doc(db, 'reports', 'index'))).data() || {};
  const id = index.latest;
  if (!id) throw new Error('Ще немає звітів зі синхронізацією Jira');
  const [snap, rep] = await Promise.all([getDoc(doc(db, 'reports', id, 'jira', 'snapshot')), getDoc(doc(db, 'reports', id))]);
  S = snap.data();
  rows = applyPatch(S, rep.data()?.patch);
  const d = S.sprintDates || {};
  const day = d.start && d.end ? Math.min(Math.max(1, Math.ceil((Date.now() - new Date(d.start)) / 864e5)), Math.ceil((new Date(d.end) - new Date(d.start)) / 864e5)) : null;
  $('#title').textContent = `Sprint ${S.sprint} · реліз ${S.release}`;
  $('#meta').textContent = `${fmtDate(d.start)}–${fmtDate(d.end)}${day ? ` · день ${day} з ${Math.ceil((new Date(d.end) - new Date(d.start)) / 864e5)}` : ''} · Jira оновлено ${new Date(S.generated).toLocaleString('uk-UA', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}`;
  const h = location.hash.slice(1);
  view.tab = h.startsWith('team=') && S.teams[h.slice(5)] ? h.slice(5) : h === 'dq' ? 'dq' : 'all';
  $('#gate').classList.add('hidden'); $('#app').classList.remove('hidden');
  render();
}

$('#signIn').onclick = () => signInWithPopup(auth, new GoogleAuthProvider()).catch(e => { $('#gateMsg').textContent = 'Не вдалося увійти: ' + e.message; });
onAuthStateChanged(auth, async user => {
  if (!user) return;
  $('#gateMsg').textContent = 'Завантажуємо…'; $('#signIn').classList.add('hidden');
  try { await boot(); } catch (e) { $('#gateMsg').textContent = e.code === 'permission-denied' ? 'Немає доступу до звіту.' : 'Помилка: ' + e.message; }
});
window.addEventListener('hashchange', () => { if (!S) return; const h = location.hash.slice(1); const t = h.startsWith('team=') ? h.slice(5) : h === 'dq' ? 'dq' : 'all'; if (t !== view.tab) { view.tab = t; render(); } });

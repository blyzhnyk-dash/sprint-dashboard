// Jira -> Firestore synchronisation. Runs in GitHub Actions (see .github/workflows/sync.yml).
//
// Env: JIRA_EMAIL, JIRA_API_TOKEN, FIREBASE_SERVICE_ACCOUNT (JSON),
//      SPRINT (optional "149"), REQUESTED_BY (optional email), RUN_URL (optional), DRY_RUN=1 (no writes)
import { readFile, writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { Jira } from './lib/jira.mjs';
import { normalize, buildRows, ISSUE_FIELDS, makeHelpers } from './lib/build.mjs';
import { loadReleaseGoals } from './lib/goals.mjs';
import { migrateArchiveEdits, emptyPatch } from './lib/migrate.mjs';

const cfg = JSON.parse(await readFile(new URL('./config.json', import.meta.url), 'utf8'));
const log = (...a) => console.log(...a);
const DRY = process.env.DRY_RUN === '1';
const started = new Date();

let db = null, FieldValue = null;
async function firestore() {
  if (db) return db;
  const admin = await import('firebase-admin');
  const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT || 'null');
  if (!sa) throw new Error('Секрет FIREBASE_SERVICE_ACCOUNT не задано в GitHub.');
  const app = admin.default.initializeApp({ credential: admin.default.credential.cert(sa), projectId: cfg.firebaseProjectId });
  db = admin.default.firestore(app);
  FieldValue = admin.default.firestore.FieldValue;
  return db;
}

async function setSyncState(state) {
  if (DRY) return log('[dry-run] sync state', JSON.stringify(state));
  const d = await firestore();
  await d.doc('reports/index').set({ sync: { ...state, updatedAt: new Date().toISOString() } }, { merge: true });
}

const sprintNumber = (s, pattern) => { const m = new RegExp(pattern).exec(s.name || ''); return m ? Number(m[1]) : null; };
const overlap = (a, b) => {
  if (!a.startDate || !a.endDate || !b.startDate || !b.endDate) return 0;
  return Math.max(0, Math.min(+new Date(a.endDate), +new Date(b.endDate)) - Math.max(+new Date(a.startDate), +new Date(b.startDate)));
};

async function main() {
  const jira = new Jira({ baseUrl: cfg.jiraBaseUrl, email: process.env.JIRA_EMAIL, token: process.env.JIRA_API_TOKEN, log });
  // ---- Sprints -------------------------------------------------------------
  log('1/6 Спринты');
  const main = (await jira.boardSprints(cfg.mainBoard.id)).filter(s => sprintNumber(s, cfg.mainBoard.sprintPattern) != null);
  const web = (await jira.boardSprints(cfg.webBoard.id)).filter(s => sprintNumber(s, cfg.webBoard.sprintPattern) != null);
  const wanted = process.env.SPRINT ? Number(process.env.SPRINT) : null;
  const current = wanted
    ? main.find(s => sprintNumber(s, cfg.mainBoard.sprintPattern) === wanted)
    : main.filter(s => s.state === 'active').sort((a, b) => sprintNumber(b, cfg.mainBoard.sprintPattern) - sprintNumber(a, cfg.mainBoard.sprintPattern))[0];
  if (!current) throw new Error(wanted ? `Спринт All Sprint ${wanted} не знайдено на дошці ${cfg.mainBoard.id}` : 'Немає активного спринту All Sprint');
  const n = sprintNumber(current, cfg.mainBoard.sprintPattern);
  const FINAL = process.env.FINAL === '1';
  const NEW_REPORT = process.env.NEW_REPORT === '1';
  // Closed sprints are locked: only one final refresh right after closing (when the next report is created).
  let frozen = false;
  if (!DRY) { const d0 = await firestore(); frozen = !!(await d0.doc(`reports/sprint-${n}`).get()).data()?.meta?.frozen; }
  if (FINAL) {
    if (current.state !== 'closed') { log(`Sprint ${n} ще активний — фінальне оновлення не потрібне`); return; }
    if (frozen) { log(`Sprint ${n} уже зафіксовано — пропускаю`); return; }
  } else {
    if (frozen || current.state === 'closed') throw new Error(`Sprint ${n} закрито — оновлення з Jira заблоковано, щоб не змінити підсумки спринту`);
    if (NEW_REPORT && current.state !== 'active') throw new Error(`Sprint ${n} ще не розпочато в Jira — новий звіт можна створити після старту спринту`);
  }
  await setSyncState({ state: 'running', startedAt: started.toISOString(), requestedBy: process.env.REQUESTED_BY || null, runUrl: process.env.RUN_URL || null, error: null });
  const next = main.find(s => sprintNumber(s, cfg.mainBoard.sprintPattern) === n + 1) || null;
  const webFor = (s, fallbackAfter) => {
    if (!s) return null;
    const best = web.map(w => [w, overlap(w, s)]).filter(x => x[1] > 0).sort((a, b) => b[1] - a[1])[0];
    if (best) return best[0];
    if (fallbackAfter) return web.filter(w => sprintNumber(w, cfg.webBoard.sprintPattern) > sprintNumber(fallbackAfter, cfg.webBoard.sprintPattern)).sort((a, b) => sprintNumber(a, cfg.webBoard.sprintPattern) - sprintNumber(b, cfg.webBoard.sprintPattern))[0] || null;
    return null;
  };
  const webCurrent = webFor(current);
  const webNext = webFor(next, webCurrent);
  const release = `${cfg.releaseFromSprint.major}.${n + cfg.releaseFromSprint.minorOffset}`;
  const nextRelease = `${cfg.releaseFromSprint.major}.${n + 1 + cfg.releaseFromSprint.minorOffset}`;
  log(`  ${current.name} (${current.state}) → релиз ${release}; следующий: ${next?.name || '—'}; Web: ${webCurrent?.name || '—'} / ${webNext?.name || '—'}`);

  // ---- Issues --------------------------------------------------------------
  log('2/6 Задачи спринтов');
  const fields = [...ISSUE_FIELDS, cfg.fields.team, cfg.fields.sprint, ...Object.values(cfg.fields.storyHours || {})];
  const issues = new Map();
  const add = list => { for (const raw of list) issues.set(raw.key, normalize(raw, cfg)); };
  const sprintIssues = async sprints => {
    const ids = sprints.filter(Boolean).map(s => s.id);
    if (!ids.length) return new Set();
    const list = await jira.searchAll(`sprint in (${ids.join(',')})`, fields);
    add(list);
    return new Set(list.map(i => i.key));
  };
  const curKeys = await sprintIssues([current, webCurrent]);
  const nextKeys = await sprintIssues([next, webNext]);
  log(`  в текущем: ${curKeys.size}, в следующем: ${nextKeys.size}`);

  // ---- Release plans ---------------------------------------------------------
  log('3/6 Планы релизов (Goals)');
  const warnings = [];
  const loadPlans = async (rel, sprintNo) => {
    let plans = new Map();
    try { plans = await loadReleaseGoals(jira, cfg, rel, log); }
    catch (e) { warnings.push(`Не вдалося прочитати цілі релізу ${rel}: ${e.message}`); log('  ! ' + e.message); }
    for (const [teamId, byTeam] of Object.entries(cfg.manualPlans || {})) {
      const manual = byTeam[String(sprintNo)];
      if (!manual) continue;
      const items = Object.entries(manual).flatMap(([category, keys]) => keys.map(key => ({ key, category, note: 'план із config.json', uncertain: false })));
      plans.set(teamId, { goal: { name: `${cfg.teams[teamId].title}: ручний план`, key: null, url: null }, items, warnings: [] });
    }
    for (const [teamId, p] of plans) for (const w of p.warnings || []) warnings.push(`${cfg.teams[teamId].title}: ${w}`);
    return plans;
  };
  const plans = await loadPlans(release, n);
  const nextPlans = next ? await loadPlans(nextRelease, n + 1) : new Map();

  // ---- Referenced issues (parents, children, planned keys outside the sprint) ----
  log('4/6 Связанные задачи');
  for (let pass = 0; pass < 3; pass++) {
    const need = new Set();
    for (const p of [...plans.values(), ...nextPlans.values()]) for (const it of p.items) need.add(it.key);
    for (const i of issues.values()) {
      if (!curKeys.has(i.key) && !nextKeys.has(i.key) && pass > 0) continue;
      for (const k of [...i.ganttParents, ...i.ganttChildren, ...i.subtaskKeys, ...(i.isSubtask && i.parentKey ? [i.parentKey] : [])]) need.add(k);
    }
    // Children of planned/parent rows (one extra level).
    for (const k of [...need]) { const i = issues.get(k); if (i) for (const c of [...i.ganttChildren, ...i.subtaskKeys]) need.add(c); }
    const missing = [...need].filter(k => !issues.has(k));
    if (!missing.length) break;
    add(await jira.byKeys(missing, fields));
    log(`  проход ${pass + 1}: догружено ${missing.length}`);
  }

  // ---- Team boards ----------------------------------------------------------------
  const boardsFor = async (mainS, webS) => {
    const out = new Map();
    if (!cfg.scope?.requireTeamBoard) return out;
    for (const t of cfg.teamOrder) {
      const b = cfg.teams[t].boardId, s = cfg.teams[t].board === 'web' ? webS : mainS;
      if (!b || !s) continue;
      try { out.set(t, await jira.boardIssueKeys(b, `sprint = ${s.id}`)); }
      catch (e) { warnings.push(`Дошка ${cfg.teams[t].title} (${b}) недоступна, фільтр за дошкою для команди не застосовано: ${e.message}`); }
    }
    return out;
  };
  const curBoards = await boardsFor(current, webCurrent);
  const nextBoards = next ? await boardsFor(next, webNext) : new Map();
  log('  на досках команд: ' + [...curBoards].map(([t, s]) => `${t} ${s.size}`).join(', '));

  // ---- Status history ----------------------------------------------------------
  log('5/6 История статусов');
  const H = makeHelpers(cfg);
  const doneIssues = [...issues.values()].filter(H.isDone);
  // Status history of done issues (completion date) and, from the "untouched" rule's sprint on, of all issues.
  const history = await jira.statusHistory(n >= (cfg.untouched?.fromSprint ?? Infinity) ? [...issues.values()] : doneIssues);
  // When sprint issues entered the current sprint (for "додано під час спринту").
  let addedAt = new Map();
  try {
    const created = new Map([...issues.values()].map(i => [i.key, i.created]));
    const main = await jira.sprintAddedAt([...curKeys].map(k => issues.get(k)).filter(Boolean), cfg.fields.sprint, current.id, created);
    const webAdded = webCurrent ? await jira.sprintAddedAt([...curKeys].map(k => issues.get(k)).filter(i => i && i.sprints.some(s => s.id === webCurrent.id)), cfg.fields.sprint, webCurrent.id, created) : new Map();
    addedAt = new Map([...main, ...webAdded]);
    log(`  дата попадания в спринт: ${addedAt.size} задач`);
  } catch (e) { warnings.push('Не вдалося визначити, коли задачі потрапили в спринт: ' + e.message); }
  log(`  история для ${history.size} из ${doneIssues.length} завершённых задач`);

  // ---- Build ----------------------------------------------------------------------
  log('6/6 Сборка отчёта');
  const startOf = (mainS, webS) => new Map(cfg.teamOrder.map(t => [t, (cfg.teams[t].board === 'web' ? webS?.startDate : mainS?.startDate) || null]));
  const endOf = (mainS, webS) => new Map(cfg.teamOrder.map(t => [t, (cfg.teams[t].board === 'web' ? (webS?.completeDate || webS?.endDate) : (mainS?.completeDate || mainS?.endDate)) || null]));
  const cur = buildRows(cfg, { issues, sprintKeys: curKeys, plans, history, period: 'current', sprintStart: startOf(current, webCurrent), sprintEnd: endOf(current, webCurrent), sprintNo: n, boardKeys: curBoards, addedAt });
  const nxt = next ? buildRows(cfg, { issues, sprintKeys: nextKeys, plans: nextPlans, history, period: 'next', sprintStart: startOf(next, webNext), boardKeys: nextBoards }) : { records: [], adHoc: [], unassigned: [], offBoard: [], warnings: [] };
  warnings.push(...cur.warnings, ...nxt.warnings.map(w => 'наст. спринт: ' + w));

  const teamSprint = (mainS, webS) => Object.fromEntries(cfg.teamOrder.map(t => [t, (cfg.teams[t].board === 'web' ? webS?.name : mainS?.name) || '—']));
  const planMeta = p => Object.fromEntries([...p].map(([t, x]) => [t, { goal: x.goal, count: x.items.length }]));
  const generated = new Date().toISOString();
  const snapshot = {
    format: 'sprint-report-v2',
    generated,
    sprint: n,
    sprintState: current.state,
    release,
    nextSprint: next ? n + 1 : null,
    nextRelease: next ? nextRelease : null,
    teams: Object.fromEntries(cfg.teamOrder.map(t => [t, cfg.teams[t].title])),
    teamOrder: cfg.teamOrder,
    rules: { completed: cfg.doneStatuses, adHoc: cfg.adHocLabels, cancelled: cfg.cancelStatuses },
    jiraSprints: teamSprint(current, webCurrent),
    nextJiraSprints: teamSprint(next, webNext),
    sprintDates: { start: current.startDate || null, end: current.endDate || null, nextStart: next?.startDate || null, nextEnd: next?.endDate || null },
    releasePlans: planMeta(plans),
    nextReleasePlans: planMeta(nextPlans),
    records: cur.records,
    adHoc: cur.adHoc,
    nextPlan: [...nxt.records, ...nxt.adHoc.map(r => ({ ...r, category: 'nextPlanAdHoc' }))],
    unassigned: cur.unassigned,
    offBoard: cur.offBoard,
    warnings,
    stats: { jiraCalls: jira.calls, issues: issues.size },
  };
  const size = Buffer.byteLength(JSON.stringify(snapshot));
  const adhocOff = cur.adHoc.filter(r => curBoards.get(r.team) && !curBoards.get(r.team).has(r.key)).length;
  log(`  убрано (нет на доске команды): ${cur.offBoard.length}; ad-hoc не на доске (оставлены): ${adhocOff}`);
  log(`  не взято в роботу (сховано у звіті): ${cur.records.filter(r => r.untouched).length}`);
  log(`  строк: ${cur.records.length} + ad-hoc ${cur.adHoc.length}; план следующего: ${snapshot.nextPlan.length}; без команды: ${cur.unassigned.length}; предупреждений: ${warnings.length}; размер ${Math.round(size / 1024)} КБ`);
  for (const t of cfg.teamOrder) {
    const r = cur.records.filter(x => x.team === t), a = cur.adHoc.filter(x => x.team === t);
    log(`   ${cfg.teams[t].title.padEnd(18)} релиз ${r.filter(x => x.release).length}, план ${r.filter(x => !x.release).length}, ad-hoc ${a.length}`);
  }
  // Firestore documents are limited to 1 MiB: store the snapshot gzip-compressed (base64), split into parts if needed.
  const packed = gzipSync(Buffer.from(JSON.stringify(snapshot))).toString('base64');
  const PART = 900_000;
  const parts = [];
  for (let i = 0; i < packed.length; i += PART) parts.push(packed.slice(i, i + PART));
  log(`  стиснутий знімок: ${Math.round(packed.length / 1024)} КБ, частин: ${parts.length}`);

  const reportId = `sprint-${n}`;
  if (DRY) {
    await writeFile('snapshot.json', JSON.stringify(snapshot, null, 2));
    log('[dry-run] snapshot.json записан, Firestore не изменён');
    return;
  }

  // ---- Write -------------------------------------------------------------------------
  const d = await firestore();
  const ref = d.doc(`reports/${reportId}`);
  const before = await ref.get();
  const exists = before.exists;
  // Safety copy of colleagues' edits before anything is written.
  if (exists && before.data().patch) {
    await d.doc(`reports/${reportId}/backups/${generated.replace(/[:.]/g, '-')}`).set({ at: generated, reason: 'перед синхронізацією', revision: before.data().revision || 0, patch: before.data().patch });
    const pt = before.data().patch;
    log(`  резервна копія правок збережена: ревізія ${before.data().revision || 0}, правок рядків ${Object.keys(pt.records || {}).length}, дочірніх ${Object.keys(pt.children || {}).length}, доданих ${(pt.additions || []).length}, прихованих ${(pt.deleted || []).length}, історія ${(pt.history || []).length}`);
  }
  const snapRef = d.doc(`reports/${reportId}/jira/snapshot`);
  const oldParts = exists ? ((await snapRef.get()).data()?.parts || 1) : 0;
  await snapRef.set({ encoding: 'gzip-base64', parts: parts.length, generated, data: parts[0] });
  for (let i = 1; i < parts.length; i++) await d.doc(`reports/${reportId}/jira/snapshot-${i}`).set({ data: parts[i] });
  for (let i = parts.length; i < oldParts; i++) await d.doc(`reports/${reportId}/jira/snapshot-${i}`).delete();
  let migration = null;
  const remigrate = exists && process.env.REMIGRATE === '1' && (before.data().revision || 0) === 0;
  if (remigrate) log('  Повторный перенос правок: в новом отчёте ещё нет ручных изменений');
  if (!exists || remigrate) {
    let patch = emptyPatch(generated);
    let source = null, opts = null;
    if (n === 149) {
      source = await d.doc('reports/current').get();
      opts = { fromSprint: '149' };
    } else {
      // Plan edits made for this sprint inside the previous sprint's report ("наступний спринт" view).
      source = await d.doc(`reports/sprint-${n - 1}`).get();
      opts = { prefix: 'next|', periodTag: 'next', sprintLabel: `Sprint ${n}`, sourceTitle: `плану на Sprint ${n} у звіті Sprint ${n - 1}` };
    }
    if (source?.exists && source.data().patch) {
      const res = migrateArchiveEdits(source.data().patch, snapshot, opts);
      patch = res.patch;
      migration = res.report;
      log(`  Перенос правок: перенесено ${migration.moved.length}, слито с Jira ${migration.merged.length}, оставлено ручными ${migration.keptManual.length}, не перенесено ${migration.dropped.length}, совпало с Jira ${migration.redundant.length}`);
      await d.doc(`reports/${reportId}/jira/migration`).set({ at: generated, from: source.ref.path, ...migration });
    }
    await ref.set({ patch, revision: 0, ...(exists ? {} : { createdAt: FieldValue.serverTimestamp() }), updatedAt: FieldValue.serverTimestamp(), updatedBy: 'синхронизация' }, { merge: true });
  }
  const title = `Sprint ${n} · реліз ${release}`;
  await ref.set({ meta: { title, sprint: n, release, snapshotGenerated: generated, warnings: warnings.length, ...(FINAL ? { frozen: true, frozenAt: generated } : {}) } }, { merge: true });
  if (FINAL) log(`  Sprint ${n} зафіксовано: подальші оновлення з Jira заблоковано`);

  const indexRef = d.doc('reports/index');
  const index = (await indexRef.get()).data() || {};
  const list = (index.reports || []).filter(r => r.id !== reportId && r.id !== 'current');
  list.push({ id: reportId, title, sprint: n, release, generated });
  list.sort((a, b) => b.sprint - a.sprint);
  list.push({ id: 'current', title: 'Архів: Sprint 148 → 149 (знімок 30.11)', sprint: 148, archive: true });
  await indexRef.set({ reports: list, latest: reportId }, { merge: true });
  await setSyncState({
    state: 'ok', startedAt: started.toISOString(), finishedAt: new Date().toISOString(), report: reportId,
    requestedBy: process.env.REQUESTED_BY || null, runUrl: process.env.RUN_URL || null, error: null,
    summary: { rows: cur.records.length, adHoc: cur.adHoc.length, next: snapshot.nextPlan.length, warnings: warnings.length, migrated: migration ? migration.moved.length : null },
    lastSuccessAt: new Date().toISOString(),
  });
  log(`Готово: reports/${reportId}`);
}

main().catch(async e => {
  console.error('ОШИБКА:', e.stack || e.message);
  try {
    await setSyncState({ state: 'error', finishedAt: new Date().toISOString(), error: String(e.message).slice(0, 500), requestedBy: process.env.REQUESTED_BY || null, runUrl: process.env.RUN_URL || null });
  } catch (e2) { console.error('Не удалось записать статус ошибки:', e2.message); }
  process.exit(1);
});

// One-time transfer of colleagues' manual edits from the archive report
// (reports/current, "Sprint 148 -> 149" snapshot of 30.11) into the new Sprint 149 report.
// Only Sprint 149 edits move (uids "next149|…"); Sprint 148 results stay in the archive.

const uid = r => 'team:' + r.team + '|key:' + r.key;

export function emptyPatch(generated) {
  return { format: 'all-teams-sprint-report-edits', version: 1, baseGenerated: generated, savedAt: null,
    records: {}, children: {}, additions: [], extraChildren: {}, removedChildren: {}, deleted: [], orders: {}, history: [] };
}

/**
 * @param oldPatch patch of reports/current
 * @param snapshot new v2 snapshot (records + adHoc)
 * @returns {patch, report}
 */
export function migrateArchiveEdits(oldPatch, snapshot, { fromSprint = '149', prefix = `next${fromSprint}|`, periodTag = fromSprint, sourceTitle = 'архіву «Sprint 148 → 149 (знімок 30.11)»', sprintLabel = `Sprint ${fromSprint}` } = {}) {
  const patch = emptyPatch(snapshot.generated);
  const report = { moved: [], merged: [], keptManual: [], dropped: [], redundant: [] };
  const rows = [...snapshot.records, ...snapshot.adHoc];
  const byKey = new Map(rows.map(r => [r.key, r]));
  const keyFromOld = id => (id.match(/\|key:([^|]+)$/) || [])[1] || null;
  const newIdFor = oldId => {
    if (!oldId.startsWith(prefix)) return null;
    const key = keyFromOld(oldId);
    const row = key && byKey.get(key);
    return row ? uid(row) : null;
  };
  const isNext = id => id.startsWith(prefix);

  // Field overrides on rows.
  for (const [oldId, mod] of Object.entries(oldPatch.records || {})) {
    if (!isNext(oldId)) continue;
    const id = newIdFor(oldId);
    if (!id) { report.dropped.push({ id: oldId, why: `задачи нет в ${sprintLabel} по данным Jira` }); continue; }
    const row = byKey.get(keyFromOld(oldId));
    const out = {};
    if (mod.name != null && mod.name !== row.name) out.name = mod.name;
    if (mod.status != null && mod.status !== row.status) out.status = mod.status;
    const est = mod.planned !== undefined ? mod.planned : mod.jiraEstimate;
    if (est !== undefined && est !== row.jiraEstimate) out.jiraEstimate = est;
    if (mod.note) out.note = mod.note;
    if (mod.reportBucket && mod.reportBucket !== row.reportBucket && out.status) out.reportBucket = mod.reportBucket;
    if (mod.category === 'nextPlanAdHoc' && !row.release) out.category = 'adHoc';
    if (Object.keys(out).length) { patch.records[id] = out; report.moved.push({ key: row.key, team: row.team, fields: Object.keys(out) }); }
    else report.redundant.push({ key: row.key, why: 'значения совпадают с текущей Jira' });
  }

  // Child overrides / removals / extra children.
  for (const [oldParent, kids] of Object.entries(oldPatch.children || {})) {
    const id = newIdFor(oldParent);
    if (!id) { if (isNext(oldParent)) report.dropped.push({ id: oldParent, why: `родительской Story нет в ${sprintLabel}` }); continue; }
    const row = byKey.get(keyFromOld(oldParent));
    for (const [childId, mod] of Object.entries(kids || {})) {
      const ck = childId.replace(/^child:/, '');
      const child = row.children.find(c => c.key === ck);
      if (!child) { report.dropped.push({ id: oldParent + ' / ' + childId, why: 'дочерней задачи нет в Story по данным Jira' }); continue; }
      const out = {};
      if (mod.status != null && mod.status !== child.status) out.status = mod.status;
      if (mod.name != null && mod.name !== child.name) out.name = mod.name;
      const est = mod.planned !== undefined ? mod.planned : mod.jiraEstimate;
      if (est !== undefined && est !== child.jiraEstimate) out.jiraEstimate = est;
      if (mod.note) out.note = mod.note;
      if (out.status && mod.bucket) out.bucket = mod.bucket;
      if (Object.keys(out).length) { (patch.children[id] ??= {})[childId] = out; report.moved.push({ key: row.key + ' / ' + ck, team: row.team, fields: Object.keys(out) }); }
      else report.redundant.push({ key: row.key + ' / ' + ck, why: 'значения совпадают с текущей Jira' });
    }
  }
  for (const [oldParent, list] of Object.entries(oldPatch.removedChildren || {})) {
    const id = newIdFor(oldParent);
    if (id && list?.length) patch.removedChildren[id] = [...list];
  }
  for (const [oldParent, list] of Object.entries(oldPatch.extraChildren || {})) {
    const id = newIdFor(oldParent);
    if (!id) continue;
    const row = byKey.get(keyFromOld(oldParent));
    const extra = (list || []).filter(c => !(c.key && row.children.some(k => k.key === c.key)));
    if (extra.length) patch.extraChildren[id] = extra.map(c => ({ ...c, in149: undefined, in148: undefined }));
  }

  // Rows removed from the report.
  for (const oldId of oldPatch.deleted || []) {
    if (!isNext(oldId)) continue;
    const id = newIdFor(oldId);
    if (id) { patch.deleted.push(id); report.moved.push({ key: keyFromOld(oldId), what: 'скрыта из отчёта' }); }
  }

  // Manually added rows.
  for (const add of oldPatch.additions || []) {
    const forNext = add.period === periodTag || ['nextPlan', 'nextPlanAdHoc'].includes(add.category);
    if (!forNext) continue;
    const row = add.key && byKey.get(add.key);
    if (row) {
      // Keep the colleague's planned estimate / note on the Jira row instead of a duplicate.
      const out = {};
      const est = add.planned ?? add.jiraEstimate;
      if (est != null && est !== row.jiraEstimate) out.jiraEstimate = est;
      if (add.note) out.note = add.note;
      if (Object.keys(out).length) patch.records[uid(row)] = { ...(patch.records[uid(row)] || {}), ...out };
      report.merged.push({ key: add.key, team: row.team, why: 'теперь приходит из Jira — дубликат не создаётся', kept: Object.keys(out) });
      continue;
    }
    const copy = { ...add };
    delete copy.period; delete copy.in149; delete copy.in148; delete copy.snapshot;
    copy.category = add.category === 'nextPlanAdHoc' ? 'adHoc' : 'records';
    copy.section = add.kind === 'story' ? 'План · Story' : 'План · Технические задачи';
    copy.jiraEstimate = add.planned ?? add.jiraEstimate ?? null;
    delete copy.planned;
    copy.jiraSprint = snapshot.jiraSprints?.[add.team] || copy.jiraSprint;
    patch.additions.push(copy);
    report.keptManual.push({ key: add.key || null, name: add.name, team: add.team });
  }

  // Manual ordering of plan rows and of children inside plan stories.
  const catMap = { nextPlan: 'records', nextPlanAdHoc: 'adHoc' };
  for (const [g, ids] of Object.entries(oldPatch.orders || {})) {
    if (g.startsWith('children\u0001')) {
      const id = newIdFor(g.slice('children\u0001'.length));
      if (id) patch.orders['children\u0001' + id] = [...ids];
      continue;
    }
    const [cat, ...rest] = g.split('\u0001');
    if (!catMap[cat]) continue;
    const mapped = ids.map(i => newIdFor(i) || (i.startsWith(prefix) ? null : i)).filter(Boolean);
    if (mapped.length) patch.orders[[catMap[cat], ...rest].join('\u0001')] = mapped;
  }

  patch.history.push({
    at: new Date().toISOString(),
    by: 'синхронізація',
    action: 'migrate',
    target: `Перенесення правок з ${sourceTitle}`,
    before: null,
    after: { moved: report.moved.length, merged: report.merged.length, keptManual: report.keptManual.length, dropped: report.dropped.length, redundant: report.redundant.length },
  });
  return { patch, report };
}

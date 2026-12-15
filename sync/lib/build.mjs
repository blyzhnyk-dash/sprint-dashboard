// Turns raw Jira issues + release plans into report rows the dashboard renders.

export const ISSUE_FIELDS = [
  'summary', 'status', 'issuetype', 'labels', 'parent', 'issuelinks', 'subtasks',
  'timetracking', 'fixVersions', 'created',
];

export const SECTION = {
  Must: 'Релиз · Must',
  Should: 'Релиз · Should',
  Could: 'Релиз · Could',
  PO: 'Релиз · Задачи PO',
  Unclear: 'Релиз · Под вопросом',
  story: 'План · Story',
  tech: 'План · Технические задачи',
};
export const SECTION_ORDER = [SECTION.Must, SECTION.Should, SECTION.Could, SECTION.PO, SECTION.Unclear, SECTION.story, SECTION.tech];

/** Raw Jira issue -> compact normalized object. */
export function normalize(raw, cfg) {
  const f = raw.fields || {};
  const team = f[cfg.fields.team];
  const sprints = (f[cfg.fields.sprint] || []).map(s => ({ id: s.id, name: s.name, state: s.state }));
  const ganttParents = [], ganttChildren = [];
  for (const l of f.issuelinks || []) {
    if (l.type?.name !== cfg.hierarchyLinkType) continue;
    if (l.inwardIssue) ganttChildren.push(l.inwardIssue.key); // "<this> is parent of <inward>"
    if (l.outwardIssue) ganttParents.push(l.outwardIssue.key); // "<this> is child of <outward>"
  }
  const secs = f.timetracking?.originalEstimateSeconds;
  // Story plan hours agreed at grooming: sum of the per-platform hour fields (Back-End, Front-End, iOS, Android).
  const hourVals = Object.values(cfg.fields.storyHours || {}).map(id => f[id]).filter(v => typeof v === 'number' && Number.isFinite(v));
  const devHours = hourVals.length && hourVals.some(v => v > 0) ? hourVals.reduce((a, b) => a + b, 0) : null;
  return {
    key: raw.key,
    id: raw.id,
    name: f.summary || raw.key,
    status: f.status?.name || '—',
    type: f.issuetype?.name || 'Task',
    isSubtask: !!f.issuetype?.subtask,
    labels: f.labels || [],
    jiraTeamId: team?.id || (typeof team === 'string' ? team : null),
    jiraTeamName: team?.name || null,
    estimate: Number.isFinite(secs) ? Math.round(secs / 36) / 100 : null,
    devHours,
    sprints,
    parentKey: f.parent?.key || null,
    subtaskKeys: (f.subtasks || []).map(s => s.key),
    ganttParents,
    ganttChildren,
    fixVersions: (f.fixVersions || []).map(v => v.name),
    created: f.created || null,
  };
}

export function makeHelpers(cfg) {
  const DONE = new Set(cfg.doneStatuses);
  const CANCEL = new Set(cfg.cancelStatuses);
  const ADHOC = new Set(cfg.adHocLabels.map(s => s.toLowerCase()));
  const STORY = new Set(cfg.storyIssueTypes);
  const teamByJiraId = new Map(Object.entries(cfg.teams).map(([id, t]) => [t.jiraTeamId, id]));
  return {
    DONE, CANCEL,
    isDone: i => DONE.has(i.status),
    isAdHoc: i => i.labels.some(l => ADHOC.has(l.toLowerCase())),
    isStory: i => STORY.has(i.type),
    teamOf: i => (i && teamByJiraId.get(i.jiraTeamId)) || null,
  };
}

/** When did the issue last move into a "done" status? */
export function completedAt(history, DONE) {
  let at = null;
  for (const h of history || []) if (DONE.has(h.to) && !DONE.has(h.from)) at = h.at;
  return at;
}

/**
 * Build rows for one sprint.
 * @param ctx.issues Map key -> normalized issue (sprint issues + everything referenced)
 * @param ctx.sprintKeys Set of keys that belong to this sprint (any team)
 * @param ctx.sprintStart Map teamId -> ISO start of that team's sprint
 * @param ctx.plans Map teamId -> {items:[{key,category,note,uncertain}]}
 * @param ctx.history Map key -> status transitions
 * @param ctx.period 'current' | 'next'
 */
export function buildRows(cfg, ctx) {
  const H = makeHelpers(cfg);
  const { issues, sprintKeys, plans, history, period } = ctx;
  const warnings = [];
  const hard = cfg.scope?.alwaysExclude || {};
  const hardProjects = new Set(hard.projects || []), hardTypes = new Set(hard.issueTypes || []);
  // Not development work: never shown anywhere (rows, release plan, children, ad-hoc).
  const isHidden = i => !!i && (hardProjects.has(i.key.split('-')[0]) || hardTypes.has(i.type));
  const get = k => { const i = issues.get(k); return isHidden(i) ? undefined : i; };

  // 1. Which top-level row does every sprint issue roll up into?
  const topOf = key => {
    let cur = get(key), guard = 0;
    while (cur && guard++ < 3) {
      if (H.isAdHoc(cur)) break; // ad-hoc work is always its own row
      if (cur.isSubtask && cur.parentKey && get(cur.parentKey)) { cur = get(cur.parentKey); continue; }
      const p = cur.ganttParents.map(get).find(Boolean);
      if (p && !(H.isStory(cur))) { cur = p; continue; }
      break;
    }
    return cur?.key || key;
  };

  const rowsByKey = new Map(); // topKey -> {top, teamId}
  for (const k of sprintKeys) {
    const i = get(k);
    if (!i) continue;
    const topKey = topOf(k);
    if (!rowsByKey.has(topKey)) rowsByKey.set(topKey, { topKey, viaChildren: [] });
    if (topKey !== k) rowsByKey.get(topKey).viaChildren.push(k);
  }

  // 2. Release plan: planned keys always get their own row in the planning team.
  const planByKey = new Map();
  for (const [teamId, plan] of plans) for (const it of plan.items || []) {
    if (planByKey.has(it.key)) { warnings.push(`${it.key} є в плані двох команд (${planByKey.get(it.key).teamId}, ${teamId})`); continue; }
    planByKey.set(it.key, { ...it, teamId });
  }
  for (const key of planByKey.keys()) {
    if (isHidden(issues.get(key))) continue;
    if (!get(key)) { warnings.push(`${key} з плану релізу не знайдено в Jira або немає доступу`); continue; }
    if (!rowsByKey.has(key)) rowsByKey.set(key, { topKey: key, viaChildren: [] });
  }

  const childKeysInRows = new Set();
  // "Додано під час спринту": every sprint item of the row entered the sprint more than a day after it started.
  const addedAt = ctx.addedAt || new Map();
  const addedInfo = (top, kids, start) => {
    if (!start || !addedAt.size) return {};
    const members = [top.key, ...kids.filter(k => k.inSprint !== false).map(k => k.key)].filter(k => sprintKeys.has(k) && addedAt.has(k));
    if (!members.length) return {};
    const first = members.map(k => addedAt.get(k)).sort()[0];
    return new Date(first) - new Date(start) > 24 * 3600e3 ? { addedLater: first } : {};
  };
  // Report scope filters (config.scope). Release-plan items are always shown.
  const scope = cfg.scope || {};
  const exTypes = new Set(scope.excludeIssueTypes || []), exProjects = new Set(scope.excludeProjects || []);
  const excluded = (top, row) => !H.isAdHoc(top) && (
    exTypes.has(top.type) || exProjects.has(top.key.split('-')[0]) ||
    (scope.hideDoneBeforeSprint && row.reportBucket === 'previous' && row.children.every(c => c.bucket === 'previous' || c.bucket === 'excluded')));
  const childrenOf = top => {
    // Stories (and planned keys) are rows of their own, never children of an epic/story.
    const list = [...new Set([...top.ganttChildren, ...top.subtaskKeys])].filter(k => get(k) && !planByKey.has(k) && !H.isStory(get(k)) && !H.isAdHoc(get(k)));
    return list;
  };

  // 2b. A task with several parents is shown once: release beats plan (Must > Should > Could > PO),
  //     story beats loose task, then the first parent by key.
  const RANK = { Must: 0, Should: 1, Could: 2, PO: 3, Unclear: 4 };
  const rank = topKey => { const p = planByKey.get(topKey), t = get(topKey); return (p ? RANK[p.category] ?? 4 : 10) + (t && H.isStory(t) ? 0 : 0.5); };
  const childOwner = new Map();
  const tops = [...rowsByKey.keys()].filter(get).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b, 'en', { numeric: true }));
  for (const k of tops) for (const c of childrenOf(get(k))) if (!childOwner.has(c)) childOwner.set(c, k);

  // 3. Materialize rows.
  const records = [], adHoc = [], unassigned = [], offBoard = [];
  const boardKeys = ctx.boardKeys || new Map();
  for (const { topKey } of rowsByKey.values()) {
    if (childKeysInRows.has(topKey) && !planByKey.has(topKey)) continue;
    const top = get(topKey);
    if (!top) continue;
    const plan = planByKey.get(topKey);
    const childKeys = childrenOf(top).filter(k => childOwner.get(k) === top.key);
    const children = childKeys.map(k => get(k));
    const ownTeam = H.teamOf(top) || children.map(H.teamOf).find(Boolean) || null;
    const teamId = plan?.teamId || ownTeam;
    if (!teamId) {
      // Work of other teams (bigdata, integration…) is not ours; only an empty Team field is a gap.
      const anyTeam = top.jiraTeamId || children.some(c => c.jiraTeamId);
      if (!anyTeam && sprintKeys.has(top.key)) unassigned.push({ key: top.key, name: top.name, status: top.status, adhoc: H.isAdHoc(top) });
      continue;
    }
    const start = ctx.sprintStart.get(teamId);
    const bucketOf = i => {
      if (H.CANCEL.has(i.status)) return 'excluded';
      if (!H.isDone(i)) return 'remaining';
      const at = completedAt(history.get(i.key), H.DONE);
      if (!at) return 'undated_done';
      return start && new Date(at) < new Date(start) ? 'previous' : 'current';
    };
    const kids = children.map(c => ({
      key: c.key,
      name: c.name.length > 140 ? c.name.slice(0, 137) + '…' : c.name,
      status: c.status,
      jiraEstimate: c.estimate,
      bucket: bucketOf(c),
      ...(sprintKeys.has(c.key) ? {} : { inSprint: false }),
      ...(H.teamOf(c) && H.teamOf(c) !== teamId ? { team: cfg.teams[H.teamOf(c)]?.title || c.jiraTeamName } : (c.jiraTeamName && !H.teamOf(c) ? { team: c.jiraTeamName } : {})),
    }));
    for (const k of childKeys) childKeysInRows.add(k);

    const sumKids = kids.filter(k => !H.CANCEL.has(k.status)).reduce((n, k) => (k.jiraEstimate == null ? n : (n ?? 0) + k.jiraEstimate), null);
    const story = H.isStory(top) || kids.length > 0;
    const fromDevHours = H.isStory(top) && top.devHours != null;
    const estimate = fromDevHours ? top.devHours : (top.estimate ?? (story ? sumKids : null));
    const section = plan ? SECTION[plan.category] || SECTION.Unclear : (story && H.isStory(top) ? SECTION.story : SECTION.tech);
    const row = {
      team: teamId,
      section,
      key: top.key,
      name: top.name,
      status: top.status,
      issueType: top.type,
      kind: H.isStory(top) ? 'story' : kids.length ? 'group' : 'task',
      jiraEstimate: estimate,
      ...(fromDevHours ? { estimateSource: 'devHours', ...(top.estimate != null ? { jiraOriginalEstimate: top.estimate } : {}) } : (top.estimate == null && estimate != null ? { estimateFromChildren: true } : {})),
      children: kids,
      reportBucket: bucketOf(top),
      ...addedInfo(top, kids, start),
      progressScope: 'full-linked',
      ...(sprintKeys.has(top.key) || kids.some(k => k.inSprint !== false) ? {} : { inSprint: false }),
      ...(H.isAdHoc(top) ? { adhocLabel: true } : {}),
      ...(plan ? { release: plan.category, ...(plan.note ? { note: plan.note } : {}), ...(plan.uncertain ? { uncertain: true } : {}) } : {}),
      ...(ownTeam && ownTeam !== teamId ? { executorTeam: cfg.teams[ownTeam]?.title || top.jiraTeamName } : {}),
      ...(!ownTeam && top.jiraTeamName && plan ? { executorTeam: top.jiraTeamName } : {}),
      ...(period === 'next' ? { period: 'next', planned: estimate } : {}),
    };
    if (!plan && excluded(top, row)) continue;
    // Only work that is on the team's own board (not just on the shared All Board).
    const board = boardKeys.get(teamId);
    if (!plan && !H.isAdHoc(top) && board && !board.has(top.key) && !kids.some(k => k.inSprint !== false && board.has(k.key))) {
      offBoard.push({ team: teamId, key: top.key, name: top.name, status: top.status });
      continue;
    }
    // Planned but never started: no status change of the task or its children during the sprint.
    if (period === 'current' && !plan && !H.isAdHoc(top) && ctx.sprintNo >= (cfg.untouched?.fromSprint ?? Infinity)) {
      const from = start ? +new Date(start) : null, endAt = ctx.sprintEnd?.get(teamId), to = endAt ? Math.min(+new Date(endAt), Date.now()) : Date.now();
      const moved = i => (history.get(i.key) || []).some(h => { const t = +new Date(h.at); return (from == null || t >= from) && t <= to; });
      const all = [top, ...kids.map(k => issues.get(k.key)).filter(Boolean)];
      if (!all.some(H.isDone) && !all.some(moved)) row.untouched = true;
    }
    if (!plan && H.isAdHoc(top)) adHoc.push(row); else records.push(row);
  }

  // Rows that were swallowed as children of another row are dropped (no double count).
  const keep = r => !childKeysInRows.has(r.key) || planByKey.has(r.key);
  const sortRows = list => list.filter(keep).sort((a, b) =>
    cfg.teamOrder.indexOf(a.team) - cfg.teamOrder.indexOf(b.team) ||
    SECTION_ORDER.indexOf(a.section) - SECTION_ORDER.indexOf(b.section) ||
    (a.release ? planOrder(planByKey, a.key) - planOrder(planByKey, b.key) : 0) ||
    a.key.localeCompare(b.key, 'en', { numeric: true }));
  return { records: sortRows(records), adHoc: sortRows(adHoc), unassigned, offBoard: offBoard.filter(r => !childKeysInRows.has(r.key)), warnings };
}

function planOrder(planByKey, key) {
  let i = 0;
  for (const k of planByKey.keys()) { if (k === key) return i; i++; }
  return 1e6;
}

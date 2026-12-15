import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { normalize, buildRows } from '../lib/build.mjs';
import { migrateArchiveEdits } from '../lib/migrate.mjs';

const cfg = JSON.parse(readFileSync(new URL('../config.json', import.meta.url)));
const PAY = cfg.teams.payments.jiraTeamId, PROD = cfg.teams.products.jiraTeamId, INTEG = '84b2b222-x';
const gantt = (dir, key) => ({ type: { name: 'Hierarchy [Gantt]' }, [dir]: { key } });
const raw = (key, f) => ({ key, id: key, fields: {
  summary: key + ' name', status: { name: f.status || 'In Progress' }, issuetype: { name: f.type || 'Task', subtask: !!f.subtask },
  labels: f.labels || [], issuelinks: f.links || [], subtasks: [], timetracking: f.est ? { originalEstimateSeconds: f.est * 3600 } : {},
  customfield_10400: f.team ? { id: f.team, name: 'T' } : null, customfield_10104: [], parent: f.parent ? { key: f.parent } : null } });

const all = [
  raw('PC-14554', { type: 'Story', status: 'Ready for pre-release', team: PAY, links: [gantt('inwardIssue', 'PC-14555'), gantt('inwardIssue', 'PC-14556'), gantt('inwardIssue', 'PC-14537')] }),
  raw('PC-14555', { status: 'Ready for release', team: INTEG, links: [gantt('outwardIssue', 'PC-14554')] }),
  raw('PC-14556', { status: 'Ready for release', team: PAY, est: 3, links: [gantt('outwardIssue', 'PC-14554')] }),
  raw('PC-14537', { status: 'Done', team: PAY, est: 8, type: 'BA task', links: [gantt('outwardIssue', 'PC-14554')] }),
  raw('PC-14883', { status: 'Done', team: PROD, est: 1, labels: ['BE', 'ad-hoc'] }),
  raw('PC-14548', { type: 'Story', status: 'Ready for development', team: PAY }),
  raw('PC-14900', { status: 'Developing', team: PAY, est: 4 }),
  raw('PC-14826', { status: 'Developing', labels: ['ad-hoc'] }),
  raw('PC-12393', { type: 'Story', status: 'In Progress', team: PAY }),
  raw('BD-1', { type: 'Story', team: 'bigdata-id' }),
];
const issues = new Map(all.map(r => [r.key, normalize(r, cfg)]));
const sprintKeys = new Set(['PC-14554', 'PC-14555', 'PC-14556', 'PC-14883', 'PC-14548', 'PC-14900', 'PC-14826', 'BD-1']);
const history = new Map([
  ['PC-14537', [{ at: '2026-11-13T18:10:00Z', from: 'In Progress', to: 'Done' }]],
  ['PC-14556', [{ at: '2026-11-25T13:06:00Z', from: 'Testing', to: 'Ready for release' }]],
  ['PC-14555', [{ at: '2026-12-02T10:00:00Z', from: 'Testing', to: 'Ready for release' }]],
]);
const plans = new Map([['payments', { items: [{ key: 'PC-14554', category: 'Must' }, { key: 'PC-12393', category: 'Could', note: 'під питанням', uncertain: true }] }]]);
const sprintStart = new Map(cfg.teamOrder.map(t => [t, '2026-12-01T12:43:00Z']));
const out = buildRows(cfg, { issues, sprintKeys, plans, history, period: 'current', sprintStart });

test('story with gantt children rolls up; no double rows', () => {
  const story = out.records.find(r => r.key === 'PC-14554');
  assert.equal(story.section, 'Релиз · Must');
  assert.equal(story.team, 'payments');
  // PC-14537 is a "BA task": hidden everywhere (config.scope.alwaysExclude)
  assert.deepEqual(story.children.map(c => [c.key, c.bucket]), [['PC-14555', 'current'], ['PC-14556', 'previous']]);
  assert.equal(story.children[0].team, 'T');
  assert.equal(story.jiraEstimate, 3);
  assert.equal(story.estimateFromChildren, true);
  for (const k of ['PC-14555', 'PC-14556', 'PC-14537']) assert.ok(!out.records.some(r => r.key === k), k + ' must not be a row');
});

test('sections: plan story / tech, ad-hoc separated, plan item outside sprint kept', () => {
  assert.equal(out.records.find(r => r.key === 'PC-14548').section, 'План · Story');
  assert.equal(out.records.find(r => r.key === 'PC-14900').section, 'План · Технические задачи');
  assert.equal(out.adHoc.find(r => r.key === 'PC-14883').team, 'products');
  const outside = out.records.find(r => r.key === 'PC-12393');
  assert.equal(outside.inSprint, false);
  assert.equal(outside.note, 'під питанням');
  assert.ok(!out.records.some(r => r.key === 'BD-1'), 'other teams ignored');
  assert.deepEqual(out.unassigned.map(u => u.key), ['PC-14826']);
  assert.equal(out.records[0].key, 'PC-14554', 'release first');
});

test('migration of archive edits by Jira key', () => {
  const snapshot = { generated: 'x', records: out.records, adHoc: out.adHoc, jiraSprints: {} };
  const oldPatch = {
    records: { 'next149|team:payments|key:PC-14554': { status: 'Done', section: 'Инициативы' }, 'next149|team:products|key:PC-14548': { status: 'Ready for development' }, 'team:payments|key:PC-1': { status: 'Done' } },
    children: { 'next149|team:payments|key:PC-14554': { 'child:PC-14556': { jiraEstimate: 5 } } },
    additions: [{ _manualId: 'manual:a', period: '149', team: 'payments', key: 'PC-14900', name: 'dup' }, { _manualId: 'manual:b', period: '149', team: 'ux', key: '', name: 'manual only', planned: 3 }, { _manualId: 'manual:c', team: 'ux', name: '148 only' }],
    deleted: ['next149|team:products|key:PC-14883', 'team:ux|key:CB-1'],
  };
  const { patch, report } = migrateArchiveEdits(oldPatch, snapshot);
  assert.deepEqual(patch.records, { 'team:payments|key:PC-14554': { status: 'Done' } });
  assert.deepEqual(patch.children, { 'team:payments|key:PC-14554': { 'child:PC-14556': { jiraEstimate: 5 } } });
  assert.equal(report.redundant.length, 1, 'PC-14548 status equals Jira');
  assert.deepEqual(patch.deleted, ['team:products|key:PC-14883']);
  assert.equal(report.merged[0].key, 'PC-14900');
  assert.equal(patch.additions.length, 1);
  assert.equal(patch.additions[0].jiraEstimate, 3);
  assert.equal(patch.additions[0].section, 'План · Технические задачи');
});

test('epic does not swallow its stories', () => {
  const ON = cfg.teams.onboarding.jiraTeamId;
  const list = [
    raw('CB-1', { type: 'Epic', team: ON, links: [gantt('inwardIssue', 'CB-2'), gantt('inwardIssue', 'CB-3')] }),
    raw('CB-2', { type: 'Story', team: ON, links: [gantt('outwardIssue', 'CB-1'), gantt('inwardIssue', 'CB-4')] }),
    raw('CB-3', { type: 'Task', team: ON, links: [gantt('outwardIssue', 'CB-1')] }),
    raw('CB-4', { type: 'Task', team: ON, links: [gantt('outwardIssue', 'CB-2')] }),
  ];
  const iss = new Map(list.map(r => [r.key, normalize(r, cfg)]));
  const res = buildRows(cfg, { issues: iss, sprintKeys: new Set(['CB-1', 'CB-2', 'CB-3', 'CB-4']), plans: new Map(), history: new Map(), period: 'current', sprintStart });
  // epic is hidden: its story stays a root, its loose task becomes its own row
  assert.deepEqual(res.records.map(r => [r.key, r.children.map(c => c.key)]), [['CB-2', ['CB-4']], ['CB-3', []]]);
});

test('ad-hoc child of a story becomes its own ad-hoc row, even if its type is excluded', () => {
  const c2 = { ...cfg, scope: { excludeIssueTypes: ['AQA Task'] } };
  const list = [
    raw('PC-1', { type: 'Story', team: PAY, links: [gantt('inwardIssue', 'PC-2'), gantt('inwardIssue', 'PC-3')] }),
    raw('PC-2', { team: PAY, labels: ['ad-hoc'], links: [gantt('outwardIssue', 'PC-1')] }),
    raw('PC-3', { team: PAY, links: [gantt('outwardIssue', 'PC-1')] }),
    raw('PC-4', { type: 'AQA Task', team: PAY, labels: ['ad-hoc'] }),
    raw('PC-5', { type: 'AQA Task', team: PAY }),
  ];
  const iss = new Map(list.map(r => [r.key, normalize(r, c2)]));
  const res = buildRows(c2, { issues: iss, sprintKeys: new Set(list.map(r => r.key)), plans: new Map(), history: new Map(), period: 'current', sprintStart });
  assert.deepEqual(res.records.map(r => [r.key, r.children.map(c => c.key)]), [['PC-1', ['PC-3']]]);
  assert.deepEqual(res.adHoc.map(r => r.key), ['PC-2', 'PC-4']);
});

test('BA project and BA task type are hidden everywhere', () => {
  const c2 = { ...cfg, scope: { alwaysExclude: { projects: ['BA'], issueTypes: ['BA task'] } } };
  const list = [
    raw('PC-1', { type: 'Story', team: PAY, links: [gantt('inwardIssue', 'PC-2'), gantt('inwardIssue', 'PC-3')] }),
    raw('PC-2', { type: 'BA task', status: 'Done', team: PAY, links: [gantt('outwardIssue', 'PC-1')] }),
    raw('PC-3', { team: PAY, links: [gantt('outwardIssue', 'PC-1')] }),
    raw('BA-7', { type: 'Idea Task', team: PAY, labels: ['ad-hoc'] }),
    raw('BA-8', { type: 'Idea Task', team: PAY }),
  ];
  const iss = new Map(list.map(r => [r.key, normalize(r, c2)]));
  const plans = new Map([['payments', { items: [{ key: 'BA-8', category: 'PO' }, { key: 'PC-1', category: 'Must' }] }]]);
  const res = buildRows(c2, { issues: iss, sprintKeys: new Set(list.map(r => r.key)), plans, history: new Map(), period: 'current', sprintStart });
  assert.deepEqual(res.records.map(r => [r.key, r.children.map(c => c.key)]), [['PC-1', ['PC-3']]]);
  assert.equal(res.adHoc.length, 0);
  assert.equal(res.warnings.length, 0);
});

test('BA idea -> stories -> dev tasks; epic above stories is not a row', () => {
  const ON = cfg.teams.onboarding.jiraTeamId;
  const list = [
    raw('BA-4663', { type: 'Idea Task', team: ON, links: [gantt('inwardIssue', 'CB-20885'), gantt('inwardIssue', 'CB-19011')] }),
    raw('CB-19432', { type: 'Epic', team: ON, links: [gantt('inwardIssue', 'CB-20885'), gantt('inwardIssue', 'CB-30000')] }),
    raw('CB-20885', { type: 'Story', team: ON, links: [gantt('outwardIssue', 'BA-4663'), gantt('outwardIssue', 'CB-19432'), gantt('inwardIssue', 'CB-20896')] }),
    raw('CB-20896', { team: ON, est: 5, links: [gantt('outwardIssue', 'CB-20885')] }),
    raw('CB-19011', { team: ON, links: [gantt('outwardIssue', 'BA-4663')] }),
    raw('CB-30000', { team: ON, links: [gantt('outwardIssue', 'CB-19432')] }),
  ];
  const iss = new Map(list.map(r => [r.key, normalize(r, cfg)]));
  const res = buildRows(cfg, { issues: iss, sprintKeys: new Set(list.map(r => r.key)), plans: new Map(), history: new Map(), period: 'current', sprintStart });
  assert.deepEqual(res.records.map(r => [r.key, r.section, r.children.map(c => c.key)]),
    [['CB-20885', 'План · Story', ['CB-20896']], ['CB-19011', 'План · Технические задачи', []], ['CB-30000', 'План · Технические задачи', []]]);
});

test('rows must be on the team board (story via its sprint tasks); plan and ad-hoc always kept', () => {
  const list = [
    raw('PC-1', { type: 'Story', team: PAY, links: [gantt('inwardIssue', 'PC-2')] }), // story not in sprint, child on board
    raw('PC-2', { team: PAY, links: [gantt('outwardIssue', 'PC-1')] }),
    raw('PC-3', { team: PAY }),                       // self-assigned, not on board -> removed
    raw('PC-4', { team: PAY, labels: ['ad-hoc'] }),   // ad-hoc, not on board -> kept
    raw('PC-5', { team: PAY }),                       // planned, not on board -> kept
    raw('PC-6', { team: PAY }),                       // on board
  ];
  const iss = new Map(list.map(r => [r.key, normalize(r, cfg)]));
  const res = buildRows(cfg, { issues: iss, sprintKeys: new Set(['PC-2', 'PC-3', 'PC-4', 'PC-5', 'PC-6']),
    plans: new Map([['payments', { items: [{ key: 'PC-5', category: 'Should' }] }]]), history: new Map(), period: 'current', sprintStart,
    boardKeys: new Map([['payments', new Set(['PC-2', 'PC-6'])]]) });
  assert.deepEqual(res.records.map(r => r.key).sort(), ['PC-1', 'PC-5', 'PC-6']);
  assert.deepEqual(res.adHoc.map(r => r.key), ['PC-4']);
  assert.deepEqual(res.offBoard.map(r => r.key), ['PC-3']);
});

test('task with two parents is shown once, release wins over plan', () => {
  const list = [
    raw('PC-10', { type: 'Story', team: PAY, links: [gantt('inwardIssue', 'PC-12')] }),  // plan story
    raw('PC-11', { type: 'Story', team: PAY, links: [gantt('inwardIssue', 'PC-12'), gantt('inwardIssue', 'PC-13')] }), // Could story
    raw('PC-12', { team: PAY, est: 2, links: [gantt('outwardIssue', 'PC-10'), gantt('outwardIssue', 'PC-11')] }),
    raw('PC-13', { team: PAY, est: 1, links: [gantt('outwardIssue', 'PC-11')] }),
    raw('PC-14', { type: 'Story', team: PAY, links: [gantt('inwardIssue', 'PC-13')] }),  // second plan story sharing PC-13
  ];
  const iss = new Map(list.map(r => [r.key, normalize(r, cfg)]));
  const res = buildRows(cfg, { issues: iss, sprintKeys: new Set(list.map(r => r.key)),
    plans: new Map([['payments', { items: [{ key: 'PC-11', category: 'Could' }] }]]), history: new Map(), period: 'current', sprintStart });
  const kids = Object.fromEntries(res.records.map(r => [r.key, r.children.map(c => c.key)]));
  assert.deepEqual(kids, { 'PC-11': ['PC-12', 'PC-13'], 'PC-10': [], 'PC-14': [] });
  assert.equal(res.records.find(r => r.key === 'PC-11').jiraEstimate, 3);
});

test('added during sprint: row flagged only when all its sprint items came late', () => {
  const list = [
    raw('PC-20', { type: 'Story', team: PAY, links: [gantt('inwardIssue', 'PC-21'), gantt('inwardIssue', 'PC-22')] }),
    raw('PC-21', { team: PAY, links: [gantt('outwardIssue', 'PC-20')] }),
    raw('PC-22', { team: PAY, links: [gantt('outwardIssue', 'PC-20')] }),
    raw('PC-23', { team: PAY }),
  ];
  const iss = new Map(list.map(r => [r.key, normalize(r, cfg)]));
  const addedAt = new Map([['PC-21', '2026-12-01T13:00:00Z'], ['PC-22', '2026-12-05T10:00:00Z'], ['PC-23', '2026-12-08T10:00:00Z']]);
  const res = buildRows(cfg, { issues: iss, sprintKeys: new Set(['PC-21', 'PC-22', 'PC-23']), plans: new Map(), history: new Map(), period: 'current', sprintStart, addedAt });
  assert.equal(res.records.find(r => r.key === 'PC-20').addedLater, undefined);
  assert.equal(res.records.find(r => r.key === 'PC-23').addedLater, '2026-12-08T10:00:00Z');
});

test('plan edits for the next sprint move from the previous report (next| prefix)', () => {
  const snapshot = { generated: 'x', jiraSprints: {}, records: [
    { key: 'PC-1', team: 'payments', name: 'A', status: 'To Do', jiraEstimate: 5, children: [{ key: 'PC-2', name: 'c', status: 'To Do', jiraEstimate: 1 }] },
    { key: 'PC-3', team: 'payments', name: 'B', status: 'To Do', jiraEstimate: 2, children: [] },
  ], adHoc: [] };
  const old = { records: {
      'next|team:payments|key:PC-1': { note: 'важливо', planned: 8 },
      'team:payments|key:PC-9': { note: 'правка звіту поточного спринту' },
      'next|team:payments|key:PC-404': { note: 'нема в Jira' } },
    children: { 'next|team:payments|key:PC-1': { 'child:PC-2': { note: 'дочірня' } } },
    additions: [{ name: 'Ручний рядок', team: 'payments', category: 'nextPlan', period: 'next', kind: 'task', _manualId: 'manual-1' }, { key: 'PC-3', name: 'B', team: 'payments', category: 'nextPlan', period: 'next', planned: 20, _manualId: 'manual-2' }],
    deleted: ['next|team:payments|key:PC-3', 'team:payments|key:PC-1'],
    orders: { ['nextPlan\u0001payments\u0001План · Story']: ['next|team:payments|key:PC-3', 'next|team:payments|key:PC-1'], ['records\u0001payments\u0001X']: ['team:payments|key:PC-9'] },
    removedChildren: {}, extraChildren: {} };
  const { patch, report } = migrateArchiveEdits(old, snapshot, { prefix: 'next|', periodTag: 'next', sprintLabel: 'Sprint 150', sourceTitle: 'плану' });
  assert.deepEqual(patch.records['team:payments|key:PC-1'], { jiraEstimate: 8, note: 'важливо' });
  assert.equal(Object.keys(patch.records).length, 2);
  assert.deepEqual(patch.records['team:payments|key:PC-3'], { jiraEstimate: 20 });
  assert.deepEqual(patch.children['team:payments|key:PC-1'], { 'child:PC-2': { note: 'дочірня' } });
  assert.equal(patch.additions.length, 1);
  assert.deepEqual(patch.deleted, ['team:payments|key:PC-3']);
  assert.deepEqual(patch.orders['records\u0001payments\u0001План · Story'], ['team:payments|key:PC-3', 'team:payments|key:PC-1']);
  assert.equal(patch.orders['records\u0001payments\u0001X'], undefined);
  assert.equal(report.dropped.length, 1);
  assert.equal(old.records['next|team:payments|key:PC-1'].note, 'важливо');
});

test('story plan hours come from Back-End + Front-End + iOS + Android hrs, not original estimate', () => {
  const r = (key, f) => ({ key, id: key, fields: { summary: key, status: { name: 'New' }, issuetype: { name: f.type }, labels: [], issuelinks: [], subtasks: [],
    timetracking: { originalEstimateSeconds: 4 * 3600 }, customfield_10400: { id: PAY }, customfield_10104: [], ...f.h } });
  const s = normalize(r('CB-1', { type: 'Story', h: { customfield_10743: 13, customfield_10744: 0, customfield_11578: 2, customfield_11577: null } }), cfg);
  const t = normalize(r('CB-2', { type: 'Task', h: { customfield_10743: 13 } }), cfg);
  const z = normalize(r('CB-3', { type: 'Story', h: { customfield_10743: 0, customfield_11578: 0 } }), cfg);
  const issues = new Map([s, t, z].map(i => [i.key, i]));
  const out = buildRows(cfg, { issues, sprintKeys: new Set(['CB-1', 'CB-2', 'CB-3']), plans: new Map(), history: new Map(), period: 'current', sprintStart });
  const get = k => [...out.records, ...out.adHoc].find(x => x.key === k);
  assert.equal(get('CB-1').jiraEstimate, 15);
  assert.equal(get('CB-1').jiraOriginalEstimate, 4);
  assert.equal(get('CB-2').jiraEstimate, 4);
  assert.equal(get('CB-3').jiraEstimate, 4);
});

test('untouched rule: planned tasks with no status change during the sprint are marked (from configured sprint)', () => {
  const r = (key, f) => ({ key, id: key, fields: { summary: key, status: { name: f.status || 'Ready for development' }, issuetype: { name: f.type || 'Task' }, labels: f.labels || [], issuelinks: [], subtasks: [],
    timetracking: { originalEstimateSeconds: 3600 }, customfield_10400: { id: PAY }, customfield_10104: [] } });
  const list = [r('PC-1', {}), r('PC-2', { status: 'In Progress' }), r('PC-3', { status: 'Done' }), r('PC-4', { labels: ['ad-hoc'] }), r('PC-5', {})].map(x => normalize(x, cfg));
  const issues = new Map(list.map(i => [i.key, i]));
  const history = new Map([
    ['PC-2', [{ at: '2026-12-05T10:00:00Z', from: 'Ready for development', to: 'In Progress' }]],
    ['PC-3', [{ at: '2026-12-06T10:00:00Z', from: 'In Progress', to: 'Done' }]],
    ['PC-5', [{ at: '2026-11-20T10:00:00Z', from: 'New', to: 'Ready for development' }]],
  ]);
  const ctx = n => ({ issues, sprintKeys: new Set(list.map(i => i.key)), plans: new Map(), history, period: 'current', sprintNo: n,
    sprintStart: new Map(cfg.teamOrder.map(t => [t, '2026-12-01T08:00:00Z'])), sprintEnd: new Map(cfg.teamOrder.map(t => [t, '2026-12-14T08:00:00Z'])) });
  const out = buildRows(cfg, ctx(151));
  const u = k => !![...out.records, ...out.adHoc].find(x => x.key === k)?.untouched;
  assert.deepEqual(['PC-1', 'PC-2', 'PC-3', 'PC-4', 'PC-5'].map(u), [true, false, false, false, true]);
  const old = buildRows(cfg, ctx(150));
  assert.equal([...old.records].some(x => x.untouched), false);
});

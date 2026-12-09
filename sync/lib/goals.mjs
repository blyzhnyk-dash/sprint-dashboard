// Release plans from Atlassian Goals ("team-products v.1.67" etc.).
// The release manager lists Jira links under Must-have / Should-have / Could-have / Задачі PO.

export const CATEGORIES = [
  { id: 'Must', re: /\bmust[\s\-_]*have\b|^\s*must\s*:?\s*$/i },
  { id: 'Should', re: /\bshould[\s\-_]*have\b|^\s*should\s*:?\s*$/i },
  { id: 'Could', re: /\bcould[\s\-_]*have\b|^\s*could\s*:?\s*$/i },
  { id: 'PO', re: /задач[іиі]\s*(po|по)\b/i },
];

const KEY_RE = /\b([A-Z][A-Z0-9_]+-\d+)\b/g;
const CAT_ANY = new RegExp(CATEGORIES.map(c => c.re.source).join('|'), 'ig');

/** ADF document -> plain lines (one per paragraph / heading / list item), keeping link URLs. */
function adfToLines(doc) {
  const lines = [];
  const blockTypes = new Set(['paragraph', 'heading', 'listItem', 'tableCell', 'blockquote', 'codeBlock']);
  const walk = (node, buf) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'text') {
      buf.push(node.text || '');
      for (const m of node.marks || []) if (m.type === 'link' && m.attrs?.href) buf.push(' ' + m.attrs.href + ' ');
      return;
    }
    if (['inlineCard', 'blockCard', 'embedCard'].includes(node.type) && node.attrs?.url) { buf.push(' ' + node.attrs.url + ' '); return; }
    if (node.type === 'hardBreak') { buf.push('\n'); return; }
    if (blockTypes.has(node.type) && !(node.type === 'listItem')) {
      const inner = [];
      for (const c of node.content || []) walk(c, inner);
      lines.push(...inner.join('').split('\n'));
      return;
    }
    for (const c of node.content || []) walk(c, buf);
  };
  walk(doc, []);
  return lines;
}

/** Description (markdown or ADF JSON string/object) -> plain lines. */
export function descriptionToLines(description) {
  if (description == null) return [];
  let doc = description;
  if (typeof description === 'string') {
    const t = description.trim();
    if (t.startsWith('{')) { try { doc = JSON.parse(t); } catch { doc = null; } } else doc = null;
    if (!doc) return description.split(/\r?\n/);
  }
  if (doc && doc.type === 'doc') return adfToLines(doc);
  return String(description).split(/\r?\n/);
}

/**
 * Parse release-plan lines into { items: [{key, category, note}], warnings: [] }.
 * Lines with a key but extra words (e.g. "під питанням") keep that text as a note;
 * a text-only line inside a category (e.g. "Баги") becomes a note for the keys below it.
 */
export function parsePlan(lines) {
  const items = [], warnings = [], seen = new Set();
  let category = null, subheading = '';
  for (const raw of lines) {
    const line = raw.replace(/[*_#>`]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!line) continue;
    const cat = CATEGORIES.find(c => c.re.test(line));
    const keys = [...line.matchAll(KEY_RE)].map(m => m[1]);
    if (cat && !keys.length) { category = cat.id; subheading = ''; continue; }
    if (!keys.length) {
      if (category && !/^(очікуваний|передача|планове|expected)/i.test(line)) subheading = line.replace(/:$/, '');
      continue;
    }
    if (cat) { category = cat.id; subheading = ''; }
    const rest = line
      .replace(/https?:\/\/\S+/g, ' ')
      .replace(KEY_RE, ' ')
      .replace(CAT_ANY, ' ')
      .replace(/[\s:;,.\-–—|()]+/g, ' ')
      .trim();
    for (const key of keys) {
      if (seen.has(key)) continue;
      seen.add(key);
      if (!category) warnings.push(`${key}: стоит до первого заголовка Must/Should/Could — отнесено к «под вопросом»`);
      const note = [subheading, rest].filter(Boolean).join(' · ');
      items.push({ key, category: category || 'Unclear', note: note || null, uncertain: !category || /під питанням|под вопросом|\?/i.test(rest) });
    }
  }
  return { items, warnings };
}

const GOAL_FIELDS = 'id key name url description';

/** Find release goals ("… v.1.67") and return Map teamId -> {goal, plan}. */
export async function loadReleaseGoals(jira, cfg, release, log) {
  const container = `ari:cloud:townsquare::site/${cfg.atlassianSiteId}`;
  const query = `query ReleaseGoals($c: String!, $s: String!) {
    goals_search(containerId: $c, searchString: $s, first: 50) @optIn(to: "Townsquare") {
      edges { node { ${GOAL_FIELDS} } }
    }
  }`;
  let nodes = null, lastError = null;
  for (const s of [`name LIKE "v.${release}"`, `name LIKE v.${release}`, `name LIKE "${release}"`]) {
    try {
      const data = await jira.graphql(query, { c: container, s });
      nodes = (data?.goals_search?.edges || []).map(e => e.node).filter(Boolean);
      if (nodes.length) break;
    } catch (e) { lastError = e; }
  }
  if (!nodes) throw lastError || new Error('не удалось выполнить поиск целей');
  const wanted = new RegExp(`v\\.?\\s*${release.replace('.', '\\.')}(\\b|$)`, 'i');
  nodes = nodes.filter(n => wanted.test(n.name));
  log(`  Цели релиза ${release}: ${nodes.map(n => n.name).join(', ') || 'не найдены'}`);

  const out = new Map();
  for (const [teamId, team] of Object.entries(cfg.teams)) {
    if (!team.goalPattern) continue;
    const norm = s => s.toLowerCase().replace(/с/g, 'c'); // кириллическая «с» в «сredit»
    const goal = nodes.find(n => norm(n.name).includes(norm(team.goalPattern)));
    if (!goal) continue;
    const plan = parsePlan(descriptionToLines(goal.description));
    out.set(teamId, { goal: { key: goal.key, name: goal.name, url: goal.url }, ...plan });
  }
  return out;
}

// Minimal Jira Cloud REST client (basic auth: email + API token).
export class Jira {
  constructor({ baseUrl, email, token, log = console.log }) {
    if (!email || !token) throw new Error('JIRA_EMAIL і JIRA_API_TOKEN не задано в секретах GitHub.');
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.auth = 'Basic ' + Buffer.from(`${email}:${token}`).toString('base64');
    this.log = log;
    this.calls = 0;
  }

  async request(path, { method = 'GET', body, absolute = false } = {}) {
    const url = absolute ? path : this.baseUrl + path;
    for (let attempt = 1; ; attempt++) {
      this.calls++;
      const res = await fetch(url, {
        method,
        headers: {
          Authorization: this.auth,
          Accept: 'application/json',
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (res.status === 429 || res.status >= 500) {
        if (attempt >= 4) throw new Error(`Jira ${method} ${path}: HTTP ${res.status} після ${attempt} спроб`);
        const wait = Number(res.headers.get('retry-after')) * 1000 || 1500 * attempt;
        this.log(`  Jira ответила ${res.status}, повтор через ${wait} мс`);
        await new Promise(r => setTimeout(r, wait));
        continue;
      }
      const text = await res.text();
      if (!res.ok) {
        let msg = text.slice(0, 400);
        try { const j = JSON.parse(text); msg = (j.errorMessages || []).concat(Object.values(j.errors || {})).join('; ') || msg; } catch {}
        if (res.status === 401) msg = 'невірний email або API-токен Jira (401). ' + msg;
        throw new Error(`Jira ${method} ${path}: HTTP ${res.status}: ${msg}`);
      }
      return text ? JSON.parse(text) : null;
    }
  }

  /** All issues for a JQL query (enhanced search with nextPageToken). */
  async searchAll(jql, fields) {
    const out = [];
    let nextPageToken;
    do {
      const page = await this.request('/rest/api/3/search/jql', {
        method: 'POST',
        body: { jql, fields, maxResults: 100, ...(nextPageToken ? { nextPageToken } : {}) },
      });
      out.push(...(page.issues || []));
      nextPageToken = page.isLast ? undefined : page.nextPageToken;
    } while (nextPageToken);
    return out;
  }

  /** Issues by key, in batches. Unknown/forbidden keys are skipped silently by Jira. */
  async byKeys(keys, fields) {
    const out = [];
    const list = [...new Set(keys)];
    for (let i = 0; i < list.length; i += 80) {
      const chunk = list.slice(i, i + 80);
      out.push(...await this.searchAll(`key in (${chunk.join(',')})`, fields));
    }
    return out;
  }

  /** Keys of issues shown on an agile board (its own filter) that also match the JQL. */
  async boardIssueKeys(boardId, jql) {
    const keys = new Set();
    let startAt = 0;
    for (;;) {
      const page = await this.request(`/rest/agile/1.0/board/${boardId}/issue?jql=${encodeURIComponent(jql)}&fields=key&startAt=${startAt}&maxResults=100`);
      for (const i of page.issues || []) keys.add(i.key);
      startAt += (page.issues || []).length;
      if (!page.issues?.length || startAt >= (page.total ?? 0)) break;
    }
    return keys;
  }

  /** Sprints of an agile board in the given states. */
  async boardSprints(boardId, states = 'active,future,closed') {
    const out = [];
    let startAt = 0;
    for (;;) {
      const page = await this.request(`/rest/agile/1.0/board/${boardId}/sprint?state=${states}&startAt=${startAt}&maxResults=50`);
      out.push(...(page.values || []));
      if (page.isLast || !page.values?.length) break;
      startAt += page.values.length;
    }
    return out;
  }

  /**
   * Status change history for many issues: Map key -> [{at, from, to}].
   * Uses the bulk changelog API; falls back to per-issue changelog if it is unavailable.
   */
  async statusHistory(issues) {
    const byId = new Map(issues.map(i => [String(i.id), i.key]));
    const result = new Map();
    const push = (key, created, item) => {
      if (!result.has(key)) result.set(key, []);
      result.get(key).push({ at: created, from: item.fromString, to: item.toString });
    };
    const ids = [...byId.keys()];
    try {
      for (let i = 0; i < ids.length; i += 1000) {
        let nextPageToken;
        do {
          const page = await this.request('/rest/api/3/changelog/bulkfetch', {
            method: 'POST',
            body: { issueIdsOrKeys: ids.slice(i, i + 1000), fieldIds: ['status'], maxResults: 10000, ...(nextPageToken ? { nextPageToken } : {}) },
          });
          for (const log of page.issueChangeLogs || []) {
            const key = byId.get(String(log.issueId));
            for (const h of log.changeHistories || []) for (const it of h.items || []) if (it.field === 'status' || it.fieldId === 'status') push(key, h.created, it);
          }
          nextPageToken = page.nextPageToken;
        } while (nextPageToken);
      }
    } catch (e) {
      this.log('  Bulk changelog недоступен (' + e.message + '), читаю историю по каждой задаче');
      for (const [id, key] of byId) {
        let startAt = 0;
        for (;;) {
          const page = await this.request(`/rest/api/3/issue/${id}/changelog?startAt=${startAt}&maxResults=100`);
          for (const h of page.values || []) for (const it of h.items || []) if (it.field === 'status') push(key, h.created, it);
          if (page.isLast || !page.values?.length) break;
          startAt += page.values.length;
        }
      }
    }
    for (const list of result.values()) list.sort((a, b) => new Date(a.at) - new Date(b.at));
    return result;
  }

  /**
   * When did each issue get into the given sprint? Map key -> ISO time.
   * Uses Sprint field changes; an issue created straight into the sprint has no change -> creation time.
   */
  async sprintAddedAt(issues, sprintFieldId, sprintId, createdByKey) {
    const byId = new Map(issues.map(i => [String(i.id), i.key]));
    const sid = String(sprintId);
    const has = v => String(v || '').split(',').map(x => x.trim()).includes(sid);
    const out = new Map();
    const consider = (key, at, it) => { if (has(it.to) && !has(it.from) && (!out.has(key) || at > out.get(key))) out.set(key, at); };
    const ids = [...byId.keys()];
    for (let i = 0; i < ids.length; i += 1000) {
      let nextPageToken;
      do {
        const page = await this.request('/rest/api/3/changelog/bulkfetch', {
          method: 'POST',
          body: { issueIdsOrKeys: ids.slice(i, i + 1000), fieldIds: [sprintFieldId], maxResults: 10000, ...(nextPageToken ? { nextPageToken } : {}) },
        });
        for (const log of page.issueChangeLogs || []) {
          const key = byId.get(String(log.issueId));
          for (const h of log.changeHistories || []) for (const it of h.items || []) if (it.fieldId === sprintFieldId || it.field === 'Sprint') consider(key, new Date(h.created).toISOString(), it);
        }
        nextPageToken = page.nextPageToken;
      } while (nextPageToken);
    }
    for (const [, key] of byId) if (!out.has(key) && createdByKey.get(key)) out.set(key, new Date(createdByKey.get(key)).toISOString());
    return out;
  }

  /** Atlassian platform GraphQL (Goals). */
  async graphql(query, variables) {
    const res = await this.request('/gateway/api/graphql', { method: 'POST', body: { query, variables } });
    if (res.errors?.length) throw new Error('GraphQL: ' + res.errors.map(e => e.message).join('; '));
    return res.data;
  }
}

// Cloudflare Worker: the dashboard's "Обновить из Jira" button calls POST /sync.
// It checks that the caller is an invited dashboard user and starts the GitHub Actions sync.
//
// Vars (wrangler.toml): FIREBASE_PROJECT_ID, GITHUB_REPO, WORKFLOW_FILE, ALLOWED_ORIGIN, SYNC_ADMINS (comma-separated emails)
// Secret: GH_DISPATCH_TOKEN (fine-grained PAT, this repository only, "Actions: Read and write")

const JWKS_URL = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
let jwksCache = { at: 0, keys: [] };

const b64urlToBytes = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '=')), c => c.charCodeAt(0));
const json = (body, status, cors) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...cors } });

async function verifyFirebaseToken(token, projectId) {
  const [h, p, s] = token.split('.');
  if (!s) throw new Error('bad token');
  const header = JSON.parse(new TextDecoder().decode(b64urlToBytes(h)));
  const payload = JSON.parse(new TextDecoder().decode(b64urlToBytes(p)));
  if (header.alg !== 'RS256') throw new Error('bad alg');
  if (Date.now() - jwksCache.at > 3600_000 || !jwksCache.keys.some(k => k.kid === header.kid)) {
    const res = await fetch(JWKS_URL);
    jwksCache = { at: Date.now(), keys: (await res.json()).keys || [] };
  }
  const jwk = jwksCache.keys.find(k => k.kid === header.kid);
  if (!jwk) throw new Error('unknown key');
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlToBytes(s), new TextEncoder().encode(h + '.' + p));
  const now = Date.now() / 1000;
  if (!ok || payload.aud !== projectId || payload.iss !== `https://securetoken.google.com/${projectId}` || payload.exp < now || payload.iat > now + 300) throw new Error('invalid token');
  if (!payload.email || !payload.email_verified) throw new Error('email not verified');
  return payload;
}

// The Firestore rules only let invited users read reports/*, so the user's own token answers "is invited?".
async function isInvited(idToken, projectId) {
  const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/reports/current?mask.fieldPaths=revision`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${idToken}` } });
  return res.status === 200 || res.status === 404;
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGIN || '').split(',').map(s => s.trim());
    const cors = allowed.includes(origin)
      ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Authorization, Content-Type', Vary: 'Origin' }
      : {};
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const url = new URL(request.url);
    if (url.pathname !== '/sync' || request.method !== 'POST') return json({ error: 'not found' }, 404, cors);
    if (!cors['Access-Control-Allow-Origin']) return json({ error: 'origin not allowed' }, 403, cors);

    const token = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
    let user;
    try { user = await verifyFirebaseToken(token, env.FIREBASE_PROJECT_ID); }
    catch { return json({ error: 'Увійдіть у дашборд заново' }, 401, cors); }
    if (!(await isInvited(token, env.FIREBASE_PROJECT_ID))) return json({ error: 'Немає доступу до звіту' }, 403, cors);

    const admins = (env.SYNC_ADMINS || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
    if (!admins.includes(String(user.email).toLowerCase())) return json({ error: 'Оновлення з Jira доступне лише адміністратору дашборду' }, 403, cors);

    let body = {};
    try { body = await request.json(); } catch {}
    const sprint = /^\d{2,4}$/.test(String(body.sprint || '')) ? String(body.sprint) : '';

    const gh = await fetch(`https://api.github.com/repos/${env.GITHUB_REPO}/actions/workflows/${env.WORKFLOW_FILE}/dispatches`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.GH_DISPATCH_TOKEN}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'sprint-dashboard-worker',
      },
      body: JSON.stringify({ ref: 'main', inputs: { requested_by: user.email, sprint, new_report: body.mode === 'new' && sprint ? 'true' : 'false' } }),
    });
    if (gh.status !== 204) {
      const text = await gh.text();
      return json({ error: `GitHub не запустив синхронізацію (HTTP ${gh.status})`, detail: text.slice(0, 300) }, 502, cors);
    }
    return json({ ok: true, requestedBy: user.email }, 202, cors);
  },
};

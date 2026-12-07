/*
 * tests/backend-race.test.js — Session-race regression tests for
 * js/backend.js (cloud mode).
 *
 * Bug: requests sent BEFORE login (no token) can resolve AFTER login
 * sets the token (Neon cold starts widen the window). The old code
 * checked `token && !authenticated` with the CURRENT token, so a
 * stale public response killed the fresh session ("Session expired"
 * immediately after login). The fix captures sentToken at send time
 * and only honors auth-loss signals (401 / authenticated:false) when
 * sentToken is still the current token; stale state/changes payloads
 * are discarded (state refetches under the current token).
 *
 * Harness: backend.js runs in a Node vm with stubbed globals and a
 * manually-resolved fetch, so response ordering is deterministic.
 * Run: node tests/backend-race.test.js   (exit code 0 = all pass)
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'js', 'backend.js'), 'utf8');

let passed = 0, failed = 0;
const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
function eq(actual, expected, msg) {
  if (actual !== expected) throw new Error((msg || '') + ' expected ' + JSON.stringify(expected) + ' got ' + JSON.stringify(actual));
}
function ok(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function tick() { return new Promise(r => setImmediate(r)); }
async function flush(n) { for (let i = 0; i < (n || 6); i++) await tick(); }

const ADMIN = { id: 'u_admin', username: 'admin', displayName: 'Administrator', role: 'admin', active: true };
const PRIVATE_T = { id: 't_priv', name: 'Private Cup', visibility: 'private', ownerId: 'u_admin', teams: [], players: [], assignments: [], settings: {}, status: 'ongoing', updatedAt: '2026-12-07T00:00:00.000Z' };

function publicState() {
  return { ok: true, authenticated: false, serverTime: '2026-12-07T05:00:00.000Z', epoch: '0',
    settings: { overs: 20 }, settingsUpdatedAt: null, tournaments: [], matches: [],
    scores: {}, scoresIndex: {}, users: [], userNames: {}, activity: [] };
}
function authState() {
  return { ok: true, authenticated: true, serverTime: '2026-12-07T05:01:00.000Z', epoch: '0',
    settings: { overs: 20 }, settingsUpdatedAt: null, tournaments: [PRIVATE_T], matches: [],
    scores: {}, scoresIndex: {}, users: [ADMIN], userNames: { u_admin: 'Administrator' }, activity: [] };
}
function publicChanges() {
  return { ok: true, authenticated: false, serverTime: '2026-12-07T05:02:00.000Z', epoch: '0',
    tournaments: [], matches: [], scores: {}, tombstones: [], visibleTournamentIds: [], users: [], userNames: {}, activity: [] };
}

function makeResponse(status, body) {
  return { status, ok: status >= 200 && status < 300,
    text: async () => (body == null ? '' : JSON.stringify(body)),
    json: async () => body };
}

// Fresh backend.js instance with a controllable fetch.
// fetchHandler(url, opts, authHeader) -> response | 'defer' (test resolves via env.pending)
function makeEnv() {
  const store = new Map();
  const env = { pending: [], authLostCalls: 0, fetchHandler: null, store };
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
    location: { protocol: 'https:' },
    sessionStorage: {
      getItem: k => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: k => store.delete(k)
    },
    Storage: {
      uid: () => 'id1', nowISO: () => new Date().toISOString(), KEYS: {},
      ballCount: () => 0, eventCount: () => 0, isStandalone: () => false,
      roundRobinPairs: () => [], parseBulkNames: () => [], bulkAddPlayers: () => ({}),
      newScoreRecord: () => ({}), validateDataset: () => ({ ok: true }), scoreOps: {},
      seedIfNeeded: () => {}
    },
    Auth: { currentUser: () => null, findUser: () => null, login: () => ({ ok: false }), logout: () => {} },
    Scoring: {},
    Settings: { DEFAULT_SETTINGS: { overs: 20 }, effective: () => ({}) },
    APP_CONFIG: { apiBase: '/api', probeTimeoutMs: 1500, pollMs: 5000 },
    fetch: (url, opts) => {
      opts = opts || {};
      const auth = (opts.headers && opts.headers.Authorization) || null;
      const out = env.fetchHandler(url, opts, auth);
      if (out === 'defer') {
        return new Promise(resolve => env.pending.push({ url, opts, auth, resolve }));
      }
      return Promise.resolve(out);
    }
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox, { filename: 'backend.js' });
  env.Backend = sandbox.Backend;
  env.Backend.setHandlers({ onAuthLost: () => { env.authLostCalls++; }, onRemoteChange: () => {}, onModeChange: () => {} });
  return env;
}

function resolvePending(env, match, status, body) {
  const i = env.pending.findIndex(p => p.url.indexOf(match) !== -1);
  if (i === -1) throw new Error('no pending fetch matching ' + match + ' (pending: ' + env.pending.map(p => p.url).join(', ') + ')');
  const p = env.pending.splice(i, 1)[0];
  p.resolve(makeResponse(status, body));
  return p;
}

// Boot in cloud mode, logged out. /state answers by auth header.
async function bootLoggedOut(env) {
  env.fetchHandler = (url, opts, auth) => {
    if (url.indexOf('/health') !== -1) return makeResponse(200, { ok: true, mode: 'cloud', setup: true });
    if (url.indexOf('/state') !== -1) return makeResponse(200, auth ? authState() : publicState());
    if (url.indexOf('/auth/login') !== -1) return makeResponse(200, { ok: true, token: 'tok1', user: ADMIN });
    return makeResponse(404, { ok: false, error: 'not-found' });
  };
  await env.Backend.init();
  eq(env.Backend.mode(), 'cloud', 'cloud mode');
  eq(env.Backend.auth.currentUser(), null, 'logged out at boot');
}

test('stale public /state resolving after login does not kill the session', async () => {
  const env = makeEnv();
  await bootLoggedOut(env);
  // A public state fetch goes in flight and hangs (cold start).
  const realHandler = env.fetchHandler;
  env.fetchHandler = (url, opts, auth) => {
    if (url.indexOf('/state') !== -1 && !auth) return 'defer';
    return realHandler(url, opts, auth);
  };
  const stalePromise = env.Backend.refreshState();
  await flush();
  eq(env.pending.length, 1, 'public state fetch in flight');
  // Login completes (its own /state runs with the token).
  const loginRes = await env.Backend.auth.login('admin', 'admin123');
  eq(loginRes.ok, true, 'login ok');
  eq(env.Backend.auth.currentUser().id, 'u_admin', 'admin session live');
  // The stale public response finally lands: authenticated:false.
  resolvePending(env, '/state', 200, publicState());
  await stalePromise;
  await flush();
  eq(env.authLostCalls, 0, 'onAuthLost not called');
  eq(env.Backend.auth.currentUser().id, 'u_admin', 'session survives stale response');
  eq(env.store.get('cricket_cloud_token'), 'tok1', 'token intact in sessionStorage');
  ok(env.Backend.storage.getTournament('t_priv'), 'private tournament not wiped by stale state');
});

test('state sent WITH token returning authenticated:false still expires the session', async () => {
  const env = makeEnv();
  await bootLoggedOut(env);
  await env.Backend.auth.login('admin', 'admin123');
  eq(env.Backend.auth.currentUser().id, 'u_admin', 'logged in');
  env.fetchHandler = (url) => {
    if (url.indexOf('/state') !== -1) return makeResponse(200, publicState()); // token rejected server-side
    return makeResponse(404, { ok: false });
  };
  await env.Backend.refreshState();
  await flush();
  eq(env.Backend.auth.currentUser(), null, 'session cleared on genuine expiry');
  eq(env.store.has('cricket_cloud_token'), false, 'token removed from sessionStorage');
});

test('stale public /changes after login: no authLost, private data kept', async () => {
  const env = makeEnv();
  await bootLoggedOut(env);
  const realHandler = env.fetchHandler;
  env.fetchHandler = (url, opts, auth) => {
    if (url.indexOf('/changes') !== -1) return 'defer';
    return realHandler(url, opts, auth);
  };
  env.Backend.pollOnce();
  await flush();
  eq(env.pending.length, 1, 'public poll in flight');
  await env.Backend.auth.login('admin', 'admin123');
  eq(env.Backend.auth.currentUser().id, 'u_admin', 'logged in');
  resolvePending(env, '/changes', 200, publicChanges());
  await flush();
  eq(env.authLostCalls, 0, 'onAuthLost not called');
  eq(env.Backend.auth.currentUser().id, 'u_admin', 'session survives stale poll');
  ok(env.Backend.storage.getTournament('t_priv'), 'private tournament not deleted by stale visible list');
});

test('poll sent WITH token returning authenticated:false fires authLost', async () => {
  const env = makeEnv();
  await bootLoggedOut(env);
  await env.Backend.auth.login('admin', 'admin123');
  const realHandler = env.fetchHandler;
  env.fetchHandler = (url, opts, auth) => {
    if (url.indexOf('/changes') !== -1) return makeResponse(200, publicChanges());
    return realHandler(url, opts, auth);
  };
  env.Backend.pollOnce();
  await flush();
  eq(env.authLostCalls, 1, 'onAuthLost fired on genuine expiry');
  eq(env.Backend.auth.currentUser(), null, 'session cleared');
});

test('401 from a pre-login request resolving after login does not kill the session', async () => {
  const env = makeEnv();
  await bootLoggedOut(env);
  const realHandler = env.fetchHandler;
  env.fetchHandler = (url, opts, auth) => {
    if (url.indexOf('/settings') !== -1) return 'defer';
    return realHandler(url, opts, auth);
  };
  const savePromise = env.Backend.storage.saveSettings({ overs: 10 }); // sent with no token
  await flush();
  eq(env.pending.length, 1, 'settings request in flight');
  await env.Backend.auth.login('admin', 'admin123');
  resolvePending(env, '/settings', 401, { ok: false, error: 'unauthorized' });
  const saveRes = await savePromise;
  await flush();
  eq(saveRes.ok, false, 'the stale request itself still fails');
  eq(env.authLostCalls, 0, 'onAuthLost not called');
  eq(env.Backend.auth.currentUser().id, 'u_admin', 'session survives stale 401');
});

test('401 on a request sent with the current token fires authLost', async () => {
  const env = makeEnv();
  await bootLoggedOut(env);
  await env.Backend.auth.login('admin', 'admin123');
  const realHandler = env.fetchHandler;
  env.fetchHandler = (url, opts, auth) => {
    if (url.indexOf('/settings') !== -1) return makeResponse(401, { ok: false, error: 'unauthorized' });
    return realHandler(url, opts, auth);
  };
  await env.Backend.storage.saveSettings({ overs: 10 });
  await flush();
  eq(env.authLostCalls, 1, 'onAuthLost fired');
  eq(env.Backend.auth.currentUser(), null, 'session cleared');
});

test('401 from a superseded token (re-login in between) does not kill the new session', async () => {
  const env = makeEnv();
  await bootLoggedOut(env);
  await env.Backend.auth.login('admin', 'admin123'); // tok1
  const realHandler = env.fetchHandler;
  let loginCount = 0;
  env.fetchHandler = (url, opts, auth) => {
    if (url.indexOf('/settings') !== -1) return 'defer';
    if (url.indexOf('/auth/login') !== -1) { loginCount++; return makeResponse(200, { ok: true, token: 'tok2', user: ADMIN }); }
    return realHandler(url, opts, auth);
  };
  const savePromise = env.Backend.storage.saveSettings({ overs: 10 }); // sent with tok1
  await flush();
  await env.Backend.auth.logout();
  const relogin = await env.Backend.auth.login('admin', 'admin123'); // tok2
  eq(relogin.ok, true, 're-login ok');
  resolvePending(env, '/settings', 401, { ok: false, error: 'unauthorized' });
  await savePromise;
  await flush();
  eq(env.authLostCalls, 0, 'onAuthLost not called for superseded token');
  eq(env.Backend.auth.currentUser().id, 'u_admin', 'new session survives');
  eq(env.store.get('cricket_cloud_token'), 'tok2', 'new token intact');
});

test('login resolving after a logout does not resurrect the session', async () => {
  const env = makeEnv();
  await bootLoggedOut(env);
  await env.Backend.auth.login('admin', 'admin123');
  const realHandler = env.fetchHandler;
  env.fetchHandler = (url, opts, auth) => {
    if (url.indexOf('/auth/login') !== -1) return 'defer';
    return realHandler(url, opts, auth);
  };
  const loginPromise = env.Backend.auth.login('admin', 'admin123');
  await flush();
  await env.Backend.auth.logout();
  resolvePending(env, '/auth/login', 200, { ok: true, token: 'tokX', user: ADMIN });
  const res = await loginPromise;
  await flush();
  eq(res.ok, false, 'late login discarded');
  eq(env.Backend.auth.currentUser(), null, 'stays logged out');
  eq(env.store.has('cricket_cloud_token'), false, 'no token stored');
});

(async () => {
  for (const t of tests) {
    try { await t.fn(); passed++; console.log('  ok - ' + t.name); }
    catch (e) { failed++; console.log('  FAIL - ' + t.name + '\n       ' + e.message); }
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();

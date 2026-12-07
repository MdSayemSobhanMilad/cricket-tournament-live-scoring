/*
 * tests/api.test.js — Cloud API handlers against the in-memory DB.
 * Run: node tests/api.test.js
 */
'use strict';

process.env.JWT_SECRET = 'test-secret-for-api-tests';
process.env.SETUP_TOKEN = 'test-setup-token';

var Db = require('../api/_lib/db.js');
var Auth = require('../api/_lib/auth.js');
var H = require('../api/_lib/handlers.js');

var passed = 0, failed = 0;
function check(name, cond) {
  if (cond) { passed++; console.log('  PASS ' + name); }
  else { failed++; console.log('  FAIL ' + name); }
}
function section(name) { console.log('\n' + name); }

var db = Db.createMemoryDb();
Db.setDbForTests(db);

function call(handler, opts) {
  opts = opts || {};
  return handler({ db: db, user: opts.user || null, body: opts.body || {},
    params: opts.params || {}, query: opts.query || {}, headers: opts.headers || {} });
}
function tournamentData(id, name, visibility) {
  return { id: id, name: name, description: '', ownerId: 'spoofed-owner', status: 'draft',
    visibility: visibility || 'public', teams: [], players: [], assignments: [],
    settings: {}, createdAt: '2026-12-07T00:00:00.000Z', updatedAt: '2026-12-07T00:00:00.000Z' };
}
function matchData(id, tournamentId) {
  return { id: id, tournamentId: tournamentId, teamAId: 'ta', teamBId: 'tb', label: 'Match 1',
    venue: 'Turf', date: '2026-12-16', overs: null, settings: {}, status: 'upcoming',
    toss: null, battingFirstTeamId: null, playingXI: {}, scorers: [], result: null,
    createdAt: '2026-12-07T00:00:00.000Z', updatedAt: '2026-12-07T00:00:00.000Z' };
}
function scoreData(matchId, balls) {
  var events = [];
  for (var i = 0; i < balls; i++) events.push({ type: 'ball', runs: 1 });
  return { matchId: matchId, status: 'live',
    innings: [{ battingTeamId: 'ta', bowlingTeamId: 'tb', events: events, status: 'in-progress' }],
    updatedAt: '', updatedBy: '' };
}

(async function main() {
  section('Setup');
  var r = await call(H.setup, { query: { token: 'wrong' } });
  check('setup rejects bad token', r.status === 403);
  r = await call(H.setup, { query: { token: 'test-setup-token' } });
  check('setup seeds', r.status === 200 && r.json.seeded === true);
  r = await call(H.setup, { headers: { 'x-setup-token': 'test-setup-token' } });
  check('setup idempotent', r.status === 200 && r.json.seeded === false);
  check('exactly one admin seeded', (await db.listUsers()).length === 1);

  section('Login / JWT');
  r = await call(H.login, { body: { username: 'admin', password: 'wrong' } });
  check('bad password -> 401', r.status === 401);
  r = await call(H.login, { body: { username: 'nobody', password: 'x' } });
  check('unknown user -> 401', r.status === 401);
  r = await call(H.login, { body: { username: 'admin', password: 'admin123' } });
  check('login ok returns token + user', r.status === 200 && !!r.json.token && r.json.user.username === 'admin');
  check('login response hides password hash', !('passwordHash' in r.json.user));
  var adminToken = r.json.token;
  var admin = await Auth.userFromHeaders(db, { authorization: 'Bearer ' + adminToken });
  check('JWT resolves to admin user', !!admin && admin.username === 'admin');
  r = await call(H.me, { user: admin });
  check('me returns current user', r.status === 200 && r.json.user.role === 'admin');
  r = await call(H.me, {});
  check('me without token -> 401', r.status === 401);
  r = await call(H.putTournament, { body: { data: tournamentData('t_x', 'X') }, params: { id: 't_x' } });
  check('mutation without token -> 401', r.status === 401);

  section('Users (admin)');
  r = await call(H.createUser, { body: { username: 'sneaky', password: 'secret1' } });
  check('non-admin cannot create users', r.status === 401);
  async function mkUser(username) {
    var res = await call(H.createUser, { user: admin, body: { username: username, password: 'secret1', displayName: username } });
    return res.json.user;
  }
  var scorer = await mkUser('scorer1');
  var coowner = await mkUser('coowner1');
  var coorg = await mkUser('coorg1');
  check('admin creates users', !!scorer.id && !!coowner.id && !!coorg.id);
  r = await call(H.createUser, { user: admin, body: { username: 'SCORER1', password: 'secret1' } });
  check('duplicate username (case-insensitive) rejected', r.status === 400);
  var scorerFull = await db.getUserById(scorer.id);
  var coownerFull = await db.getUserById(coowner.id);
  var coorgFull = await db.getUserById(coorg.id);

  section('Tournament create + assignments');
  r = await call(H.putTournament, { user: admin, params: { id: 't_1' }, body: { data: tournamentData('t_1', 'Fronture Cup') } });
  check('create tournament', r.status === 200);
  check('ownerId forced to caller', r.json.tournament.ownerId === admin.id);
  check('assignments stripped on create', r.json.tournament.assignments.length === 0);
  var t1 = r.json.tournament;

  r = await call(H.postAssignment, { user: admin, params: { id: 't_1' }, body: { userId: scorer.id, role: 'scorer' } });
  check('admin assigns scorer', r.status === 200 && r.json.changed === true);
  r = await call(H.postAssignment, { user: admin, params: { id: 't_1' }, body: { userId: coowner.id, role: 'co-owner' } });
  check('admin assigns co-owner', r.status === 200);
  r = await call(H.postAssignment, { user: admin, params: { id: 't_1' }, body: { userId: coorg.id, role: 'co-organizer' } });
  check('admin assigns co-organizer', r.status === 200);
  r = await call(H.postAssignment, { user: scorerFull, params: { id: 't_1' }, body: { userId: scorer.id, role: 'co-organizer' } });
  check('scorer cannot manage assignments', r.status === 403);
  r = await call(H.postAssignment, { user: coorgFull, params: { id: 't_1' }, body: { userId: scorer.id, role: 'co-owner' } });
  check('co-organizer cannot grant co-owner', r.status === 403 && r.json.error === 'owner-level-required');
  r = await call(H.postAssignment, { user: coorgFull, params: { id: 't_1' }, body: { userId: coowner.id, role: 'viewer' } });
  check('co-organizer cannot touch a co-owner', r.status === 403);
  r = await call(H.postAssignment, { user: coownerFull, params: { id: 't_1' }, body: { userId: scorer.id, role: 'scorer' } });
  check('co-owner can manage assignments (no-change ok)', r.status === 200 && r.json.changed === false);
  r = await call(H.postAssignment, { user: admin, params: { id: 't_1' }, body: { userId: admin.id, role: 'viewer' } });
  check('owner assignment protected', r.status === 400 && r.json.error === 'owner-protected');
  r = await call(H.deleteAssignment, { user: coownerFull, params: { id: 't_1', userId: admin.id } });
  check('owner cannot be removed', r.status === 400 && r.json.error === 'owner-protected');
  t1 = (await db.getTournament('t_1')).data;
  var tampered = JSON.parse(JSON.stringify(t1));
  tampered.assignments = [];
  r = await call(H.putTournament, { user: coownerFull, params: { id: 't_1' }, body: { data: tampered, expectedUpdatedAt: t1.updatedAt } });
  check('assignments via tournament PUT rejected', r.status === 400 && r.json.error === 'assignments-via-endpoint');
  var renamed = JSON.parse(JSON.stringify(t1)); renamed.name = 'Fronture Cup S2';
  r = await call(H.putTournament, { user: coownerFull, params: { id: 't_1' }, body: { data: renamed, expectedUpdatedAt: '2000-01-01T00:00:00.000Z' } });
  check('stale tournament PUT -> 409', r.status === 409 && r.json.error === 'version-conflict');
  r = await call(H.putTournament, { user: coownerFull, params: { id: 't_1' }, body: { data: renamed, expectedUpdatedAt: t1.updatedAt } });
  check('co-owner renames tournament', r.status === 200 && r.json.tournament.name === 'Fronture Cup S2');

  section('Match create + diff authorization');
  r = await call(H.putMatch, { user: scorerFull, params: { id: 'm_1' }, body: { data: matchData('m_1', 't_1') } });
  check('scorer cannot create match', r.status === 403);
  r = await call(H.putMatch, { user: coownerFull, params: { id: 'm_1' }, body: { data: matchData('m_1', 't_1') } });
  check('co-owner creates match', r.status === 200);
  var m1 = r.json.match;
  var venueEdit = JSON.parse(JSON.stringify(m1)); venueEdit.venue = 'Other Turf';
  r = await call(H.putMatch, { user: scorerFull, params: { id: 'm_1' }, body: { data: venueEdit, expectedUpdatedAt: m1.updatedAt } });
  check('scorer cannot edit match fields', r.status === 403);
  var scorersEdit = JSON.parse(JSON.stringify(m1)); scorersEdit.scorers = [scorer.id];
  r = await call(H.putMatch, { user: scorerFull, params: { id: 'm_1' }, body: { data: scorersEdit, expectedUpdatedAt: m1.updatedAt } });
  check('scorer cannot assign match scorers', r.status === 403);
  r = await call(H.putMatch, { user: coorgFull, params: { id: 'm_1' }, body: { data: scorersEdit, expectedUpdatedAt: m1.updatedAt } });
  check('co-organizer assigns match scorer', r.status === 200);
  m1 = r.json.match;
  var started = JSON.parse(JSON.stringify(m1));
  started.toss = { winnerTeamId: 'ta', decision: 'bat' };
  started.battingFirstTeamId = 'ta';
  started.status = 'live';
  r = await call(H.putMatch, { user: scorerFull, params: { id: 'm_1' }, body: { data: started, expectedUpdatedAt: m1.updatedAt } });
  check('assigned scorer can set up + start match', r.status === 200);
  m1 = r.json.match;
  var lateVenue = JSON.parse(JSON.stringify(m1)); lateVenue.venue = 'Late Change';
  r = await call(H.putMatch, { user: coownerFull, params: { id: 'm_1' }, body: { data: lateVenue, expectedUpdatedAt: m1.updatedAt } });
  check('live match edit locked for organizers', r.status === 403);

  section('Score versioning');
  r = await call(H.putScore, { user: scorerFull, params: { matchId: 'm_1' }, body: { data: scoreData('m_1', 1), redo: [], expectedVersion: 0 } });
  check('first score PUT -> version 1', r.status === 200 && r.json.version === 1);
  r = await call(H.putScore, { user: coownerFull, params: { matchId: 'm_1' }, body: { data: scoreData('m_1', 1), redo: [], expectedVersion: 0 } });
  check('stale score PUT -> 409 with currentVersion', r.status === 409 && r.json.error === 'version-conflict' && r.json.currentVersion === 1);
  r = await call(H.getScore, { params: { matchId: 'm_1' } });
  check('public can read live score', r.status === 200 && r.json.version === 1);
  r = await call(H.putScore, { user: coownerFull, params: { matchId: 'm_1' }, body: { data: scoreData('m_1', 2), redo: [{ x: 1 }], expectedVersion: 1 } });
  check('retry with fresh version -> version 2', r.status === 200 && r.json.version === 2);
  r = await call(H.getScore, { user: coownerFull, params: { matchId: 'm_1' } });
  check('redo stack round-trips', r.json.redo.length === 1);
  r = await call(H.putScore, { user: coownerFull, params: { matchId: 'm_1' }, body: { data: scoreData('m_1', 2), redo: [], expectedVersion: 2 } });
  check('redo cleared -> version 3', r.status === 200 && r.json.version === 3);
  var finished = JSON.parse(JSON.stringify(m1));
  finished.status = 'completed';
  finished.result = { winnerTeamId: 'ta', margin: 'won', mom: null };
  r = await call(H.putMatch, { user: scorerFull, params: { id: 'm_1' }, body: { data: finished, expectedUpdatedAt: m1.updatedAt } });
  check('scorer finishes match (result + completed)', r.status === 200);
  m1 = r.json.match;
  r = await call(H.putScore, { user: scorerFull, params: { matchId: 'm_1' }, body: { data: scoreData('m_1', 3), redo: [], expectedVersion: 2 } });
  check('score PUT on completed match -> 409 match-completed', r.status === 409 && r.json.error === 'match-completed');
  var momEdit = JSON.parse(JSON.stringify(m1)); momEdit.result.mom = 'p_1';
  r = await call(H.putMatch, { user: scorerFull, params: { id: 'm_1' }, body: { data: momEdit, expectedUpdatedAt: m1.updatedAt } });
  check('scorer cannot override Man of the Match', r.status === 403);
  r = await call(H.putMatch, { user: coownerFull, params: { id: 'm_1' }, body: { data: momEdit, expectedUpdatedAt: m1.updatedAt } });
  check('organizer sets Man of the Match after finish', r.status === 200);
  m1 = r.json.match;

  section('State / changes / tombstones');
  r = await call(H.state, {});
  check('public state has tournament + match', r.json.tournaments.length === 1 && r.json.matches.length === 1);
  check('public state hides users', r.json.users.length === 0);
  check('public state scores index present', r.json.scoresIndex.m_1 && r.json.scoresIndex.m_1.version === 3);
  check('completed score lazy (not inlined)', !r.json.scores.m_1);
  r = await call(H.state, { user: admin });
  check('logged-in state includes users-lite', r.json.users.length === 4 && !('passwordHash' in r.json.users[0]));
  var watermark = r.json.serverTime;
  r = await call(H.putMatch, { user: coownerFull, params: { id: 'm_2' }, body: { data: matchData('m_2', 't_1') } });
  check('second match created', r.status === 200);
  r = await call(H.changes, { query: { since: watermark, epoch: '0' } });
  check('changes returns only newer match', r.json.matches.length === 1 && r.json.matches[0].id === 'm_2');
  check('changes has no tombstones yet', r.json.tombstones.length === 0);
  r = await call(H.deleteMatch, { user: coownerFull, params: { id: 'm_2' } });
  check('co-owner deletes match', r.status === 200);
  r = await call(H.changes, { query: { since: watermark, epoch: '0' } });
  check('changes carries match tombstone', r.json.tombstones.some(function (t) { return t.id === 'm_2' && t.kind === 'match'; }));
  r = await call(H.changes, { query: { since: watermark, epoch: 'stale-epoch' } });
  check('epoch mismatch -> epochChanged', r.json.epochChanged === true);

  section('Private visibility');
  r = await call(H.putTournament, { user: admin, params: { id: 't_priv' }, body: { data: tournamentData('t_priv', 'Secret Cup', 'private') } });
  check('private tournament created', r.status === 200);
  r = await call(H.state, {});
  check('private tournament hidden from public', !r.json.tournaments.some(function (t) { return t.id === 't_priv'; }));
  r = await call(H.state, { user: scorerFull });
  check('private tournament hidden from unassigned user', !r.json.tournaments.some(function (t) { return t.id === 't_priv'; }));
  r = await call(H.state, { user: admin });
  check('private tournament visible to admin', r.json.tournaments.some(function (t) { return t.id === 't_priv'; }));
  await call(H.postAssignment, { user: admin, params: { id: 't_priv' }, body: { userId: scorer.id, role: 'viewer' } });
  r = await call(H.state, { user: scorerFull });
  check('private tournament visible after assignment', r.json.tournaments.some(function (t) { return t.id === 't_priv'; }));

  section('Delete tournament permissions');
  r = await call(H.deleteTournament, { user: scorerFull, params: { id: 't_1' } });
  check('scorer cannot delete tournament', r.status === 403);
  r = await call(H.deleteTournament, { user: coorgFull, params: { id: 't_1' } });
  check('co-organizer cannot delete tournament', r.status === 403);

  section('Export / import round-trip');
  r = await call(H.exportData, { user: scorerFull });
  check('non-admin full export -> 403', r.status === 403);
  r = await call(H.exportData, { user: admin });
  check('admin export returns dataset', r.status === 200 && r.json.keys.cricket_tournaments.length === 2);
  var dataset = r.json;
  r = await call(H.exportData, { user: coownerFull, query: { tournamentId: 't_1' } });
  check('co-owner per-tournament export', r.status === 200 && r.json.kind === 'tournament' && r.json.matches.length === 1);
  r = await call(H.resetData, { user: admin, body: { confirm: 'RESET' } });
  check('reset ok', r.status === 200);
  r = await call(H.state, { user: admin });
  check('reset wipes tournaments', r.json.tournaments.length === 0);
  var staleAdmin = await Auth.userFromHeaders(db, { authorization: 'Bearer ' + adminToken });
  check('old JWT invalid after reset (epoch bump)', staleAdmin === null);
  r = await call(H.login, { body: { username: 'admin', password: 'admin123' } });
  check('reset reseeds admin/admin123', r.status === 200);
  admin = await Auth.userFromHeaders(db, { authorization: 'Bearer ' + r.json.token });
  r = await call(H.importData, { user: admin, body: { dataset: dataset } });
  check('import ok', r.status === 200);
  r = await call(H.state, { user: admin });
  check('import restores tournaments + matches', r.json.tournaments.length === 2 && r.json.matches.length === 1);
  r = await call(H.getScore, { user: admin, params: { matchId: 'm_1' } });
  check('import restores score', r.status === 200 && r.json.data && r.json.data.innings[0].events.length === 2);
  r = await call(H.login, { body: { username: 'scorer1', password: 'secret1' } });
  check('imported user password still works (bcrypt)', r.status === 200);

  section('Legacy FNV import');
  var legacyDataset = JSON.parse(JSON.stringify(dataset));
  legacyDataset.keys.cricket_users = legacyDataset.keys.cricket_users.map(function (u) {
    if (u.username === 'scorer1') u.passwordHash = Auth.legacyHash('secret1');
    return u;
  });
  r = await call(H.importData, { user: admin, body: { dataset: legacyDataset } });
  check('legacy import ok', r.status === 200);
  r = await call(H.login, { body: { username: 'scorer1', password: 'secret1' } });
  check('legacy FNV password logs in', r.status === 200);
  var upgraded = await db.getUserByUsername('scorer1');
  check('hash upgraded to bcrypt on login', upgraded.passwordHash.indexOf('$2') === 0);

  section('User delete strips references');
  var scorer2 = await db.getUserByUsername('scorer1');
  r = await call(H.deleteUser, { user: admin, params: { id: admin.id } });
  check('admin cannot delete self', r.status === 400);
  r = await call(H.deleteUser, { user: admin, params: { id: scorer2.id } });
  check('admin deletes user', r.status === 200);
  var tAfter = (await db.getTournament('t_1')).data;
  check('assignment stripped on user delete', !tAfter.assignments.some(function (a) { return a.userId === scorer2.id; }));
  var mAfter = (await db.getMatch('m_1')).data;
  check('scorer ref stripped on user delete', mAfter.scorers.indexOf(scorer2.id) === -1);

  section('Activity');
  var coowner2 = await db.getUserByUsername('coowner1');
  r = await call(H.postActivity, { user: coowner2, body: { action: 'score.ball', details: 'Ball recorded' } });
  check('client activity stamped with caller', r.status === 200 && r.json.entry.userId === coowner2.id);
  r = await call(H.getActivity, { user: coowner2 });
  check('activity list admin-only', r.status === 403);
  r = await call(H.getActivity, { user: admin });
  check('admin sees activity incl. server-logged entries',
    r.json.activity.some(function (e) { return e.action === 'user.create'; }) &&
    r.json.activity.some(function (e) { return e.action === 'score.ball'; }));

  section('Co-owner delete (final)');
  r = await call(H.deleteTournament, { user: coowner2, params: { id: 't_1' } });
  check('co-owner can delete tournament', r.status === 200);
  check('matches cascaded', (await db.getMatch('m_1')) === null);
  check('score cascaded', (await db.getScore('m_1')) === null);

  section('Grouped entry routing (Vercel file routing simulation)');
  var dispatch = require('../api/_lib/dispatch.js');
  var entrySingle = require('../api/[action].js');
  var entryAuth = require('../api/auth/[action].js');
  var entryTournament = require('../api/tournaments/[id].js');
  var entryAssignments = require('../api/tournaments/[id]/assignments.js');
  var entryAssignmentUser = require('../api/tournaments/[id]/assignments/[userId].js');
  var entryMatch = require('../api/matches/[id].js');
  var entryResetScore = require('../api/matches/[id]/reset-score.js');
  var entryScore = require('../api/scores/[matchId].js');
  var entryUser = require('../api/users/[id].js');

  check('single entry knows health/setup/state/changes/settings/export/import/reset/activity/users',
    ['health', 'setup', 'state', 'changes', 'settings', 'export', 'import', 'reset', 'activity', 'users']
      .every(function (a) { return !!dispatch._single[a]; }));
  check('auth entry knows login/me/change-password',
    ['login', 'me', 'change-password'].every(function (a) { return !!dispatch._auth[a]; }));
  check('fixedParams reads Vercel query params (nested)',
    JSON.stringify(dispatch._fixedParams(dispatch._fixed.tournamentAssignmentUser,
      { query: { id: 't_9', userId: 'u_9' }, url: '/api/tournaments/t_9/assignments/u_9' })) === '{"id":"t_9","userId":"u_9"}');
  check('fixedParams falls back to URL and decodes ids',
    JSON.stringify(dispatch._fixedParams(dispatch._fixed.tournamentAssignments,
      { url: '/api/tournaments/t%20x/assignments' })) === '{"id":"t x"}');
  check('fixedParams rejects wrong shape',
    dispatch._fixedParams(dispatch._fixed.score, { url: '/api/tournaments/t_1' }) === null);
  check('actionOf prefers Vercel query.action',
    dispatch._actionOf({ query: { action: 'login' }, url: '/api/auth/login' }, 1, 'auth') === 'login');
  check('actionOf falls back to URL segment',
    dispatch._actionOf({ url: '/api/auth/change-password' }, 1, 'auth') === 'change-password');

  function mockRes() {
    return { statusCode: 0, headers: {}, body: '',
      setHeader: function (k, v) { this.headers[k] = v; },
      end: function (b) { this.body = b || ''; } };
  }
  /* Simulate Vercel: req.query carries dynamic params merged with the
   * query string; req.url carries the encoded path + query string. */
  function vq(url, params) {
    var q = {};
    new URL(url, 'http://localhost').searchParams.forEach(function (v, k) { q[k] = v; });
    Object.keys(params || {}).forEach(function (k) { q[k] = params[k]; });
    return q;
  }
  async function entryCall(entry, method, url, params, opts) {
    opts = opts || {};
    var req = { method: method, url: url, headers: opts.headers || {}, body: opts.body };
    if (!opts.noQuery) req.query = vq(url, params);
    var res = mockRes();
    await entry(req, res);
    var json = null;
    try { json = JSON.parse(res.body); } catch (e) { /* leave null */ }
    return { status: res.statusCode, json: json };
  }

  r = await entryCall(entrySingle, 'GET', '/api/health', { action: 'health' });
  check('entry [action] GET /api/health -> 200', r.status === 200 && r.json.ok === true && r.json.mode === 'cloud');
  r = await entryCall(entrySingle, 'GET', '/api/definitely-not-a-route', { action: 'definitely-not-a-route' });
  check('entry unknown action -> 404 JSON', r.status === 404 && r.json.error === 'not-found');
  r = await entryCall(entryAuth, 'POST', '/api/auth/nope', { action: 'nope' }, { body: {} });
  check('entry unknown auth action -> 404 JSON', r.status === 404 && r.json.error === 'not-found');
  r = await entryCall(entrySingle, 'POST', '/api/health', { action: 'health' }, { body: {} });
  check('entry wrong method -> 405', r.status === 405 && r.json.error === 'method-not-allowed');
  r = await entryCall(entrySingle, 'GET', '/api/users', { action: 'users' });
  check('entry GET /api/users -> 405 (POST only)', r.status === 405);
  r = await entryCall(entryTournament, 'GET', '/api/tournaments/t_disp', { id: 't_disp' });
  check('entry GET /api/tournaments/:id -> 405 (PUT/DELETE only)', r.status === 405);
  r = await entryCall(entryScore, 'POST', '/api/scores/m_disp', { matchId: 'm_disp' }, { body: {} });
  check('entry POST /api/scores/:id -> 405', r.status === 405);
  r = await entryCall(entryScore, 'GET', '/api/nope', null, { noQuery: true });
  check('entry fixed route with wrong shape -> 404 JSON', r.status === 404 && r.json.error === 'not-found');
  r = await entryCall(entrySingle, 'GET', '/api/setup?token=test-setup-token', { action: 'setup' });
  check('entry setup with ?token= -> 200 idempotent', r.status === 200 && r.json.seeded === false);

  r = await entryCall(entryAuth, 'POST', '/api/auth/login', { action: 'login' },
    { body: { username: 'admin', password: 'admin123' } });
  check('entry auth/login -> 200 + token', r.status === 200 && !!r.json.token);
  var dAuth = { authorization: 'Bearer ' + r.json.token };
  r = await entryCall(entryAuth, 'GET', '/api/auth/me', { action: 'me' }, { headers: dAuth });
  check('entry auth/me with Bearer -> 200', r.status === 200 && r.json.user.username === 'admin');
  r = await entryCall(entryAuth, 'POST', '/api/auth/change-password', { action: 'change-password' },
    { headers: dAuth, body: { currentPassword: 'admin123', newPassword: 'admin1234' } });
  check('entry auth/change-password -> 200', r.status === 200);
  r = await entryCall(entryAuth, 'POST', '/api/auth/login', { action: 'login' },
    { body: { username: 'admin', password: 'admin1234' } });
  check('entry login with new password -> 200', r.status === 200 && !!r.json.token);
  var dAuth2 = { authorization: 'Bearer ' + r.json.token };
  r = await entryCall(entryAuth, 'POST', '/api/auth/change-password', { action: 'change-password' },
    { headers: dAuth2, body: { currentPassword: 'admin1234', newPassword: 'admin123' } });
  check('entry change-password back -> 200', r.status === 200);

  r = await entryCall(entryTournament, 'PUT', '/api/tournaments/t_disp', { id: 't_disp' },
    { headers: dAuth, body: { data: tournamentData('t_disp', 'Dispatch Cup') } });
  check('entry PUT tournament -> 200', r.status === 200 && r.json.tournament.id === 't_disp');
  r = await entryCall(entryTournament, 'PUT', '/api/tournaments/t%20disp2', { id: 't disp2' },
    { headers: dAuth, body: { data: tournamentData('t disp2', 'Encoded Cup') } });
  check('entry Vercel-decoded id reaches handler', r.status === 200 && r.json.tournament.id === 't disp2');
  r = await entryCall(entryTournament, 'PUT', '/api/tournaments/t%20disp3', null,
    { headers: dAuth, body: { data: tournamentData('t disp3', 'URL Fallback Cup') }, noQuery: true });
  check('entry URL-fallback decodes encoded id', r.status === 200 && r.json.tournament.id === 't disp3');

  r = await entryCall(entrySingle, 'POST', '/api/users', { action: 'users' },
    { headers: dAuth, body: { username: 'disp1', password: 'secret1', displayName: 'Disp One' } });
  check('entry create user via [action]=users -> 200', r.status === 200 && !!r.json.user.id);
  var dispUserId = r.json.user.id;
  r = await entryCall(entryUser, 'PUT', '/api/users/' + dispUserId, { id: dispUserId },
    { headers: dAuth, body: { displayName: 'Disp Uno' } });
  check('entry PUT user -> 200', r.status === 200 && r.json.user.displayName === 'Disp Uno');
  r = await entryCall(entryAssignments, 'POST', '/api/tournaments/t_disp/assignments', { id: 't_disp' },
    { headers: dAuth, body: { userId: dispUserId, role: 'scorer' } });
  check('entry POST assignment -> 200', r.status === 200);
  r = await entryCall(entryAssignmentUser, 'DELETE', '/api/tournaments/t_disp/assignments/' + dispUserId,
    { id: 't_disp', userId: dispUserId }, { headers: dAuth });
  check('entry DELETE assignment (nested params) -> 200', r.status === 200);

  r = await entryCall(entryMatch, 'PUT', '/api/matches/m_disp', { id: 'm_disp' },
    { headers: dAuth, body: { data: matchData('m_disp', 't_disp') } });
  check('entry PUT match (create) -> 200', r.status === 200);
  r = await entryCall(entryScore, 'PUT', '/api/scores/m_disp', { matchId: 'm_disp' },
    { headers: dAuth, body: { data: scoreData('m_disp', 1), redo: [], expectedVersion: 0 } });
  check('entry PUT score -> version 1', r.status === 200 && r.json.version === 1);
  r = await entryCall(entryScore, 'GET', '/api/scores/m_disp', { matchId: 'm_disp' });
  check('entry GET score (public) -> 200', r.status === 200 && r.json.version === 1);
  r = await entryCall(entryResetScore, 'POST', '/api/matches/m_disp/reset-score', { id: 'm_disp' },
    { headers: dAuth, body: {} });
  check('entry reset-score -> 200', r.status === 200 && r.json.match.status === 'upcoming');
  r = await entryCall(entrySingle, 'PUT', '/api/settings', { action: 'settings' },
    { headers: dAuth, body: { data: { squadSize: 11 } } });
  check('entry PUT settings -> 200', r.status === 200);
  r = await entryCall(entrySingle, 'GET', '/api/state', { action: 'state' }, { headers: dAuth });
  check('entry state -> 200 with epoch', r.status === 200 && r.json.epoch != null);
  var dEpoch = r.json.epoch;
  var dWatermark = r.json.serverTime;

  section('Changes watermark robustness (live 500 regression)');
  check('normalizeSince(0 string) -> epoch', Db.normalizeSince('0') === '1970-01-01T00:00:00.000Z');
  check('normalizeSince(0 number) -> epoch', Db.normalizeSince(0) === '1970-01-01T00:00:00.000Z');
  check('normalizeSince(garbage) -> epoch', Db.normalizeSince('not-a-date') === '1970-01-01T00:00:00.000Z');
  check('normalizeSince(missing) -> epoch', Db.normalizeSince(undefined) === '1970-01-01T00:00:00.000Z');
  check('normalizeSince(ISO) canonicalizes',
    Db.normalizeSince('2026-12-07T05:00:00+06:00') === '2026-12-06T23:00:00.000Z');
  r = await entryCall(entrySingle, 'GET', '/api/changes?since=0&epoch=' + encodeURIComponent(dEpoch), { action: 'changes' });
  check('entry changes since=0 -> 200 full payload',
    r.status === 200 && !r.json.epochChanged && r.json.tournaments.some(function (t) { return t.id === 't_disp'; }));
  r = await entryCall(entrySingle, 'GET', '/api/changes?since=not-a-date', { action: 'changes' });
  check('entry changes malformed since, missing epoch -> 200', r.status === 200 && !r.json.epochChanged);
  r = await entryCall(entrySingle, 'GET', '/api/changes?since=' + encodeURIComponent(dWatermark) + '&epoch=' + encodeURIComponent(dEpoch), { action: 'changes' });
  check('entry changes real watermark -> 200', r.status === 200 && !r.json.epochChanged);
  var wm2 = r.json.serverTime;
  r = await entryCall(entryTournament, 'PUT', '/api/tournaments/t_disp4', { id: 't_disp4' },
    { headers: dAuth, body: { data: tournamentData('t_disp4', 'Watermark Cup') } });
  check('entry PUT tournament after watermark -> 200', r.status === 200);
  r = await entryCall(entrySingle, 'GET', '/api/changes?since=' + encodeURIComponent(wm2) + '&epoch=' + encodeURIComponent(dEpoch), { action: 'changes' });
  check('entry changes returns only newer tournament',
    r.status === 200 && r.json.tournaments.length === 1 && r.json.tournaments[0].id === 't_disp4');
  r = await call(H.changes, { query: { since: '0' } });
  check('handler changes since=0 -> 200', r.status === 200 && r.json.ok === true);

  section('Neon SQL watermark binding (fake sql)');
  var sqlCalls = [];
  function fakeSql(strings) {
    var vals = Array.prototype.slice.call(arguments, 1);
    var text = strings.join('?');
    sqlCalls.push({ text: text, vals: vals });
    if (text.indexOf('to_regclass') !== -1) return Promise.resolve([{ t: 'meta' }]);
    return Promise.resolve([]);
  }
  var ndb = Db.createNeonDb(fakeSql);
  await ndb.listTournamentsSince('0');
  var lastCall = sqlCalls[sqlCalls.length - 1];
  check('Neon listTournamentsSince binds epoch ISO + cast for since=0',
    lastCall.vals[0] === '1970-01-01T00:00:00.000Z' && lastCall.text.indexOf('::timestamptz') !== -1);
  await ndb.listMatchesSince('garbage');
  lastCall = sqlCalls[sqlCalls.length - 1];
  check('Neon listMatchesSince binds epoch ISO for garbage',
    lastCall.vals[0] === '1970-01-01T00:00:00.000Z');
  sqlCalls.length = 0;
  await ndb.listScoreChangesSince(0);
  check('Neon listScoreChangesSince binds epoch ISO on all 3 queries',
    sqlCalls.length === 3 && sqlCalls.every(function (c) { return c.vals[0] === '1970-01-01T00:00:00.000Z'; }));
  await ndb.listTombstonesSince('2026-12-07T05:00:00+06:00');
  lastCall = sqlCalls[sqlCalls.length - 1];
  check('Neon listTombstonesSince canonicalizes offset ISO',
    lastCall.vals[0] === '2026-12-06T23:00:00.000Z');
  await ndb.listActivitySince(undefined);
  lastCall = sqlCalls[sqlCalls.length - 1];
  check('Neon listActivitySince binds epoch ISO when missing',
    lastCall.vals[0] === '1970-01-01T00:00:00.000Z');
  sqlCalls.length = 0;
  await ndb.putTournament({ id: 't_sql', ownerId: 'u1' }, '0');
  lastCall = sqlCalls[sqlCalls.length - 1];
  check('Neon putTournament never binds raw 0 as timestamptz',
    lastCall.vals[3] !== '0' && !isNaN(Date.parse(lastCall.vals[3])) && lastCall.text.indexOf('::timestamptz') !== -1);
  sqlCalls.length = 0;
  var sqlScoreRes = await ndb.putScore('m_sql', { matchId: 'm_sql' }, 'not-a-number', null, 'garbage');
  var insertCall = sqlCalls.filter(function (c) { return c.text.indexOf('INSERT INTO scores') !== -1; })[0];
  check('Neon putScore sanitizes version + stamp params',
    !!insertCall && insertCall.vals[3] !== 'garbage' && !isNaN(Date.parse(insertCall.vals[3])) && sqlScoreRes.ok === false);

  section('Grouped entry cleanup paths');
  r = await entryCall(entrySingle, 'GET', '/api/export?tournamentId=t_disp', { action: 'export' }, { headers: dAuth });
  check('entry export keeps ?tournamentId= -> 200', r.status === 200 && r.json.kind === 'tournament');
  r = await entryCall(entryUser, 'DELETE', '/api/users/' + dispUserId, { id: dispUserId }, { headers: dAuth });
  check('entry DELETE user -> 200', r.status === 200);
  r = await entryCall(entryMatch, 'DELETE', '/api/matches/m_disp', { id: 'm_disp' }, { headers: dAuth });
  check('entry DELETE match -> 200', r.status === 200);
  r = await entryCall(entryTournament, 'DELETE', '/api/tournaments/t_disp', { id: 't_disp' }, { headers: dAuth });
  check('entry DELETE tournament -> 200', r.status === 200);
  r = await entryCall(entrySingle, 'POST', '/api/activity', { action: 'activity' },
    { headers: dAuth, body: { action: 'dispatch.test', details: 'via grouped entry' } });
  check('entry POST activity -> 200', r.status === 200);
  r = await entryCall(entrySingle, 'GET', '/api/activity', { action: 'activity' }, { headers: dAuth });
  check('entry GET activity -> 200', r.status === 200 && r.json.activity.some(function (e) { return e.action === 'dispatch.test'; }));

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch(function (e) {
  console.error('Test crashed:', e && e.stack || e);
  process.exit(1);
});

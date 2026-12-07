/*
 * api/_lib/handlers.js — All cloud API endpoint logic.
 *
 * Handlers are plain async functions: (ctx) -> {status, json}, where
 * ctx = {db, user, body, params, query, headers}. `user` is the full
 * user record resolved from the JWT (or null for public calls). Route
 * files under api/ are thin HTTP adapters (see _lib/http.js), which
 * keeps every rule here unit-testable against the in-memory DB.
 *
 * Authorization reuses the SAME permission logic as the browser:
 * js/permissions.js is required directly (no forked rules). Every
 * mutation re-checks can()/canManageAssignment server-side; hiding a
 * button in the UI is never the only line of defence.
 *
 * Concurrency: tournament/match PUTs accept expectedUpdatedAt
 * (409 on stale); score PUTs are version-checked in the DB layer
 * (409 {error:'version-conflict', currentVersion}).
 *
 * Activity log: the server stamps entries for login, user management,
 * assignment changes, data export/import, setup and reset. UI-level
 * events (ball-by-ball, toss, fixtures, ...) are posted by the client
 * to POST /api/activity, recorded under the JWT caller's userId —
 * the same texts local mode writes, transported.
 */
'use strict';

var Permissions = require('../../js/permissions.js');
var Settings = require('../../js/settings.js');
var Auth = require('./auth.js');
var clone = require('./db.js').clone;
var normalizeSince = require('./db.js').normalizeSince;

function ok(json) { return { status: 200, json: json }; }
function err(status, error, extra) {
  var json = { ok: false, error: error };
  if (extra) Object.keys(extra).forEach(function (k) { json[k] = extra[k]; });
  return { status: status, json: json };
}
function uid(prefix) {
  return (prefix || 'id') + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 9);
}
function msOf(iso) { var t = Date.parse(iso || ''); return isNaN(t) ? 0 : t; }
function deepEqual(a, b) { return JSON.stringify(a == null ? null : a) === JSON.stringify(b == null ? null : b); }
function isAdmin(user) { return Permissions.isAdmin(user); }

async function logActivity(db, userId, action, details) {
  await db.insertActivity({ id: uid('act'), at: db.now(), userId: userId || null,
    action: action, details: details || '' });
}
function userLabel(user) { return user ? (user.displayName || user.username) : 'Someone'; }
async function userLabelById(db, userId) {
  var u = await db.getUserById(userId);
  return u ? (u.displayName || u.username) : userId;
}

/* ---------- visibility ---------- */
async function visibleTournamentIds(db, user) {
  var all = await db.listTournaments();
  var ids = {};
  all.forEach(function (r) { if (Permissions.canViewTournament(user, r.data)) ids[r.id] = true; });
  return ids;
}
function matchVisible(matchData, visibleIds) {
  if (!matchData.tournamentId) return true; // standalone matches are public
  return !!visibleIds[matchData.tournamentId];
}
async function tournamentData(db, tournamentId) {
  if (!tournamentId) return null;
  var row = await db.getTournament(tournamentId);
  return row ? row.data : null;
}

/* ---------- health / setup ---------- */
async function health(ctx) {
  return ok({ ok: true, mode: 'cloud', serverTime: ctx.db.now(),
    setup: await ctx.db.isInitialized() });
}

async function seedFresh(ctx) {
  var stamp = ctx.db.now();
  await ctx.db.insertUser({ id: 'u_admin', username: 'admin', displayName: 'Administrator',
    passwordHash: Auth.hashPassword('admin123'), role: 'admin', active: true, createdAt: stamp });
  await ctx.db.putSettings(clone(Settings.DEFAULT_SETTINGS), stamp);
  await logActivity(ctx.db, 'u_admin', 'seed',
    'Fresh install seeded (admin account only — no demo data).');
}

async function setup(ctx) {
  var expected = process.env.SETUP_TOKEN;
  var given = (ctx.headers && (ctx.headers['x-setup-token'] || ctx.headers['X-Setup-Token'])) ||
    (ctx.query && ctx.query.token);
  if (!expected || given !== expected) return err(403, 'invalid-setup-token');
  await ctx.db.init();
  var users = await ctx.db.listUsers();
  var seeded = false;
  if (!users.length) { await seedFresh(ctx); seeded = true; }
  if (!(await ctx.db.getSettings())) {
    await ctx.db.putSettings(clone(Settings.DEFAULT_SETTINGS), ctx.db.now());
  }
  if ((await ctx.db.getMeta('epoch')) == null) await ctx.db.setMeta('epoch', '0');
  return ok({ ok: true, seeded: seeded,
    message: seeded ? 'Database created and seeded. Log in as admin / admin123 and change the password.'
      : 'Database already set up.' });
}

/* ---------- auth ---------- */
async function login(ctx) {
  var body = ctx.body || {};
  var user = await ctx.db.getUserByUsername(body.username);
  if (!user) return err(401, 'User not found.');
  if (!user.active) return err(403, 'This account is deactivated. Contact the admin.');
  var v = Auth.verifyPassword(body.password, user.passwordHash);
  if (!v.ok) return err(401, 'Incorrect password.');
  if (v.needsRehash) {
    await ctx.db.updateUser(user.id, { passwordHash: Auth.hashPassword(body.password) });
  }
  var epoch = (await ctx.db.getMeta('epoch')) || '0';
  var token = Auth.signToken(user, epoch);
  await logActivity(ctx.db, user.id, 'login', user.username + ' logged in');
  return ok({ ok: true, token: token, user: Auth.publicUser(user) });
}

async function me(ctx) {
  if (!ctx.user) return err(401, 'login-required');
  return ok({ ok: true, user: Auth.publicUser(ctx.user) });
}

async function changePassword(ctx) {
  if (!ctx.user) return err(401, 'login-required');
  var body = ctx.body || {};
  if (!body.newPassword || String(body.newPassword).length < 6) {
    return err(400, 'Password must be at least 6 characters.');
  }
  var v = Auth.verifyPassword(body.currentPassword, ctx.user.passwordHash);
  if (!v.ok) return err(400, 'Current password is incorrect.');
  await ctx.db.updateUser(ctx.user.id, { passwordHash: Auth.hashPassword(body.newPassword) });
  await logActivity(ctx.db, ctx.user.id, 'user.resetPassword', 'Reset password for ' + ctx.user.username);
  return ok({ ok: true });
}

/* Display-name hints for public clients (owner names, "last updated
 * by"): ids referenced by visible tournaments + score metadata.
 * Names only — never usernames, roles, or hashes. */
async function userNamesFor(db, tournaments, scoreMetaById) {
  var ids = {};
  (tournaments || []).forEach(function (t) {
    if (t.ownerId) ids[t.ownerId] = true;
    (t.assignments || []).forEach(function (a) { ids[a.userId] = true; });
  });
  Object.keys(scoreMetaById || {}).forEach(function (id) {
    var ub = scoreMetaById[id] && scoreMetaById[id].updatedBy;
    if (ub) ids[ub] = true;
  });
  var names = {};
  var users = await db.listUsers();
  users.forEach(function (u) { if (ids[u.id]) names[u.id] = u.displayName || u.username; });
  return names;
}

/* ---------- state / changes ---------- */
async function state(ctx) {
  var db = ctx.db, user = ctx.user;
  var settingsRow = await db.getSettings();
  var allT = await db.listTournaments();
  var visibleT = allT.filter(function (r) { return Permissions.canViewTournament(user, r.data); });
  var visibleIds = {};
  visibleT.forEach(function (r) { visibleIds[r.id] = true; });
  var allM = await db.listMatches();
  var visibleM = allM.filter(function (r) { return matchVisible(r.data, visibleIds); });
  var meta = await db.listScoreMeta();
  var metaById = {};
  meta.forEach(function (s) { metaById[s.matchId] = s; });
  var scoresIndex = {}, scores = {};
  for (var i = 0; i < visibleM.length; i++) {
    var m = visibleM[i].data, sm = metaById[m.id];
    if (sm) scoresIndex[m.id] = { version: sm.version, updatedAt: sm.updatedAt,
      updatedBy: sm.updatedBy, redoCount: sm.redoCount };
    if (m.status === 'live' || (sm && sm.redoCount > 0)) {
      var s = await db.getScore(m.id);
      scores[m.id] = { data: s ? s.data : null, redo: await db.getRedo(m.id),
        version: s ? s.version : 0, updatedAt: s ? s.updatedAt : null,
        updatedBy: s ? s.updatedBy : null };
    }
  }
  var users = user ? (await db.listUsers()).map(Auth.publicUser) : [];
  var out = { ok: true, serverTime: db.now(), epoch: (await db.getMeta('epoch')) || '0',
    authenticated: !!user,
    settings: settingsRow ? settingsRow.data : clone(Settings.DEFAULT_SETTINGS),
    settingsUpdatedAt: settingsRow ? settingsRow.updatedAt : null,
    tournaments: visibleT.map(function (r) { return r.data; }),
    matches: visibleM.map(function (r) { return r.data; }),
    scoresIndex: scoresIndex, scores: scores, users: users,
    userNames: await userNamesFor(db, visibleT.map(function (r) { return r.data; }), scoresIndex) };
  if (isAdmin(user)) out.activity = await db.listActivity(200);
  return ok(out);
}

async function changes(ctx) {
  var db = ctx.db, user = ctx.user;
  var epoch = (await db.getMeta('epoch')) || '0';
  if (ctx.query && ctx.query.epoch != null && String(ctx.query.epoch) !== String(epoch)) {
    return ok({ ok: true, epochChanged: true, epoch: epoch, serverTime: db.now(),
      authenticated: !!user });
  }
  /* Canonicalize the watermark before any DB comparison: raw client
   * values like '0' parse as valid dates in JS but are invalid
   * timestamptz input for Postgres (the live /api/changes 500).
   * normalizeSince maps anything unusable to the epoch, so a bad
   * watermark yields a full-sync payload, never a 500. */
  var since = normalizeSince(ctx.query && ctx.query.since);
  var visibleIds = await visibleTournamentIds(db, user);
  var tournaments = (await db.listTournamentsSince(since))
    .filter(function (r) { return visibleIds[r.id]; })
    .map(function (r) { return r.data; });
  var matches = (await db.listMatchesSince(since))
    .filter(function (r) { return matchVisible(r.data, visibleIds); })
    .map(function (r) { return r.data; });
  var visibleMatchIds = {};
  (await db.listMatches()).forEach(function (r) {
    if (matchVisible(r.data, visibleIds)) visibleMatchIds[r.id] = true;
  });
  var scores = {};
  (await db.listScoreChangesSince(since)).forEach(function (s) {
    if (visibleMatchIds[s.matchId]) scores[s.matchId] = s;
  });
  var settingsRow = await db.getSettings();
  var out = { ok: true, serverTime: db.now(), epoch: epoch, authenticated: !!user,
    tournaments: tournaments, matches: matches, scores: scores,
    tombstones: await db.listTombstonesSince(since),
    visibleTournamentIds: Object.keys(visibleIds) };
  if (settingsRow && msOf(settingsRow.updatedAt) >= msOf(since)) {
    out.settings = settingsRow.data;
    out.settingsUpdatedAt = settingsRow.updatedAt;
  }
  if (user) out.users = (await db.listUsers()).map(Auth.publicUser);
  if (isAdmin(user)) out.activity = await db.listActivitySince(since);
  var allVisibleT = (await db.listTournaments())
    .filter(function (r) { return visibleIds[r.id]; })
    .map(function (r) { return r.data; });
  var metaNow = {};
  Object.keys(scores).forEach(function (id) { metaNow[id] = scores[id]; });
  out.userNames = await userNamesFor(db, allVisibleT, metaNow);
  return ok(out);
}

/* ---------- scores ---------- */
async function getScore(ctx) {
  var matchId = ctx.params.matchId;
  var m = await ctx.db.getMatch(matchId);
  if (!m) return err(404, 'match-not-found');
  var t = await tournamentData(ctx.db, m.data.tournamentId);
  if (!Permissions.can('match.view', { match: m.data, tournament: t }, ctx.user)) {
    return err(404, 'match-not-found');
  }
  var s = await ctx.db.getScore(matchId);
  return ok({ ok: true, data: s ? s.data : null, redo: await ctx.db.getRedo(matchId),
    version: s ? s.version : 0, updatedAt: s ? s.updatedAt : null,
    updatedBy: s ? s.updatedBy : null });
}

async function putScore(ctx) {
  if (!ctx.user) return err(401, 'login-required');
  var matchId = ctx.params.matchId;
  var m = await ctx.db.getMatch(matchId);
  if (!m) return err(404, 'match-not-found');
  var t = await tournamentData(ctx.db, m.data.tournamentId);
  if (!Permissions.can('match.score', { match: m.data, tournament: t }, ctx.user)) {
    return err(403, 'not-allowed');
  }
  if (m.data.status === 'completed') return err(409, 'match-completed');
  var body = ctx.body || {};
  var stamp = ctx.db.now();
  var res;
  if (body.data == null) {
    res = await ctx.db.deleteScore(matchId, body.expectedVersion);
  } else {
    if (typeof body.data !== 'object' || body.data.matchId !== matchId ||
        !Array.isArray(body.data.innings)) {
      return err(400, 'invalid-score');
    }
    var data = clone(body.data);
    data.updatedAt = stamp; data.updatedBy = ctx.user.id;
    res = await ctx.db.putScore(matchId, data, body.expectedVersion, ctx.user.id, stamp);
  }
  if (!res.ok) return err(409, 'version-conflict', { currentVersion: res.currentVersion });
  await ctx.db.putRedo(matchId, Array.isArray(body.redo) ? body.redo : [], stamp);
  if (body.data == null) await ctx.db.addTombstone(matchId, 'score', stamp);
  return ok({ ok: true, version: res.version, updatedAt: stamp, updatedBy: ctx.user.id });
}

async function resetScore(ctx) {
  if (!ctx.user) return err(401, 'login-required');
  var matchId = ctx.params.id;
  var m = await ctx.db.getMatch(matchId);
  if (!m) return err(404, 'match-not-found');
  var t = await tournamentData(ctx.db, m.data.tournamentId);
  if (!Permissions.can('score.reset', { match: m.data, tournament: t }, ctx.user)) {
    return err(403, 'not-allowed');
  }
  var stamp = ctx.db.now();
  var data = clone(m.data);
  data.status = 'upcoming'; data.result = null; data.updatedAt = stamp;
  var stored = await ctx.db.putMatch(data, stamp);
  var cur = await ctx.db.getScore(matchId);
  if (cur) await ctx.db.deleteScore(matchId, cur.version);
  await ctx.db.deleteRedo(matchId);
  await ctx.db.addTombstone(matchId, 'score', stamp);
  return ok({ ok: true, match: stored.data });
}

/* ---------- tournaments ---------- */
async function putTournament(ctx) {
  if (!ctx.user) return err(401, 'login-required');
  var body = ctx.body || {};
  var data = body.data;
  if (!data || typeof data !== 'object' || !data.id || data.id !== ctx.params.id) {
    return err(400, 'invalid-tournament');
  }
  var existing = await ctx.db.getTournament(data.id);
  var stamp = ctx.db.now();
  if (!existing) {
    if (!Permissions.can('tournament.create', {}, ctx.user)) return err(403, 'not-allowed');
    data = clone(data);
    data.ownerId = ctx.user.id;
    data.assignments = [];
    data.createdAt = data.createdAt || stamp;
    data.updatedAt = stamp;
    var created = await ctx.db.putTournament(data, stamp);
    return ok({ ok: true, tournament: created.data });
  }
  if (!Permissions.can('tournament.edit', { tournament: existing.data }, ctx.user)) {
    return err(403, 'not-allowed');
  }
  if (data.ownerId !== existing.data.ownerId) return err(400, 'owner-immutable');
  if (!deepEqual(data.assignments || [], existing.data.assignments || [])) {
    return err(400, 'assignments-via-endpoint');
  }
  if (body.expectedUpdatedAt && msOf(body.expectedUpdatedAt) !== msOf(existing.updatedAt)) {
    return err(409, 'version-conflict', { currentUpdatedAt: existing.updatedAt });
  }
  data = clone(data);
  data.updatedAt = stamp;
  var stored = await ctx.db.putTournament(data, stamp);
  return ok({ ok: true, tournament: stored.data });
}

async function deleteTournament(ctx) {
  if (!ctx.user) return err(401, 'login-required');
  var id = ctx.params.id;
  var existing = await ctx.db.getTournament(id);
  if (!existing) return err(404, 'tournament-not-found');
  if (!Permissions.can('tournament.delete', { tournament: existing.data }, ctx.user)) {
    return err(403, 'not-allowed');
  }
  var stamp = ctx.db.now();
  var matches = await ctx.db.listMatchesByTournament(id);
  for (var i = 0; i < matches.length; i++) {
    await ctx.db.deleteScore(matches[i].id, (await ctx.db.getScore(matches[i].id) || {}).version);
    await ctx.db.deleteRedo(matches[i].id);
    await ctx.db.deleteMatch(matches[i].id);
    await ctx.db.addTombstone(matches[i].id, 'match', stamp);
    await ctx.db.addTombstone(matches[i].id, 'score', stamp);
  }
  await ctx.db.deleteTournament(id);
  await ctx.db.addTombstone(id, 'tournament', stamp);
  return ok({ ok: true });
}

/* ---------- assignments (dedicated endpoints, storage.js guards) ---------- */
async function setAssignment(ctx, role) {
  if (!ctx.user) return err(401, 'login-required');
  var tid = ctx.params.id;
  var targetUserId = role === undefined ? (ctx.body || {}).userId : ctx.params.userId;
  var newRole = role === undefined ? (ctx.body || {}).role : null;
  var tRow = await ctx.db.getTournament(tid);
  if (!tRow) return err(404, 'tournament-not-found');
  var t = tRow.data;
  if (targetUserId === t.ownerId) return err(400, 'owner-protected');
  var target = await ctx.db.getUserById(targetUserId);
  if (!target) return err(404, 'user-not-found');
  if (newRole != null && !target.active) return err(400, 'user-inactive');
  var check = Permissions.canManageAssignment(ctx.user, t, targetUserId, newRole);
  if (!check.ok) {
    var status = (check.reason === 'not-allowed' || check.reason === 'owner-level-required') ? 403 : 400;
    return err(status, check.reason);
  }
  t.assignments = t.assignments || [];
  var idx = t.assignments.findIndex(function (a) { return a.userId === targetUserId; });
  var previousRole = idx === -1 ? null : t.assignments[idx].role;
  var label = Permissions.assignmentRoleLabel;
  var stamp = ctx.db.now();
  if (newRole == null) {
    if (idx === -1) return err(400, 'not-assigned');
    t.assignments.splice(idx, 1);
    t.updatedAt = stamp;
    var stored1 = await ctx.db.putTournament(t, stamp);
    var selfLeave = ctx.user.id === targetUserId;
    await logActivity(ctx.db, ctx.user.id, 'tournament.unassign',
      t.name + ': ' + userLabel(target) +
      (selfLeave ? ' left the tournament (was ' : ' removed as ') + label(previousRole) + ')');
    return ok({ ok: true, changed: true, previousRole: previousRole, role: null, tournament: stored1.data });
  }
  if (idx !== -1 && t.assignments[idx].role === newRole) {
    return ok({ ok: true, changed: false, previousRole: previousRole, role: newRole, tournament: t });
  }
  if (idx === -1) t.assignments.push({ userId: targetUserId, role: newRole });
  else t.assignments[idx].role = newRole;
  t.updatedAt = stamp;
  var stored2 = await ctx.db.putTournament(t, stamp);
  await logActivity(ctx.db, ctx.user.id, 'tournament.assign',
    t.name + ': ' + userLabel(target) +
    (idx === -1 ? ' as ' + label(newRole)
      : ' role changed from ' + label(previousRole) + ' to ' + label(newRole)));
  return ok({ ok: true, changed: true, previousRole: previousRole, role: newRole, tournament: stored2.data });
}
async function postAssignment(ctx) { return setAssignment(ctx, undefined); }
async function deleteAssignment(ctx) { return setAssignment(ctx, null); }

/* ---------- matches ---------- */
var MATCH_EDIT_FIELDS = ['teamAId', 'teamBId', 'label', 'venue', 'date', 'overs', 'settings'];
var MATCH_SETUP_FIELDS = ['toss', 'playingXI', 'battingFirstTeamId'];

function fieldChanged(a, b, key) { return !deepEqual(a ? a[key] : undefined, b ? b[key] : undefined); }
function anyChanged(a, b, keys) {
  return keys.some(function (k) { return fieldChanged(a, b, k); });
}
function momOnlyChanged(oldResult, newResult) {
  if (!oldResult || !newResult) return false;
  var a = clone(oldResult), b = clone(newResult);
  var am = a.mom, bm = b.mom;
  delete a.mom; delete b.mom;
  return deepEqual(a, b) && !deepEqual(am || null, bm || null);
}

/* Diff-based authorization for match updates: each changed field group
 * requires the same permission the UI checks for that operation. */
async function authorizeMatchUpdate(ctx, ex, next) {
  var user = ctx.user;
  var tEx = await tournamentData(ctx.db, ex.tournamentId);
  var tNew = await tournamentData(ctx.db, next.tournamentId);
  var t = tNew || tEx;
  function need(action) {
    return Permissions.can(action, { match: ex, tournament: t }, user);
  }
  if (!!ex.standalone !== !!next.standalone) return err(400, 'standalone-immutable');
  if (ex.standalone && next.standalone.ownerId !== ex.standalone.ownerId) {
    return err(400, 'owner-immutable');
  }
  if (next.tournamentId !== ex.tournamentId) {
    if (!next.tournamentId) return err(400, 'standalone-immutable');
    if (!Permissions.can('match.edit', { match: ex, tournament: tEx }, user)) return err(403, 'not-allowed');
    if (!Permissions.can('match.create', { tournament: tNew }, user)) return err(403, 'not-allowed');
  }
  var admin = isAdmin(user);
  // status transitions
  var transition = ex.status + '->' + next.status;
  if (ex.status !== next.status) {
    if (transition === 'upcoming->live') { if (!need('match.setup')) return err(403, 'not-allowed'); }
    else if (transition === 'live->completed') { if (!need('match.score')) return err(403, 'not-allowed'); }
    else if (!admin) return err(400, 'invalid-transition');
  }
  if (anyChanged(ex, next, MATCH_EDIT_FIELDS)) {
    if (!need('match.edit')) return err(403, 'not-allowed');
  }
  if (anyChanged(ex, next, MATCH_SETUP_FIELDS)) {
    if (!need('match.setup')) return err(403, 'not-allowed');
    if (ex.status !== 'upcoming' && !admin) return err(403, 'match-locked');
  }
  if (fieldChanged(ex, next, 'scorers')) {
    if (!need('match.assignScorer')) return err(403, 'not-allowed');
  }
  if (ex.standalone && (fieldChanged(ex.standalone, next.standalone, 'teams') ||
      fieldChanged(ex.standalone, next.standalone, 'players'))) {
    if (!need('match.setup')) return err(403, 'not-allowed');
    if (ex.status !== 'upcoming' && !admin) return err(403, 'match-locked');
  }
  if (fieldChanged(ex, next, 'result')) {
    if (ex.status === 'completed' && next.status === 'completed' && momOnlyChanged(ex.result, next.result)) {
      if (!need('match.award')) return err(403, 'not-allowed');
    } else if (transition === 'live->completed') {
      if (!need('match.score')) return err(403, 'not-allowed');
    } else if (!admin) {
      return err(403, 'not-allowed');
    }
  }
  return null;
}

async function putMatch(ctx) {
  if (!ctx.user) return err(401, 'login-required');
  var body = ctx.body || {};
  var data = body.data;
  if (!data || typeof data !== 'object' || !data.id || data.id !== ctx.params.id) {
    return err(400, 'invalid-match');
  }
  var existing = await ctx.db.getMatch(data.id);
  var stamp = ctx.db.now();
  if (!existing) {
    data = clone(data);
    if (data.tournamentId) {
      var t = await tournamentData(ctx.db, data.tournamentId);
      if (!t) return err(404, 'tournament-not-found');
      if (!Permissions.can('match.create', { tournament: t }, ctx.user)) return err(403, 'not-allowed');
    } else {
      if (!Permissions.can('match.createStandalone', {}, ctx.user)) return err(403, 'not-allowed');
      if (!data.standalone || !Array.isArray(data.standalone.teams)) return err(400, 'invalid-standalone');
      data.standalone.ownerId = ctx.user.id;
    }
    data.createdAt = data.createdAt || stamp;
    data.updatedAt = stamp;
    var created = await ctx.db.putMatch(data, stamp);
    return ok({ ok: true, match: created.data });
  }
  var denied = await authorizeMatchUpdate(ctx, existing.data, data);
  if (denied) return denied;
  if (body.expectedUpdatedAt && msOf(body.expectedUpdatedAt) !== msOf(existing.updatedAt)) {
    return err(409, 'version-conflict', { currentUpdatedAt: existing.updatedAt });
  }
  data = clone(data);
  data.updatedAt = stamp;
  var stored = await ctx.db.putMatch(data, stamp);
  return ok({ ok: true, match: stored.data });
}

async function deleteMatch(ctx) {
  if (!ctx.user) return err(401, 'login-required');
  var id = ctx.params.id;
  var m = await ctx.db.getMatch(id);
  if (!m) return err(404, 'match-not-found');
  var t = await tournamentData(ctx.db, m.data.tournamentId);
  if (!Permissions.can('match.delete', { match: m.data, tournament: t }, ctx.user)) {
    return err(403, 'not-allowed');
  }
  var stamp = ctx.db.now();
  var cur = await ctx.db.getScore(id);
  if (cur) await ctx.db.deleteScore(id, cur.version);
  await ctx.db.deleteRedo(id);
  await ctx.db.deleteMatch(id);
  await ctx.db.addTombstone(id, 'match', stamp);
  await ctx.db.addTombstone(id, 'score', stamp);
  return ok({ ok: true });
}

/* ---------- settings ---------- */
async function putSettings(ctx) {
  if (!ctx.user) return err(401, 'login-required');
  if (!Permissions.can('settings.global', {}, ctx.user)) return err(403, 'not-allowed');
  var data = (ctx.body || {}).data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return err(400, 'invalid-settings');
  var stored = await ctx.db.putSettings(data, ctx.db.now());
  return ok({ ok: true, settings: stored.data, updatedAt: stored.updatedAt });
}

/* ---------- users (admin) ---------- */
function requireAdmin(ctx) {
  if (!ctx.user) return err(401, 'login-required');
  if (!Permissions.can('users.manage', {}, ctx.user)) return err(403, 'not-allowed');
  return null;
}

async function createUser(ctx) {
  var denied = requireAdmin(ctx); if (denied) return denied;
  var body = ctx.body || {};
  var username = String(body.username || '').trim();
  if (!username) return err(400, 'Username is required.');
  if (!body.password || String(body.password).length < 6) {
    return err(400, 'Password must be at least 6 characters.');
  }
  if (await ctx.db.getUserByUsername(username)) return err(400, 'Username already exists.');
  var user = { id: uid('u'), username: username,
    displayName: String(body.displayName || username).trim() || username,
    passwordHash: Auth.hashPassword(body.password),
    role: body.role === 'admin' ? 'admin' : 'user', active: true, createdAt: ctx.db.now() };
  try { await ctx.db.insertUser(user); }
  catch (e) { return err(400, 'Username already exists.'); }
  await logActivity(ctx.db, ctx.user.id, 'user.create', 'Created user ' + username);
  return ok({ ok: true, user: Auth.publicUser(user) });
}

async function updateUser(ctx) {
  var denied = requireAdmin(ctx); if (denied) return denied;
  var target = await ctx.db.getUserById(ctx.params.id);
  if (!target) return err(404, 'User not found.');
  var body = ctx.body || {};
  var fields = {};
  if (body.displayName != null) fields.displayName = String(body.displayName).trim() || target.displayName;
  if (body.role != null) fields.role = body.role === 'admin' ? 'admin' : 'user';
  if (body.active != null) fields.active = !!body.active;
  var passwordChanged = false;
  if (body.password != null) {
    if (String(body.password).length < 6) return err(400, 'Password must be at least 6 characters.');
    fields.passwordHash = Auth.hashPassword(body.password);
    passwordChanged = true;
  }
  var updated = await ctx.db.updateUser(target.id, fields);
  if (passwordChanged) {
    await logActivity(ctx.db, ctx.user.id, 'user.resetPassword', 'Reset password for ' + target.username);
  }
  if (fields.displayName != null || fields.role != null || fields.active != null) {
    await logActivity(ctx.db, ctx.user.id, 'user.update', 'Updated user ' + target.username);
  }
  return ok({ ok: true, user: Auth.publicUser(updated) });
}

async function deleteUser(ctx) {
  var denied = requireAdmin(ctx); if (denied) return denied;
  var target = await ctx.db.getUserById(ctx.params.id);
  if (!target) return err(404, 'User not found.');
  if (ctx.user.id === target.id) return err(400, 'You cannot delete your own account.');
  await ctx.db.deleteUser(target.id);
  var stamp = ctx.db.now();
  // Strip assignment + scorer references server-side.
  var tournaments = await ctx.db.listTournaments();
  for (var i = 0; i < tournaments.length; i++) {
    var t = tournaments[i].data;
    if ((t.assignments || []).some(function (a) { return a.userId === target.id; })) {
      t.assignments = t.assignments.filter(function (a) { return a.userId !== target.id; });
      t.updatedAt = stamp;
      await ctx.db.putTournament(t, stamp);
    }
  }
  var matches = await ctx.db.listMatches();
  for (var j = 0; j < matches.length; j++) {
    var m = matches[j].data;
    if ((m.scorers || []).indexOf(target.id) !== -1) {
      m.scorers = m.scorers.filter(function (x) { return x !== target.id; });
      m.updatedAt = stamp;
      await ctx.db.putMatch(m, stamp);
    }
  }
  await logActivity(ctx.db, ctx.user.id, 'user.delete', 'Deleted user ' + target.username);
  return ok({ ok: true });
}

/* ---------- export / import / reset ---------- */
function scoreKeyOf(matchId) { return 'cricket_scores_' + matchId; }
function redoKeyOf(matchId) { return 'cricket_redo_' + matchId; }

async function buildDataset(ctx) {
  var db = ctx.db;
  var keys = {};
  keys.cricket_users = await db.listUsers();
  keys.cricket_tournaments = (await db.listTournaments()).map(function (r) { return r.data; });
  keys.cricket_matches = (await db.listMatches()).map(function (r) { return r.data; });
  var meta = await db.listScoreMeta();
  for (var i = 0; i < meta.length; i++) {
    var s = await db.getScore(meta[i].matchId);
    if (s) keys[scoreKeyOf(meta[i].matchId)] = s.data;
    var redo = await db.getRedo(meta[i].matchId);
    if (redo.length) keys[redoKeyOf(meta[i].matchId)] = { matchId: meta[i].matchId, stack: redo, updatedAt: meta[i].updatedAt };
  }
  var settingsRow = await db.getSettings();
  keys.cricket_settings = settingsRow ? settingsRow.data : clone(Settings.DEFAULT_SETTINGS);
  keys.cricket_activity_log = await db.listActivity(1000);
  keys.cricket_meta = { seedVersion: 2 };
  return { app: 'cricket-tournament-app', version: 2, exportedAt: db.now(), keys: keys };
}

async function exportData(ctx) {
  if (!ctx.user) return err(401, 'login-required');
  var tournamentId = ctx.query && ctx.query.tournamentId;
  if (tournamentId) {
    var t = await ctx.db.getTournament(tournamentId);
    if (!t) return err(404, 'tournament-not-found');
    if (!Permissions.can('tournament.export', { tournament: t.data }, ctx.user)) {
      return err(403, 'not-allowed');
    }
    var matches = await ctx.db.listMatchesByTournament(tournamentId);
    var scores = {};
    for (var i = 0; i < matches.length; i++) {
      var s = await ctx.db.getScore(matches[i].id);
      if (s) scores[matches[i].id] = s.data;
    }
    return ok({ app: 'cricket-tournament-app', version: 2, kind: 'tournament',
      exportedAt: ctx.db.now(), tournament: t.data,
      matches: matches.map(function (r) { return r.data; }), scores: scores });
  }
  if (!Permissions.can('data.export', {}, ctx.user)) return err(403, 'not-allowed');
  var dataset = await buildDataset(ctx);
  await logActivity(ctx.db, ctx.user.id, 'data.export', 'Full dataset exported');
  return ok(dataset);
}

function validateDataset(data) {
  if (!data || typeof data !== 'object' || !data.keys) return { ok: false, error: 'Not a cricket app backup file.' };
  if (!Array.isArray(data.keys.cricket_users)) return { ok: false, error: 'Backup is missing users.' };
  if (!Array.isArray(data.keys.cricket_tournaments)) return { ok: false, error: 'Backup is missing tournaments.' };
  if (!Array.isArray(data.keys.cricket_matches)) return { ok: false, error: 'Backup is missing matches.' };
  return { ok: true };
}

async function importData(ctx) {
  if (!ctx.user) return err(401, 'login-required');
  if (!Permissions.can('data.import', {}, ctx.user)) return err(403, 'not-allowed');
  var data = (ctx.body && ctx.body.dataset) || ctx.body;
  var v = validateDataset(data);
  if (!v.ok) return err(400, v.error);
  var db = ctx.db, stamp = db.now();
  await db.wipeAll();
  var keys = data.keys;
  for (var i = 0; i < keys.cricket_users.length; i++) {
    var u = keys.cricket_users[i];
    await db.insertUser({ id: u.id, username: u.username,
      displayName: u.displayName || u.username, passwordHash: u.passwordHash || '',
      role: u.role === 'admin' ? 'admin' : 'user', active: u.active !== false,
      createdAt: u.createdAt || stamp });
  }
  await db.putSettings(keys.cricket_settings || clone(Settings.DEFAULT_SETTINGS), stamp);
  for (var j = 0; j < keys.cricket_tournaments.length; j++) {
    var t = keys.cricket_tournaments[j];
    await db.putTournament(t, t.updatedAt || stamp);
  }
  for (var k = 0; k < keys.cricket_matches.length; k++) {
    var m = keys.cricket_matches[k];
    await db.putMatch(m, m.updatedAt || stamp);
  }
  var keyNames = Object.keys(keys);
  for (var n = 0; n < keyNames.length; n++) {
    var key = keyNames[n];
    if (key.indexOf('cricket_scores_') === 0) {
      var sd = keys[key];
      await db.putScore(sd.matchId, sd, 0, sd.updatedBy || null, sd.updatedAt || stamp);
    } else if (key.indexOf('cricket_redo_') === 0) {
      var rd = keys[key];
      var stack = Array.isArray(rd) ? rd : (rd.stack || []);
      if (stack.length) await db.putRedo(rd.matchId || key.slice('cricket_redo_'.length), stack, rd.updatedAt || stamp);
    }
  }
  var log = Array.isArray(keys.cricket_activity_log) ? keys.cricket_activity_log : [];
  for (var q = 0; q < log.length; q++) await db.insertActivity(log[q]);
  await db.setMeta('epoch', String(Date.now()));
  await logActivity(db, ctx.user.id, 'data.import', 'Dataset imported (cloud)');
  return ok({ ok: true });
}

async function resetData(ctx) {
  if (!ctx.user) return err(401, 'login-required');
  if (!Permissions.can('data.reset', {}, ctx.user)) return err(403, 'not-allowed');
  if (!ctx.body || ctx.body.confirm !== 'RESET') return err(400, 'confirm-required');
  await ctx.db.wipeAll();
  await seedFresh(ctx);
  await ctx.db.setMeta('epoch', String(Date.now()));
  return ok({ ok: true });
}

/* ---------- activity ---------- */
async function getActivity(ctx) {
  if (!ctx.user) return err(401, 'login-required');
  if (!Permissions.can('activity.view', {}, ctx.user)) return err(403, 'not-allowed');
  return ok({ ok: true, activity: await ctx.db.listActivity(200) });
}

async function postActivity(ctx) {
  if (!ctx.user) return err(401, 'login-required');
  var body = ctx.body || {};
  var action = String(body.action || '').slice(0, 64);
  if (!action) return err(400, 'action-required');
  var entry = { id: (typeof body.id === 'string' && body.id) ? body.id.slice(0, 80) : uid('act'),
    at: ctx.db.now(), userId: ctx.user.id, action: action,
    details: String(body.details || '').slice(0, 1000) };
  await ctx.db.insertActivity(entry);
  return ok({ ok: true, entry: entry });
}

module.exports = { health: health, setup: setup, login: login, me: me,
  changePassword: changePassword, state: state, changes: changes,
  getScore: getScore, putScore: putScore, resetScore: resetScore,
  putTournament: putTournament, deleteTournament: deleteTournament,
  postAssignment: postAssignment, deleteAssignment: deleteAssignment,
  putMatch: putMatch, deleteMatch: deleteMatch, putSettings: putSettings,
  createUser: createUser, updateUser: updateUser, deleteUser: deleteUser,
  exportData: exportData, importData: importData, resetData: resetData,
  getActivity: getActivity, postActivity: postActivity };

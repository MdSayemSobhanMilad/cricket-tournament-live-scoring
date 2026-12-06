/*
 * tests/storage.test.js — Node tests for seed v2 (fresh start), the one-time
 * v1 → v2 demo-data migration, factory reset, and score reset.
 * Run: node tests/storage.test.js   (exit code 0 = all pass)
 */
'use strict';

// --- localStorage / sessionStorage stubs (must exist before requiring storage.js) ---
function makeStorage() {
  const map = new Map();
  return {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: k => map.delete(k),
    key: i => { const keys = [...map.keys()]; return i < keys.length ? keys[i] : null; },
    get length() { return map.size; },
    _map: map
  };
}
global.localStorage = makeStorage();
global.sessionStorage = makeStorage();

const Settings = require('../js/settings.js'); // sets global.Settings (storage.js depends on it)
const Storage = require('../js/storage.js');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok - ' + name); }
  catch (e) { failed++; console.log('  FAIL - ' + name + '\n       ' + e.message); }
}
function eq(actual, expected, msg) {
  if (actual !== expected) throw new Error((msg || '') + ' expected ' + JSON.stringify(expected) + ' got ' + JSON.stringify(actual));
}
function ok(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

function resetStubs() {
  global.localStorage = makeStorage();
  global.sessionStorage = makeStorage();
}
function scoreKeys() {
  return [...global.localStorage._map.keys()].filter(k => k.indexOf('cricket_scores_') === 0);
}

// Build a fabricated seed-v1 install: demo league + demo users + Fronture
// draft + one user-created tournament (with references to a demo user).
function buildV1(frontureModified) {
  resetStubs();
  const t0 = '2026-12-06T00:00:00.000Z';
  const t1 = '2026-12-06T12:00:00.000Z';
  Storage.saveUsers([
    { id: 'u_admin', username: 'admin', displayName: 'Administrator', passwordHash: Storage.hashPassword('admin123'), role: 'admin', active: true, createdAt: t0 },
    { id: 'u_scorer1', username: 'scorer1', displayName: 'Demo Scorer', passwordHash: Storage.hashPassword('scorer123'), role: 'user', active: true, createdAt: t0 },
    { id: 'u_organizer1', username: 'organizer1', displayName: 'Demo Organizer', passwordHash: Storage.hashPassword('organizer123'), role: 'user', active: true, createdAt: t0 }
  ]);
  Storage.saveSettings(JSON.parse(JSON.stringify(Settings.DEFAULT_SETTINGS)));
  Storage.saveTournaments([
    { id: 't_demo', name: 'Demo Premier League', format: 'T20', visibility: 'public', status: 'ongoing',
      ownerId: 'u_admin', settings: {}, teams: [{ id: 'dt1', name: 'Red Tigers' }], players: [],
      assignments: [{ userId: 'u_organizer1', role: 'co-organizer' }, { userId: 'u_scorer1', role: 'scorer' }],
      startDate: '2026-12-01', endDate: '2026-12-20', createdAt: t0, updatedAt: t0 },
    { id: 't_fronture', name: 'Fronture Short Pitch Cricket Tournament Season 2', format: 'Custom', visibility: 'public',
      status: 'draft', ownerId: 'u_admin', settings: { squadSize: 8 }, teams: [{ id: 'ft1', name: 'Team 1' }], players: [],
      assignments: [], startDate: '2026-12-16', endDate: '2026-12-16',
      createdAt: t0, updatedAt: frontureModified ? t1 : t0 },
    { id: 't_user', name: 'My Office Cup', format: 'T20', visibility: 'public', status: 'draft',
      ownerId: 'u_admin', settings: {}, teams: [{ id: 'ut1', name: 'Alpha' }], players: [],
      assignments: [{ userId: 'u_scorer1', role: 'scorer' }],
      startDate: '', endDate: '', createdAt: t1, updatedAt: t1 }
  ]);
  Storage.saveMatches([
    { id: 'm_demo_1', tournamentId: 't_demo', teamAId: 'dt1', teamBId: 'dt1', status: 'completed', scorers: ['u_scorer1'], result: { text: 'x' }, createdAt: t0, updatedAt: t0 },
    { id: 'm_f_a1', tournamentId: 't_fronture', teamAId: 'ft1', teamBId: 'ft1', status: 'upcoming', scorers: [], result: null, createdAt: t0, updatedAt: t0 },
    { id: 'm_user_1', tournamentId: 't_user', teamAId: 'ut1', teamBId: 'ut1', status: 'upcoming', scorers: ['u_scorer1', 'u_admin'], result: null, createdAt: t1, updatedAt: t1 }
  ]);
  Storage.saveScore({ matchId: 'm_demo_1', innings: [{}], currentInnings: 0, status: 'completed' }, 'u_admin');
  Storage.saveScore({ matchId: 'm_user_1', innings: [{}], currentInnings: 0, status: 'live' }, 'u_scorer1');
  Storage.saveScore({ matchId: 'm_f_a1', innings: [], currentInnings: 0, status: 'not-started' }, 'u_admin');
}

test('fresh seed: admin only, zero tournaments/matches, seedVersion 2', () => {
  resetStubs();
  eq(Storage.seedIfNeeded(), true, 'seed ran');
  const users = Storage.loadUsers();
  eq(users.length, 1, 'one user');
  eq(users[0].username, 'admin', 'admin username');
  eq(users[0].role, 'admin', 'admin role');
  eq(Storage.loadTournaments().length, 0, 'no tournaments');
  eq(Storage.loadMatches().length, 0, 'no matches');
  eq(scoreKeys().length, 0, 'no score keys');
  eq(Storage.loadMeta().seedVersion, 2, 'seedVersion 2');
  eq(Storage.loadActivity().length, 1, 'one activity entry');
  ok(Storage.loadSettings().squadSize === Settings.DEFAULT_SETTINGS.squadSize, 'settings defaults seeded');
});

test('migration: demo league, demo users, unmodified Fronture draft removed; user data kept', () => {
  buildV1(false);
  eq(Storage.seedIfNeeded(), true, 'migration ran');
  const users = Storage.loadUsers();
  eq(users.length, 1, 'demo users removed');
  eq(users[0].id, 'u_admin', 'admin kept');
  const tournaments = Storage.loadTournaments();
  eq(tournaments.length, 1, 'only user tournament remains');
  eq(tournaments[0].id, 't_user', 'user tournament kept');
  eq(tournaments[0].assignments.length, 0, 'demo-user assignment stripped');
  const matches = Storage.loadMatches();
  eq(matches.length, 1, 'only user match remains');
  eq(matches[0].id, 'm_user_1', 'user match kept');
  eq(JSON.stringify(matches[0].scorers), JSON.stringify(['u_admin']), 'demo scorer stripped from match');
  eq(JSON.stringify(scoreKeys().sort()), JSON.stringify(['cricket_scores_m_user_1']), 'orphaned score keys removed, user score kept');
  eq(Storage.loadMeta().seedVersion, 2, 'seedVersion 2 after migration');
  ok(Storage.loadActivity().some(a => a.action === 'seed.migrate'), 'migration activity entry logged');
});

test('migration: MODIFIED Fronture draft is preserved', () => {
  buildV1(true);
  eq(Storage.seedIfNeeded(), true, 'migration ran');
  const ids = Storage.loadTournaments().map(t => t.id).sort();
  eq(JSON.stringify(ids), JSON.stringify(['t_fronture', 't_user']), 'edited Fronture draft kept, demo league gone');
  ok(Storage.getMatch('m_f_a1'), 'Fronture match kept');
  ok(Storage.loadScore('m_f_a1'), 'Fronture score kept');
  eq(Storage.loadUsers().length, 1, 'demo users still removed');
});

test('migration is idempotent: second run changes nothing', () => {
  buildV1(false);
  Storage.seedIfNeeded();
  const snapshot = JSON.stringify([...global.localStorage._map.entries()].sort());
  eq(Storage.seedIfNeeded(), false, 'second run is a no-op');
  eq(JSON.stringify([...global.localStorage._map.entries()].sort()), snapshot, 'data unchanged');
});

test('factory reset returns to admin-only fresh state', () => {
  buildV1(true);
  Storage.seedIfNeeded();
  global.sessionStorage.setItem('cricket_session', JSON.stringify({ userId: 'u_admin' }));
  Storage.factoryReset();
  eq(Storage.loadUsers().length, 1, 'admin only');
  eq(Storage.loadUsers()[0].username, 'admin', 'default admin');
  eq(Storage.loadTournaments().length, 0, 'no tournaments');
  eq(Storage.loadMatches().length, 0, 'no matches');
  eq(scoreKeys().length, 0, 'no score keys');
  eq(Storage.loadMeta().seedVersion, 2, 'seedVersion 2');
  eq(global.sessionStorage.getItem('cricket_session'), null, 'session cleared');
  eq(Storage.seedIfNeeded(), false, 'no re-seed needed after factory reset');
});

test('resetScore: clears score, match back to upcoming, toss kept, result cleared', () => {
  resetStubs();
  Storage.seedIfNeeded();
  Storage.saveMatches([{ id: 'm1', tournamentId: 'tx', teamAId: 'a', teamBId: 'b', status: 'completed',
    toss: { winnerTeamId: 'a', decision: 'bat' }, playingXI: { a: ['p1'], b: ['p2'] },
    battingFirstTeamId: 'a', scorers: [], settings: {}, result: { text: 'A won' },
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }]);
  Storage.saveScore({ matchId: 'm1', innings: [{}], currentInnings: 0, status: 'completed' }, 'u_admin');
  const m = Storage.resetScore('m1');
  eq(Storage.loadScore('m1'), null, 'score record removed');
  eq(m.status, 'upcoming', 'status upcoming');
  eq(m.result, null, 'result cleared');
  eq(m.toss.winnerTeamId, 'a', 'toss kept');
  eq(m.battingFirstTeamId, 'a', 'batting-first kept');
});

test('deleteTournament cascades to matches and scores', () => {
  resetStubs();
  Storage.seedIfNeeded();
  Storage.saveTournaments([{ id: 'tx', name: 'X', ownerId: 'u_admin', teams: [], players: [], assignments: [], settings: {} }]);
  Storage.saveMatches([
    { id: 'm1', tournamentId: 'tx', status: 'completed', scorers: [] },
    { id: 'm2', tournamentId: 'tx', status: 'upcoming', scorers: [] }
  ]);
  Storage.saveScore({ matchId: 'm1', innings: [{}], currentInnings: 0, status: 'completed' }, 'u_admin');
  Storage.deleteTournament('tx');
  eq(Storage.loadTournaments().length, 0, 'tournament gone');
  eq(Storage.loadMatches().length, 0, 'matches gone');
  eq(scoreKeys().length, 0, 'scores gone');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);

/*
 * tests/storage.test.js — Node tests for seed v2 (fresh start), the one-time
 * v1 → v2 demo-data migration, factory reset, score reset, and unlimited
 * undo (live-only, cross-innings, locked after completion).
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
const Scoring = require('../js/scoring.js');
const Stats = require('../js/stats.js');
const Points = require('../js/points.js');
require('../js/permissions.js'); // sets global.Permissions (undo permission checks)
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

/* ---------------- Unlimited undo (live only, locked after completion) ---------------- */

function undoSetup(settingsOver) {
  resetStubs();
  Storage.seedIfNeeded();
  const admin = Storage.loadUsers()[0];
  const mk = (id, username, displayName) => ({ id, username, displayName,
    passwordHash: Storage.hashPassword('x'), role: 'user', active: true, createdAt: '2026-01-01T00:00:00.000Z' });
  const scorer = mk('u_scorer', 'scorer', 'Scorer');
  const plain = mk('u_plain', 'plain', 'Plain');
  const viewer = mk('u_viewer', 'viewer', 'Viewer');
  Storage.saveUsers([admin, scorer, plain, viewer]);
  const players = ['a1', 'a2', 'a3', 'a4', 'a5'].map(id => ({ id, name: id.toUpperCase(), teamId: 'A', role: '' }))
    .concat(['b1', 'b2', 'b3', 'b4', 'b5'].map(id => ({ id, name: id.toUpperCase(), teamId: 'B', role: '' })));
  Storage.saveTournaments([{ id: 't1', name: 'Cup', format: 'Custom', visibility: 'public', status: 'ongoing',
    ownerId: 'u_admin', settings: {}, teams: [{ id: 'A', name: 'Alpha' }, { id: 'B', name: 'Beta' }],
    players, assignments: [{ userId: 'u_viewer', role: 'viewer' }], startDate: '', endDate: '',
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }]);
  Storage.saveMatches([{ id: 'm1', tournamentId: 't1', teamAId: 'A', teamBId: 'B', venue: '', date: '2026-01-02',
    overs: null, status: 'live', toss: { winnerTeamId: 'A', decision: 'bat' },
    playingXI: { A: ['a1', 'a2', 'a3', 'a4', 'a5'], B: ['b1', 'b2', 'b3', 'b4', 'b5'] },
    battingFirstTeamId: 'A', scorers: ['u_scorer'], settings: {}, result: null,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }]);
  const settings = Object.assign({}, Settings.DEFAULT_SETTINGS,
    { oversPerInnings: 5, playersPerTeam: 5, squadSize: 5 }, settingsOver || {});
  const score = Storage.newScoreRecord('m1');
  score.innings = [{ battingTeamId: 'A', bowlingTeamId: 'B',
    battingOrder: ['a1', 'a2', 'a3', 'a4', 'a5'], bowlingXI: ['b1', 'b2', 'b3', 'b4', 'b5'],
    openingStrikerId: 'a1', openingNonStrikerId: 'a2', openingBowlerId: 'b5', target: null, balls: [] }];
  score.currentInnings = 0; score.status = 'live';
  Storage.saveScore(score, 'u_admin');
  return { admin, scorer, plain, viewer, settings };
}
function cfgOf(inn, settings) {
  return { battingTeamId: inn.battingTeamId, bowlingTeamId: inn.bowlingTeamId,
    battingOrder: inn.battingOrder, bowlingXI: inn.bowlingXI,
    openingStrikerId: inn.openingStrikerId, openingNonStrikerId: inn.openingNonStrikerId,
    openingBowlerId: inn.openingBowlerId, settings, target: inn.target == null ? null : inn.target,
    playerNames: {} };
}
function derive(score, settings, idx) {
  const inn = score.innings[idx == null ? score.currentInnings : idx];
  const st = Scoring.replay(cfgOf(inn, settings), inn.balls || []);
  if (inn.endedManually) { st.inningsEnded = true; st.endReason = 'declared'; st.pendingBatterEnd = null; st.pendingBowler = false; }
  const s = Scoring.summary(st);
  return { runs: s.runs, wickets: s.wickets, legalBalls: s.legalBalls, overs: s.overs,
    strikerId: st.strikerId, nonStrikerId: st.nonStrikerId, bowlerId: st.bowlerId,
    inningsEnded: s.inningsEnded, freeHitNext: s.freeHitNext,
    pendingBatterEnd: st.pendingBatterEnd, pendingBowler: st.pendingBowler, balls: (inn.balls || []).length };
}
// Score one ball the way app.js does: snapshot ids, apply, persist event.
function scoreBall(settings, partial) {
  partial = partial || {};
  const score = Storage.loadScore('m1');
  const inn = score.innings[score.currentInnings];
  const st = Scoring.replay(cfgOf(inn, settings), inn.balls || []);
  const b = { batRuns: partial.batRuns || 0, extraType: partial.extraType || null,
    extraRuns: partial.extraRuns || 0, wicket: partial.wicket || null,
    bowlerId: partial.nextBowler || st.bowlerId, strikerId: st.strikerId, nonStrikerId: st.nonStrikerId };
  if (st.pendingBatterEnd === 'striker') b.strikerId = partial.incomingBatter;
  if (st.pendingBatterEnd === 'nonstriker') b.nonStrikerId = partial.incomingBatter;
  const r = Scoring.applyBall(st, JSON.parse(JSON.stringify(b)));
  if (!r.ok) throw new Error('scoreBall failed: ' + r.error);
  // appendBall is the app's ball-entry path: persists + clears redo stack.
  const ap = Storage.appendBall('m1', b, 'u_admin');
  if (!ap.ok) throw new Error('appendBall failed: ' + ap.reason);
  return derive(Storage.loadScore('m1'), settings);
}
function strikerNow(settings) { return derive(Storage.loadScore('m1'), settings).strikerId; }

test('undo: repeated undo restores the exact prior state after every ball', () => {
  const { admin, settings } = undoSetup();
  const snaps = [derive(Storage.loadScore('m1'), settings)];
  snaps.push(scoreBall(settings, { batRuns: 1 }));
  snaps.push(scoreBall(settings, { extraType: 'wide', extraRuns: 1 }));
  snaps.push(scoreBall(settings, { batRuns: 4 }));
  snaps.push(scoreBall(settings, { wicket: { type: 'bowled', outPlayerId: strikerNow(settings), outEnd: 'striker' } }));
  snaps.push(scoreBall(settings, { batRuns: 2, incomingBatter: 'a3' }));
  snaps.push(scoreBall(settings, { extraType: 'noball', batRuns: 1 })); // free hit next
  snaps.push(scoreBall(settings, { batRuns: 0 }));                      // free-hit dot
  snaps.push(scoreBall(settings, { batRuns: 1 }));                      // completes the over
  snaps.push(scoreBall(settings, { batRuns: 3, nextBowler: 'b4' }));   // new over, new bowler
  eq(Storage.ballCount(Storage.loadScore('m1')), 9, 'nine balls scored');
  for (let k = snaps.length - 1; k >= 2; k--) {
    const res = Storage.undoLastBall('m1', admin);
    ok(res.ok, 'undo ok at depth ' + k + ' (' + (res.reason || '') + ')');
    eq(res.ballsRemaining, k - 1, 'ballsRemaining at depth ' + k);
    eq(res.matchResetToUpcoming, false, 'still live at depth ' + k);
    eq(JSON.stringify(derive(Storage.loadScore('m1'), settings)), JSON.stringify(snaps[k - 1]),
      'derived state after undo to ' + (k - 1) + ' balls matches snapshot');
  }
});

test('undo: all the way to zero resets match to upcoming, setup preserved', () => {
  const { admin, settings } = undoSetup();
  scoreBall(settings, { batRuns: 4 });
  scoreBall(settings, { batRuns: 1 });
  scoreBall(settings, { extraType: 'wide', extraRuns: 0 });
  let res = Storage.undoLastBall('m1', admin);
  ok(res.ok && res.ballsRemaining === 2, 'undo to 2');
  res = Storage.undoLastBall('m1', admin);
  ok(res.ok && res.ballsRemaining === 1, 'undo to 1');
  res = Storage.undoLastBall('m1', admin);
  ok(res.ok, 'final undo ok');
  eq(res.ballsRemaining, 0, 'zero balls');
  eq(res.matchResetToUpcoming, true, 'reset to upcoming');
  eq(Storage.loadScore('m1'), null, 'score record removed');
  const m = Storage.getMatch('m1');
  eq(m.status, 'upcoming', 'match upcoming again');
  eq(m.result, null, 'no result');
  eq(m.toss.winnerTeamId, 'A', 'toss preserved');
  eq(JSON.stringify(m.playingXI.A), JSON.stringify(['a1', 'a2', 'a3', 'a4', 'a5']), 'playing XI preserved');
  eq(m.battingFirstTeamId, 'A', 'batting-first preserved');
  res = Storage.undoLastBall('m1', admin);
  eq(res.ok, false, 'further undo refused');
  eq(res.reason, 'nothing-to-undo', 'nothing-to-undo reason');
});

test('undo: crosses innings boundary — innings 2 empties, innings 1 reopens, down to zero', () => {
  const { admin, settings } = undoSetup({ playersPerTeam: 3, squadSize: 3 }); // max 2 wickets
  scoreBall(settings, { wicket: { type: 'bowled', outPlayerId: 'a1', outEnd: 'striker' } });
  scoreBall(settings, { wicket: { type: 'bowled', outPlayerId: 'a3', outEnd: 'striker' }, incomingBatter: 'a3' });
  eq(derive(Storage.loadScore('m1'), settings).inningsEnded, true, 'innings 1 all out');
  // Undo at the innings break reopens innings 1.
  let res = Storage.undoLastBall('m1', admin);
  ok(res.ok && res.ballsRemaining === 1, 'break undo removes last innings-1 ball');
  eq(derive(Storage.loadScore('m1'), settings).inningsEnded, false, 'innings 1 live again');
  eq(derive(Storage.loadScore('m1'), settings).wickets, 1, 'one wicket stands');
  // End innings 1 again and start innings 2 (target 1).
  scoreBall(settings, { wicket: { type: 'bowled', outPlayerId: 'a3', outEnd: 'striker' }, incomingBatter: 'a3' });
  const sc = Storage.loadScore('m1');
  sc.innings.push({ battingTeamId: 'B', bowlingTeamId: 'A',
    battingOrder: ['b1', 'b2', 'b3', 'b4', 'b5'], bowlingXI: ['a1', 'a2', 'a3', 'a4', 'a5'],
    openingStrikerId: 'b1', openingNonStrikerId: 'b2', openingBowlerId: 'a5', target: 1, balls: [] });
  sc.currentInnings = 1;
  Storage.saveScore(sc, 'u_admin');
  scoreBall(settings, { batRuns: 0 });
  scoreBall(settings, { batRuns: 1 }); // winning run
  eq(derive(Storage.loadScore('m1'), settings).inningsEnded, true, 'target reached');
  res = Storage.undoLastBall('m1', admin);
  ok(res.ok && res.ballsRemaining === 3, 'undo winning ball (match not yet finalized)');
  eq(derive(Storage.loadScore('m1'), settings).inningsEnded, false, 'innings 2 live again');
  res = Storage.undoLastBall('m1', admin);
  ok(res.ok && res.ballsRemaining === 2, 'innings 2 emptied');
  eq(Storage.loadScore('m1').innings.length, 2, 'innings 2 record still present at zero balls');
  res = Storage.undoLastBall('m1', admin);
  ok(res.ok, 'boundary undo ok');
  eq(res.inningsReopened, true, 'innings 1 reopened');
  eq(res.currentInnings, 0, 'back in innings 1');
  eq(res.ballsRemaining, 1, 'innings-1 last ball removed');
  eq(Storage.loadScore('m1').innings.length, 1, 'empty innings 2 dropped');
  eq(derive(Storage.loadScore('m1'), settings).wickets, 1, 'innings 1 state restored');
  res = Storage.undoLastBall('m1', admin);
  ok(res.ok && res.matchResetToUpcoming === true, 'undo to zero resets match');
  eq(Storage.getMatch('m1').status, 'upcoming', 'match upcoming');
});

test('undo: locked once the match is completed — state unchanged', () => {
  const { admin, settings } = undoSetup();
  scoreBall(settings, { batRuns: 4 });
  scoreBall(settings, { batRuns: 1 });
  const m = Storage.getMatch('m1');
  m.status = 'completed'; m.result = { type: 'win', text: 'Alpha won' };
  Storage.saveMatch(m);
  const sc = Storage.loadScore('m1');
  sc.status = 'completed';
  Storage.saveScore(sc, 'u_admin');
  const res = Storage.undoLastBall('m1', admin);
  eq(res.ok, false, 'undo refused');
  eq(res.reason, 'match-completed', 'match-completed reason');
  eq(Storage.ballCount(Storage.loadScore('m1')), 2, 'balls unchanged');
  eq(Storage.getMatch('m1').status, 'completed', 'match still completed');
  eq(Storage.getMatch('m1').result.text, 'Alpha won', 'result intact');
});

test('undo: permission + multi-scorer conflict guards', () => {
  const { admin, scorer, plain, viewer, settings } = undoSetup();
  scoreBall(settings, { batRuns: 2 });
  eq(Storage.undoLastBall('m1', plain).reason, 'not-allowed', 'plain user refused');
  eq(Storage.undoLastBall('m1', viewer).reason, 'not-allowed', 'viewer refused');
  eq(Storage.undoLastBall('m1', null).reason, 'not-allowed', 'logged-out refused');
  eq(Storage.ballCount(Storage.loadScore('m1')), 1, 'refusals changed nothing');
  const cur = Storage.loadScore('m1');
  eq(Storage.undoLastBall('m1', admin, 'stale-timestamp').reason, 'conflict', 'stale writer refused');
  eq(Storage.ballCount(Storage.loadScore('m1')), 1, 'conflict changed nothing');
  const res = Storage.undoLastBall('m1', scorer, cur.updatedAt);
  ok(res.ok, 'assigned scorer may undo');
  eq(res.matchResetToUpcoming, true, 'scorer undo to zero resets match');
});

test('undo: manually ended innings reopens; manual end at zero balls resets to start', () => {
  const env1 = undoSetup();
  scoreBall(env1.settings, { batRuns: 1 });
  scoreBall(env1.settings, { batRuns: 1 });
  let sc = Storage.loadScore('m1');
  sc.innings[0].endedManually = true;
  Storage.saveScore(sc, 'u_admin');
  eq(derive(Storage.loadScore('m1'), env1.settings).inningsEnded, true, 'manually ended');
  let res = Storage.undoLastBall('m1', env1.admin);
  ok(res.ok && res.inningsReopened === true, 'manual end reopened');
  eq(res.ballsRemaining, 1, 'last ball removed');
  eq(derive(Storage.loadScore('m1'), env1.settings).inningsEnded, false, 'innings live again');

  const env2 = undoSetup();
  sc = Storage.loadScore('m1');
  sc.innings[0].endedManually = true;
  Storage.saveScore(sc, 'u_admin');
  res = Storage.undoLastBall('m1', env2.admin);
  ok(res.ok && res.matchResetToUpcoming === true, 'undoing a zero-ball manual end resets to start');
  eq(Storage.getMatch('m1').status, 'upcoming', 'match upcoming');
});

/* ---------------- Redo (mirror of undo) ---------------- */

test('redo: undo then redo round-trip restores the exact state', () => {
  const { admin, settings } = undoSetup();
  scoreBall(settings, { batRuns: 1 });
  scoreBall(settings, { extraType: 'wide', extraRuns: 1 });
  scoreBall(settings, { batRuns: 4 });
  scoreBall(settings, { wicket: { type: 'bowled', outPlayerId: strikerNow(settings), outEnd: 'striker' } });
  scoreBall(settings, { batRuns: 2, incomingBatter: 'a3' });
  const full = derive(Storage.loadScore('m1'), settings);
  eq(Storage.redoCount('m1'), 0, 'redo stack empty before undo');
  for (let i = 0; i < 3; i++) ok(Storage.undoLastBall('m1', admin).ok, 'undo ' + i);
  eq(Storage.redoCount('m1'), 3, 'three redo entries');
  for (let i = 0; i < 3; i++) {
    const res = Storage.redoLastBall('m1', admin);
    ok(res.ok, 'redo ' + i + ' ok (' + (res.reason || '') + ')');
    eq(res.redoRemaining, 2 - i, 'redoRemaining decrements');
  }
  eq(JSON.stringify(derive(Storage.loadScore('m1'), settings)), JSON.stringify(full),
    'derived state identical after undo+redo round-trip');
  eq(Storage.redoLastBall('m1', admin).reason, 'nothing-to-redo', 'stack exhausted');
});

test('redo: crosses innings boundary — innings 2 restored with target, then balls', () => {
  const { admin, settings } = undoSetup({ playersPerTeam: 3, squadSize: 3 });
  scoreBall(settings, { wicket: { type: 'bowled', outPlayerId: 'a1', outEnd: 'striker' } });
  scoreBall(settings, { wicket: { type: 'bowled', outPlayerId: 'a3', outEnd: 'striker' }, incomingBatter: 'a3' });
  const sc = Storage.loadScore('m1');
  sc.innings.push({ battingTeamId: 'B', bowlingTeamId: 'A',
    battingOrder: ['b1', 'b2', 'b3', 'b4', 'b5'], bowlingXI: ['a1', 'a2', 'a3', 'a4', 'a5'],
    openingStrikerId: 'b1', openingNonStrikerId: 'b2', openingBowlerId: 'a5', target: 1, balls: [] });
  sc.currentInnings = 1;
  Storage.saveScore(sc, 'u_admin');
  scoreBall(settings, { batRuns: 0 });
  scoreBall(settings, { batRuns: 1 }); // winning run
  const full2 = derive(Storage.loadScore('m1'), settings);
  // Undo: winning ball, dot ball, then boundary-cross into innings 1.
  ok(Storage.undoLastBall('m1', admin).ok, 'undo winning ball');
  ok(Storage.undoLastBall('m1', admin).ok, 'undo dot ball (innings 2 empty)');
  const cross = Storage.undoLastBall('m1', admin);
  ok(cross.ok && cross.inningsReopened === true, 'boundary undo reopens innings 1');
  eq(Storage.loadScore('m1').innings.length, 1, 'innings 2 dropped');
  // Redo: restores innings-1 ball AND recreates innings 2.
  let res = Storage.redoLastBall('m1', admin);
  ok(res.ok, 'boundary redo ok');
  eq(res.inningsRestored, true, 'innings 2 restored');
  eq(res.currentInnings, 1, 'back in innings 2');
  eq(Storage.loadScore('m1').innings.length, 2, 'innings 2 record recreated');
  eq(Storage.loadScore('m1').innings[1].target, 1, 'target restored');
  eq(Storage.loadScore('m1').innings[1].balls.length, 0, 'innings 2 empty again');
  res = Storage.redoLastBall('m1', admin);
  ok(res.ok && res.ballsRemaining === 3, 'redo dot ball');
  res = Storage.redoLastBall('m1', admin);
  ok(res.ok && res.ballsRemaining === 4, 'redo winning ball');
  eq(JSON.stringify(derive(Storage.loadScore('m1'), settings)), JSON.stringify(full2),
    'innings 2 state identical after redo round-trip');
});

test('redo: from zero balls restarts the match live with setup intact', () => {
  const { admin, settings } = undoSetup();
  scoreBall(settings, { batRuns: 4 });
  scoreBall(settings, { batRuns: 1 });
  ok(Storage.undoLastBall('m1', admin).ok, 'undo to 1');
  const z = Storage.undoLastBall('m1', admin);
  ok(z.ok && z.matchResetToUpcoming === true, 'undo to zero');
  eq(Storage.loadScore('m1'), null, 'score record gone');
  eq(Storage.redoCount('m1'), 2, 'redo stack survives reset-to-upcoming');
  let res = Storage.redoLastBall('m1', admin);
  ok(res.ok, 'redo from zero ok');
  eq(res.matchRestarted, true, 'match restarted');
  eq(res.ballsRemaining, 1, 'one ball restored');
  eq(Storage.getMatch('m1').status, 'live', 'match live again');
  eq(derive(Storage.loadScore('m1'), settings).runs, 4, 'first ball (four) restored');
  res = Storage.redoLastBall('m1', admin);
  ok(res.ok && res.ballsRemaining === 2, 'second ball restored');
  eq(derive(Storage.loadScore('m1'), settings).runs, 5, 'score 5 restored');
});

test('redo: scoring a new ball clears the redo stack (divergence)', () => {
  const { admin, settings } = undoSetup();
  scoreBall(settings, { batRuns: 1 });
  scoreBall(settings, { batRuns: 2 });
  ok(Storage.undoLastBall('m1', admin).ok, 'undo one');
  eq(Storage.redoCount('m1'), 1, 'one redo entry');
  scoreBall(settings, { batRuns: 6 }); // new ball via appendBall
  eq(Storage.redoCount('m1'), 0, 'redo stack cleared by new ball');
  eq(Storage.redoLastBall('m1', admin).reason, 'nothing-to-redo', 'redo refused after divergence');
  eq(derive(Storage.loadScore('m1'), settings).runs, 7, 'new timeline stands (1 + 6)');
});

test('redo: locked after completion; permission + conflict guards', () => {
  const { admin, scorer, plain, viewer, settings } = undoSetup();
  scoreBall(settings, { batRuns: 2 });
  scoreBall(settings, { batRuns: 2 });
  ok(Storage.undoLastBall('m1', admin).ok, 'undo one');
  eq(Storage.redoLastBall('m1', plain).reason, 'not-allowed', 'plain user refused');
  eq(Storage.redoLastBall('m1', viewer).reason, 'not-allowed', 'viewer refused');
  eq(Storage.redoLastBall('m1', null).reason, 'not-allowed', 'logged-out refused');
  eq(Storage.redoLastBall('m1', admin, 'stale-timestamp').reason, 'conflict', 'stale writer refused');
  eq(Storage.ballCount(Storage.loadScore('m1')), 1, 'refusals changed nothing');
  const cur = Storage.loadScore('m1');
  ok(Storage.redoLastBall('m1', scorer, cur.updatedAt).ok, 'assigned scorer may redo');
  // Complete the match: redo locks even with entries on the stack.
  ok(Storage.undoLastBall('m1', admin).ok, 'undo again to seed stack');
  const m = Storage.getMatch('m1');
  m.status = 'completed'; m.result = { type: 'win', text: 'Alpha won' };
  Storage.saveMatch(m);
  const sc = Storage.loadScore('m1'); sc.status = 'completed'; Storage.saveScore(sc, 'u_admin');
  eq(Storage.redoLastBall('m1', admin).reason, 'match-completed', 'redo locked after completion');
  eq(Storage.ballCount(Storage.loadScore('m1')), 1, 'completed state unchanged');
});

/* ---------------- Bulk player add ---------------- */

test('bulk add: parser splits commas/newlines, trims, dedupes case-insensitively', () => {
  const p = Storage.parseBulkNames(' Rahim, Karim\nJamal,,rahim \n Sakib , Tamim\r\n');
  eq(JSON.stringify(p.names), JSON.stringify(['Rahim', 'Karim', 'Jamal', 'Sakib', 'Tamim']), 'parsed names');
  eq(p.duplicatesSkipped, 1, 'one in-input duplicate');
  eq(Storage.parseBulkNames('').names.length, 0, 'empty input -> no names');
  eq(Storage.parseBulkNames(' , \n ,').names.length, 0, 'separators only -> no names');
});

test('bulk add: squad limit partial add, existing names skipped, all-rounder role', () => {
  resetStubs();
  Storage.seedIfNeeded();
  const t = { id: 't1', name: 'Cup', ownerId: 'u_admin', settings: {},
    teams: [{ id: 'A', name: 'Alpha' }, { id: 'B', name: 'Beta' }],
    players: [
      { id: 'p1', name: 'Rahim', teamId: 'A', role: 'Batter' },
      { id: 'p2', name: 'Karim', teamId: 'A', role: 'Bowler' },
      { id: 'p3', name: 'Rahim', teamId: 'B', role: 'Batter' }
    ], assignments: [] };
  // Squad max 4, team A has 2 -> room for 2. Input: 2 new, 1 existing, 1 overflow, 1 in-input dupe.
  const report = Storage.bulkAddPlayers(t, 'A', 'Jamal, Sakib, rahim, Tamim, jamal', 4);
  eq(JSON.stringify(report.added), JSON.stringify(['Jamal', 'Sakib']), 'two added up to squad limit');
  eq(JSON.stringify(report.notAdded), JSON.stringify(['Tamim']), 'overflow reported');
  eq(report.existingSkipped, 1, 'existing name skipped');
  eq(report.duplicatesSkipped, 2, 'existing + in-input duplicates counted');
  const teamA = t.players.filter(p => p.teamId === 'A');
  eq(teamA.length, 4, 'squad exactly at limit');
  ok(teamA.filter(p => p.name === 'Jamal' || p.name === 'Sakib').every(p => p.role === 'All-rounder'),
    'bulk-added players are All-rounder');
  // Same name in a DIFFERENT team is fine (Rahim exists in B already; add to A blocked, add new to B works).
  const r2 = Storage.bulkAddPlayers(t, 'B', 'Jamal', 4);
  eq(JSON.stringify(r2.added), JSON.stringify(['Jamal']), 'same name allowed in another team');
});

/* ---------------- Wicket-keeper can bowl ---------------- */

test('wicket-keeper can bowl: role never blocks eligibility; over rules still apply', () => {
  const settings = Object.assign({}, Settings.DEFAULT_SETTINGS,
    { oversPerInnings: 5, playersPerTeam: 5, squadSize: 5, maxOversPerBowlerMode: 'custom', maxOversPerBowler: 2 });
  const xi = ['wk1', 'b2', 'b3', 'b4', 'b5']; // wk1 is the wicket-keeper (role label only)
  const st = Scoring.createState({ battingTeamId: 'A', bowlingTeamId: 'B',
    battingOrder: ['a1', 'a2', 'a3', 'a4', 'a5'], bowlingXI: xi,
    openingStrikerId: 'a1', openingNonStrikerId: 'a2', openingBowlerId: 'wk1',
    settings, target: null, playerNames: {} });
  const bowlOver = (bowlerId) => {
    for (let i = 0; i < 6; i++) {
      const r = Scoring.applyBall(st, { batRuns: 1, extraType: null, extraRuns: 0, wicket: null,
        bowlerId, strikerId: st.strikerId, nonStrikerId: st.nonStrikerId });
      if (!r.ok) throw new Error('ball failed: ' + r.error);
    }
  };
  // Opening over by the wicket-keeper works.
  bowlOver('wk1');
  eq(st.pendingBowler, true, 'over complete, bowler change due');
  let elig = Scoring.getEligibleBowlers(st, xi);
  eq(elig.filter(e => e.playerId === 'wk1')[0].eligible, false, 'WK blocked only by consecutive-overs rule');
  ok(/previous over/.test(elig.filter(e => e.playerId === 'wk1')[0].reason), 'reason is consecutive overs, not role');
  ok(Scoring.setBowler(st, 'b2').ok, 'b2 takes next over');
  bowlOver('b2');
  elig = Scoring.getEligibleBowlers(st, xi);
  eq(elig.filter(e => e.playerId === 'wk1')[0].eligible, true, 'WK eligible again after one over rest');
  ok(Scoring.setBowler(st, 'wk1').ok, 'WK bowls again');
  bowlOver('wk1'); // wk1 now at max 2 overs
  ok(Scoring.setBowler(st, 'b3').ok, 'b3 takes next over');
  bowlOver('b3');
  elig = Scoring.getEligibleBowlers(st, xi);
  const wkElig = elig.filter(e => e.playerId === 'wk1')[0];
  eq(wkElig.eligible, false, 'WK blocked at max overs');
  ok(/max 2 overs/.test(wkElig.reason), 'reason is max-overs limit, not role');
});

/* ---------------- Swap batters: undo/redo over the event log ---------------- */

test('swap: undo removes the swap event (ends restored, ball count unchanged); redo restores it', () => {
  const { admin, settings } = undoSetup();
  scoreBall(settings, { batRuns: 2 }); // a1 on strike, 2 runs
  eq(derive(Storage.loadScore('m1'), settings).strikerId, 'a1', 'a1 on strike');
  ok(Storage.appendSwap('m1', 'u_admin').ok, 'swap appended');
  eq(derive(Storage.loadScore('m1'), settings).strikerId, 'a2', 'a2 on strike after swap');
  eq(Storage.ballCount(Storage.loadScore('m1')), 1, 'ballCount counts balls only');
  eq(Storage.eventCount(Storage.loadScore('m1')), 2, 'eventCount includes the swap');
  const u = Storage.undoLastBall('m1', admin);
  ok(u.ok, 'undo ok');
  eq(u.undoneSwap, true, 'undo reports the swap');
  eq(u.ballsRemaining, 1, 'ball count unchanged by swap undo');
  eq(u.matchResetToUpcoming, false, 'match still live');
  eq(derive(Storage.loadScore('m1'), settings).strikerId, 'a1', 'ends restored by undo');
  const r = Storage.redoLastBall('m1', admin);
  ok(r.ok, 'redo ok');
  eq(r.redoneSwap, true, 'redo reports the swap');
  eq(r.ballsRemaining, 1, 'ball count unchanged by swap redo');
  eq(derive(Storage.loadScore('m1'), settings).strikerId, 'a2', 'swap restored by redo');
  // A new ball after the swap is credited to the swapped-in striker.
  scoreBall(settings, { batRuns: 3 });
  const st = Scoring.replay(cfgOf(Storage.loadScore('m1').innings[0], settings), Storage.loadScore('m1').innings[0].balls);
  eq(st.batting.a2.runs, 3, 'a2 credited after swap');
  eq(st.batting.a1.runs, 2, 'a1 keeps earlier runs');
});

test('swap: swap-only log undoes to event zero (match upcoming); redo restarts with swap', () => {
  const { admin, settings } = undoSetup();
  ok(Storage.appendSwap('m1', 'u_admin').ok, 'swap before any ball');
  eq(derive(Storage.loadScore('m1'), settings).strikerId, 'a2', 'a2 on strike');
  eq(Storage.ballCount(Storage.loadScore('m1')), 0, 'no balls yet');
  const u = Storage.undoLastBall('m1', admin);
  ok(u.ok && u.undoneSwap === true, 'swap undone');
  eq(u.matchResetToUpcoming, true, 'event zero resets to upcoming');
  eq(Storage.loadScore('m1'), null, 'score record removed');
  eq(Storage.getMatch('m1').status, 'upcoming', 'match upcoming');
  const r = Storage.redoLastBall('m1', admin);
  ok(r.ok && r.matchRestarted === true, 'redo restarts match');
  eq(r.ballsRemaining, 0, 'still zero balls');
  eq(derive(Storage.loadScore('m1'), settings).strikerId, 'a2', 'swap restored on restart');
  // New ball diverges: redo stack cleared by appendBall.
  ok(Storage.undoLastBall('m1', admin).ok, 'undo swap again');
  eq(Storage.redoCount('m1'), 1, 'redo available');
  // Match is upcoming with no score record; simulate restart then a ball.
  const sc = Storage.newScoreRecord('m1');
  sc.innings = [{ battingTeamId: 'A', bowlingTeamId: 'B',
    battingOrder: ['a1', 'a2', 'a3', 'a4', 'a5'], bowlingXI: ['b1', 'b2', 'b3', 'b4', 'b5'],
    openingStrikerId: 'a1', openingNonStrikerId: 'a2', openingBowlerId: 'b5', target: null, balls: [] }];
  sc.currentInnings = 0; sc.status = 'live';
  Storage.saveScore(sc, 'u_admin');
  const m = Storage.getMatch('m1'); m.status = 'live'; Storage.saveMatch(m);
  scoreBall(settings, { batRuns: 1 });
  eq(Storage.redoCount('m1'), 0, 'new ball cleared redo');
});

test('swap: swap after undo clears redo (divergence), like a new ball', () => {
  const { admin, settings } = undoSetup();
  scoreBall(settings, { batRuns: 1 });
  scoreBall(settings, { batRuns: 1 });
  ok(Storage.undoLastBall('m1', admin).ok, 'undo one ball');
  eq(Storage.redoCount('m1'), 1, 'redo available');
  ok(Storage.appendSwap('m1', 'u_admin').ok, 'swap instead of redo');
  eq(Storage.redoCount('m1'), 0, 'swap cleared redo');
  eq(Storage.redoLastBall('m1', admin).reason, 'nothing-to-redo', 'redo refused');
});

/* ---------------- Delete match cascades (live + completed) ---------------- */

test('deleteMatch: live match cascade removes score + redo, leaves others intact', () => {
  const { admin, settings } = undoSetup();
  scoreBall(settings, { batRuns: 4 });
  scoreBall(settings, { batRuns: 1 });
  ok(Storage.undoLastBall('m1', admin).ok, 'seed a redo entry');
  eq(Storage.redoCount('m1'), 1, 'redo stack present');
  Storage.saveMatches(Storage.loadMatches().concat([
    { id: 'm2', tournamentId: 't1', teamAId: 'A', teamBId: 'B', status: 'upcoming', scorers: [], result: null }]));
  Storage.deleteMatch('m1');
  eq(Storage.getMatch('m1'), null, 'live match deleted');
  eq(Storage.loadScore('m1'), null, 'score removed');
  eq(Storage.redoCount('m1'), 0, 'redo stack removed');
  ok(Storage.getMatch('m2'), 'other match untouched');
  ok(Storage.getTournament('t1'), 'tournament untouched');
});

test('deleteMatch: completed match cascade removes score; points table recomputes without it', () => {
  const { settings } = undoSetup();
  scoreBall(settings, { batRuns: 4 });
  const m = Storage.getMatch('m1');
  m.status = 'completed';
  m.result = { type: 'win', winnerTeamId: 'A', loserTeamId: 'B', marginType: 'runs', margin: 4,
    text: 'Alpha won by 4 runs',
    innings: [{ teamId: 'A', runs: 4, wickets: 0, legalBalls: 6, allOut: false, oversQuota: 5 },
              { teamId: 'B', runs: 0, wickets: 4, legalBalls: 6, allOut: true, oversQuota: 5 }] };
  Storage.saveMatch(m);
  const t = Storage.getTournament('t1');
  const tableBefore = Points.computePointsTable(t.teams, Storage.loadMatches().filter(x => x.tournamentId === 't1'), settings);
  eq(tableBefore.filter(r => r.teamId === 'A')[0].Pts, 2, 'Alpha has 2 pts before delete');
  Storage.deleteMatch('m1');
  eq(Storage.getMatch('m1'), null, 'completed match deleted');
  eq(Storage.loadScore('m1'), null, 'score removed');
  const tableAfter = Points.computePointsTable(t.teams, Storage.loadMatches().filter(x => x.tournamentId === 't1'), settings);
  eq(tableAfter.filter(r => r.teamId === 'A')[0].Pts, 0, 'points recomputed without deleted match');
  eq(tableAfter.filter(r => r.teamId === 'A')[0].P, 0, 'played count recomputed');
});

/* ---------------- Standalone matches ---------------- */

function standaloneSetup() {
  resetStubs();
  Storage.seedIfNeeded();
  const admin = Storage.loadUsers()[0];
  const mk = (id, username, displayName) => ({ id, username, displayName,
    passwordHash: Storage.hashPassword('x'), role: 'user', active: true, createdAt: '2026-01-01T00:00:00.000Z' });
  const owner = mk('u_owner', 'owner', 'Owner');
  const scorer = mk('u_scorer', 'scorer', 'Scorer');
  const plain = mk('u_plain', 'plain', 'Plain');
  Storage.saveUsers([admin, owner, scorer, plain]);
  const m = Storage.createStandaloneMatch(owner,
    { teamAName: 'Alpha', teamBName: 'Beta', venue: 'Ground 1', date: '2026-01-02', overs: 2, playersPerTeam: 3, ballType: 'red' });
  return { admin, owner, scorer, plain, m };
}
function saScoreBall(settings, matchId, partial) {
  partial = partial || {};
  const score = Storage.loadScore(matchId);
  const inn = score.innings[score.currentInnings];
  const st = Scoring.replay(cfgOf(inn, settings), inn.balls || []);
  const b = { batRuns: partial.batRuns || 0, extraType: partial.extraType || null,
    extraRuns: partial.extraRuns || 0, wicket: partial.wicket || null,
    bowlerId: partial.nextBowler || st.bowlerId, strikerId: st.strikerId, nonStrikerId: st.nonStrikerId };
  if (st.pendingBatterEnd === 'striker') b.strikerId = partial.incomingBatter;
  if (st.pendingBatterEnd === 'nonstriker') b.nonStrikerId = partial.incomingBatter;
  const r = Scoring.applyBall(st, JSON.parse(JSON.stringify(b)));
  if (!r.ok) throw new Error('saScoreBall failed: ' + r.error);
  const ap = Storage.appendBall(matchId, b, 'u_owner');
  if (!ap.ok) throw new Error('appendBall failed: ' + ap.reason);
}

test('standalone: create carries teams/settings/owner; context resolves without tournament', () => {
  const { owner, m } = standaloneSetup();
  eq(m.tournamentId, null, 'no tournament');
  eq(Storage.isStandalone(m), true, 'isStandalone');
  eq(m.standalone.ownerId, 'u_owner', 'creator is owner');
  eq(m.standalone.teams.length, 2, 'two teams');
  eq(m.teamAId, m.standalone.teams[0].id, 'teamA wired');
  eq(m.settings.oversPerInnings, 2, 'overs override stored');
  eq(m.settings.playersPerTeam, 3, 'players-per-team override stored');
  eq(m.settings.ballType, 'red', 'ball type stored');
  const ctx = Storage.resolveMatchContext(m);
  eq(ctx.tournament, null, 'context tournament null');
  eq(ctx.isStandalone, true, 'context standalone');
  eq(ctx.teams.length, 2, 'context teams');
  eq(ctx.ownerId, 'u_owner', 'context owner');
  const eff = Settings.effective(Storage.loadSettings(), null, m);
  eq(eff.oversPerInnings, 2, 'settings resolve Global -> Match');
  eq(eff.playersPerTeam, 3, 'playersPerTeam from match');
  eq(eff.squadSize, Settings.DEFAULT_SETTINGS.squadSize, 'other settings inherit global');
  ok(Storage.loadActivity().some(a => a.action === 'match.createStandalone'), 'creation logged');
  // Blank overs/playersPerTeam = no override.
  const m2 = Storage.createStandaloneMatch(owner, { teamAName: 'X', teamBName: 'Y' });
  eq(m2.settings.oversPerInnings, undefined, 'blank overs = inherit');
  eq(Settings.effective(Storage.loadSettings(), null, m2).oversPerInnings, 20, 'global overs apply');
});

test('standalone: permissions — owner full, scorer scores, public views, plain user cannot edit/delete', () => {
  const { admin, owner, scorer, plain, m } = standaloneSetup();
  const P = global.Permissions;
  eq(P.can('match.view', { match: m }, null), true, 'public can view standalone');
  eq(P.can('match.view', { match: m }, plain), true, 'plain user can view');
  eq(P.can('match.score', { match: m }, owner), true, 'owner can score');
  eq(P.can('match.score', { match: m }, scorer), false, 'unassigned scorer cannot score');
  eq(P.can('match.edit', { match: m }, owner), true, 'owner can edit upcoming');
  eq(P.can('match.delete', { match: m }, owner), true, 'owner can delete');
  eq(P.can('match.delete', { match: m }, plain), false, 'plain user cannot delete');
  eq(P.can('match.edit', { match: m }, plain), false, 'plain user cannot edit');
  eq(P.can('player.manage', { match: m }, owner), true, 'owner manages players');
  eq(P.can('match.award', { match: m }, owner), true, 'owner can override MoM');
  eq(P.can('match.createStandalone', {}, plain), true, 'any logged-in user can create standalone');
  eq(P.can('match.createStandalone', {}, null), false, 'logged-out cannot create standalone');
  // Assign scorer -> can score; live edit locks for owner but not admin.
  const m2 = Storage.getMatch(m.id);
  m2.scorers = ['u_scorer'];
  Storage.saveMatch(m2);
  eq(P.can('match.score', { match: Storage.getMatch(m.id) }, scorer), true, 'assigned scorer can score');
  const m3 = Storage.getMatch(m.id);
  m3.status = 'live';
  Storage.saveMatch(m3);
  eq(P.can('match.edit', { match: Storage.getMatch(m.id) }, owner), false, 'live edit locked for owner');
  eq(P.can('match.edit', { match: Storage.getMatch(m.id) }, admin), true, 'admin can edit live');
  eq(P.can('match.delete', { match: Storage.getMatch(m.id) }, owner), true, 'owner can delete live standalone');
  eq(P.matchRoleLabel(owner, Storage.getMatch(m.id)), 'Owner (standalone)', 'role label');
});

test('standalone: full flow — bulk players, setup, score, result + MoM, excluded from tournament stats', () => {
  const { owner, m } = standaloneSetup();
  const settings = Settings.effective(Storage.loadSettings(), null, m); // 2 overs, 3 per team
  const teamA = m.teamAId, teamB = m.teamBId;
  // Bulk add with cap = playersPerTeam (3): 4 names -> 3 added, 1 overflow.
  const mm = Storage.getMatch(m.id);
  const rep = Storage.bulkAddPlayers(mm.standalone, teamA, 'A One, A Two, A Three, A Four', settings.playersPerTeam);
  eq(rep.added.length, 3, 'bulk add capped at players-per-team');
  eq(rep.notAdded.length, 1, 'overflow reported');
  ok(mm.standalone.players.every(p => p.role === 'All-rounder'), 'bulk players are all-rounders');
  Storage.saveMatch(mm);
  // One-by-one adds for team B (3 players).
  ['B One', 'B Two', 'B Three'].forEach(n => {
    const r = Storage.addStandalonePlayer(m.id, { name: n, teamId: teamB, role: 'Bowler' }, settings.playersPerTeam);
    ok(r.ok, 'added ' + n);
  });
  eq(Storage.addStandalonePlayer(m.id, { name: 'B Four', teamId: teamB }, settings.playersPerTeam).reason,
    'squad-full', 'cap enforced one-by-one too');
  const full = Storage.getMatch(m.id);
  const aIds = full.standalone.players.filter(p => p.teamId === teamA).map(p => p.id);
  const bIds = full.standalone.players.filter(p => p.teamId === teamB).map(p => p.id);
  eq(aIds.length, 3, 'team A has 3');
  eq(bIds.length, 3, 'team B has 3');
  // Setup: toss + XIs.
  full.toss = { winnerTeamId: teamA, decision: 'bat' };
  full.battingFirstTeamId = teamA;
  full.playingXI = {}; full.playingXI[teamA] = aIds; full.playingXI[teamB] = bIds;
  full.status = 'live';
  Storage.saveMatch(full);
  const score = Storage.newScoreRecord(m.id);
  score.innings = [{ battingTeamId: teamA, bowlingTeamId: teamB,
    battingOrder: aIds.slice(), bowlingXI: bIds.slice(),
    openingStrikerId: aIds[0], openingNonStrikerId: aIds[1], openingBowlerId: bIds[2], target: null, balls: [] }];
  score.currentInnings = 0; score.status = 'live';
  Storage.saveScore(score, 'u_owner');
  // Innings 1: 2 overs. aIds[0] scores 4,1,6,0,2,1 (14) then over 2: dots + wicket.
  [4, 1, 6, 0, 2, 1].forEach(r => saScoreBall(settings, m.id, { batRuns: r }));
  saScoreBall(settings, m.id, { batRuns: 0, nextBowler: bIds[1] });
  saScoreBall(settings, m.id, { wicket: { type: 'bowled', outPlayerId: aIds[1], outEnd: 'striker' }, nextBowler: bIds[1] });
  saScoreBall(settings, m.id, { batRuns: 2, incomingBatter: aIds[2] });
  [0, 0, 0].forEach(r => saScoreBall(settings, m.id, { batRuns: r }));
  let st1 = Scoring.replay(cfgOf(Storage.loadScore(m.id).innings[0], settings), Storage.loadScore(m.id).innings[0].balls);
  eq(Scoring.summary(st1).inningsEnded, true, 'innings 1 ended (overs)');
  eq(Scoring.summary(st1).runs, 16, 'Alpha 16');
  // Innings 2: chase 17 — single off first ball won't do; score 6,6,4,1.
  const sc = Storage.loadScore(m.id);
  sc.innings.push({ battingTeamId: teamB, bowlingTeamId: teamA,
    battingOrder: bIds.slice(), bowlingXI: aIds.slice(),
    openingStrikerId: bIds[0], openingNonStrikerId: bIds[1], openingBowlerId: aIds[2], target: 17, balls: [] });
  sc.currentInnings = 1;
  Storage.saveScore(sc, 'u_owner');
  [6, 6, 4, 1].forEach(r => saScoreBall(settings, m.id, { batRuns: r }));
  const finalScore = Storage.loadScore(m.id);
  const s1 = Scoring.summary(Scoring.replay(cfgOf(finalScore.innings[0], settings), finalScore.innings[0].balls));
  const s2 = Scoring.summary(Scoring.replay(cfgOf(finalScore.innings[1], settings), finalScore.innings[1].balls));
  eq(s2.inningsEnded, true, 'target reached');
  const result = Scoring.computeResult(s1, s2, { team1Id: teamA, team2Id: teamB,
    team1Name: 'Alpha', team2Name: 'Beta', maxWickets: 2 });
  eq(result.winnerTeamId, teamB, 'Beta wins the chase');
  // MoM via Stats with standalone context names.
  const ctx = Storage.resolveMatchContext(Storage.getMatch(m.id));
  const playerNames = {}, teamNames = {};
  ctx.players.forEach(p => { playerNames[p.id] = p.name; });
  ctx.teams.forEach(t => { teamNames[t.id] = t.name; });
  const done = Storage.getMatch(m.id);
  done.result = result; done.status = 'completed';
  Storage.saveMatch(done);
  const impact = Stats.computeMatchImpact(done, finalScore, { settings, playerNames, teamNames });
  ok(impact.mom, 'MoM computed for standalone match');
  // bIds[1]: 1 wicket (25) + not out (5) + winning bonus (10) = 40,
  // edging the chase hero bIds[0] (17* off 4 = 37; no SR bonus <10 balls).
  eq(impact.mom.playerId, bIds[1], 'wicket-taker is MoM on impact points');
  eq(impact.mom.points, 40, 'MoM points');
  // Excluded from tournament aggregates: a tournament with no matches of
  // its own sees no stats from the standalone match.
  Storage.saveTournaments([{ id: 't1', name: 'Cup', ownerId: 'u_admin', settings: {},
    teams: [{ id: 'X', name: 'X' }, { id: 'Y', name: 'Y' }], players: [], assignments: [] }]);
  const tMatches = Storage.loadMatches().filter(x => x.tournamentId === 't1');
  eq(tMatches.length, 0, 'standalone not in tournament match list');
  const tStats = Stats.computeTournamentStats(Storage.getTournament('t1'), tMatches, {}, { globalSettings: Storage.loadSettings() });
  eq(tStats.completedMatches, 0, 'tournament stats unaffected by standalone');
  const table = Points.computePointsTable(Storage.getTournament('t1').teams, tMatches, settings);
  ok(table.every(r => r.P === 0), 'points table unaffected by standalone');
});

test('standalone: delete cascades score + redo; import/export tolerate tournamentId null', () => {
  const { owner, m } = standaloneSetup();
  const settings = Settings.effective(Storage.loadSettings(), null, m);
  const teamA = m.teamAId, teamB = m.teamBId;
  ['A1', 'A2', 'A3'].forEach(n => Storage.addStandalonePlayer(m.id, { name: n, teamId: teamA }, 3));
  ['B1', 'B2', 'B3'].forEach(n => Storage.addStandalonePlayer(m.id, { name: n, teamId: teamB }, 3));
  const full = Storage.getMatch(m.id);
  const aIds = full.standalone.players.filter(p => p.teamId === teamA).map(p => p.id);
  const bIds = full.standalone.players.filter(p => p.teamId === teamB).map(p => p.id);
  full.playingXI = {}; full.playingXI[teamA] = aIds; full.playingXI[teamB] = bIds;
  full.battingFirstTeamId = teamA; full.status = 'live';
  Storage.saveMatch(full);
  const score = Storage.newScoreRecord(m.id);
  score.innings = [{ battingTeamId: teamA, bowlingTeamId: teamB, battingOrder: aIds.slice(),
    bowlingXI: bIds.slice(), openingStrikerId: aIds[0], openingNonStrikerId: aIds[1],
    openingBowlerId: bIds[2], target: null, balls: [] }];
  score.currentInnings = 0; score.status = 'live';
  Storage.saveScore(score, 'u_owner');
  saScoreBall(settings, m.id, { batRuns: 1 });
  ok(Storage.undoLastBall(m.id, owner).ok, 'undo seeds redo stack');
  eq(Storage.redoCount(m.id), 1, 'redo present');
  // Full-dataset export/import round-trip keeps the standalone match.
  const backup = Storage.exportDataset();
  eq(Storage.validateDataset(backup).ok, true, 'backup valid');
  eq(Storage.importDataset(backup).ok, true, 'import ok');
  ok(Storage.getMatch(m.id), 'standalone survives export/import');
  eq(Storage.getMatch(m.id).tournamentId, null, 'still standalone after import');
  // Per-tournament export never includes standalone matches.
  Storage.saveTournaments([{ id: 't1', name: 'Cup', ownerId: 'u_admin', settings: {}, teams: [], players: [], assignments: [] }]);
  const tExport = Storage.exportTournament('t1');
  eq(tExport.matches.length, 0, 'tournament export excludes standalone');
  // Delete cascades.
  Storage.deleteMatch(m.id);
  eq(Storage.getMatch(m.id), null, 'standalone deleted');
  eq(Storage.loadScore(m.id), null, 'score removed');
  eq(Storage.redoCount(m.id), 0, 'redo removed');
});


/* ---------------- Co-owner role (full owner parity) ---------------- */

function coOwnerSetup() {
  resetStubs();
  Storage.seedIfNeeded();
  const admin = Storage.loadUsers()[0];
  const mk = (id, username, displayName) => ({ id, username, displayName,
    passwordHash: Storage.hashPassword('x'), role: 'user', active: true, createdAt: '2026-01-01T00:00:00.000Z' });
  const owner = mk('u_owner', 'owner', 'Owner');
  const coowner = mk('u_coowner', 'coowner', 'Co Owner');
  const coorg = mk('u_coorg', 'coorg', 'Co Org');
  const scorer = mk('u_scorer', 'scorer', 'Scorer');
  const viewer = mk('u_viewer', 'viewer', 'Viewer');
  const plain = mk('u_plain', 'plain', 'Plain');
  const target = mk('u_target', 'target', 'Target');
  Storage.saveUsers([admin, owner, coowner, coorg, scorer, viewer, plain, target]);
  const players = ['a1', 'a2', 'a3'].map(id => ({ id, name: id.toUpperCase(), teamId: 'A', role: '' }))
    .concat(['b1', 'b2', 'b3'].map(id => ({ id, name: id.toUpperCase(), teamId: 'B', role: '' })));
  Storage.saveTournaments([{ id: 't1', name: 'Private Cup', format: 'Custom', visibility: 'private', status: 'ongoing',
    ownerId: 'u_owner', settings: {}, teams: [{ id: 'A', name: 'Alpha' }, { id: 'B', name: 'Beta' }],
    players, assignments: [
      { userId: 'u_coowner', role: 'co-owner' },
      { userId: 'u_coorg', role: 'co-organizer' },
      { userId: 'u_scorer', role: 'scorer' },
      { userId: 'u_viewer', role: 'viewer' }
    ], startDate: '', endDate: '',
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }]);
  Storage.saveMatches([{ id: 'm1', tournamentId: 't1', teamAId: 'A', teamBId: 'B', venue: '', date: '2026-01-02',
    overs: null, status: 'upcoming', toss: { winnerTeamId: null, decision: null }, playingXI: {},
    battingFirstTeamId: null, scorers: [], settings: {}, result: null,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' }]);
  return { admin, owner, coowner, coorg, scorer, viewer, plain, target,
    t: () => Storage.getTournament('t1'), m: () => Storage.getMatch('m1') };
}

test('co-owner: full owner parity across every tournament-scoped action', () => {
  const { owner, coowner, plain, t, m } = coOwnerSetup();
  const P = global.Permissions;
  eq(P.tournamentRole(coowner, t()), 'co-owner', 'role resolves');
  eq(P.roleLabel(coowner, t()), 'Co-owner', 'co-owner label');
  eq(P.roleLabel(owner, t()), 'Owner (creator)', 'owner label');
  eq(P.isOwnerLevel(coowner, t()), true, 'owner level');
  const tActions = ['tournament.view', 'tournament.edit', 'tournament.settings', 'team.manage',
    'player.manage', 'fixtures.generate', 'match.create', 'tournament.assign', 'tournament.export',
    'tournament.delete'];
  tActions.forEach(a => eq(P.can(a, { tournament: t() }, coowner), true, 'co-owner can ' + a));
  const mActions = ['match.view', 'match.edit', 'match.setup', 'match.score', 'match.delete',
    'score.reset', 'match.award', 'match.assignScorer'];
  mActions.forEach(a => eq(P.can(a, { match: m(), tournament: t() }, coowner), true, 'co-owner can ' + a));
  eq(P.canViewTournament(coowner, t()), true, 'private tournament visible to co-owner');
  eq(P.canViewTournament(plain, t()), false, 'private tournament hidden from plain user');
  ok(Storage.exportTournament('t1'), 'co-owner export path produces data');
});

test('co-owner: assignment management — add, promote scorer to co-owner, remove; log names roles', () => {
  const { coowner, scorer, target, t } = coOwnerSetup();
  const P = global.Permissions;
  let r = Storage.setTournamentAssignment('t1', coowner, 'u_target', 'scorer');
  eq(r.ok, true, 'co-owner adds scorer');
  r = Storage.setTournamentAssignment('t1', coowner, 'u_target', 'co-organizer');
  eq(r.ok, true, 'co-owner changes role');
  eq(r.previousRole, 'scorer', 'previous role reported');
  r = Storage.setTournamentAssignment('t1', coowner, 'u_scorer', 'co-owner');
  eq(r.ok, true, 'co-owner promotes scorer to co-owner');
  eq(P.can('tournament.delete', { tournament: t() }, scorer), true, 'promoted scorer now has owner parity');
  r = Storage.removeTournamentAssignment('t1', coowner, 'u_target');
  eq(r.ok, true, 'co-owner removes assignment');
  eq(t().assignments.some(a => a.userId === 'u_target'), false, 'assignment gone');
  const log = Storage.loadActivity().map(a => a.details).join(' | ');
  ok(log.indexOf('Target as Scorer') !== -1, 'add logged with role');
  ok(log.indexOf('from Scorer to Co-organizer') !== -1, 'role change logged');
  ok(log.indexOf('Scorer role changed from Scorer to Co-owner') !== -1, 'promotion logged');
  ok(log.indexOf('Target removed as Co-organizer') !== -1, 'removal logged with role');
});

test('co-owner: original owner can never be removed or demoted via assignments', () => {
  const { admin, owner, coowner, coorg, t } = coOwnerSetup();
  const P = global.Permissions;
  eq(Storage.setTournamentAssignment('t1', coowner, 'u_owner', 'viewer').reason, 'owner-protected', 'co-owner cannot demote owner');
  eq(Storage.removeTournamentAssignment('t1', coowner, 'u_owner').reason, 'owner-protected', 'co-owner cannot remove owner');
  eq(Storage.setTournamentAssignment('t1', admin, 'u_owner', 'co-owner').reason, 'owner-protected', 'owner is not an assignment row even for admin');
  eq(P.canManageAssignment(coowner, t(), 'u_owner', null).ok, false, 'canManageAssignment rejects owner target');
  eq(t().ownerId, 'u_owner', 'owner unchanged');
  eq(t().assignments.some(a => a.userId === 'u_owner'), false, 'owner never became an assignment');
  eq(P.can('tournament.delete', { tournament: t() }, owner), true, 'owner keeps delete');
  // Co-organizer cannot grant or touch the Co-owner role.
  eq(Storage.setTournamentAssignment('t1', coorg, 'u_target', 'co-owner').reason, 'owner-level-required', 'co-organizer cannot grant co-owner');
  eq(Storage.removeTournamentAssignment('t1', coorg, 'u_coowner').reason, 'owner-level-required', 'co-organizer cannot remove co-owner');
  eq(Storage.setTournamentAssignment('t1', coorg, 'u_target', 'scorer').ok, true, 'co-organizer can still assign scorers');
});

test('co-owner: storage guards — undo/redo, reset, delete tournament; co-organizer limits unchanged', () => {
  const { coowner, coorg, scorer, viewer, t, m } = coOwnerSetup();
  const P = global.Permissions;
  // Spot-check unchanged roles.
  eq(P.can('tournament.delete', { tournament: t() }, coorg), false, 'co-organizer still cannot delete tournament');
  eq(P.can('tournament.edit', { tournament: t() }, coorg), true, 'co-organizer can edit');
  eq(P.can('match.score', { match: m(), tournament: t() }, scorer), true, 'scorer can score');
  eq(P.can('tournament.edit', { tournament: t() }, scorer), false, 'scorer cannot edit');
  eq(P.can('match.delete', { match: m(), tournament: t() }, scorer), false, 'scorer cannot delete match');
  eq(P.can('match.view', { match: m(), tournament: t() }, viewer), true, 'viewer can view private match');
  eq(P.can('match.score', { match: m(), tournament: t() }, viewer), false, 'viewer cannot score');
  // Live match: co-owner undo/redo + reset through storage guards.
  const mm = m();
  mm.status = 'live';
  mm.playingXI = { A: ['a1', 'a2', 'a3'], B: ['b1', 'b2', 'b3'] };
  mm.battingFirstTeamId = 'A';
  Storage.saveMatch(mm);
  const score = Storage.newScoreRecord('m1');
  score.innings = [{ battingTeamId: 'A', bowlingTeamId: 'B', battingOrder: ['a1', 'a2', 'a3'],
    bowlingXI: ['b1', 'b2', 'b3'], openingStrikerId: 'a1', openingNonStrikerId: 'a2',
    openingBowlerId: 'b3', target: null, balls: [] }];
  score.currentInnings = 0; score.status = 'live';
  Storage.saveScore(score, 'u_coowner');
  Storage.appendBall('m1', { batRuns: 1, extraType: null, extraRuns: 0, wicket: null,
    bowlerId: 'b3', strikerId: 'a1', nonStrikerId: 'a2' }, 'u_coowner');
  eq(Storage.undoLastBall('m1', coowner).ok, true, 'co-owner can undo');
  eq(Storage.redoLastBall('m1', coowner).ok, true, 'co-owner can redo');
  eq(Storage.resetScoreAs('m1', scorer).reason, 'not-allowed', 'scorer cannot reset score');
  eq(Storage.resetScoreAs('m1', coowner).ok, true, 'co-owner can reset score');
  eq(Storage.getMatch('m1').status, 'upcoming', 'match back to upcoming');
  eq(Storage.deleteTournamentAs('t1', coorg).reason, 'not-allowed', 'co-organizer delete rejected at storage guard');
  eq(Storage.deleteTournamentAs('t1', coowner).ok, true, 'co-owner delete passes storage guard');
  eq(Storage.getTournament('t1'), null, 'tournament deleted by co-owner');
  eq(Storage.getMatch('m1'), null, 'matches cascaded');
});

test('co-owner: self-removal works and immediately loses access; scorer can leave too', () => {
  const { coowner, scorer, t } = coOwnerSetup();
  const P = global.Permissions;
  eq(Storage.removeTournamentAssignment('t1', scorer, 'u_scorer').ok, true, 'scorer can leave');
  eq(P.can('match.score', { match: Storage.getMatch('m1'), tournament: t() }, scorer), false, 'scorer lost scoring access');
  eq(Storage.removeTournamentAssignment('t1', coowner, 'u_coowner').ok, true, 'co-owner can leave');
  eq(P.tournamentRole(coowner, t()), null, 'co-owner role gone');
  eq(P.can('tournament.view', { tournament: t() }, coowner), false, 'private access lost immediately');
  eq(P.can('tournament.delete', { tournament: t() }, coowner), false, 'delete access lost');
  ok(Storage.loadActivity().some(a => a.details.indexOf('left the tournament (was Co-owner)') !== -1), 'leave logged with role');
  eq(Storage.removeTournamentAssignment('t1', coowner, 'u_coowner').reason, 'not-assigned', 'double leave rejected');
});

test('co-owner: scorer cannot self-promote; unknown roles grant nothing', () => {
  const { scorer, plain, t } = coOwnerSetup();
  const P = global.Permissions;
  eq(Storage.setTournamentAssignment('t1', scorer, 'u_scorer', 'co-owner').ok, false, 'scorer cannot self-promote');
  eq(P.tournamentRole(scorer, t()), 'scorer', 'still scorer');
  const tt = t();
  tt.assignments.push({ userId: 'u_plain', role: 'superuser' });
  Storage.saveTournament(tt);
  eq(P.tournamentRole(plain, Storage.getTournament('t1')), null, 'unknown role normalizes to no role');
  eq(P.can('tournament.edit', { tournament: Storage.getTournament('t1') }, plain), false, 'unknown role grants nothing');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);

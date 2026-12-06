/*
 * storage.js — localStorage schema, seed data, export/import.
 *
 * SCHEMA (all keys are JSON strings in localStorage):
 *   cricket_users        [{id, username, displayName, passwordHash, role:'admin'|'user', active, createdAt}]
 *   cricket_tournaments  [{id, name, format, visibility:'public'|'private',
 *                          status:'draft'|'ongoing'|'completed'|'archived', ownerId,
 *                          settings:{...overrides}, teams:[{id,name}],
 *                          players:[{id,name,teamId,role}],
 *                          assignments:[{userId, role:'co-organizer'|'scorer'|'viewer'}],
 *                          startDate, endDate, createdAt, updatedAt}]
 *   cricket_matches      [{id, tournamentId, teamAId, teamBId (null = TBD), label?,
 *                          venue, date, overs (override or null),
 *                          status:'upcoming'|'live'|'completed',
 *                          toss:{winnerTeamId, decision}, playingXI:{teamId:[playerIds]},
 *                          battingFirstTeamId, scorers:[userIds], settings:{...overrides},
 *                          result:{...}|null, createdAt, updatedAt}]
 *   cricket_scores_<matchId>
 *                        {matchId, innings:[{battingTeamId, bowlingTeamId, battingOrder,
 *                          bowlingXI, openingStrikerId, openingNonStrikerId, openingBowlerId,
 *                          target, balls:[ballEvent...]}],
 *                         currentInnings, status, updatedAt, updatedBy}
 *                        Derived innings state is recomputed by replaying balls
 *                        through Scoring.replay() — never stored redundantly.
 *   cricket_settings     global defaults object (see settings.js)
 *   cricket_activity_log [{id, at, userId, action, details}]
 * Session (sessionStorage): cricket_session {userId}
 *
 * Every ball is persisted immediately (saveScore after each ball), so a
 * refresh mid-match loses nothing.
 */
(function (global) {
  'use strict';

  var KEYS = {
    users: 'cricket_users', tournaments: 'cricket_tournaments', matches: 'cricket_matches',
    settings: 'cricket_settings', activity: 'cricket_activity_log', session: 'cricket_session'
  };
  function scoreKey(matchId) { return 'cricket_scores_' + matchId; }

  function read(key, fallback) {
    try {
      var raw = localStorage.getItem(key);
      if (raw == null) return fallback;
      return JSON.parse(raw);
    } catch (e) { return fallback; }
  }
  function write(key, value) { localStorage.setItem(key, JSON.stringify(value)); }

  function uid(prefix) {
    return (prefix || 'id') + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 9);
  }
  function nowISO() { return new Date().toISOString(); }

  // Synchronous demo-grade password hash (FNV-1a + mixing). NOT real security —
  // client-side auth can never be secure; see README. Kept synchronous so the
  // app works identically on file:// everywhere.
  function hashPassword(pw) {
    var h1 = 0x811c9dc5, h2 = 0x01000193, s = 'cricket::' + String(pw);
    for (var i = 0; i < s.length; i++) {
      h1 ^= s.charCodeAt(i); h1 = Math.imul(h1, 0x01000193) >>> 0;
      h2 = (Math.imul(h2 ^ s.charCodeAt(i), 31) + i) >>> 0;
    }
    return 'fnv$' + h1.toString(16) + '$' + h2.toString(16);
  }

  function loadUsers() { return read(KEYS.users, []); }
  function saveUsers(u) { write(KEYS.users, u); }
  function loadTournaments() { return read(KEYS.tournaments, []); }
  function saveTournaments(t) { write(KEYS.tournaments, t); }
  function loadMatches() { return read(KEYS.matches, []); }
  function saveMatches(m) { write(KEYS.matches, m); }
  function loadSettings() {
    var s = read(KEYS.settings, null);
    return s || JSON.parse(JSON.stringify(global.Settings.DEFAULT_SETTINGS));
  }
  function saveSettings(s) { write(KEYS.settings, s); }
  function loadActivity() { return read(KEYS.activity, []); }
  function logActivity(userId, action, details) {
    var log = loadActivity();
    log.unshift({ id: uid('act'), at: nowISO(), userId: userId || null, action: action, details: details || '' });
    if (log.length > 1000) log = log.slice(0, 1000);
    write(KEYS.activity, log);
  }

  function getTournament(id) { return loadTournaments().filter(function (t) { return t.id === id; })[0] || null; }
  function getMatch(id) { return loadMatches().filter(function (m) { return m.id === id; })[0] || null; }
  function saveTournament(t) {
    var all = loadTournaments();
    t.updatedAt = nowISO();
    var i = all.findIndex(function (x) { return x.id === t.id; });
    if (i === -1) all.push(t); else all[i] = t;
    saveTournaments(all); return t;
  }
  function saveMatch(m) {
    var all = loadMatches();
    m.updatedAt = nowISO();
    var i = all.findIndex(function (x) { return x.id === m.id; });
    if (i === -1) all.push(m); else all[i] = m;
    saveMatches(all); return m;
  }
  function deleteTournament(id) {
    saveTournaments(loadTournaments().filter(function (t) { return t.id !== id; }));
    loadMatches().filter(function (m) { return m.tournamentId === id; })
      .forEach(function (m) { localStorage.removeItem(scoreKey(m.id)); });
    saveMatches(loadMatches().filter(function (m) { return m.tournamentId !== id; }));
  }
  function deleteMatch(id) {
    saveMatches(loadMatches().filter(function (m) { return m.id !== id; }));
    localStorage.removeItem(scoreKey(id));
  }

  function loadScore(matchId) { return read(scoreKey(matchId), null); }
  function saveScore(record, userId) {
    record.updatedAt = nowISO();
    if (userId !== undefined) record.updatedBy = userId;
    write(scoreKey(record.matchId), record);
    return record;
  }
  function newScoreRecord(matchId) {
    return { matchId: matchId, innings: [], currentInnings: 0, status: 'not-started',
      updatedAt: nowISO(), updatedBy: null };
  }

  /* ---------------- Export / Import ---------------- */
  function allKeys() {
    var keys = [];
    for (var i = 0; i < localStorage.length; i++) { var k = localStorage.key(i); if (k) keys.push(k); }
    return keys;
  }
  function exportDataset() {
    var data = { app: 'cricket-tournament-app', version: 1, exportedAt: nowISO(), keys: {} };
    allKeys().forEach(function (k) {
      if (k.indexOf('cricket_') === 0) { try { data.keys[k] = JSON.parse(localStorage.getItem(k)); } catch (e) {} }
    });
    return data;
  }
  function validateDataset(data) {
    if (!data || typeof data !== 'object' || !data.keys) return { ok: false, error: 'Not a cricket app backup file.' };
    if (!Array.isArray(data.keys[KEYS.users])) return { ok: false, error: 'Backup is missing users.' };
    if (!Array.isArray(data.keys[KEYS.tournaments])) return { ok: false, error: 'Backup is missing tournaments.' };
    if (!Array.isArray(data.keys[KEYS.matches])) return { ok: false, error: 'Backup is missing matches.' };
    return { ok: true };
  }
  function importDataset(data) {
    var v = validateDataset(data);
    if (!v.ok) return v;
    allKeys().filter(function (k) { return k.indexOf('cricket_') === 0; })
      .forEach(function (k) { localStorage.removeItem(k); });
    Object.keys(data.keys).forEach(function (k) { write(k, data.keys[k]); });
    try { sessionStorage.removeItem(KEYS.session); } catch (e) {}
    return { ok: true };
  }
  function exportTournament(tournamentId) {
    var t = getTournament(tournamentId);
    if (!t) return null;
    var matches = loadMatches().filter(function (m) { return m.tournamentId === tournamentId; });
    var scores = {};
    matches.forEach(function (m) { var s = loadScore(m.id); if (s) scores[m.id] = s; });
    return { app: 'cricket-tournament-app', version: 1, kind: 'tournament',
      exportedAt: nowISO(), tournament: t, matches: matches, scores: scores };
  }

  /* ---------------- Seed data ---------------- */
  // Deterministic PRNG so the seeded completed match is stable across installs.
  function mulberry32(seed) {
    return function () {
      seed |= 0; seed = seed + 0x6D2B79F5 | 0;
      var t = Math.imul(seed ^ seed >>> 15, 1 | seed);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }

  function simulateInnings(rng, battingOrder, bowlingXI, settings, target, names) {
    var Scoring = global.Scoring;
    var state = Scoring.createState({
      battingTeamId: 'bat', bowlingTeamId: 'bowl', battingOrder: battingOrder, bowlingXI: bowlingXI,
      openingStrikerId: battingOrder[0], openingNonStrikerId: battingOrder[1],
      openingBowlerId: bowlingXI[10] || bowlingXI[bowlingXI.length - 1],
      settings: settings, target: target, playerNames: names
    });
    var balls = [];
    var guard = 0;
    while (!state.inningsEnded && guard++ < 2000) {
      if (state.pendingBatterEnd) {
        var avail = Scoring.getAvailableBatters(state);
        if (!avail.length) break;
        Scoring.setIncomingBatter(state, avail[0]);
      }
      if (state.pendingBowler) {
        var elig = Scoring.getEligibleBowlers(state, bowlingXI).filter(function (e) { return e.eligible; });
        if (!elig.length) break;
        // Rotate through eligible bowlers pseudo-randomly
        Scoring.setBowler(state, elig[Math.floor(rng() * elig.length)].playerId);
      }
      var r = rng();
      var ball = { batRuns: 0, extraType: null, extraRuns: 0, wicket: null,
        bowlerId: state.bowlerId, strikerId: state.strikerId, nonStrikerId: state.nonStrikerId };
      if (r < 0.03) { ball.extraType = 'wide'; ball.extraRuns = rng() < 0.2 ? 1 : 0; }
      else if (r < 0.05) { ball.extraType = 'noball'; ball.batRuns = rng() < 0.5 ? 1 : 0; }
      else if (r < 0.10) {
        var types = ['bowled', 'caught', 'lbw', 'runout'];
        var wt = types[Math.floor(rng() * types.length)];
        if (state.freeHitNext) wt = 'runout';
        ball.wicket = { type: wt, outPlayerId: state.strikerId, outEnd: 'striker',
          fielderId: wt === 'caught' || wt === 'runout' ? bowlingXI[Math.floor(rng() * bowlingXI.length)] : null };
        if (wt === 'runout') ball.batRuns = rng() < 0.5 ? 1 : 0;
      }
      else if (r < 0.40) ball.batRuns = 0;
      else if (r < 0.68) ball.batRuns = 1;
      else if (r < 0.78) ball.batRuns = 2;
      else if (r < 0.80) ball.batRuns = 3;
      else if (r < 0.92) ball.batRuns = 4;
      else ball.batRuns = 6;
      var res = Scoring.applyBall(state, ball);
      if (res.ok) balls.push(JSON.parse(JSON.stringify(ball)));
      else if (state.freeHitNext && ball.wicket) { ball.wicket = null; ball.batRuns = 1; var r2 = Scoring.applyBall(state, ball); if (r2.ok) balls.push(JSON.parse(JSON.stringify(ball))); }
    }
    return { balls: balls, state: state };
  }

  function roundRobinPairs(teamIds) {
    // Circle method; returns array of rounds, each round = [[a,b],...]
    var ids = teamIds.slice();
    if (ids.length % 2 === 1) ids.push(null);
    var n = ids.length, rounds = [];
    var arr = ids.slice();
    for (var round = 0; round < n - 1; round++) {
      var pairs = [];
      for (var i = 0; i < n / 2; i++) {
        var a = arr[i], b = arr[n - 1 - i];
        if (a && b) pairs.push(round % 2 === 0 ? [a, b] : [b, a]);
      }
      rounds.push(pairs);
      arr.splice(1, 0, arr.pop());
    }
    return rounds;
  }

  function seedIfNeeded() {
    if (localStorage.getItem(KEYS.users) != null) return false;
    var Settings = global.Settings, Scoring = global.Scoring;
    var t0 = nowISO();
    var admin = { id: 'u_admin', username: 'admin', displayName: 'Administrator',
      passwordHash: hashPassword('admin123'), role: 'admin', active: true, createdAt: t0 };
    var scorer = { id: 'u_scorer1', username: 'scorer1', displayName: 'Demo Scorer',
      passwordHash: hashPassword('scorer123'), role: 'user', active: true, createdAt: t0 };
    var organizer = { id: 'u_organizer1', username: 'organizer1', displayName: 'Demo Organizer',
      passwordHash: hashPassword('organizer123'), role: 'user', active: true, createdAt: t0 };
    saveUsers([admin, scorer, organizer]);
    saveSettings(JSON.parse(JSON.stringify(Settings.DEFAULT_SETTINGS)));

    /* ----- Demo Premier League ----- */
    var demoTeams = ['Red Tigers', 'Blue Sharks', 'Green Eagles', 'Yellow Lions'].map(function (name, i) {
      return { id: 'dt' + (i + 1), name: name };
    });
    var firstNames = ['A.', 'B.', 'C.', 'D.', 'E.', 'F.', 'G.', 'H.', 'I.', 'J.', 'K.'];
    var lastNames = ['Rahman', 'Hossain', 'Ahmed', 'Khan', 'Islam', 'Chowdhury', 'Sarker', 'Das', 'Roy', 'Ali', 'Miah'];
    var roles = ['Batter', 'Batter', 'Batter', 'Batter', 'All-rounder', 'All-rounder', 'Wicket-keeper', 'Bowler', 'Bowler', 'Bowler', 'Bowler'];
    var demoPlayers = [];
    demoTeams.forEach(function (team, ti) {
      for (var i = 0; i < 11; i++) {
        demoPlayers.push({ id: team.id + 'p' + (i + 1),
          name: firstNames[i] + ' ' + lastNames[(i + ti * 3) % lastNames.length],
          teamId: team.id, role: roles[i] });
      }
    });
    var demoTournament = {
      id: 't_demo', name: 'Demo Premier League', format: 'T20', visibility: 'public', status: 'ongoing',
      ownerId: admin.id,
      settings: { oversPerInnings: 20, squadSize: 11, playersPerTeam: 11 },
      teams: demoTeams, players: demoPlayers,
      assignments: [{ userId: organizer.id, role: 'co-organizer' }, { userId: scorer.id, role: 'scorer' }],
      startDate: '2026-12-01', endDate: '2026-12-20', createdAt: t0, updatedAt: t0
    };

    var demoMatches = [];
    var rounds = roundRobinPairs(demoTeams.map(function (t) { return t.id; }));
    var matchSeq = 0;
    rounds.forEach(function (pairs, ri) {
      pairs.forEach(function (pair) {
        matchSeq++;
        demoMatches.push({ id: 'm_demo_' + matchSeq, tournamentId: demoTournament.id,
          teamAId: pair[0], teamBId: pair[1], label: 'League match ' + matchSeq,
          venue: 'Demo Ground', date: '2026-12-' + String(5 + ri * 3).padStart(2, '0'),
          overs: null, status: 'upcoming', toss: { winnerTeamId: null, decision: null },
          playingXI: {}, battingFirstTeamId: null, scorers: [], settings: {},
          result: null, createdAt: t0, updatedAt: t0 });
      });
    });

    // Complete the first match by simulating both innings through the engine.
    var names = {};
    demoPlayers.forEach(function (p) { names[p.id] = p.name; });
    var effSettings = Settings.effective(loadSettings(), demoTournament, null);
    var m1 = demoMatches[0];
    var xiA = demoPlayers.filter(function (p) { return p.teamId === m1.teamAId; }).map(function (p) { return p.id; });
    var xiB = demoPlayers.filter(function (p) { return p.teamId === m1.teamBId; }).map(function (p) { return p.id; });
    var rng = mulberry32(20261206);
    var inn1 = simulateInnings(rng, xiA, xiB, effSettings, null, names);
    var s1 = Scoring.summary(inn1.state);
    var inn2 = simulateInnings(rng, xiB, xiA, effSettings, s1.runs + 1, names);
    var s2 = Scoring.summary(inn2.state);
    var teamName = function (id) { return demoTeams.filter(function (t) { return t.id === id; })[0].name; };
    var result = Scoring.computeResult(s1, s2, { team1Id: m1.teamAId, team2Id: m1.teamBId,
      team1Name: teamName(m1.teamAId), team2Name: teamName(m1.teamBId), maxWickets: s1.maxWickets });
    result.innings = [
      { teamId: m1.teamAId, runs: s1.runs, wickets: s1.wickets, legalBalls: s1.legalBalls, allOut: s1.allOut, oversQuota: s1.oversQuota },
      { teamId: m1.teamBId, runs: s2.runs, wickets: s2.wickets, legalBalls: s2.legalBalls, allOut: s2.allOut, oversQuota: s2.oversQuota }
    ];
    m1.status = 'completed';
    m1.toss = { winnerTeamId: m1.teamAId, decision: 'bat' };
    m1.battingFirstTeamId = m1.teamAId;
    m1.playingXI = {}; m1.playingXI[m1.teamAId] = xiA; m1.playingXI[m1.teamBId] = xiB;
    m1.result = result;
    var scoreRec = { matchId: m1.id, currentInnings: 1, status: 'completed', updatedAt: t0, updatedBy: admin.id,
      innings: [
        { battingTeamId: m1.teamAId, bowlingTeamId: m1.teamBId, battingOrder: xiA, bowlingXI: xiB,
          openingStrikerId: xiA[0], openingNonStrikerId: xiA[1], openingBowlerId: xiB[10], target: null, balls: inn1.balls },
        { battingTeamId: m1.teamBId, bowlingTeamId: m1.teamAId, battingOrder: xiB, bowlingXI: xiA,
          openingStrikerId: xiB[0], openingNonStrikerId: xiB[1], openingBowlerId: xiA[10], target: s1.runs + 1, balls: inn2.balls }
      ] };
    write(scoreKey(m1.id), scoreRec);
    // Upcoming match gets the demo scorer assigned.
    if (demoMatches[1]) demoMatches[1].scorers = [scorer.id];

    /* ----- Fronture Short Pitch Cricket Tournament Season 2 ----- */
    var fTeams = [1, 2, 3, 4, 5, 6].map(function (n) { return { id: 'ft' + n, name: 'Team ' + n }; });
    var fPlayers = [];
    fTeams.forEach(function (team) {
      for (var i = 1; i <= 8; i++) {
        fPlayers.push({ id: team.id + 'p' + i, name: 'Player ' + i, teamId: team.id, role: 'Player' });
      }
    });
    var fronture = {
      id: 't_fronture', name: 'Fronture Short Pitch Cricket Tournament Season 2', format: 'Custom',
      visibility: 'public', status: 'draft', ownerId: admin.id,
      settings: { squadSize: 8, playersPerTeam: 8, oversPerInnings: 6,
        pointsWin: 2, pointsTie: 1, pointsNoResult: 1, tiebreakers: ['headToHead', 'nrr', 'wins'] },
      teams: fTeams, players: fPlayers, assignments: [],
      startDate: '2026-12-16', endDate: '2026-12-16', createdAt: t0, updatedAt: t0
    };
    function fMatch(id, a, b, label) {
      return { id: id, tournamentId: fronture.id, teamAId: a, teamBId: b, label: label,
        venue: '', date: '2026-12-16', overs: null, status: 'upcoming',
        toss: { winnerTeamId: null, decision: null }, playingXI: {}, battingFirstTeamId: null,
        scorers: [], settings: {}, result: null, createdAt: t0, updatedAt: t0 };
    }
    var fMatches = [
      fMatch('m_f_a1', 'ft1', 'ft2', 'Group A: Team 1 vs Team 2'),
      fMatch('m_f_a2', 'ft2', 'ft3', 'Group A: Team 2 vs Team 3'),
      fMatch('m_f_a3', 'ft1', 'ft3', 'Group A: Team 1 vs Team 3'),
      fMatch('m_f_b1', 'ft4', 'ft5', 'Group B: Team 4 vs Team 5'),
      fMatch('m_f_b2', 'ft5', 'ft6', 'Group B: Team 5 vs Team 6'),
      fMatch('m_f_b3', 'ft4', 'ft6', 'Group B: Team 4 vs Team 6'),
      fMatch('m_f_sf1', null, null, 'Semi-final 1 (A1 vs B2)'),
      fMatch('m_f_sf2', null, null, 'Semi-final 2 (B1 vs A2)'),
      fMatch('m_f_final', null, null, 'Final (Winner SF1 vs Winner SF2)')
    ];

    saveTournaments([demoTournament, fronture]);
    saveMatches(demoMatches.concat(fMatches));
    write(KEYS.activity, [{ id: uid('act'), at: t0, userId: admin.id, action: 'seed',
      details: 'Demo data seeded (Demo Premier League + Fronture Season 2 draft).' }]);
    return true;
  }

  var api = { KEYS: KEYS, scoreKey: scoreKey, uid: uid, nowISO: nowISO, hashPassword: hashPassword,
    loadUsers: loadUsers, saveUsers: saveUsers, loadTournaments: loadTournaments, saveTournaments: saveTournaments,
    loadMatches: loadMatches, saveMatches: saveMatches, loadSettings: loadSettings, saveSettings: saveSettings,
    loadActivity: loadActivity, logActivity: logActivity,
    getTournament: getTournament, getMatch: getMatch, saveTournament: saveTournament, saveMatch: saveMatch,
    deleteTournament: deleteTournament, deleteMatch: deleteMatch,
    loadScore: loadScore, saveScore: saveScore, newScoreRecord: newScoreRecord,
    exportDataset: exportDataset, importDataset: importDataset, validateDataset: validateDataset,
    exportTournament: exportTournament, seedIfNeeded: seedIfNeeded, roundRobinPairs: roundRobinPairs };
  global.Storage = api;
})(typeof window !== 'undefined' ? window : globalThis);

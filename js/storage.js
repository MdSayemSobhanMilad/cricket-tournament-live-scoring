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
 *   cricket_meta         {seedVersion, seededAt?, migratedAt?} — seed generation
 *                        marker. Seed v2 = fresh start (admin only, no demo
 *                        data). v1 installs are migrated once (see below).
 * Session (sessionStorage): cricket_session {userId}
 *
 * Every ball is persisted immediately (saveScore after each ball), so a
 * refresh mid-match loses nothing.
 */
(function (global) {
  'use strict';

  var KEYS = {
    users: 'cricket_users', tournaments: 'cricket_tournaments', matches: 'cricket_matches',
    settings: 'cricket_settings', activity: 'cricket_activity_log', session: 'cricket_session',
    meta: 'cricket_meta'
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
  function loadMeta() { return read(KEYS.meta, null) || {}; }
  function saveMeta(meta) { write(KEYS.meta, meta); }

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
  // Clear a match's score record and return it to 'upcoming'. Toss, playing
  // XIs and batting-first choice are kept so the match can be re-scored
  // without redoing setup; any computed result is discarded.
  function resetScore(matchId) {
    localStorage.removeItem(scoreKey(matchId));
    var m = getMatch(matchId);
    if (m) { m.status = 'upcoming'; m.result = null; saveMatch(m); }
    return m;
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
    var data = { app: 'cricket-tournament-app', version: 2, exportedAt: nowISO(), keys: {} };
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
    // A v1 backup (no cricket_meta / seedVersion < 2) gets its demo data
    // cleared on the next seedIfNeeded() via migrateToV2().
    return { ok: true };
  }
  function exportTournament(tournamentId) {
    var t = getTournament(tournamentId);
    if (!t) return null;
    var matches = loadMatches().filter(function (m) { return m.tournamentId === tournamentId; });
    var scores = {};
    matches.forEach(function (m) { var s = loadScore(m.id); if (s) scores[m.id] = s; });
    return { app: 'cricket-tournament-app', version: 2, kind: 'tournament',
      exportedAt: nowISO(), tournament: t, matches: matches, scores: scores };
  }

  /* ---------------- Fixture helper (used by the Fixtures tab) ---------------- */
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

  /* ---------------- Seed v2 (fresh start) + v1 migration ----------------
   * Seed v2: a brand-new install starts COMPLETELY fresh — only the default
   * admin account, the global settings defaults, and empty tournaments /
   * matches. No demo content is seeded.
   *
   * Seed v1 shipped demo content (Demo Premier League, demo users, a
   * pre-built Fronture draft) with deterministic IDs. migrateToV2() runs
   * ONCE on the first load after updating (guarded by cricket_meta
   * seedVersion) and removes exactly those seeded entities so existing
   * installs also become fresh:
   *   - Demo Premier League (id t_demo, or exact name owned by u_admin):
   *     removed with its matches and score records.
   *   - Demo users scorer1 / organizer1 (seed IDs u_scorer1 / u_organizer1,
   *     or exact username+display-name match): removed, and references to
   *     them are stripped from tournament assignments and match scorer lists.
   *   - Fronture Season 2 draft (id t_fronture, or exact name owned by
   *     u_admin): removed ONLY if untouched (updatedAt === createdAt). If
   *     the user edited it, it is kept — the new delete UI can remove it.
   * Anything the user created themselves never matches the seed identifiers
   * and is never touched. The migration is idempotent: once seedVersion is
   * 2 it never runs again.
   */
  var SEED_VERSION = 2;
  var V1_ADMIN_ID = 'u_admin';
  var V1_DEMO_TOURNAMENT_ID = 't_demo';
  var V1_DEMO_TOURNAMENT_NAME = 'Demo Premier League';
  var V1_FRONTURE_ID = 't_fronture';
  var V1_FRONTURE_NAME = 'Fronture Short Pitch Cricket Tournament Season 2';
  var V1_DEMO_USER_IDS = ['u_scorer1', 'u_organizer1'];
  var V1_DEMO_USERS = [
    { username: 'scorer1', displayName: 'Demo Scorer' },
    { username: 'organizer1', displayName: 'Demo Organizer' }
  ];

  function seedFresh() {
    var t0 = nowISO();
    saveUsers([{ id: V1_ADMIN_ID, username: 'admin', displayName: 'Administrator',
      passwordHash: hashPassword('admin123'), role: 'admin', active: true, createdAt: t0 }]);
    saveSettings(JSON.parse(JSON.stringify(global.Settings.DEFAULT_SETTINGS)));
    saveTournaments([]);
    saveMatches([]);
    write(KEYS.activity, [{ id: uid('act'), at: t0, userId: V1_ADMIN_ID, action: 'seed',
      details: 'Fresh install seeded (admin account only — no demo data).' }]);
    saveMeta({ seedVersion: SEED_VERSION, seededAt: t0 });
    return true;
  }

  function isV1DemoUser(u) {
    if (V1_DEMO_USER_IDS.indexOf(u.id) !== -1) return true;
    return V1_DEMO_USERS.some(function (d) {
      return u.username === d.username && u.displayName === d.displayName && u.role === 'user';
    });
  }

  function migrateToV2() {
    var meta = loadMeta();
    if (meta.seedVersion >= SEED_VERSION) return false;

    var removedUserIds = {};
    var keptUsers = loadUsers().filter(function (u) {
      if (isV1DemoUser(u)) { removedUserIds[u.id] = true; return false; }
      return true;
    });
    if (Object.keys(removedUserIds).length) saveUsers(keptUsers);

    var removedTournamentIds = {};
    var keptTournaments = [];
    loadTournaments().forEach(function (t) {
      var isDemo = t.id === V1_DEMO_TOURNAMENT_ID ||
        (t.name === V1_DEMO_TOURNAMENT_NAME && t.ownerId === V1_ADMIN_ID);
      var isFronture = t.id === V1_FRONTURE_ID ||
        (t.name === V1_FRONTURE_NAME && t.ownerId === V1_ADMIN_ID);
      if (isDemo) { removedTournamentIds[t.id] = true; return; }
      if (isFronture && t.updatedAt === t.createdAt) { removedTournamentIds[t.id] = true; return; }
      if (t.assignments && t.assignments.length) {
        t.assignments = t.assignments.filter(function (a) { return !removedUserIds[a.userId]; });
      }
      keptTournaments.push(t);
    });

    var keptMatches = [];
    loadMatches().forEach(function (m) {
      if (removedTournamentIds[m.tournamentId]) { localStorage.removeItem(scoreKey(m.id)); return; }
      if (m.scorers && m.scorers.length) {
        m.scorers = m.scorers.filter(function (uid2) { return !removedUserIds[uid2]; });
      }
      keptMatches.push(m);
    });

    saveTournaments(keptTournaments);
    saveMatches(keptMatches);
    meta.seedVersion = SEED_VERSION;
    meta.migratedAt = nowISO();
    saveMeta(meta);
    var admin = keptUsers.filter(function (u) { return u.role === 'admin'; })[0];
    logActivity(admin ? admin.id : null, 'seed.migrate',
      'Demo data cleared (app updated to fresh-start seed).');
    return true;
  }

  function seedIfNeeded() {
    if (localStorage.getItem(KEYS.users) == null) return seedFresh();
    return migrateToV2();
  }

  // Erase every cricket_* key (and the session) and reseed the fresh v2
  // state. Admin-only at the UI layer (can('data.reset')).
  function factoryReset() {
    allKeys().filter(function (k) { return k.indexOf('cricket_') === 0; })
      .forEach(function (k) { localStorage.removeItem(k); });
    try { sessionStorage.removeItem(KEYS.session); } catch (e) {}
    return seedFresh();
  }

  var api = { KEYS: KEYS, scoreKey: scoreKey, uid: uid, nowISO: nowISO, hashPassword: hashPassword,
    loadUsers: loadUsers, saveUsers: saveUsers, loadTournaments: loadTournaments, saveTournaments: saveTournaments,
    loadMatches: loadMatches, saveMatches: saveMatches, loadSettings: loadSettings, saveSettings: saveSettings,
    loadActivity: loadActivity, logActivity: logActivity, loadMeta: loadMeta, saveMeta: saveMeta,
    getTournament: getTournament, getMatch: getMatch, saveTournament: saveTournament, saveMatch: saveMatch,
    deleteTournament: deleteTournament, deleteMatch: deleteMatch, resetScore: resetScore,
    loadScore: loadScore, saveScore: saveScore, newScoreRecord: newScoreRecord,
    exportDataset: exportDataset, importDataset: importDataset, validateDataset: validateDataset,
    exportTournament: exportTournament, seedIfNeeded: seedIfNeeded, seedFresh: seedFresh,
    migrateToV2: migrateToV2, factoryReset: factoryReset, SEED_VERSION: SEED_VERSION,
    roundRobinPairs: roundRobinPairs };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.Storage = api;
})(typeof window !== 'undefined' ? window : globalThis);

/*
 * storage.js — localStorage schema, seed data, export/import.
 *
 * SCHEMA (all keys are JSON strings in localStorage):
 *   cricket_users        [{id, username, displayName, passwordHash, role:'admin'|'user', active, createdAt}]
 *   cricket_tournaments  [{id, name, format, visibility:'public'|'private',
 *                          status:'draft'|'ongoing'|'completed'|'archived', ownerId,
 *                          settings:{...overrides}, teams:[{id,name}],
 *                          players:[{id,name,teamId,role}],
 *                          assignments:[{userId, role:'co-owner'|'co-organizer'|'scorer'|'viewer'}],
 *                          startDate, endDate, createdAt, updatedAt}]
 *   cricket_matches      [{id, tournamentId (null = standalone), teamAId, teamBId (null = TBD), label?,
 *                          venue, date, overs (override or null),
 *                          status:'upcoming'|'live'|'completed',
 *                          toss:{winnerTeamId, decision}, playingXI:{teamId:[playerIds]},
 *                          battingFirstTeamId, scorers:[userIds], settings:{...overrides},
 *                          standalone?:{ownerId, teams:[{id,name}], players:[{id,name,teamId,role}]},
 *                          result:{...}|null, createdAt, updatedAt}]
 *                        Standalone matches (tournamentId null) carry their own
 *                        two teams + player pool in `standalone`; the creator is
 *                        the owner. resolveMatchContext() unifies tournament and
 *                        standalone reads.
 *   cricket_scores_<matchId>
 *                        {matchId, innings:[{battingTeamId, bowlingTeamId, battingOrder,
 *                          bowlingXI, openingStrikerId, openingNonStrikerId, openingBowlerId,
 *                          target, balls:[ballEvent...]}],
 *                         currentInnings, status, updatedAt, updatedBy}
 *                        Derived innings state is recomputed by replaying balls
 *                        through Scoring.replay() — never stored redundantly.
 *                        The balls array is an EVENT log: ball events plus
 *                        non-ball swap events {type:'swap', at} (see scoring.js).
 *                        ballCount() counts balls only; eventCount() counts all
 *                        events (undo-to-zero keys off events).
 *   cricket_redo_<matchId>
 *                        {matchId, stack:[redoEntry...], updatedAt} — balls
 *                        removed by Undo, restorable by Redo while the match
 *                        is live. Kept in its own key so the stack survives
 *                        undo-to-zero (which deletes the score record).
 *                        Scoring a new ball (or manually starting an innings)
 *                        clears it — redo never crosses a divergence.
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
      .forEach(function (m) { localStorage.removeItem(scoreKey(m.id)); clearRedo(m.id); });
    saveMatches(loadMatches().filter(function (m) { return m.tournamentId !== id; }));
  }
  function deleteMatch(id) {
    saveMatches(loadMatches().filter(function (m) { return m.id !== id; }));
    localStorage.removeItem(scoreKey(id));
    clearRedo(id);
  }
  // Permission-guarded tournament delete (owner / co-owner / admin via
  // can('tournament.delete')). The UI's typed-name confirmation happens
  // before this is called; deleteTournament() above stays the raw cascade.
  function deleteTournamentAs(id, actor) {
    var t = getTournament(id);
    if (!t) return { ok: false, reason: 'tournament-not-found' };
    if (global.Permissions && !global.Permissions.can('tournament.delete', { tournament: t }, actor || null)) {
      return { ok: false, reason: 'not-allowed' };
    }
    deleteTournament(id);
    return { ok: true };
  }
  // Permission-guarded score reset (organizer-level via can('score.reset')).
  function resetScoreAs(matchId, actor) {
    var m = getMatch(matchId);
    if (!m) return { ok: false, reason: 'match-not-found' };
    var t = getTournament(m.tournamentId);
    if (global.Permissions && !global.Permissions.can('score.reset', { match: m, tournament: t }, actor || null)) {
      return { ok: false, reason: 'not-allowed' };
    }
    return { ok: true, match: resetScore(matchId) };
  }

  /* ---------------- Tournament assignments ----------------
   * setTournamentAssignment(tournamentId, actor, targetUserId, role)
   * adds or changes an assignment; role null removes it.
   * removeTournamentAssignment(...) is the removal shorthand.
   * Guards (Permissions.canManageAssignment): the original owner can
   * never be targeted; any assignee may remove their own assignment
   * (leave); otherwise tournament.assign is required, and granting /
   * changing / removing the Co-owner role is owner-level only.
   * Every successful change writes an activity-log entry naming the
   * role. Returns {ok:true, changed, previousRole, role, tournament}
   * or {ok:false, reason}.
   */
  function assignmentUserLabel(userId) {
    var u = loadUsers().filter(function (x) { return x.id === userId; })[0];
    return u ? (u.displayName || u.username) : userId;
  }
  function setTournamentAssignment(tournamentId, actor, targetUserId, role) {
    var t = getTournament(tournamentId);
    if (!t) return { ok: false, reason: 'tournament-not-found' };
    if (targetUserId === t.ownerId) return { ok: false, reason: 'owner-protected' };
    var target = loadUsers().filter(function (u) { return u.id === targetUserId; })[0];
    if (!target) return { ok: false, reason: 'user-not-found' };
    if (role != null && !target.active) return { ok: false, reason: 'user-inactive' };
    if (global.Permissions && global.Permissions.canManageAssignment) {
      var check = global.Permissions.canManageAssignment(actor || null, t, targetUserId, role);
      if (!check.ok) return check;
    } else if (!actor) {
      return { ok: false, reason: 'not-allowed' };
    }
    t.assignments = t.assignments || [];
    var idx = t.assignments.findIndex(function (a) { return a.userId === targetUserId; });
    var previousRole = idx === -1 ? null : t.assignments[idx].role;
    var label = global.Permissions && global.Permissions.assignmentRoleLabel
      ? global.Permissions.assignmentRoleLabel : function (r) { return r; };
    if (role == null) {
      if (idx === -1) return { ok: false, reason: 'not-assigned' };
      t.assignments.splice(idx, 1);
      saveTournament(t);
      var selfLeave = actor && actor.id === targetUserId;
      logActivity(actor ? actor.id : null, 'tournament.unassign',
        t.name + ': ' + assignmentUserLabel(targetUserId) +
        (selfLeave ? ' left the tournament (was ' : ' removed as ') + label(previousRole) + ')');
      return { ok: true, changed: true, previousRole: previousRole, role: null, tournament: t };
    }
    if (idx !== -1 && t.assignments[idx].role === role) {
      return { ok: true, changed: false, previousRole: previousRole, role: role, tournament: t };
    }
    if (idx === -1) t.assignments.push({ userId: targetUserId, role: role });
    else t.assignments[idx].role = role;
    saveTournament(t);
    logActivity(actor ? actor.id : null, 'tournament.assign',
      t.name + ': ' + assignmentUserLabel(targetUserId) +
      (idx === -1 ? ' as ' + label(role)
        : ' role changed from ' + label(previousRole) + ' to ' + label(role)));
    return { ok: true, changed: true, previousRole: previousRole, role: role, tournament: t };
  }
  function removeTournamentAssignment(tournamentId, actor, targetUserId) {
    return setTournamentAssignment(tournamentId, actor, targetUserId, null);
  }
  // Clear a match's score record and return it to 'upcoming'. Toss, playing
  // XIs and batting-first choice are kept so the match can be re-scored
  // without redoing setup; any computed result is discarded.
  function resetScore(matchId) {
    localStorage.removeItem(scoreKey(matchId));
    clearRedo(matchId);
    var m = getMatch(matchId);
    if (m) { m.status = 'upcoming'; m.result = null; saveMatch(m); }
    return m;
  }

  function isSwapEv(ev) { return !!ev && ev.type === 'swap'; }
  // Balls only (swap events excluded) — drives the "N balls scored" label.
  function ballCount(score) {
    if (!score || !score.innings) return 0;
    return score.innings.reduce(function (n, inn) {
      return n + (inn.balls || []).filter(function (b) { return !isSwapEv(b); }).length;
    }, 0);
  }
  // All events (balls + swaps) — undo resets to 'upcoming' only when no
  // events remain at all.
  function eventCount(score) {
    if (!score || !score.innings) return 0;
    return score.innings.reduce(function (n, inn) { return n + ((inn.balls || []).length); }, 0);
  }

  /* ---------------- Redo stack ----------------
   * Undo pushes a redo entry for every ball it removes; Redo pops the
   * newest entry and restores it exactly. Entry shapes:
   *   {kind:'ball', inningsIndex, ball, endedManually, droppedInnings}
   *     ball = the popped ball event (null when undo only cleared a
   *     manual innings end); endedManually = the innings had been
   *     manually ended before the undo; droppedInnings = the empty
   *     innings-2 meta an undo dropped when crossing the boundary
   *     (redo recreates it after restoring the innings-1 ball).
   *   {kind:'restore', score}
   *     full score-record snapshot, used when undo reset the match to
   *     'upcoming' (ball zero deletes the score record); redo saves the
   *     snapshot back and the match is live again.
   * Divergence rule: scoring a NEW ball (appendBall), manually starting
   * an innings, ending an innings manually, resetting the score, or
   * deleting the match/tournament clears the stack. Redo is locked
   * once the match is completed, exactly like undo.
   */
  function redoKey(matchId) { return 'cricket_redo_' + matchId; }
  function loadRedo(matchId) {
    var r = read(redoKey(matchId), null);
    return (r && Array.isArray(r.stack)) ? r.stack : [];
  }
  function saveRedo(matchId, stack) {
    if (!stack || !stack.length) { localStorage.removeItem(redoKey(matchId)); return; }
    write(redoKey(matchId), { matchId: matchId, stack: stack, updatedAt: nowISO() });
  }
  function clearRedo(matchId) { localStorage.removeItem(redoKey(matchId)); }
  function redoCount(matchId) { return loadRedo(matchId).length; }
  function pushRedo(matchId, entry) {
    var stack = loadRedo(matchId);
    stack.push(entry);
    saveRedo(matchId, stack);
  }

  /* ---------------- Pure score operations ----------------
   * Storage-independent transforms over (score, redoStack, matchStatus).
   * The local functions below apply them to localStorage; the cloud
   * backend (js/backend.js) applies them to its server cache and PUTs
   * the result, recomputing against fresh state after a 409. Inputs are
   * never mutated. On success they return newScore (null = delete the
   * score record), newRedo, and newMatchStatus (null = unchanged).
   * Permission/conflict/completed guards stay with the callers.
   */
  function deepClone(x) { return x == null ? x : JSON.parse(JSON.stringify(x)); }
  var scoreOps = {
    applyAppendBall: function (score, redoStack, ball) {
      if (!score || !score.innings || !score.innings.length) return { ok: false, reason: 'no-score' };
      var s = deepClone(score);
      s.innings[s.currentInnings].balls.push(deepClone(ball));
      return { ok: true, newScore: s, newRedo: [], newMatchStatus: null,
        ballsRemaining: ballCount(s) };
    },
    applyAppendSwap: function (score, redoStack, atISO) {
      if (!score || !score.innings || !score.innings.length) return { ok: false, reason: 'no-score' };
      var s = deepClone(score);
      s.innings[s.currentInnings].balls.push({ type: 'swap', at: atISO });
      return { ok: true, newScore: s, newRedo: [], newMatchStatus: null,
        ballsRemaining: ballCount(s), eventsRemaining: eventCount(s) };
    },
    applyUndo: function (score, redoStack, matchStatus) {
      if (!score || !score.innings || !score.innings.length || matchStatus !== 'live') {
        return { ok: false, reason: 'nothing-to-undo' };
      }
      var s = deepClone(score);
      var snapshotBefore = deepClone(score);
      var droppedInnings = null, poppedBall = null, endedManuallyWas = false;
      var inningsReopened = false;
      if (s.currentInnings > 0 && !(s.innings[s.currentInnings].balls || []).length) {
        droppedInnings = deepClone(s.innings[s.currentInnings]);
        s.innings.pop();
        s.currentInnings = s.innings.length - 1;
        inningsReopened = true;
      }
      var inn = s.innings[s.currentInnings];
      var changed = inningsReopened;
      if (inn.balls && inn.balls.length) { poppedBall = inn.balls[inn.balls.length - 1]; inn.balls.pop(); changed = true; }
      if (inn.endedManually) { endedManuallyWas = true; delete inn.endedManually; inningsReopened = true; changed = true; }
      if (!changed) return { ok: false, reason: 'nothing-to-undo' };
      var undoneSwap = isSwapEv(poppedBall);
      if (eventCount(s) === 0) {
        return { ok: true, newScore: null, newMatchStatus: 'upcoming',
          newRedo: (redoStack || []).concat([{ kind: 'restore', score: snapshotBefore }]),
          ballsRemaining: 0, inningsReopened: inningsReopened,
          matchResetToUpcoming: true, currentInnings: 0, undoneSwap: undoneSwap };
      }
      s.status = 'live';
      return { ok: true, newScore: s, newMatchStatus: null,
        newRedo: (redoStack || []).concat([{ kind: 'ball', inningsIndex: s.currentInnings,
          ball: poppedBall, endedManually: endedManuallyWas, droppedInnings: droppedInnings }]),
        ballsRemaining: ballCount(s), inningsReopened: inningsReopened,
        matchResetToUpcoming: false, currentInnings: s.currentInnings, undoneSwap: undoneSwap };
    },
    applyRedo: function (score, redoStack, matchStatus) {
      var stack = deepClone(redoStack || []);
      if (!stack.length) return { ok: false, reason: 'nothing-to-redo' };
      var entry = stack[stack.length - 1];
      var s = deepClone(score);
      var inningsRestored = false, matchRestarted = false;
      if (entry.kind === 'restore') {
        s = deepClone(entry.score);
        matchRestarted = true;
        inningsRestored = s.currentInnings > 0;
      } else {
        if (!s || !s.innings || !s.innings[entry.inningsIndex]) {
          return { ok: false, reason: 'nothing-to-redo' };
        }
        var inn = s.innings[entry.inningsIndex];
        if (entry.ball) inn.balls.push(deepClone(entry.ball));
        if (entry.endedManually) inn.endedManually = true;
        if (entry.droppedInnings) {
          s.innings.push(deepClone(entry.droppedInnings));
          s.currentInnings = s.innings.length - 1;
          inningsRestored = true;
        } else {
          s.currentInnings = entry.inningsIndex;
        }
      }
      stack.pop();
      s.status = 'live';
      return { ok: true, newScore: s, newRedo: stack, newMatchStatus: 'live',
        ballsRemaining: ballCount(s), redoRemaining: stack.length,
        inningsRestored: inningsRestored, matchRestarted: matchRestarted,
        currentInnings: s.currentInnings,
        redoneSwap: entry.kind === 'ball' && isSwapEv(entry.ball) };
    }
  };

  // Append one scored ball to the current innings and persist. Scoring a
  // new ball is a divergence from any undone timeline, so the redo stack
  // is cleared here — the single place balls enter the record.
  function appendBall(matchId, ball, userId) {
    var res = scoreOps.applyAppendBall(loadScore(matchId), loadRedo(matchId), ball);
    if (!res.ok) return res;
    saveRedo(matchId, res.newRedo);
    saveScore(res.newScore, userId);
    return { ok: true, ballsRemaining: res.ballsRemaining };
  }

  // Append a swap-batters event to the current innings and persist.
  // Like a new ball, a swap diverges from any undone timeline, so the
  // redo stack is cleared. The caller (UI) validates via
  // Scoring.validateSwap on the derived state before calling.
  function appendSwap(matchId, userId) {
    var res = scoreOps.applyAppendSwap(loadScore(matchId), loadRedo(matchId), nowISO());
    if (!res.ok) return res;
    saveRedo(matchId, res.newRedo);
    saveScore(res.newScore, userId);
    return { ok: true, ballsRemaining: res.ballsRemaining, eventsRemaining: res.eventsRemaining };
  }

  /*
   * redoLastBall(matchId, user, expectedUpdatedAt?) — mirror of
   * undoLastBall. Restores the most recently undone ball, crossing
   * innings boundaries (recreates innings 2 with its stored setup) and
   * restarting the match from ball zero when needed.
   * Returns {ok:true, ballsRemaining, redoRemaining, inningsRestored,
   * matchRestarted, currentInnings} or {ok:false, reason} with reason
   * 'match-not-found' | 'match-completed' | 'not-allowed' | 'conflict' |
   * 'nothing-to-redo'.
   */
  function redoLastBall(matchId, user, expectedUpdatedAt) {
    var match = getMatch(matchId);
    if (!match) return { ok: false, reason: 'match-not-found' };
    var score = loadScore(matchId);
    if (match.status === 'completed' || (score && score.status === 'completed')) {
      return { ok: false, reason: 'match-completed' };
    }
    var tournament = getTournament(match.tournamentId);
    if (global.Permissions && !global.Permissions.can('match.score', { match: match, tournament: tournament }, user || null)) {
      return { ok: false, reason: 'not-allowed' };
    }
    var stack = loadRedo(matchId);
    if (!stack.length) return { ok: false, reason: 'nothing-to-redo' };
    if (score && expectedUpdatedAt && score.updatedAt !== expectedUpdatedAt) {
      return { ok: false, reason: 'conflict', updatedBy: score.updatedBy, updatedAt: score.updatedAt };
    }
    var res = scoreOps.applyRedo(score, stack, match.status);
    if (!res.ok) return res;
    saveRedo(matchId, res.newRedo);
    saveScore(res.newScore, user ? user.id : undefined);
    if (match.status !== 'live') { match.status = 'live'; match.result = null; saveMatch(match); }
    return { ok: true, ballsRemaining: res.ballsRemaining, redoRemaining: res.redoRemaining,
      inningsRestored: res.inningsRestored, matchRestarted: res.matchRestarted,
      currentInnings: res.currentInnings, redoneSwap: res.redoneSwap };
  }

  /* ---------------- Standalone matches ----------------
   * A standalone match has tournamentId null and carries its own two
   * teams + player pool: match.standalone = {ownerId, teams:[{id,name}],
   * players:[{id,name,teamId,role}]}. The creator is the owner (full
   * control, incl. delete and scorer assignment); standalone matches
   * are public. Settings resolve Global -> Match (no tournament level).
   * resolveMatchContext() is the single read path unifying tournament
   * and standalone matches.
   */
  function isStandalone(m) { return !!m && !m.tournamentId && !!m.standalone; }
  function resolveMatchContext(match) {
    if (!match) return { tournament: null, teams: [], players: [], ownerId: null, isStandalone: false };
    if (isStandalone(match)) {
      return { tournament: null, teams: match.standalone.teams || [],
        players: match.standalone.players || [], ownerId: match.standalone.ownerId || null,
        isStandalone: true };
    }
    var t = getTournament(match.tournamentId);
    return { tournament: t, teams: t ? (t.teams || []) : [], players: t ? (t.players || []) : [],
      ownerId: t ? t.ownerId : null, isStandalone: false };
  }
  // data: {teamAName, teamBName, venue, date, overs, playersPerTeam, ballType}
  // Blank overs/playersPerTeam = no match override (global defaults apply).
  // buildStandaloneMatch is the pure record builder (cloud backend PUTs
  // the result); createStandaloneMatch persists it locally.
  function buildStandaloneMatch(user, data) {
    data = data || {};
    var teamA = { id: uid('team'), name: String(data.teamAName || '').trim() || 'Team A' };
    var teamB = { id: uid('team'), name: String(data.teamBName || '').trim() || 'Team B' };
    var settings = {};
    if (data.overs != null && data.overs !== '') settings.oversPerInnings = Number(data.overs);
    if (data.playersPerTeam != null && data.playersPerTeam !== '') settings.playersPerTeam = Number(data.playersPerTeam);
    if (data.ballType) settings.ballType = data.ballType;
    return { id: uid('m'), tournamentId: null, teamAId: teamA.id, teamBId: teamB.id,
      label: 'Standalone match', venue: String(data.venue || '').trim(), date: data.date || '',
      overs: settings.oversPerInnings == null ? null : settings.oversPerInnings,
      status: 'upcoming', toss: { winnerTeamId: null, decision: null }, playingXI: {},
      battingFirstTeamId: null, scorers: [], settings: settings,
      standalone: { ownerId: user ? user.id : null, teams: [teamA, teamB], players: [] },
      result: null, createdAt: nowISO(), updatedAt: nowISO() };
  }
  function createStandaloneMatch(user, data) {
    var m = buildStandaloneMatch(user, data);
    saveMatch(m);
    logActivity(user ? user.id : null, 'match.createStandalone',
      m.standalone.teams[0].name + ' vs ' + m.standalone.teams[1].name);
    return m;
  }
  // Add one player to a standalone match's pool. cap = max players per
  // team (effective playersPerTeam). Mutates + saves the match.
  function addStandalonePlayer(matchId, data, cap) {
    var m = getMatch(matchId);
    if (!m || !isStandalone(m)) return { ok: false, reason: 'not-standalone' };
    var name = String((data && data.name) || '').trim();
    if (!name) return { ok: false, reason: 'name-required' };
    var teamId = data.teamId;
    var count = m.standalone.players.filter(function (p) { return p.teamId === teamId; }).length;
    if (cap != null && count >= cap) return { ok: false, reason: 'squad-full' };
    var player = { id: uid('p'), name: name, teamId: teamId, role: data.role || 'All-rounder' };
    m.standalone.players.push(player);
    saveMatch(m);
    return { ok: true, player: player };
  }

  /* ---------------- Bulk player add ----------------
   * parseBulkNames(text): split on commas/newlines, trim, drop empties,
   * dedupe case-insensitively within the input.
   * bulkAddPlayers(tournament, teamId, text, squadSize): adds parsed
   * names as 'All-rounder' players up to the squad limit. Names already
   * in the team are skipped and counted as duplicates. Mutates
   * tournament.players; the caller saves. Works unchanged for
   * standalone matches by passing match.standalone (same {players}
   * shape) with the effective players-per-team as the cap. Returns a report:
   * {added:[names], duplicatesSkipped, existingSkipped, notAdded:[names]}
   */
  function parseBulkNames(text) {
    var seen = {}, names = [], duplicates = 0;
    String(text || '').split(/[,\n\r]+/).forEach(function (part) {
      var name = part.trim();
      if (!name) return;
      var key = name.toLowerCase();
      if (seen[key]) { duplicates++; return; }
      seen[key] = true;
      names.push(name);
    });
    return { names: names, duplicatesSkipped: duplicates };
  }
  function bulkAddPlayers(tournament, teamId, text, squadSize) {
    var parsed = parseBulkNames(text);
    var existing = {};
    (tournament.players || []).forEach(function (p) {
      if (p.teamId === teamId) existing[p.name.trim().toLowerCase()] = true;
    });
    var count = (tournament.players || []).filter(function (p) { return p.teamId === teamId; }).length;
    var report = { added: [], duplicatesSkipped: parsed.duplicatesSkipped, existingSkipped: 0, notAdded: [] };
    parsed.names.forEach(function (name) {
      var key = name.toLowerCase();
      if (existing[key]) { report.existingSkipped++; report.duplicatesSkipped++; return; }
      if (count >= squadSize) { report.notAdded.push(name); return; }
      tournament.players.push({ id: uid('p'), name: name, teamId: teamId, role: 'All-rounder' });
      existing[key] = true;
      count++;
      report.added.push(name);
    });
    return report;
  }

  /*
   * undoLastBall(matchId, user, expectedUpdatedAt?) — unlimited undo while
   * the match is live. Removes exactly one EVENT per call (a ball or a
   * swap-batters event), crossing innings boundaries (an emptied innings 2
   * is dropped and innings 1 reopens) and all the way back to event zero,
   * where the match returns to 'upcoming' with toss/XI setup preserved.
   * ballsRemaining counts balls only (swaps excluded). Derived state is
   * always recomputed by replay, so undoing restores the exact prior state.
   *
   * Locked once the result is final: a completed match returns
   * {ok:false, reason:'match-completed'} — Reset score is the correction
   * path after completion. Only users who can score the match may undo.
   * Every successful undo pushes a redo entry (see redoLastBall).
   * expectedUpdatedAt implements the multi-scorer conflict check: if the
   * stored record changed since the caller loaded it, nothing is applied.
   *
   * Returns {ok:true, ballsRemaining, inningsReopened,
   * matchResetToUpcoming, currentInnings} or {ok:false, reason} with
   * reason 'match-not-found' | 'match-completed' | 'not-allowed' |
   * 'conflict' | 'nothing-to-undo'.
   */
  function undoLastBall(matchId, user, expectedUpdatedAt) {
    var match = getMatch(matchId);
    if (!match) return { ok: false, reason: 'match-not-found' };
    var score = loadScore(matchId);
    if (match.status === 'completed' || (score && score.status === 'completed')) {
      return { ok: false, reason: 'match-completed' };
    }
    var tournament = getTournament(match.tournamentId);
    if (global.Permissions && !global.Permissions.can('match.score', { match: match, tournament: tournament }, user || null)) {
      return { ok: false, reason: 'not-allowed' };
    }
    if (!score || !score.innings || !score.innings.length || match.status !== 'live') {
      return { ok: false, reason: 'nothing-to-undo' };
    }
    if (expectedUpdatedAt && score.updatedAt !== expectedUpdatedAt) {
      return { ok: false, reason: 'conflict', updatedBy: score.updatedBy, updatedAt: score.updatedAt };
    }
    var res = scoreOps.applyUndo(score, loadRedo(matchId), match.status);
    if (!res.ok) return res;
    saveRedo(matchId, res.newRedo);
    if (res.newScore == null) {
      // Back to event zero: pre-start state. Setup (toss, XIs, batting
      // first) lives on the match record and is preserved; the score
      // record is removed so "start innings" begins cleanly. The redo
      // snapshot (separate key) lets Redo restart the match exactly.
      localStorage.removeItem(scoreKey(matchId));
      match.status = 'upcoming'; match.result = null; saveMatch(match);
    } else {
      saveScore(res.newScore, user ? user.id : undefined);
    }
    return { ok: true, ballsRemaining: res.ballsRemaining, inningsReopened: res.inningsReopened,
      matchResetToUpcoming: res.matchResetToUpcoming, currentInnings: res.currentInnings,
      undoneSwap: res.undoneSwap };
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
    deleteTournamentAs: deleteTournamentAs, resetScoreAs: resetScoreAs,
    setTournamentAssignment: setTournamentAssignment, removeTournamentAssignment: removeTournamentAssignment,
    loadScore: loadScore, saveScore: saveScore, newScoreRecord: newScoreRecord,
    ballCount: ballCount, eventCount: eventCount, undoLastBall: undoLastBall,
    loadRedo: loadRedo, saveRedo: saveRedo, clearRedo: clearRedo, redoCount: redoCount,
    redoLastBall: redoLastBall, appendBall: appendBall, appendSwap: appendSwap,
    isStandalone: isStandalone, resolveMatchContext: resolveMatchContext,
    createStandaloneMatch: createStandaloneMatch, buildStandaloneMatch: buildStandaloneMatch,
    addStandalonePlayer: addStandalonePlayer, scoreOps: scoreOps,
    parseBulkNames: parseBulkNames, bulkAddPlayers: bulkAddPlayers,
    exportDataset: exportDataset, importDataset: importDataset, validateDataset: validateDataset,
    exportTournament: exportTournament, seedIfNeeded: seedIfNeeded, seedFresh: seedFresh,
    migrateToV2: migrateToV2, factoryReset: factoryReset, SEED_VERSION: SEED_VERSION,
    roundRobinPairs: roundRobinPairs };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.Storage = api;
})(typeof window !== 'undefined' ? window : globalThis);

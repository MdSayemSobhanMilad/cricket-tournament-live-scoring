/*
 * backend.js — Data backend abstraction: local vs cloud.
 *
 * The app renders synchronously from an in-memory dataset. In LOCAL
 * mode that dataset is localStorage (js/storage.js + js/auth.js,
 * unchanged behavior — file:// and offline use keep working). In
 * CLOUD mode (served over http(s) with a reachable /api/health) the
 * dataset is a cache bootstrapped from GET /api/state and kept fresh
 * by polling GET /api/changes every 2.5s, so every browser/device
 * sees the same live data.
 *
 * Facades: Backend.storage / Backend.auth expose the same names app.js
 * already uses. Reads stay synchronous (cache clones in cloud mode).
 * Mutations return promises: local mode wraps the synchronous storage
 * calls; cloud mode awaits the server, then updates the cache from
 * the server response. Conflicts (409) trigger a refresh and a
 * {conflict:true} result the UI turns into "updated by someone else —
 * refreshed; please redo your change".
 *
 * Score writes are semantic ops (scoreBall/scoreSwap/scoreUndo/
 * scoreRedo/endInnings/startMatch/startInnings2/finishMatch). In
 * cloud mode each op recomputes against the freshest score state and
 * PUTs with expectedVersion; on a 409 it refetches, recomputes the
 * intended action (ball append/undo/redo/swap are recomputable from
 * the event log), and retries once. A ball whose striker/bowler
 * snapshots no longer match the fresh state is refused
 * ({reason:'stale-state'}) rather than mis-credited — the scorer is
 * told the score was refreshed and re-enters the ball. Two scorers on
 * different phones therefore never lose or double-credit a ball.
 */
(function (global) {
  'use strict';
  var Storage = global.Storage;
  var AuthLocal = global.Auth;
  var Scoring = global.Scoring;
  var Settings = global.Settings;
  var config = global.APP_CONFIG || { apiBase: '/api', probeTimeoutMs: 1500, pollMs: 2500 };

  function clone(x) { return x == null ? x : JSON.parse(JSON.stringify(x)); }
  function nowISO() { return new Date().toISOString(); }
  function resolved(v) { return Promise.resolve(v); }

  var mode = 'local'; // 'local' | 'cloud' | 'cloud-unsetup'
  var online = true;
  var token = null;
  var tokenUserId = null;
  var authGen = 0; // bumped on every token clear; guards login() resolving after a logout
  var watermark = null;
  var epoch = '0';
  var pollTimer = null;
  var pollInFlight = false;
  var cacheVersion = 0;

  var cache = null;
  function emptyCache() {
    return { settings: clone(Settings.DEFAULT_SETTINGS), settingsUpdatedAt: null,
      tournaments: {}, matches: {}, scores: {}, scoreMeta: {},
      users: [], userNames: {}, activity: [] };
  }
  cache = emptyCache();

  var onRemoteChange = null; // fn(info) — set by app.js
  var onAuthLost = null;     // fn()
  var onModeChange = null;   // fn()

  var SERVER_LOGGED = { 'login': 1, 'user.create': 1, 'user.update': 1,
    'user.resetPassword': 1, 'user.delete': 1, 'tournament.assign': 1,
    'tournament.unassign': 1, 'data.export': 1, 'data.import': 1, 'seed': 1 };

  function isCloud() { return mode === 'cloud'; }
  function isUnsetup() { return mode === 'cloud-unsetup'; }
  function modeLabel() {
    if (mode === 'cloud') return online ? '☁ Cloud (Vercel)' : '☁ Cloud — reconnecting…';
    if (mode === 'cloud-unsetup') return '☁ Cloud — setup needed';
    return 'Local (this device)';
  }
  function setOnline(v) {
    if (online !== v) { online = v; if (onModeChange) onModeChange(); }
  }
  function notify(info) {
    cacheVersion++;
    if (onRemoteChange) onRemoteChange(info || {});
  }

  /* ---------------- HTTP ---------------- */
  // Every request captures the token it was SENT with. Auth-loss
  // signals (401, authenticated:false) are only honored when that
  // sent token is still the current token: a slow public response
  // (sent before login, e.g. during a Neon cold start) must never
  // kill a session that was established after it was sent.
  function api(path, opts) {
    opts = opts || {};
    var sentToken = token;
    var headers = { 'Content-Type': 'application/json' };
    if (sentToken) headers['Authorization'] = 'Bearer ' + sentToken;
    return fetch(config.apiBase + path, { method: opts.method || 'GET', headers: headers,
      body: opts.body != null ? JSON.stringify(opts.body) : undefined, cache: 'no-store' })
      .then(function (res) {
        return res.text().then(function (text) {
          var json = null;
          try { json = text ? JSON.parse(text) : null; } catch (e) {}
          if (res.status === 401 && sentToken && sentToken === token && !opts.allow401) handleAuthLost();
          return { status: res.status, json: json, sentToken: sentToken };
        });
      });
  }
  function errText(res, fallback) {
    return (res.json && res.json.error) || fallback || 'Request failed.';
  }

  function handleAuthLost() {
    if (!token) return;
    token = null; tokenUserId = null; authGen++;
    try {
      sessionStorage.removeItem('cricket_cloud_token');
      sessionStorage.removeItem('cricket_cloud_user');
    } catch (e) {}
    fetchState().then(function () { if (onAuthLost) onAuthLost(); });
  }

  /* ---------------- state / changes ---------------- */
  function applyState(json) {
    if (!json) return;
    var c = emptyCache();
    c.settings = json.settings || c.settings;
    c.settingsUpdatedAt = json.settingsUpdatedAt || null;
    (json.tournaments || []).forEach(function (t) { c.tournaments[t.id] = t; });
    (json.matches || []).forEach(function (m) { c.matches[m.id] = m; });
    c.scoreMeta = json.scoresIndex || {};
    Object.keys(json.scores || {}).forEach(function (id) {
      var s = json.scores[id];
      c.scores[id] = { data: s.data, redo: s.redo || [], loaded: true };
    });
    c.users = json.users || [];
    c.userNames = json.userNames || {};
    c.activity = json.activity || [];
    cache = c;
    watermark = json.serverTime || watermark;
    epoch = json.epoch != null ? String(json.epoch) : epoch;
    cacheVersion++;
  }

  function applyChanges(json) {
    var changed = false;
    var scoresChanged = [];
    if (json.settings && json.settingsUpdatedAt !== cache.settingsUpdatedAt) {
      cache.settings = json.settings;
      cache.settingsUpdatedAt = json.settingsUpdatedAt;
      changed = true;
    }
    (json.tournaments || []).forEach(function (t) {
      var cur = cache.tournaments[t.id];
      if (!cur || cur.updatedAt !== t.updatedAt) { cache.tournaments[t.id] = t; changed = true; }
    });
    (json.matches || []).forEach(function (m) {
      var cur = cache.matches[m.id];
      if (!cur || cur.updatedAt !== m.updatedAt) { cache.matches[m.id] = m; changed = true; }
    });
    Object.keys(json.scores || {}).forEach(function (id) {
      var s = json.scores[id];
      var meta = cache.scoreMeta[id];
      var redoLen = (s.redo || []).length;
      if (!meta || meta.version !== s.version || meta.redoCount !== redoLen) {
        cache.scoreMeta[id] = { version: s.version, updatedAt: s.updatedAt,
          updatedBy: s.updatedBy, updatedByName: s.updatedByName || null, redoCount: redoLen };
        cache.scores[id] = { data: s.data, redo: s.redo || [], loaded: true };
        scoresChanged.push(id);
        changed = true;
      }
    });
    (json.tombstones || []).forEach(function (tb) {
      if (tb.kind === 'tournament' && cache.tournaments[tb.id]) {
        delete cache.tournaments[tb.id]; changed = true;
      } else if (tb.kind === 'match' && cache.matches[tb.id]) {
        delete cache.matches[tb.id]; delete cache.scores[tb.id]; delete cache.scoreMeta[tb.id];
        changed = true;
      } else if (tb.kind === 'score' && (cache.scores[tb.id] || cache.scoreMeta[tb.id])) {
        var sc = cache.scores[tb.id];
        if (!sc || sc.data !== null || (cache.scoreMeta[tb.id] && cache.scoreMeta[tb.id].version !== 0)) {
          cache.scores[tb.id] = { data: null, redo: [], loaded: true };
          cache.scoreMeta[tb.id] = { version: 0, updatedAt: tb.at, updatedBy: null, redoCount: 0 };
          scoresChanged.push(tb.id);
          changed = true;
        }
      }
    });
    if (json.visibleTournamentIds) {
      var visible = {};
      json.visibleTournamentIds.forEach(function (id) { visible[id] = true; });
      Object.keys(cache.tournaments).forEach(function (id) {
        if (!visible[id]) { delete cache.tournaments[id]; changed = true; }
      });
      Object.keys(cache.matches).forEach(function (id) {
        var m = cache.matches[id];
        if (m.tournamentId && !visible[m.tournamentId]) {
          delete cache.matches[id]; delete cache.scores[id]; delete cache.scoreMeta[id];
          changed = true;
        }
      });
    }
    if (json.users) {
      var before = JSON.stringify(cache.users.map(function (u) { return u.id + ':' + u.role + ':' + u.active + ':' + u.displayName; }));
      var after = JSON.stringify(json.users.map(function (u) { return u.id + ':' + u.role + ':' + u.active + ':' + u.displayName; }));
      cache.users = json.users;
      if (before !== after) changed = true;
    }
    if (json.userNames) {
      Object.keys(json.userNames).forEach(function (id) { cache.userNames[id] = json.userNames[id]; });
    }
    if (json.activity && json.activity.length) {
      var seen = {};
      cache.activity.forEach(function (e) { seen[e.id] = true; });
      json.activity.forEach(function (e) { if (!seen[e.id]) { cache.activity.push(e); changed = true; } });
      cache.activity.sort(function (a, b) { return String(b.at).localeCompare(String(a.at)); });
      cache.activity = cache.activity.slice(0, 1000);
    }
    return { changed: changed, scoresChanged: scoresChanged };
  }

  function fetchState() {
    return api('/state').then(function (res) {
      if (res.sentToken !== token) {
        // Auth changed while this request was in flight (login or
        // logout landed first). The response describes the OLD auth
        // state: applying it could wipe the new session's private
        // data/users, and its authenticated flag must not clear the
        // new token. Discard it and refetch under the current token.
        return fetchState();
      }
      if (res.status === 200 && res.json) {
        applyState(res.json);
        setOnline(true);
        if (res.sentToken && !res.json.authenticated) {
          token = null; tokenUserId = null; authGen++;
          try {
            sessionStorage.removeItem('cricket_cloud_token');
            sessionStorage.removeItem('cricket_cloud_user');
          } catch (e) {}
        }
      }
      return res;
    });
  }

  function refreshState() {
    return fetchState().then(function (res) {
      if (res.status === 200) notify({ full: true });
      return res;
    });
  }

  function pollOnce() {
    if (mode !== 'cloud' || pollInFlight) return;
    pollInFlight = true;
    var path = '/changes?since=' + encodeURIComponent(watermark || '1970-01-01T00:00:00.000Z') +
      '&epoch=' + encodeURIComponent(epoch);
    api(path).then(function (res) {
      pollInFlight = false;
      if (res.sentToken !== token) {
        // Auth changed mid-flight: this payload was computed for the
        // old auth state (a public payload's visibleTournamentIds
        // would delete private tournaments; its authenticated:false
        // must not kill a fresh login). Discard it — the next poll
        // (2.5s, watermark unadvanced) resyncs under the new token.
        return;
      }
      if (res.status === 200 && res.json) {
        setOnline(true);
        if (res.json.epochChanged) {
          return fetchState().then(function (r2) {
            if (r2.status === 200) {
              if (r2.sentToken && r2.sentToken === token && !r2.json.authenticated) { if (onAuthLost) onAuthLost(); return; }
              notify({ full: true });
            }
          });
        }
        var applied = applyChanges(res.json);
        watermark = res.json.serverTime || watermark;
        if (res.sentToken && !res.json.authenticated) { handleAuthLost(); return; }
        if (applied.changed) notify({ scoresChanged: applied.scoresChanged });
      } else if (res.status === 503) {
        mode = 'cloud-unsetup';
        if (onModeChange) onModeChange();
        notify({ full: true });
      }
    }).catch(function () {
      pollInFlight = false;
      setOnline(false);
    });
  }

  function startPolling() {
    if (pollTimer) return;
    pollTimer = setInterval(pollOnce, config.pollMs || 2500);
  }

  /* ---------------- init ---------------- */
  function probe() {
    var controller = null, timer = null;
    var opts = { cache: 'no-store' };
    if (typeof AbortController !== 'undefined') {
      controller = new AbortController();
      opts.signal = controller.signal;
      timer = setTimeout(function () { try { controller.abort(); } catch (e) {} }, config.probeTimeoutMs || 1500);
    }
    return fetch(config.apiBase + '/health', opts).then(function (res) {
      if (timer) clearTimeout(timer);
      if (!res.ok) return null;
      return res.json().catch(function () { return null; });
    }).catch(function () { if (timer) clearTimeout(timer); return null; });
  }

  function init() {
    if (location.protocol !== 'http:' && location.protocol !== 'https:') {
      mode = 'local';
      Storage.seedIfNeeded();
      return resolved(mode);
    }
    return probe().then(function (health) {
      if (!health || health.mode !== 'cloud') {
        mode = 'local';
        Storage.seedIfNeeded();
        return mode;
      }
      if (!health.setup) { mode = 'cloud-unsetup'; return mode; }
      mode = 'cloud';
      try {
        token = sessionStorage.getItem('cricket_cloud_token') || null;
        tokenUserId = sessionStorage.getItem('cricket_cloud_user') || null;
      } catch (e) { token = null; tokenUserId = null; }
      return fetchState().then(function (res) {
        if (res.status === 503) { mode = 'cloud-unsetup'; return mode; }
        if (res.status !== 200) {
          mode = 'local';
          Storage.seedIfNeeded();
          return mode;
        }
        startPolling();
        return mode;
      }).catch(function () {
        mode = 'local';
        Storage.seedIfNeeded();
        return mode;
      });
    });
  }

  function retryInit() {
    return init().then(function (m) {
      if (onModeChange) onModeChange();
      notify({ full: true });
      return m;
    });
  }

  /* ---------------- cache reads ---------------- */
  function byCreated(a, b) {
    return String(a.createdAt || '').localeCompare(String(b.createdAt || '')) ||
      String(a.id).localeCompare(String(b.id));
  }
  function resolveCtx(match) {
    if (!match) return { tournament: null, teams: [], players: [], ownerId: null, isStandalone: false };
    if (Storage.isStandalone(match)) {
      return { tournament: null, teams: match.standalone.teams || [],
        players: match.standalone.players || [], ownerId: match.standalone.ownerId || null,
        isStandalone: true };
    }
    var t = cache.tournaments[match.tournamentId] || null;
    return { tournament: t, teams: t ? (t.teams || []) : [], players: t ? (t.players || []) : [],
      ownerId: t ? t.ownerId : null, isStandalone: false };
  }
  function tLikeFor(match) {
    var ctx = resolveCtx(match);
    if (ctx.tournament) return ctx.tournament;
    return { id: null, name: 'Standalone match', format: 'Custom', visibility: 'public',
      status: 'ongoing', ownerId: ctx.ownerId, settings: {}, teams: ctx.teams,
      players: ctx.players, assignments: [], startDate: '', endDate: '' };
  }
  function hasScore(id) {
    if (!isCloud()) return !!Storage.loadScore(id);
    var meta = cache.scoreMeta[id];
    if (meta && meta.version > 0) return true;
    var s = cache.scores[id];
    return !!(s && s.data);
  }
  function scoreLoaded(id) {
    if (!isCloud()) return true;
    var s = cache.scores[id];
    return !!(s && s.loaded) || !hasScore(id);
  }
  function ensureScore(id) {
    if (!isCloud()) return resolved(null);
    if (scoreLoaded(id)) return resolved(cache.scores[id] ? cache.scores[id].data : null);
    return api('/scores/' + encodeURIComponent(id)).then(function (res) {
      if (res.status === 200 && res.json) {
        cache.scores[id] = { data: res.json.data, redo: res.json.redo || [], loaded: true };
        cache.scoreMeta[id] = { version: res.json.version, updatedAt: res.json.updatedAt,
          updatedBy: res.json.updatedBy, redoCount: (res.json.redo || []).length };
        cacheVersion++;
        return res.json.data;
      }
      cache.scores[id] = { data: null, redo: [], loaded: true };
      return null;
    }).catch(function () { return null; });
  }
  function ensureScores(ids) {
    return Promise.all((ids || []).map(ensureScore));
  }
  function userNameHint(id) {
    if (!id) return null;
    if (isCloud()) {
      if (cache.userNames[id]) return cache.userNames[id];
      var meta = cache.scoreMeta[id];
      return meta && meta.updatedByName ? meta.updatedByName : null;
    }
    return null;
  }

  /* ---------------- score write plumbing ---------------- */
  function putScoreRemote(matchId, data, redo, expectedVersion) {
    return api('/scores/' + encodeURIComponent(matchId), { method: 'PUT',
      body: { data: data, redo: redo || [], expectedVersion: expectedVersion } });
  }
  function applyScoreResponse(matchId, data, redo, json) {
    cache.scores[matchId] = { data: data, redo: redo || [], loaded: true };
    cache.scoreMeta[matchId] = { version: json.version, updatedAt: json.updatedAt,
      updatedBy: json.updatedBy, redoCount: (redo || []).length };
    cacheVersion++;
  }
  function refetchScore(matchId) {
    return api('/scores/' + encodeURIComponent(matchId)).then(function (res) {
      if (res.status === 200 && res.json) {
        cache.scores[matchId] = { data: res.json.data, redo: res.json.redo || [], loaded: true };
        cache.scoreMeta[matchId] = { version: res.json.version, updatedAt: res.json.updatedAt,
          updatedBy: res.json.updatedBy, redoCount: (res.json.redo || []).length };
        cacheVersion++;
      }
      return res;
    });
  }
  function refetchMatch(matchId) {
    // No single-match GET; a changes poll from epoch 0 is wasteful, so
    // refresh full state (rare conflict path only).
    return fetchState();
  }

  /* Generic version-checked score transform with one 409 recompute.
   * fn(score, redo, match) -> {newScore, newRedo, extra?} | {ok:false, reason, error?} */
  function scoreTransform(matchId, fn) {
    return ensureScore(matchId).then(function () {
      function attempt(retriesLeft) {
        var entry = cache.scores[matchId] || { data: null, redo: [] };
        var match = cache.matches[matchId];
        var out = fn(clone(entry.data), clone(entry.redo || []), clone(match));
        if (!out || out.ok === false) return resolved(out || { ok: false, reason: 'invalid' });
        var expected = cache.scoreMeta[matchId] ? cache.scoreMeta[matchId].version : 0;
        return putScoreRemote(matchId, out.newScore, out.newRedo, expected).then(function (res) {
          if (res.status === 200) {
            applyScoreResponse(matchId, out.newScore, out.newRedo, res.json);
            var done = { ok: true };
            Object.keys(out).forEach(function (k) { if (k !== 'newScore' && k !== 'newRedo') done[k] = out[k]; });
            return done;
          }
          if (res.status === 409 && res.json && res.json.error === 'version-conflict' && retriesLeft > 0) {
            return refetchScore(matchId).then(function () { return attempt(retriesLeft - 1); });
          }
          if (res.status === 409) return { ok: false, conflict: true, refreshed: true, reason: res.json && res.json.error };
          return { ok: false, reason: errText(res), status: res.status };
        });
      }
      return attempt(1);
    });
  }

  /* Recompute a ball intent against fresh state. The intent carries
   * the striker/non-striker/bowler snapshots the scorer saw (picks
   * applied). If the fresh state no longer matches those snapshots,
   * the ball is refused ('stale-state') instead of mis-credited. */
  function deriveBall(match, score, intent) {
    if (!score || !score.innings || !score.innings.length) return { ok: false, reason: 'no-score' };
    if (intent.inningsIndex != null && intent.inningsIndex !== score.currentInnings) {
      return { ok: false, reason: 'stale-state' };
    }
    var t = tLikeFor(match);
    var innMeta = score.innings[score.currentInnings];
    var names = {};
    (t.players || []).forEach(function (p) { names[p.id] = p.name; });
    var config2 = { battingTeamId: innMeta.battingTeamId, bowlingTeamId: innMeta.bowlingTeamId,
      battingOrder: innMeta.battingOrder, bowlingXI: innMeta.bowlingXI,
      openingStrikerId: innMeta.openingStrikerId, openingNonStrikerId: innMeta.openingNonStrikerId,
      openingBowlerId: innMeta.openingBowlerId,
      settings: Settings.effective(cache.settings, t, match),
      target: innMeta.target == null ? null : innMeta.target, playerNames: names };
    var state = Scoring.replay(config2, innMeta.balls || []);
    if (innMeta.endedManually) {
      state.inningsEnded = true; state.endReason = 'declared';
      state.pendingBatterEnd = null; state.pendingBowler = false;
    }
    if (state.inningsEnded) return { ok: false, error: 'Innings has ended.' };
    if (state.pendingBatterEnd) {
      var incoming = state.pendingBatterEnd === 'striker' ? intent.strikerId : intent.nonStrikerId;
      var avail = Scoring.getAvailableBatters(state);
      if (!incoming || avail.indexOf(incoming) === -1) return { ok: false, reason: 'stale-state' };
      var otherIntent = state.pendingBatterEnd === 'striker' ? intent.nonStrikerId : intent.strikerId;
      var otherState = state.pendingBatterEnd === 'striker' ? state.nonStrikerId : state.strikerId;
      if (otherIntent !== otherState) return { ok: false, reason: 'stale-state' };
    } else if (intent.strikerId !== state.strikerId || intent.nonStrikerId !== state.nonStrikerId) {
      return { ok: false, reason: 'stale-state' };
    }
    if (state.pendingBowler) {
      var elig = Scoring.getEligibleBowlers(state, innMeta.bowlingXI)
        .filter(function (e) { return e.eligible; }).map(function (e) { return e.playerId; });
      if (elig.indexOf(intent.bowlerId) === -1) return { ok: false, reason: 'stale-state' };
    } else if (intent.bowlerId !== state.bowlerId) {
      return { ok: false, reason: 'stale-state' };
    }
    if (intent.wicket && intent.wicket.outPlayerId &&
        [intent.strikerId, intent.nonStrikerId].indexOf(intent.wicket.outPlayerId) === -1) {
      return { ok: false, reason: 'stale-state' };
    }
    var ball = { batRuns: intent.batRuns || 0, extraType: intent.extraType || null,
      extraRuns: intent.extraRuns || 0, wicket: intent.wicket || null,
      bowlerId: intent.bowlerId, strikerId: intent.strikerId, nonStrikerId: intent.nonStrikerId };
    var res = Scoring.applyBall(state, ball);
    if (!res.ok) return { ok: false, error: res.error };
    return { ok: true, storedBall: ball, description: res.computed.description };
  }

  /* ---------------- storage facade ---------------- */
  function putEntity(kind, data) {
    var path = kind === 'tournament' ? '/tournaments/' : '/matches/';
    var store = kind === 'tournament' ? cache.tournaments : cache.matches;
    var expected = store[data.id] ? store[data.id].updatedAt : undefined;
    return api(path + encodeURIComponent(data.id), { method: 'PUT',
      body: { data: data, expectedUpdatedAt: expected } }).then(function (res) {
      if (res.status === 200) {
        var saved = kind === 'tournament' ? res.json.tournament : res.json.match;
        store[data.id] = saved;
        cacheVersion++;
        return { ok: true, tournament: saved, match: saved };
      }
      if (res.status === 409) {
        return refreshState().then(function () { return { ok: false, conflict: true }; });
      }
      return { ok: false, error: errText(res), status: res.status };
    });
  }

  var storageFacade = {
    /* pure delegates */
    uid: Storage.uid, nowISO: Storage.nowISO, KEYS: Storage.KEYS,
    ballCount: Storage.ballCount, eventCount: Storage.eventCount,
    isStandalone: Storage.isStandalone, roundRobinPairs: Storage.roundRobinPairs,
    parseBulkNames: Storage.parseBulkNames, bulkAddPlayers: Storage.bulkAddPlayers,
    newScoreRecord: Storage.newScoreRecord, validateDataset: Storage.validateDataset,
    scoreOps: Storage.scoreOps,

    /* reads */
    loadSettings: function () { return isCloud() ? clone(cache.settings) : Storage.loadSettings(); },
    loadTournaments: function () {
      return isCloud() ? Object.keys(cache.tournaments).map(function (id) { return clone(cache.tournaments[id]); }).sort(byCreated)
        : Storage.loadTournaments();
    },
    loadMatches: function () {
      return isCloud() ? Object.keys(cache.matches).map(function (id) { return clone(cache.matches[id]); }).sort(byCreated)
        : Storage.loadMatches();
    },
    loadUsers: function () { return isCloud() ? clone(cache.users) : Storage.loadUsers(); },
    loadActivity: function () { return isCloud() ? clone(cache.activity) : Storage.loadActivity(); },
    getTournament: function (id) {
      if (!isCloud()) return Storage.getTournament(id);
      return cache.tournaments[id] ? clone(cache.tournaments[id]) : null;
    },
    getMatch: function (id) {
      if (!isCloud()) return Storage.getMatch(id);
      return cache.matches[id] ? clone(cache.matches[id]) : null;
    },
    loadScore: function (id) {
      if (!isCloud()) return Storage.loadScore(id);
      var s = cache.scores[id];
      return s && s.data ? clone(s.data) : null;
    },
    loadRedo: function (id) {
      if (!isCloud()) return Storage.loadRedo(id);
      var s = cache.scores[id];
      return s ? clone(s.redo || []) : [];
    },
    redoCount: function (id) {
      if (!isCloud()) return Storage.redoCount(id);
      var s = cache.scores[id];
      if (s && s.loaded) return (s.redo || []).length;
      var meta = cache.scoreMeta[id];
      return meta ? (meta.redoCount || 0) : 0;
    },
    resolveMatchContext: function (m) { return isCloud() ? resolveCtx(m) : Storage.resolveMatchContext(m); },
    hasScore: hasScore,
    scoreLoaded: scoreLoaded,
    ensureScore: ensureScore,
    ensureScores: ensureScores,

    /* activity */
    logActivity: function (userId, action, details) {
      if (!isCloud()) return Storage.logActivity(userId, action, details);
      if (SERVER_LOGGED[action]) return resolved(null);
      return api('/activity', { method: 'POST', body: { action: action, details: details || '' } })
        .then(function (res) {
          if (res.status === 200 && res.json && res.json.entry) {
            cache.activity.unshift(res.json.entry);
            cache.activity = cache.activity.slice(0, 1000);
          }
          return res.json && res.json.entry;
        }).catch(function () { return null; });
    },

    /* entity mutations */
    saveTournament: function (t) {
      if (!isCloud()) { Storage.saveTournament(t); return resolved({ ok: true, tournament: t }); }
      return putEntity('tournament', clone(t));
    },
    saveMatch: function (m) {
      if (!isCloud()) { Storage.saveMatch(m); return resolved({ ok: true, match: m }); }
      return putEntity('match', clone(m));
    },
    saveSettings: function (s) {
      if (!isCloud()) { Storage.saveSettings(s); return resolved({ ok: true }); }
      return api('/settings', { method: 'PUT', body: { data: s } }).then(function (res) {
        if (res.status === 200) {
          cache.settings = res.json.settings;
          cache.settingsUpdatedAt = res.json.updatedAt;
          cacheVersion++;
          return { ok: true };
        }
        return { ok: false, error: errText(res), status: res.status };
      });
    },
    deleteTournamentAs: function (id, user) {
      if (!isCloud()) return resolved(Storage.deleteTournamentAs(id, user));
      return api('/tournaments/' + encodeURIComponent(id), { method: 'DELETE' }).then(function (res) {
        if (res.status === 200) {
          delete cache.tournaments[id];
          Object.keys(cache.matches).forEach(function (mid) {
            if (cache.matches[mid].tournamentId === id) {
              delete cache.matches[mid]; delete cache.scores[mid]; delete cache.scoreMeta[mid];
            }
          });
          cacheVersion++;
          return { ok: true };
        }
        return { ok: false, reason: errText(res), status: res.status };
      });
    },
    deleteMatch: function (id) {
      if (!isCloud()) { Storage.deleteMatch(id); return resolved({ ok: true }); }
      return api('/matches/' + encodeURIComponent(id), { method: 'DELETE' }).then(function (res) {
        if (res.status === 200) {
          delete cache.matches[id]; delete cache.scores[id]; delete cache.scoreMeta[id];
          cacheVersion++;
          return { ok: true };
        }
        return { ok: false, error: errText(res), status: res.status };
      });
    },
    resetScoreAs: function (id, user) {
      if (!isCloud()) return resolved(Storage.resetScoreAs(id, user));
      return api('/matches/' + encodeURIComponent(id) + '/reset-score', { method: 'POST', body: {} })
        .then(function (res) {
          if (res.status === 200) {
            cache.matches[id] = res.json.match;
            cache.scores[id] = { data: null, redo: [], loaded: true };
            cache.scoreMeta[id] = { version: 0, updatedAt: res.json.match.updatedAt, updatedBy: null, redoCount: 0 };
            cacheVersion++;
            return { ok: true };
          }
          return { ok: false, reason: errText(res), status: res.status };
        });
    },
    setTournamentAssignment: function (tournamentId, actor, targetUserId, role) {
      if (!isCloud()) return resolved(Storage.setTournamentAssignment(tournamentId, actor, targetUserId, role));
      return api('/tournaments/' + encodeURIComponent(tournamentId) + '/assignments',
        { method: 'POST', body: { userId: targetUserId, role: role } }).then(function (res) {
        if (res.status === 200) {
          cache.tournaments[tournamentId] = res.json.tournament;
          cacheVersion++;
          return { ok: true, changed: res.json.changed, previousRole: res.json.previousRole, role: res.json.role };
        }
        return { ok: false, reason: (res.json && res.json.error) || 'not-allowed', status: res.status };
      });
    },
    removeTournamentAssignment: function (tournamentId, actor, targetUserId) {
      if (!isCloud()) return resolved(Storage.removeTournamentAssignment(tournamentId, actor, targetUserId));
      return api('/tournaments/' + encodeURIComponent(tournamentId) + '/assignments/' + encodeURIComponent(targetUserId),
        { method: 'DELETE' }).then(function (res) {
        if (res.status === 200) {
          cache.tournaments[tournamentId] = res.json.tournament;
          cacheVersion++;
          return { ok: true, changed: res.json.changed, previousRole: res.json.previousRole, role: null };
        }
        return { ok: false, reason: (res.json && res.json.error) || 'not-allowed', status: res.status };
      });
    },
    createStandaloneMatch: function (user, data) {
      if (!isCloud()) return resolved({ ok: true, match: Storage.createStandaloneMatch(user, data) });
      var m = Storage.buildStandaloneMatch(user, data);
      return putEntity('match', m).then(function (res) {
        if (!res.ok) return res;
        storageFacade.logActivity(user ? user.id : null, 'match.createStandalone',
          m.standalone.teams[0].name + ' vs ' + m.standalone.teams[1].name);
        return { ok: true, match: res.match };
      });
    },
    addStandalonePlayer: function (matchId, data, cap) {
      if (!isCloud()) return resolved(Storage.addStandalonePlayer(matchId, data, cap));
      function attempt(retriesLeft) {
        var m = cache.matches[matchId] ? clone(cache.matches[matchId]) : null;
        if (!m || !Storage.isStandalone(m)) return resolved({ ok: false, reason: 'not-standalone' });
        var name = String((data && data.name) || '').trim();
        if (!name) return resolved({ ok: false, reason: 'name-required' });
        var count = m.standalone.players.filter(function (p) { return p.teamId === data.teamId; }).length;
        if (cap != null && count >= cap) return resolved({ ok: false, reason: 'squad-full' });
        var player = { id: Storage.uid('p'), name: name, teamId: data.teamId, role: data.role || 'All-rounder' };
        m.standalone.players.push(player);
        return putEntity('match', m).then(function (res) {
          if (res.ok) return { ok: true, player: player };
          if (res.conflict && retriesLeft > 0) return attempt(retriesLeft - 1);
          return { ok: false, reason: res.error || 'conflict' };
        });
      }
      return attempt(1);
    },

    /* semantic score ops */
    scoreBall: function (matchId, intent, userId) {
      if (!isCloud()) {
        var stored = { batRuns: intent.batRuns || 0, extraType: intent.extraType || null,
          extraRuns: intent.extraRuns || 0, wicket: intent.wicket || null,
          bowlerId: intent.bowlerId, strikerId: intent.strikerId, nonStrikerId: intent.nonStrikerId };
        return resolved(Storage.appendBall(matchId, stored, userId));
      }
      return scoreTransform(matchId, function (score, redo, match) {
        var derived = deriveBall(match, score, intent);
        if (!derived.ok) return derived;
        var op = Storage.scoreOps.applyAppendBall(score, redo, derived.storedBall);
        if (!op.ok) return op;
        return { newScore: op.newScore, newRedo: op.newRedo,
          ballsRemaining: op.ballsRemaining, description: derived.description };
      });
    },
    scoreSwap: function (matchId, userId) {
      if (!isCloud()) return resolved(Storage.appendSwap(matchId, userId));
      return scoreTransform(matchId, function (score, redo, match) {
        if (!score || !score.innings || !score.innings.length) return { ok: false, reason: 'no-score' };
        var t = tLikeFor(match);
        var innMeta = score.innings[score.currentInnings];
        var names = {};
        (t.players || []).forEach(function (p) { names[p.id] = p.name; });
        var state = Scoring.replay({ battingTeamId: innMeta.battingTeamId, bowlingTeamId: innMeta.bowlingTeamId,
          battingOrder: innMeta.battingOrder, bowlingXI: innMeta.bowlingXI,
          openingStrikerId: innMeta.openingStrikerId, openingNonStrikerId: innMeta.openingNonStrikerId,
          openingBowlerId: innMeta.openingBowlerId,
          settings: Settings.effective(cache.settings, t, match),
          target: innMeta.target == null ? null : innMeta.target, playerNames: names }, innMeta.balls || []);
        if (innMeta.endedManually) {
          state.inningsEnded = true; state.endReason = 'declared';
          state.pendingBatterEnd = null; state.pendingBowler = false;
        }
        var v = Scoring.validateSwap(state);
        if (!v.ok) return { ok: false, error: v.error };
        var op = Storage.scoreOps.applyAppendSwap(score, redo, nowISO());
        if (!op.ok) return op;
        return { newScore: op.newScore, newRedo: op.newRedo, ballsRemaining: op.ballsRemaining };
      });
    },
    scoreUndo: function (matchId, user, expectedUpdatedAt) {
      if (!isCloud()) return resolved(Storage.undoLastBall(matchId, user, expectedUpdatedAt));
      return scoreTransform(matchId, function (score, redo, match) {
        if (!match) return { ok: false, reason: 'match-not-found' };
        if (match.status === 'completed' || (score && score.status === 'completed')) {
          return { ok: false, reason: 'match-completed' };
        }
        var op = Storage.scoreOps.applyUndo(score, redo, match.status);
        if (!op.ok) return op;
        return { newScore: op.newScore, newRedo: op.newRedo, newMatchStatus: op.newMatchStatus,
          ballsRemaining: op.ballsRemaining, inningsReopened: op.inningsReopened,
          matchResetToUpcoming: op.matchResetToUpcoming, currentInnings: op.currentInnings,
          undoneSwap: op.undoneSwap };
      }).then(function (res) {
        if (!res.ok || res.newMatchStatus !== 'upcoming') return res;
        var m = clone(cache.matches[matchId]);
        m.status = 'upcoming'; m.result = null;
        return putEntity('match', m).then(function (mr) {
          if (mr.ok) return res;
          if (mr.conflict && cache.matches[matchId] && cache.matches[matchId].status === 'upcoming') return res;
          return { ok: false, conflict: true, refreshed: true };
        });
      });
    },
    scoreRedo: function (matchId, user, expectedUpdatedAt) {
      if (!isCloud()) return resolved(Storage.redoLastBall(matchId, user, expectedUpdatedAt));
      return scoreTransform(matchId, function (score, redo, match) {
        if (!match) return { ok: false, reason: 'match-not-found' };
        if (match.status === 'completed' || (score && score.status === 'completed')) {
          return { ok: false, reason: 'match-completed' };
        }
        var op = Storage.scoreOps.applyRedo(score, redo, match.status);
        if (!op.ok) return op;
        return { newScore: op.newScore, newRedo: op.newRedo, newMatchStatus: op.newMatchStatus,
          ballsRemaining: op.ballsRemaining, redoRemaining: op.redoRemaining,
          inningsRestored: op.inningsRestored, matchRestarted: op.matchRestarted,
          currentInnings: op.currentInnings, redoneSwap: op.redoneSwap };
      }).then(function (res) {
        if (!res.ok) return res;
        var cur = cache.matches[matchId];
        if (cur && cur.status === 'live') return res;
        var m = clone(cur);
        m.status = 'live'; m.result = null;
        return putEntity('match', m).then(function (mr) {
          if (mr.ok) return res;
          if (mr.conflict && cache.matches[matchId] && cache.matches[matchId].status === 'live') return res;
          return { ok: false, conflict: true, refreshed: true };
        });
      });
    },
    endInnings: function (matchId, userId) {
      if (!isCloud()) {
        var sc = Storage.loadScore(matchId);
        if (!sc) return resolved({ ok: false, reason: 'no-score' });
        sc.innings[sc.currentInnings].endedManually = true;
        Storage.clearRedo(matchId);
        Storage.saveScore(sc, userId);
        return resolved({ ok: true });
      }
      return scoreTransform(matchId, function (score) {
        if (!score || !score.innings || !score.innings.length) return { ok: false, reason: 'no-score' };
        var s = clone(score);
        if (s.innings[s.currentInnings].endedManually) return { ok: false, reason: 'already-ended' };
        s.innings[s.currentInnings].endedManually = true;
        return { newScore: s, newRedo: [] };
      });
    },
    startMatch: function (m, scoreRecord, t) {
      if (!isCloud()) {
        Storage.clearRedo(m.id);
        Storage.saveScore(scoreRecord, currentUserId());
        m.status = 'live'; Storage.saveMatch(m);
        if (t && t.id && t.status === 'draft') { t.status = 'ongoing'; Storage.saveTournament(t); }
        return resolved({ ok: true });
      }
      var matchId = m.id;
      function putMatchLive() {
        var ml = clone(cache.matches[matchId] || m);
        ml.status = 'live';
        return putEntity('match', ml).then(function (mr) {
          if (mr.ok) return { ok: true };
          if (mr.conflict && cache.matches[matchId] && cache.matches[matchId].status === 'live') {
            return { ok: false, conflict: true, reason: 'already-started' };
          }
          return mr;
        });
      }
      function putScoreStart(retriesLeft) {
        var expected = cache.scoreMeta[matchId] ? cache.scoreMeta[matchId].version : 0;
        var data = clone(scoreRecord);
        data.status = 'live';
        return putScoreRemote(matchId, data, [], expected).then(function (res) {
          if (res.status === 200) {
            applyScoreResponse(matchId, data, [], res.json);
            return putMatchLive();
          }
          if (res.status === 409 && retriesLeft > 0) {
            return refetchMatch(matchId).then(function () {
              var cur = cache.matches[matchId];
              if (cur && cur.status === 'live') return { ok: false, conflict: true, reason: 'already-started' };
              return putScoreStart(retriesLeft - 1);
            });
          }
          return { ok: false, conflict: res.status === 409, error: errText(res) };
        });
      }
      return putScoreStart(1).then(function (res) {
        if (!res.ok) return res;
        if (t && t.id && cache.tournaments[t.id] && cache.tournaments[t.id].status === 'draft') {
          var tc = clone(cache.tournaments[t.id]);
          tc.status = 'ongoing';
          return putEntity('tournament', tc).then(function () { return { ok: true }; });
        }
        return { ok: true };
      });
    },
    startInnings2: function (matchId, buildMeta, userId) {
      if (!isCloud()) {
        var sc = Storage.loadScore(matchId);
        if (!sc) return resolved({ ok: false, reason: 'no-score' });
        if (sc.innings.length >= 2) return resolved({ ok: false, reason: 'already-started' });
        var meta = buildMeta(sc);
        sc.innings.push(meta);
        sc.currentInnings = 1;
        Storage.clearRedo(matchId);
        Storage.saveScore(sc, userId);
        return resolved({ ok: true, target: meta.target });
      }
      return scoreTransform(matchId, function (score) {
        if (!score || !score.innings || !score.innings.length) return { ok: false, reason: 'no-score' };
        if (score.innings.length >= 2) return { ok: false, reason: 'already-started' };
        var meta = buildMeta(clone(score));
        var s = clone(score);
        s.innings.push(meta);
        s.currentInnings = 1;
        return { newScore: s, newRedo: [], target: meta.target };
      });
    },
    finishMatch: function (matchId, compute, userId) {
      if (!isCloud()) {
        var sc = Storage.loadScore(matchId);
        var m = Storage.getMatch(matchId);
        if (!m || !sc) return resolved({ ok: false, reason: 'no-score' });
        var result = compute(m, sc);
        Storage.clearRedo(matchId);
        m.result = result; m.status = 'completed'; Storage.saveMatch(m);
        sc.status = 'completed'; Storage.saveScore(sc, userId);
        return resolved({ ok: true, result: result });
      }
      function attempt(iterationsLeft) {
        return ensureScore(matchId).then(function () {
          var match = cache.matches[matchId];
          var entry = cache.scores[matchId];
          if (!match || !entry || !entry.data) return { ok: false, reason: 'no-score' };
          if (match.status === 'completed') return { ok: false, conflict: true, reason: 'already-completed' };
          var result = compute(clone(match), clone(entry.data));
          var newScore = clone(entry.data);
          newScore.status = 'completed';
          var expected = cache.scoreMeta[matchId] ? cache.scoreMeta[matchId].version : 0;
          return putScoreRemote(matchId, newScore, [], expected).then(function (res) {
            if (res.status === 200) {
              applyScoreResponse(matchId, newScore, [], res.json);
              var m2 = clone(cache.matches[matchId]);
              m2.result = result; m2.status = 'completed';
              return putEntity('match', m2).then(function (mr) {
                if (mr.ok) return { ok: true, result: result };
                if (mr.conflict) {
                  if (cache.matches[matchId] && cache.matches[matchId].status === 'completed') {
                    return { ok: false, conflict: true, reason: 'already-completed' };
                  }
                  if (iterationsLeft > 0) return attempt(iterationsLeft - 1);
                  return { ok: false, conflict: true, refreshed: true };
                }
                return mr;
              });
            }
            if (res.status === 409 && iterationsLeft > 0) {
              return refetchScore(matchId).then(function () {
                return fetchState().then(function () { return attempt(iterationsLeft - 1); });
              });
            }
            return { ok: false, conflict: res.status === 409, error: errText(res) };
          });
        });
      }
      return attempt(2);
    },

    /* data ops */
    exportDataset: function () {
      if (!isCloud()) return resolved(Storage.exportDataset());
      return api('/export').then(function (res) {
        if (res.status === 200) return res.json;
        throw new Error(errText(res, 'Export failed.'));
      });
    },
    exportTournament: function (id) {
      if (!isCloud()) return resolved(Storage.exportTournament(id));
      return api('/export?tournamentId=' + encodeURIComponent(id)).then(function (res) {
        if (res.status === 200) return res.json;
        throw new Error(errText(res, 'Export failed.'));
      });
    },
    importDataset: function (data) {
      if (!isCloud()) return resolved(Storage.importDataset(data));
      return api('/import', { method: 'POST', body: { dataset: data } }).then(function (res) {
        if (res.status !== 200) return { ok: false, error: errText(res, 'Import failed.') };
        token = null; tokenUserId = null; authGen++;
        try {
          sessionStorage.removeItem('cricket_cloud_token');
          sessionStorage.removeItem('cricket_cloud_user');
        } catch (e) {}
        return fetchState().then(function () { return { ok: true }; });
      });
    },
    factoryReset: function () {
      if (!isCloud()) { Storage.factoryReset(); return resolved({ ok: true }); }
      return api('/reset', { method: 'POST', body: { confirm: 'RESET' } }).then(function (res) {
        if (res.status !== 200) return { ok: false, error: errText(res, 'Reset failed.') };
        token = null; tokenUserId = null; authGen++;
        try {
          sessionStorage.removeItem('cricket_cloud_token');
          sessionStorage.removeItem('cricket_cloud_user');
        } catch (e) {}
        return fetchState().then(function () { return { ok: true }; });
      });
    }
  };

  function currentUserId() {
    var u = authFacade.currentUser();
    return u ? u.id : null;
  }

  /* ---------------- auth facade ---------------- */
  var authFacade = {
    currentUser: function () {
      if (!isCloud()) return AuthLocal.currentUser();
      if (!tokenUserId) return null;
      var u = cache.users.filter(function (x) { return x.id === tokenUserId; })[0];
      return u ? clone(u) : null;
    },
    findUser: function (id) {
      if (!isCloud()) return AuthLocal.findUser(id);
      var u = cache.users.filter(function (x) { return x.id === id; })[0];
      return u ? clone(u) : null;
    },
    login: function (username, password) {
      if (!isCloud()) return resolved(AuthLocal.login(username, password));
      var gen = authGen;
      return api('/auth/login', { method: 'POST', body: { username: username, password: password }, allow401: true })
        .then(function (res) {
          if (res.status !== 200) return { ok: false, error: errText(res, 'Login failed.') };
          if (gen !== authGen) return { ok: false, error: 'Session changed — please log in again.' };
          token = res.json.token;
          tokenUserId = res.json.user.id;
          try {
            sessionStorage.setItem('cricket_cloud_token', token);
            sessionStorage.setItem('cricket_cloud_user', tokenUserId);
          } catch (e) {}
          return fetchState().then(function () {
            if (token !== res.json.token) return { ok: false, error: 'Session changed — please log in again.' };
            return { ok: true, user: res.json.user };
          });
        }).catch(function () { return { ok: false, error: 'Cannot reach the server. Check your connection.' }; });
    },
    logout: function () {
      if (!isCloud()) { AuthLocal.logout(); return resolved({ ok: true }); }
      token = null; tokenUserId = null; authGen++;
      try {
        sessionStorage.removeItem('cricket_cloud_token');
        sessionStorage.removeItem('cricket_cloud_user');
      } catch (e) {}
      return fetchState().then(function () { return { ok: true }; });
    },
    changeOwnPassword: function (user, currentPassword, newPassword) {
      if (!isCloud()) return resolved(AuthLocal.changeOwnPassword(user, currentPassword, newPassword));
      return api('/auth/change-password', { method: 'POST',
        body: { currentPassword: currentPassword, newPassword: newPassword } }).then(function (res) {
        return res.status === 200 ? { ok: true } : { ok: false, error: errText(res, 'Password change failed.') };
      });
    },
    createUser: function (actor, data) {
      if (!isCloud()) return resolved(AuthLocal.createUser(actor, data));
      return api('/users', { method: 'POST', body: data }).then(function (res) {
        if (res.status !== 200) return { ok: false, error: errText(res, 'Could not create user.') };
        cache.users.push(res.json.user);
        cacheVersion++;
        return { ok: true, user: res.json.user };
      });
    },
    updateUser: function (actor, id, fields) {
      if (!isCloud()) return resolved(AuthLocal.updateUser(actor, id, fields));
      return api('/users/' + encodeURIComponent(id), { method: 'PUT', body: fields }).then(function (res) {
        if (res.status !== 200) return { ok: false, error: errText(res, 'Could not update user.') };
        cache.users = cache.users.map(function (u) { return u.id === id ? res.json.user : u; });
        cacheVersion++;
        return { ok: true, user: res.json.user };
      });
    },
    resetPassword: function (actor, id, newPassword) {
      if (!isCloud()) return resolved(AuthLocal.resetPassword(actor, id, newPassword));
      return api('/users/' + encodeURIComponent(id), { method: 'PUT', body: { password: newPassword } })
        .then(function (res) {
          return res.status === 200 ? { ok: true } : { ok: false, error: errText(res, 'Password reset failed.') };
        });
    },
    deleteUser: function (actor, id) {
      if (!isCloud()) return resolved(AuthLocal.deleteUser(actor, id));
      return api('/users/' + encodeURIComponent(id), { method: 'DELETE' }).then(function (res) {
        if (res.status !== 200) return { ok: false, error: errText(res, 'Could not delete user.') };
        cache.users = cache.users.filter(function (u) { return u.id !== id; });
        Object.keys(cache.tournaments).forEach(function (tid) {
          var t = cache.tournaments[tid];
          if ((t.assignments || []).some(function (a) { return a.userId === id; })) {
            t.assignments = t.assignments.filter(function (a) { return a.userId !== id; });
          }
        });
        Object.keys(cache.matches).forEach(function (mid) {
          var m = cache.matches[mid];
          if ((m.scorers || []).indexOf(id) !== -1) {
            m.scorers = m.scorers.filter(function (x) { return x !== id; });
          }
        });
        cacheVersion++;
        return { ok: true };
      });
    }
  };

  // permissions.js resolves the default current user via global.Auth;
  // publish the facade so can() sees the cloud session too. (AuthLocal
  // above captured the original js/auth.js exports before this.)
  global.Auth = authFacade;

  global.Backend = {
    init: init, retryInit: retryInit,
    isCloud: isCloud, isUnsetup: isUnsetup, modeLabel: modeLabel,
    mode: function () { return mode; },
    online: function () { return online; },
    storage: storageFacade, auth: authFacade,
    ensureScore: ensureScore, ensureScores: ensureScores, scoreLoaded: scoreLoaded,
    hasScore: hasScore, userNameHint: userNameHint,
    refreshState: refreshState, pollOnce: pollOnce,
    setHandlers: function (h) {
      onRemoteChange = h.onRemoteChange || null;
      onAuthLost = h.onAuthLost || null;
      onModeChange = h.onModeChange || null;
    },
    cacheVersion: function () { return cacheVersion; }
  };
})(typeof window !== 'undefined' ? window : globalThis);

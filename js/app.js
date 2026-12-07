/*
 * app.js — Hash router + all views + UI wiring.
 *
 * Permission rule: every action button is rendered only when
 * Permissions.can(action, resource) allows it (see permissions.js matrix).
 * Write handlers re-check can() before mutating, so hiding a button is
 * never the only line of defence.
 *
 * Data access goes through the Backend facades (js/backend.js):
 * Storage/Auth below are Backend.storage/Backend.auth. Reads are
 * synchronous (localStorage in local mode, an in-memory cache in
 * cloud mode); mutations return promises and handlers await them.
 *
 * Live updates: in local mode, public scorecards re-render on the
 * `storage` event (other tabs) and poll every 2s as a fallback. In
 * cloud mode the backend polls /api/changes and calls back into
 * handleRemoteChange(). Scoring persists each ball immediately.
 */
(function () {
  'use strict';
  var Backend = window.Backend;
  var Storage = Backend.storage, Auth = Backend.auth, Permissions = window.Permissions,
      Settings = window.Settings, Scoring = window.Scoring, Points = window.Points,
      Stats = window.Stats, ScrollKeeper = window.ScrollKeeper, Pdf = window.Pdf;
  var can = Permissions.can;
  var renderToken = 0;          // guards async score loads against stale renders
  var pendingRemoteRender = false; // a remote update arrived while a modal was open

  /* ---------- small helpers ---------- */
  function $(sel, root) { return (root || document).querySelector(sel); }
  function $all(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function user() { return Auth.currentUser(); }
  function fmtDate(d) { return d ? esc(d) : '—'; }
  function fmtTime(iso) {
    if (!iso) return '—';
    var d = new Date(iso);
    return isNaN(d) ? esc(iso) : d.toLocaleString();
  }
  function userName(userId) {
    if (!userId) return '—';
    var u = Auth.findUser(userId);
    if (u) return u.displayName;
    return Backend.userNameHint(userId) || userId;
  }
  // Shared failure handling for awaited mutations: a 409 means someone
  // else saved first (cache already refreshed) — ask for a redo.
  function saveFailed(res) {
    if (res && res.conflict) {
      toast('Updated by someone else — refreshed. Please redo your change.', 'error');
      render();
      return true;
    }
    if (res && res.ok === false) {
      toast(res.error || res.reason || 'Not allowed.', 'error');
      return true;
    }
    return false;
  }
  function updateModeBadge() {
    var el = $('#mode-badge');
    if (el) el.textContent = Backend.modeLabel();
    var foot = $('#footer-note');
    if (foot) {
      foot.textContent = Backend.isCloud()
        ? 'Cloud mode — data is saved on the server (Vercel + Neon Postgres) and shared by every device. Public visitors can watch live and completed matches without an account.'
        : Backend.isUnsetup()
          ? 'Cloud database detected but not set up yet — see the setup instructions above.'
          : 'Local mode — data is stored in this browser only (localStorage). Use Export/Import to back up or move devices. Public visitors can watch live and completed matches without an account.';
    }
  }
  function teamName(t, teamId) {
    if (!teamId) return 'TBD';
    var team = (t.teams || []).filter(function (x) { return x.id === teamId; })[0];
    return team ? team.name : 'Unknown team';
  }
  function playerName(t, playerId) {
    var p = (t.players || []).filter(function (x) { return x.id === playerId; })[0];
    return p ? p.name : (playerId || '—');
  }
  function playerNamesMap(t) {
    var map = {}; (t.players || []).forEach(function (p) { map[p.id] = p.name; }); return map;
  }
  function matchTitle(t, m) {
    if (m.teamAId && m.teamBId) return teamName(t, m.teamAId) + ' vs ' + teamName(t, m.teamBId);
    return m.label || 'TBD vs TBD';
  }
  function playerRole(t, playerId) {
    var p = (t.players || []).filter(function (x) { return x.id === playerId; })[0];
    return p ? (p.role || '') : '';
  }
  function teamNamesMap(t) {
    var map = {}; (t.teams || []).forEach(function (x) { map[x.id] = x.name; }); return map;
  }
  function effSettings(t, m) { return Settings.effective(Storage.loadSettings(), t, m || null); }
  // Match context: tournament matches read teams/players from their
  // tournament; standalone matches (tournamentId null) carry their own.
  // tLike() returns the tournament, or a tournament-shaped view of the
  // standalone data so every existing helper (teamName, playerName,
  // effSettings, statsCtx, PDF model) works unchanged. Never save a
  // tLike object — mutate the match (standalone) or real tournament.
  function ctxOf(m) { return Storage.resolveMatchContext(m); }
  function tLike(m) {
    var ctx = ctxOf(m);
    if (ctx.tournament) return ctx.tournament;
    return { id: null, name: 'Standalone match', format: 'Custom', visibility: 'public',
      status: 'ongoing', ownerId: ctx.ownerId, settings: {}, teams: ctx.teams,
      players: ctx.players, assignments: [], startDate: '', endDate: '' };
  }
  function statsCtx(t, m) {
    return { settings: effSettings(t, m), playerNames: playerNamesMap(t), teamNames: teamNamesMap(t) };
  }
  function resolved(t, m) { return Settings.resolveSettings(Storage.loadSettings(), t, m || null); }
  function matchesOf(tournamentId) {
    return Storage.loadMatches().filter(function (m) { return m.tournamentId === tournamentId; })
      .sort(function (a, b) { return String(a.date || '').localeCompare(String(b.date || '')) || String(a.createdAt).localeCompare(String(b.createdAt)); });
  }
  function statusBadge(status) {
    return '<span class="badge badge-' + esc(status) + '">' + esc(status) + '</span>';
  }
  function ballTypeIcon(bt) { return bt === 'red' ? '🔴' : bt === 'pink' ? '🩷' : '⚪'; }

  function toast(msg, type) {
    var root = $('#toast-root');
    var el = document.createElement('div');
    el.className = 'toast' + (type === 'error' ? ' toast-error' : '');
    el.textContent = msg;
    root.appendChild(el);
    setTimeout(function () { el.remove(); }, 4200);
  }
  function openModal(html) {
    $('#modal-root').innerHTML = '<div class="modal-backdrop" id="modal-backdrop"><div class="modal" role="dialog" aria-modal="true">' + html + '</div></div>';
    $('#modal-backdrop').addEventListener('click', function (e) { if (e.target.id === 'modal-backdrop') closeModal(); });
  }
  function closeModal() {
    $('#modal-root').innerHTML = '';
    if (pendingRemoteRender) { pendingRemoteRender = false; render(); }
  }
  function confirmModal(title, message, okLabel, onOk) {
    openModal('<h3>' + esc(title) + '</h3><p>' + esc(message) + '</p>' +
      '<div class="row" style="justify-content:flex-end;margin-top:1rem">' +
      '<button class="btn" id="cm-cancel">Cancel</button>' +
      '<button class="btn btn-danger" id="cm-ok">' + esc(okLabel || 'Confirm') + '</button></div>');
    $('#cm-cancel').onclick = closeModal;
    $('#cm-ok').onclick = function () { closeModal(); onOk(); };
  }
  // Stronger confirmation for irreversible deletes: the confirm button stays
  // disabled until the user types `expected` exactly.
  function typedConfirmModal(title, message, expected, okLabel, onOk) {
    openModal('<h3>' + esc(title) + '</h3><p>' + esc(message) + '</p>' +
      '<label for="tc-input">Type <strong>' + esc(expected) + '</strong> to confirm</label>' +
      '<input type="text" id="tc-input" autocomplete="off">' +
      '<div class="row" style="justify-content:flex-end;margin-top:1rem">' +
      '<button class="btn" id="tc-cancel">Cancel</button>' +
      '<button class="btn btn-danger" id="tc-ok" disabled>' + esc(okLabel || 'Delete') + '</button></div>');
    var input = $('#tc-input'), okBtn = $('#tc-ok');
    input.addEventListener('input', function () { okBtn.disabled = input.value.trim() !== expected; });
    $('#tc-cancel').onclick = closeModal;
    okBtn.onclick = function () { if (input.value.trim() !== expected) return; closeModal(); onOk(); };
    try { input.focus({ preventScroll: true }); } catch (e) { input.focus(); }
  }

  /* ---------- destructive-action flows (shared by every delete/reset button) ---------- */
  function deleteTournamentFlow(t) {
    var ms = matchesOf(t.id);
    var scoreCount = ms.filter(function (m) { return Storage.hasScore(m.id); }).length;
    typedConfirmModal('Delete tournament?',
      'This permanently deletes "' + t.name + '", its ' + ms.length + ' match(es), and ' +
      scoreCount + ' score record(s). This cannot be undone.',
      t.name, 'Delete tournament', async function () {
        if (!can('tournament.delete', { tournament: t })) return toast('Not allowed.', 'error');
        var res = await Storage.deleteTournamentAs(t.id, user());
        if (!res.ok) return toast('Not allowed.', 'error');
        Storage.logActivity(user().id, 'tournament.delete', t.name + ' (' + ms.length + ' matches)');
        toast('Tournament deleted.'); navigate('#/tournaments'); render();
      });
  }
  function deleteMatchFlow(t, m, after) {
    var warning = m.status === 'live'
      ? 'Delete "' + matchTitle(t, m) + '"? This match is LIVE — its in-progress score will be permanently removed. This cannot be undone.'
      : 'Delete "' + matchTitle(t, m) + '"? Its score data will be removed' +
        (Storage.isStandalone(m) ? '.' : ' and the points table updated.') + ' This cannot be undone.';
    confirmModal('Delete match?', warning,
      'Delete match', async function () {
        if (!can('match.delete', { match: m, tournament: t })) return toast('Not allowed.', 'error');
        var res = await Storage.deleteMatch(m.id);
        if (saveFailed(res)) return;
        Storage.logActivity(user().id, 'match.delete', matchTitle(t, m));
        toast('Match deleted.'); if (after) after(); else render();
      });
  }
  function resetScoreFlow(t, m, after) {
    confirmModal('Reset score?',
      'Clear all scoring for "' + matchTitle(t, m) + '"? The match returns to upcoming — toss and playing XIs are kept, any result is removed. This cannot be undone.',
      'Reset score', async function () {
        if (!can('score.reset', { match: m, tournament: t })) return toast('Not allowed.', 'error');
        var res = await Storage.resetScoreAs(m.id, user());
        if (!res.ok) return toast('Not allowed.', 'error');
        Storage.logActivity(user().id, 'score.reset', matchTitle(t, m));
        toast('Score reset — match is upcoming again.'); if (after) after(); else render();
      });
  }
  function downloadJSON(filename, obj) {
    var blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = filename;
    document.body.appendChild(a); a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 400);
  }

  /* ---------- PDF scorecard download ---------- */
  // Builds the plain model pdf.js renders, from the current derived
  // scorecard state (replayed innings), then downloads the generated
  // PDF directly — no print dialog. Works live and completed, for
  // every viewer (read-only action, like Print was).
  function buildScorecardPdfModel(t, m) {
    var score = Storage.loadScore(m.id);
    var innings = [];
    if (score && score.innings) {
      score.innings.forEach(function (inn) {
        var state = replayInnings(t, m, inn);
        var batCard = Scoring.battingCard(state);
        var didNotBat = (inn.battingOrder || []).filter(function (pid) {
          return !batCard.some(function (b) { return b.playerId === pid; });
        }).map(function (pid) { return playerName(t, pid); });
        innings.push({ battingTeamName: teamName(t, inn.battingTeamId),
          summary: Scoring.summary(state), battingCard: batCard,
          bowlingCard: Scoring.bowlingCard(state), didNotBat: didNotBat });
      });
    }
    var mom = null;
    if (m.result && m.result.mom) {
      var pl = (t.players || []).filter(function (p) { return p.id === m.result.mom.playerId; })[0];
      mom = { name: playerName(t, m.result.mom.playerId),
        teamName: pl ? teamName(t, pl.teamId) : null,
        points: m.result.mom.points, auto: m.result.mom.auto };
    }
    var xis = null;
    if (m.teamAId && m.teamBId && m.playingXI && (m.playingXI[m.teamAId] || m.playingXI[m.teamBId])) {
      xis = [m.teamAId, m.teamBId].map(function (tid) {
        return { teamName: teamName(t, tid),
          players: (m.playingXI[tid] || []).map(function (pid) { return playerName(t, pid); }) };
      });
    }
    return Pdf.assembleScorecardModel({
      tournamentName: t.name, matchTitle: matchTitle(t, m),
      teamAName: teamName(t, m.teamAId), teamBName: teamName(t, m.teamBId),
      venue: m.venue || '', date: m.date || '', status: m.status,
      resultText: m.result ? m.result.text : null, mom: mom,
      innings: innings, playingXIs: xis, playerNames: playerNamesMap(t),
      generatedAt: new Date()
    });
  }
  async function downloadScorecardPdf(t, m) {
    try {
      if (!Pdf) throw new Error('PDF module unavailable');
      await Storage.ensureScore(m.id); // cloud: completed scorecards load on demand
      var model = buildScorecardPdfModel(t, Storage.getMatch(m.id) || m);
      var bytes = Pdf.buildScorecardPdf(model);
      var blob = new Blob([bytes], { type: 'application/pdf' });
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = Pdf.scorecardFilename(model);
      document.body.appendChild(a); a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 400);
      toast('PDF scorecard downloaded.');
    } catch (e) {
      toast('Could not generate PDF — try Print instead.', 'error');
    }
  }

  /* ---------- scoring state helpers ---------- */
  function inningsConfig(t, m, innMeta) {
    return {
      battingTeamId: innMeta.battingTeamId, bowlingTeamId: innMeta.bowlingTeamId,
      battingOrder: innMeta.battingOrder, bowlingXI: innMeta.bowlingXI,
      openingStrikerId: innMeta.openingStrikerId, openingNonStrikerId: innMeta.openingNonStrikerId,
      openingBowlerId: innMeta.openingBowlerId,
      settings: effSettings(t, m), target: innMeta.target == null ? null : innMeta.target,
      playerNames: playerNamesMap(t)
    };
  }
  function replayInnings(t, m, innMeta) {
    var state = Scoring.replay(inningsConfig(t, m, innMeta), innMeta.balls || []);
    if (innMeta.endedManually) { state.inningsEnded = true; state.endReason = 'declared'; state.pendingBatterEnd = null; state.pendingBowler = false; }
    return state;
  }
  function inningsSummaries(t, m, score) {
    return (score.innings || []).map(function (inn) {
      var s = Scoring.summary(replayInnings(t, m, inn));
      return { teamId: inn.battingTeamId, runs: s.runs, wickets: s.wickets,
        legalBalls: s.legalBalls, allOut: s.allOut, oversQuota: s.oversQuota };
    });
  }
  // Pure result computation (no persistence): Storage.finishMatch
  // persists score+match, recomputing via this callback against fresh
  // state if another scorer saved first in cloud mode.
  function computeFinalResult(t, m, score) {
    var sums = inningsSummaries(t, m, score);
    var result;
    if (sums.length >= 2) {
      var st1 = replayInnings(t, m, score.innings[0]);
      var st2 = replayInnings(t, m, score.innings[1]);
      result = Scoring.computeResult(Scoring.summary(st1), Scoring.summary(st2), {
        team1Id: score.innings[0].battingTeamId, team2Id: score.innings[1].battingTeamId,
        team1Name: teamName(t, score.innings[0].battingTeamId),
        team2Name: teamName(t, score.innings[1].battingTeamId),
        maxWickets: Scoring.maxWicketsOf(st1)
      });
    } else {
      result = { type: 'nr', winnerTeamId: null, text: 'No result' };
    }
    result.innings = sums;
    m.result = result; // attachMoM needs the winner for the team bonus
    attachMoM(t, m, score, result);
    return result;
  }
  function computeNoResult(t, m, score) {
    var result = { type: 'nr', winnerTeamId: null, text: 'No result', innings: inningsSummaries(t, m, score) };
    m.result = result;
    attachMoM(t, m, score, result);
    return result;
  }

  // Compute Man of the Match from the impact-points formula (stats.js)
  // and store it on the result. m.result must already be set so the
  // winning-team bonus can apply. No balls bowled -> no MoM (null).
  function attachMoM(t, m, score, result) {
    var impact = Stats.computeMatchImpact(m, score, statsCtx(t, m));
    if (impact.mom) {
      result.mom = { playerId: impact.mom.playerId, points: impact.mom.points,
        breakdown: impact.mom.breakdown, auto: true };
    }
    return impact;
  }

  function momCardHTML(t, m) {
    if (!m.result || !m.result.mom) return '';
    var mom = m.result.mom;
    var score = Storage.loadScore(m.id);
    var impact = score ? Stats.computeMatchImpact(m, score, statsCtx(t, m)) : null;
    var entry = impact ? impact.ranked.filter(function (r) { return r.playerId === mom.playerId; })[0] : null;
    var pts = entry ? entry.total : mom.points;
    var detail = entry ? entry.detail : ((mom.breakdown && mom.breakdown.detail) || []);
    var teamId = entry ? entry.teamId : null;
    var html = '<div class="card"><h2>🏆 Man of the Match</h2>' +
      '<p><strong>' + esc(playerName(t, mom.playerId)) + '</strong>' +
      (teamId ? ' (' + esc(teamName(t, teamId)) + ')' : '') + ' — ' + pts + ' pts ' +
      '<span class="badge">' + (mom.auto === false ? 'organizer pick' : 'auto pick') + '</span></p>' +
      (detail.length ? '<p class="small">' + detail.map(esc).join(' · ') + '</p>' : '');
    if (impact && impact.ranked.length) {
      html += '<h3>Top impact</h3><div class="table-wrap"><table><thead><tr><th>Player</th><th>Team</th>' +
        '<th class="num">Bat</th><th class="num">Bowl</th><th class="num">Field</th><th class="num">Bonus</th><th class="num">Total</th></tr></thead><tbody>' +
        impact.ranked.slice(0, 3).map(function (r) {
          return '<tr' + (r.playerId === mom.playerId ? ' class="striker-row"' : '') + '><td>' + esc(r.name) + '</td>' +
            '<td>' + esc(r.teamName || '—') + '</td><td class="num">' + r.batting + '</td><td class="num">' + r.bowling + '</td>' +
            '<td class="num">' + r.fielding + '</td><td class="num">' + r.bonus + '</td><td class="num"><strong>' + r.total + '</strong></td></tr>';
        }).join('') + '</tbody></table></div>';
    }
    if (can('match.award', { match: m, tournament: t })) {
      var xiPlayers = [];
      [m.teamAId, m.teamBId].forEach(function (tid) {
        ((m.playingXI || {})[tid] || []).forEach(function (pid) { xiPlayers.push(pid); });
      });
      if (xiPlayers.length) {
        html += '<div class="no-print" style="margin-top:.8rem"><label for="mom-override">Override Man of the Match</label>' +
          '<div class="row"><select id="mom-override" style="width:auto;flex:1">' +
          xiPlayers.map(function (pid) {
            return '<option value="' + pid + '"' + (pid === mom.playerId ? ' selected' : '') + '>' + esc(playerName(t, pid)) + '</option>';
          }).join('') + '</select>' +
          '<button class="btn btn-sm btn-primary" type="button" id="btn-mom-set">Set MoM</button>' +
          (mom.auto === false ? '<button class="btn btn-sm" type="button" id="btn-mom-auto">Restore auto pick</button>' : '') +
          '</div><p class="small muted">Points shown are the computed impact points; overriding changes the award recipient only.</p></div>';
      }
    }
    return html + '</div>';
  }

  function wireMoMCard(t, m) {
    var setBtn = $('#btn-mom-set');
    if (setBtn) setBtn.onclick = async function () {
      if (!can('match.award', { match: m, tournament: t })) return toast('Not allowed.', 'error');
      var pid = $('#mom-override').value;
      var m2 = Storage.getMatch(m.id);
      var score = Storage.loadScore(m.id);
      var impact = score ? Stats.computeMatchImpact(m2, score, statsCtx(t, m2)) : null;
      var e = impact ? impact.ranked.filter(function (r) { return r.playerId === pid; })[0] : null;
      m2.result.mom = { playerId: pid, points: e ? e.total : 0,
        breakdown: e ? e.breakdown : { batting: 0, bowling: 0, fielding: 0, bonus: 0, total: 0, detail: [] },
        auto: false };
      var res = await Storage.saveMatch(m2);
      if (saveFailed(res)) return;
      Storage.logActivity(user().id, 'match.momOverride', matchTitle(t, m2) + ' · MoM -> ' + playerName(t, pid));
      toast('Man of the Match updated.'); render();
    };
    var autoBtn = $('#btn-mom-auto');
    if (autoBtn) autoBtn.onclick = async function () {
      if (!can('match.award', { match: m, tournament: t })) return toast('Not allowed.', 'error');
      var m2 = Storage.getMatch(m.id);
      var score = Storage.loadScore(m.id);
      var impact = score ? Stats.computeMatchImpact(m2, score, statsCtx(t, m2)) : null;
      if (!impact || !impact.mom) return toast('No computed MoM available.', 'error');
      m2.result.mom = { playerId: impact.mom.playerId, points: impact.mom.points,
        breakdown: impact.mom.breakdown, auto: true };
      var res = await Storage.saveMatch(m2);
      if (saveFailed(res)) return;
      Storage.logActivity(user().id, 'match.momOverride', matchTitle(t, m2) + ' · MoM restored to auto pick');
      toast('Auto MoM restored.'); render();
    };
  }

  /* ---------- router ---------- */
  var currentRoute = { path: '/', params: {}, query: {} };
  var pollTimer = null;
  function parseHash() {
    var hash = location.hash.replace(/^#/, '') || '/';
    var qIndex = hash.indexOf('?');
    var path = qIndex === -1 ? hash : hash.slice(0, qIndex);
    var query = {};
    if (qIndex !== -1) {
      hash.slice(qIndex + 1).split('&').forEach(function (kv) {
        var parts = kv.split('='); query[decodeURIComponent(parts[0])] = decodeURIComponent(parts[1] || '');
      });
    }
    var segments = path.split('/').filter(Boolean);
    return { path: path, segments: segments, query: query };
  }
  function navigate(hash) { location.hash = hash; }

  function renderNav() {
    var u = user();
    var html = '<a href="#/">Home</a><a href="#/tournaments">Tournaments</a>';
    if (u) {
      html += '<a href="#/dashboard">Dashboard</a>';
      if (can('tournament.create')) html += '<a href="#/tournament/new">+ Tournament</a>';
    }
    if (Permissions.isAdmin(u)) {
      html += '<a href="#/admin/users">Users</a><a href="#/admin/settings">Settings</a>' +
        '<a href="#/admin/activity">Activity</a><a href="#/admin/data">Data</a>';
    }
    if (u) {
      html += '<span class="user-chip">' + esc(u.displayName) + (u.role === 'admin' ? ' · Admin' : '') + '</span>' +
        '<button class="btn-nav" id="nav-logout">Logout</button>';
    } else {
      html += '<a class="btn-nav" href="#/login" style="text-decoration:none">Login</a>';
    }
    $('#main-nav').innerHTML = html;
    var lo = $('#nav-logout');
    if (lo) lo.onclick = async function () { await Auth.logout(); toast('Logged out.'); navigate('#/'); render(); };
  }

  // Scroll preservation: re-rendering the SAME view (ball entry, undo,
  // redo, live polling/storage refreshes) keeps the viewport exactly
  // where it is; navigating to a different route starts at the top.
  var scrollKeeper = ScrollKeeper.create(window);
  var lastRouteKey = null;

  function viewCloudUnsetup(app) {
    app.innerHTML = '<h1>Cloud setup needed</h1><div class="card">' +
      '<p>The cloud database is connected but has not been initialized yet. One-time setup:</p>' +
      '<ol><li>In Vercel, make sure the <strong>Neon Serverless Postgres</strong> storage is connected (Project → Storage → Marketplace) and env vars <code>JWT_SECRET</code> and <code>SETUP_TOKEN</code> are set, then redeploy.</li>' +
      '<li>Visit <code>/api/setup?token=YOUR_SETUP_TOKEN</code> once in your browser — it creates the tables and the admin account.</li>' +
      '<li>Come back here and log in as <strong>admin / admin123</strong>, then change the password.</li></ol>' +
      '<div class="row"><button class="btn btn-primary" id="btn-retry-setup">Retry</button></div>' +
      '<p class="small muted">Full instructions are in the README ("Deploy on Vercel").</p></div>';
    $('#btn-retry-setup').onclick = async function () {
      await Backend.retryInit();
      render();
    };
  }

  function render() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    renderToken++;
    renderNav();
    updateModeBadge();
    var route = parseHash();
    currentRoute = route;
    var seg = route.segments;
    var app = $('#app');
    if (Backend.isUnsetup()) { viewCloudUnsetup(app); return; }
    // Cloud: completed scorecards load on demand. Match/scoring/setup
    // routes need their score present before rendering.
    if (Backend.isCloud() && seg[0] === 'match' && seg[1] && seg[1] !== 'new' && seg[1] !== 'new-standalone' &&
        seg[2] !== 'edit' && !Storage.scoreLoaded(seg[1])) {
      app.innerHTML = '<div class="empty">Loading scorecard…</div>';
      var tok = renderToken;
      Storage.ensureScore(seg[1]).then(function () { if (tok === renderToken) render(); });
      return;
    }
    var key = ScrollKeeper.routeKey(seg, route.query.tab || '');
    var preserve = ScrollKeeper.shouldPreserve(lastRouteKey, key);
    var savedY = preserve ? scrollKeeper.capture() : 0;
    function dispatch() {
      if (seg.length === 0) return viewHome(app);
      if (seg[0] === 'tournaments') return viewTournaments(app);
      if (seg[0] === 'tournament' && seg[1] === 'new') return viewTournamentForm(app, null);
      if (seg[0] === 'tournament' && seg[2] === 'edit') return viewTournamentForm(app, seg[1]);
      if (seg[0] === 'tournament' && seg[1]) return viewTournament(app, seg[1], route.query.tab || 'overview');
      if (seg[0] === 'match' && seg[1] === 'new') return viewMatchForm(app, null, route.query.tournament);
      if (seg[0] === 'match' && seg[1] === 'new-standalone') return viewStandaloneMatchForm(app);
      if (seg[0] === 'match' && seg[2] === 'edit') return viewMatchForm(app, seg[1]);
      if (seg[0] === 'match' && seg[2] === 'setup') return viewMatchSetup(app, seg[1]);
      if (seg[0] === 'match' && seg[2] === 'score') return viewScoring(app, seg[1]);
      if (seg[0] === 'match' && seg[1]) return viewMatch(app, seg[1]);
      if (seg[0] === 'login') return viewLogin(app);
      if (seg[0] === 'dashboard') return viewDashboard(app);
      if (seg[0] === 'admin' && seg[1] === 'users') return viewAdminUsers(app);
      if (seg[0] === 'admin' && seg[1] === 'settings') return viewAdminSettings(app);
      if (seg[0] === 'admin' && seg[1] === 'activity') return viewAdminActivity(app);
      if (seg[0] === 'admin' && seg[1] === 'data') return viewAdminData(app);
      app.innerHTML = '<div class="empty"><h2>Page not found</h2><p><a href="#/">Go home</a></p></div>';
    }
    try {
      dispatch();
    } catch (err) {
      app.innerHTML = '<div class="empty"><h2>Something went wrong</h2><p>' + esc(err.message) + '</p><p><a href="#/">Go home</a></p></div>';
    }
    lastRouteKey = key;
    if (preserve) scrollKeeper.restore(savedY);
    else window.scrollTo(0, 0);
  }

  /* ---------- shared components ---------- */
  function matchCard(t, m) {
    var score = Storage.loadScore(m.id);
    var liveLine = '';
    if (m.status === 'live' && score && score.innings.length) {
      var inn = score.innings[score.currentInnings] || score.innings[score.innings.length - 1];
      var s = Scoring.summary(replayInnings(t, m, inn));
      liveLine = '<div class="score-head" style="font-size:1.05rem">' + esc(teamName(t, inn.battingTeamId)) +
        ' ' + s.runs + '/' + s.wickets + ' <span class="muted">(' + s.overs + ' ov)</span></div>';
    }
    var resultLine = m.result ? '<div class="small" style="font-weight:700;color:var(--brand-dark)">' + esc(m.result.text) + '</div>' : '';
    if (m.result && m.result.mom) {
      resultLine += '<div class="small muted">🏆 MoM: ' + esc(playerName(t, m.result.mom.playerId)) + ' (' + m.result.mom.points + ' pts)</div>';
    }
    return '<div class="card"><div class="row spread"><strong><a href="#/match/' + m.id + '">' + esc(matchTitle(t, m)) + '</a>' +
      (Storage.isStandalone(m) ? ' <span class="badge badge-standalone">Standalone</span>' : '') + '</strong>' +
      (m.status === 'live' ? '<span class="badge badge-live">● LIVE</span>' : statusBadge(m.status)) + '</div>' +
      '<div class="small muted">' + esc(t.name) + (m.label && m.teamAId ? ' · ' + esc(m.label) : '') +
      ' · ' + fmtDate(m.date) + (m.venue ? ' · ' + esc(m.venue) : '') + '</div>' + liveLine + resultLine +
      '<div class="row" style="margin-top:.5rem"><a class="btn btn-sm" href="#/match/' + m.id + '">Scorecard</a>' +
      (can('match.score', { match: m, tournament: t }) && m.status !== 'completed'
        ? '<a class="btn btn-sm btn-primary" href="#/match/' + m.id + '/score">Score</a>' : '') +
      (can('match.setup', { match: m, tournament: t }) && m.status === 'upcoming'
        ? '<a class="btn btn-sm" href="#/match/' + m.id + '/setup">Setup</a>' : '') +
      '</div></div>';
  }

  function tournamentCard(t) {
    var matches = matchesOf(t.id);
    var live = matches.filter(function (m) { return m.status === 'live'; }).length;
    var myRole = Permissions.tournamentRole(user(), t);
    var roleBadge = myRole === 'co-owner' ? ' <span class="badge">Co-owner</span>'
      : (myRole === 'owner' ? ' <span class="badge">Owner (creator)</span>' : '');
    return '<div class="card"><div class="row spread"><strong><a href="#/tournament/' + t.id + '">' + esc(t.name) + '</a></strong>' +
      statusBadge(t.status) + '</div>' + roleBadge +
      '<div class="small muted">' + esc(t.format) + ' · ' + (t.teams || []).length + ' teams · ' + matches.length + ' matches' +
      (live ? ' · <span style="color:var(--live);font-weight:700">' + live + ' live</span>' : '') +
      ' · ' + esc(t.visibility) + '</div>' +
      '<div class="small muted">' + fmtDate(t.startDate) + ' → ' + fmtDate(t.endDate) + '</div>' +
      '<div class="row" style="margin-top:.5rem"><a class="btn btn-sm" href="#/tournament/' + t.id + '">Open</a>' +
      '<a class="btn btn-sm" href="#/tournament/' + t.id + '?tab=points">Points table</a></div></div>';
  }

  function pointsTableHTML(t) {
    var matches = matchesOf(t.id);
    var settings = effSettings(t, null);
    var rows = Points.computePointsTable(t.teams || [], matches, settings);
    if (!rows.length) return '<div class="empty">No teams yet. Add teams to see the points table.</div>';
    var html = '<div class="table-wrap"><table><thead><tr><th>#</th><th>Team</th><th class="num">P</th><th class="num">W</th>' +
      '<th class="num">L</th><th class="num">T</th><th class="num">NR</th><th class="num">Pts</th><th class="num">NRR</th></tr></thead><tbody>';
    rows.forEach(function (r) {
      html += '<tr><td>' + r.position + '</td><td><strong>' + esc(r.name) + '</strong></td>' +
        '<td class="num">' + r.P + '</td><td class="num">' + r.W + '</td><td class="num">' + r.L + '</td>' +
        '<td class="num">' + r.T + '</td><td class="num">' + r.NR + '</td><td class="num"><strong>' + r.Pts + '</strong></td>' +
        '<td class="num">' + (r.NRR >= 0 ? '+' : '') + r.NRR.toFixed(3) + '</td></tr>';
    });
    html += '</tbody></table></div><p class="small muted">Points: win ' + settings.pointsWin + ', tie ' + settings.pointsTie +
      ', no-result ' + settings.pointsNoResult + (settings.bonusPointEnabled ? ', bonus point on (winner RR ≥ 1.25× loser RR)' : '') +
      '. Tiebreakers: ' + esc((settings.tiebreakers || []).join(' → ')) + '. All-out innings count the full overs quota for NRR.</p>';
    return html;
  }

  /* ---------- Home / public ---------- */
  function viewHome(app) {
    var u = user();
    var tournaments = Permissions.visibleTournaments(u, Storage.loadTournaments());
    var tById = {}; tournaments.forEach(function (t) { tById[t.id] = t; });
    // Standalone matches are public and listed alongside tournament ones.
    var allMatches = Storage.loadMatches().filter(function (m) { return tById[m.tournamentId] || Storage.isStandalone(m); });
    function cardT(m) { return tById[m.tournamentId] || tLike(m); }
    var live = allMatches.filter(function (m) { return m.status === 'live'; });
    var upcoming = allMatches.filter(function (m) { return m.status === 'upcoming'; }).slice(0, 6);
    var recent = allMatches.filter(function (m) { return m.status === 'completed'; })
      .sort(function (a, b) { return String(b.updatedAt).localeCompare(String(a.updatedAt)); }).slice(0, 6);
    var ongoing = tournaments.filter(function (t) { return t.status === 'ongoing' || t.status === 'draft'; });

    var html = '<h1>Cricket tournaments &amp; live scoring</h1>' +
      '<p class="muted">Watch live matches, browse fixtures and points tables — no account needed. ' +
      (u ? 'You are logged in as <strong>' + esc(u.displayName) + '</strong>.' : 'Log in to create tournaments and score matches.') + '</p>' +
      (u ? '<div class="row" style="margin-bottom:1rem"><a class="btn btn-primary" href="#/tournament/new">+ New tournament</a>' +
        '<a class="btn" href="#/match/new-standalone">+ New standalone match</a></div>' : '');
    html += '<h2>🔴 Live now</h2>';
    html += live.length ? '<div class="grid grid-2">' + live.map(function (m) { return matchCard(cardT(m), m); }).join('') + '</div>'
      : '<div class="empty">No live matches right now. When a scorer starts a match, it appears here and updates in real time.</div>';
    html += '<h2>Tournaments</h2>';
    html += ongoing.length ? '<div class="grid grid-2">' + ongoing.map(tournamentCard).join('') + '</div>'
      : '<div class="empty"><h3>No tournaments yet</h3><p>This app starts fresh — nothing is here until a tournament is created. ' +
        (u ? 'Create the first one to get started.</p><p><a class="btn btn-primary" href="#/tournament/new">+ Create tournament</a></p>'
           : 'Log in as admin to create the first one.</p><p><a class="btn btn-primary" href="#/login">Login</a></p>') + '</div>';
    html += '<h2>Upcoming matches</h2>';
    html += upcoming.length ? '<div class="grid grid-2">' + upcoming.map(function (m) { return matchCard(cardT(m), m); }).join('') + '</div>'
      : '<div class="empty">No upcoming matches scheduled.</div>';
    html += '<h2>Recent results</h2>';
    html += recent.length ? '<div class="grid grid-2">' + recent.map(function (m) { return matchCard(cardT(m), m); }).join('') + '</div>'
      : '<div class="empty">No completed matches yet.</div>';
    app.innerHTML = html;
    if (Backend.isCloud()) return; // cloud polling re-renders on remote changes
    // Live home refresh: re-render if any live score changes
    var snapshot = JSON.stringify(live.map(function (m) { var s = Storage.loadScore(m.id); return s ? s.updatedAt : ''; }));
    pollTimer = setInterval(function () {
      if ($('#modal-backdrop')) return; // never refresh under an open modal
      var now = JSON.stringify(Storage.loadMatches().filter(function (m) { return m.status === 'live'; })
        .map(function (m) { var s = Storage.loadScore(m.id); return s ? s.updatedAt : ''; }));
      if (now !== snapshot) render();
    }, 3000);
  }

  function viewTournaments(app) {
    var u = user();
    var tournaments = Permissions.visibleTournaments(u, Storage.loadTournaments());
    var html = '<div class="row spread"><h1>Tournaments</h1>' +
      (can('tournament.create') ? '<a class="btn btn-primary" href="#/tournament/new">+ New tournament</a>' : '') + '</div>';
    html += tournaments.length ? '<div class="grid grid-2">' + tournaments.map(tournamentCard).join('') + '</div>'
      : '<div class="empty"><h3>No tournaments yet</h3><p>' + (u ? 'Create the first one to get started.' : 'Log in as admin to create the first one.') + '</p>' +
        (u ? '<p><a class="btn btn-primary" href="#/tournament/new">+ Create tournament</a></p>' : '<p><a class="btn btn-primary" href="#/login">Login</a></p>') + '</div>';
    app.innerHTML = html;
  }

  /* ---------- Tournament detail ---------- */
  function viewTournament(app, id, tab) {
    var t = Storage.getTournament(id);
    if (!t || !can('tournament.view', { tournament: t })) {
      app.innerHTML = '<div class="empty"><h2>Tournament not found</h2><p>It may be private or no longer exist.</p><p><a href="#/tournaments">All tournaments</a></p></div>';
      return;
    }
    var matches = matchesOf(t.id);
    var settings = effSettings(t, null);
    var tabs = [['overview', 'Overview'], ['fixtures', 'Fixtures'], ['points', 'Points Table'],
      ['stats', 'Stats'], ['teams', 'Teams & Players'], ['settings', 'Settings'], ['assignments', 'Assignments']];
    var html = '<div class="row spread"><h1>' + esc(t.name) + '</h1>' + statusBadge(t.status) + '</div>' +
      '<p class="muted small">' + esc(t.format) + ' · ' + settings.oversPerInnings + ' overs · squad ' + settings.squadSize +
      ' · ' + ballTypeIcon(settings.ballType) + ' ' + esc(settings.ballType) + ' ball · ' + esc(t.visibility) +
      ' · Your role: ' + esc(Permissions.roleLabel(user(), t)) + ' · Owner: ' + esc(userName(t.ownerId)) + '</p>' +
      '<div class="tabs no-print">' + tabs.map(function (x) {
        return '<a href="#/tournament/' + t.id + '?tab=' + x[0] + '" class="' + (tab === x[0] ? 'active' : '') + '">' + x[1] + '</a>';
      }).join('') + '</div><div id="tab-body"></div>';
    app.innerHTML = html;
    var body = $('#tab-body');
    if (tab === 'fixtures') return tabFixtures(body, t, matches);
    if (tab === 'points') { body.innerHTML = '<div class="card"><h2>Points table</h2>' + pointsTableHTML(t) + '</div>'; return; }
    if (tab === 'stats') return tabStats(body, t);
    if (tab === 'teams') return tabTeams(body, t);
    if (tab === 'settings') return tabTournamentSettings(body, t);
    if (tab === 'assignments') return tabAssignments(body, t);
    // Overview
    var live = matches.filter(function (m) { return m.status === 'live'; });
    var next = matches.filter(function (m) { return m.status === 'upcoming'; }).slice(0, 4);
    var done = matches.filter(function (m) { return m.status === 'completed'; }).slice(-4).reverse();
    var oh = '';
    if (can('tournament.edit', { tournament: t })) {
      oh += '<div class="card no-print"><h3>Organizer actions</h3><div class="row">' +
        '<a class="btn btn-sm" href="#/tournament/' + t.id + '/edit">Edit tournament</a>' +
        '<a class="btn btn-sm" href="#/match/new?tournament=' + t.id + '">+ New match</a>' +
        '<button class="btn btn-sm" id="btn-clone">Clone settings…</button>' +
        (can('tournament.export', { tournament: t }) ? '<button class="btn btn-sm" id="btn-export-t">Export tournament JSON</button>' : '') +
        (can('tournament.delete', { tournament: t }) ? '<button class="btn btn-sm btn-danger" id="btn-delete-t">Delete tournament</button>' : '') +
        '</div><label for="status-select">Tournament status</label><div class="row">' +
        '<select id="status-select" style="width:auto">' + ['draft', 'ongoing', 'completed', 'archived'].map(function (s) {
          return '<option value="' + s + '"' + (t.status === s ? ' selected' : '') + '>' + s + '</option>';
        }).join('') + '</select><button class="btn btn-sm btn-primary" id="btn-status">Update status</button></div></div>';
    }
    oh += '<h2>Live</h2>' + (live.length ? live.map(function (m) { return matchCard(t, m); }).join('') : '<div class="empty">No live matches in this tournament.</div>');
    oh += '<h2>Next matches</h2>' + (next.length ? next.map(function (m) { return matchCard(t, m); }).join('') : '<div class="empty">No upcoming matches. Generate fixtures or add a match.</div>');
    oh += '<h2>Latest results</h2>' + (done.length ? done.map(function (m) { return matchCard(t, m); }).join('') : '<div class="empty">No completed matches yet.</div>');
    oh += '<div class="card"><h2>Points table</h2>' + pointsTableHTML(t) + '</div>';
    body.innerHTML = oh;
    var bs = $('#btn-status');
    if (bs) bs.onclick = async function () {
      if (!can('tournament.edit', { tournament: t })) return toast('Not allowed.', 'error');
      t.status = $('#status-select').value;
      var res = await Storage.saveTournament(t);
      if (saveFailed(res)) return;
      Storage.logActivity(user().id, 'tournament.status', t.name + ' -> ' + t.status);
      toast('Status updated.'); render();
    };
    var be = $('#btn-export-t');
    if (be) be.onclick = async function () {
      if (!can('tournament.export', { tournament: t })) return toast('Not allowed.', 'error');
      try {
        downloadJSON('tournament-' + t.id + '.json', await Storage.exportTournament(t.id));
        toast('Tournament exported.');
      } catch (e) { toast(e.message || 'Export failed.', 'error'); }
    };
    var bc = $('#btn-clone');
    if (bc) bc.onclick = function () { cloneTournamentModal(t); };
    var bdt = $('#btn-delete-t');
    if (bdt) bdt.onclick = function () { deleteTournamentFlow(t); };
  }

  function cloneTournamentModal(t) {
    openModal('<h3>Clone tournament settings</h3>' +
      '<label for="clone-name">New tournament name</label><input type="text" id="clone-name" value="' + esc(t.name + ' (copy)') + '">' +
      '<label class="check-line" style="margin-top:.8rem"><input type="checkbox" id="clone-teams"> Also copy teams &amp; players</label>' +
      '<div class="row" style="justify-content:flex-end;margin-top:1rem"><button class="btn" id="clone-cancel">Cancel</button>' +
      '<button class="btn btn-primary" id="clone-ok">Clone</button></div>');
    $('#clone-cancel').onclick = closeModal;
    $('#clone-ok').onclick = async function () {
      if (!can('tournament.edit', { tournament: t }) || !can('tournament.create')) return toast('Not allowed.', 'error');
      var copyTeams = $('#clone-teams').checked;
      var nt = { id: Storage.uid('t'), name: $('#clone-name').value.trim() || (t.name + ' (copy)'),
        format: t.format, visibility: t.visibility, status: 'draft', ownerId: user().id,
        settings: JSON.parse(JSON.stringify(t.settings || {})), teams: [], players: [], assignments: [],
        startDate: t.startDate, endDate: t.endDate, createdAt: Storage.nowISO(), updatedAt: Storage.nowISO() };
      if (copyTeams) {
        var idMap = {};
        nt.teams = (t.teams || []).map(function (team) { var nid = Storage.uid('team'); idMap[team.id] = nid; return { id: nid, name: team.name }; });
        nt.players = (t.players || []).map(function (p) { return { id: Storage.uid('p'), name: p.name, teamId: idMap[p.teamId], role: p.role }; });
      }
      var res = await Storage.saveTournament(nt);
      if (saveFailed(res)) return;
      Storage.logActivity(user().id, 'tournament.clone', 'Cloned ' + t.name + ' -> ' + nt.name);
      closeModal(); toast('Tournament cloned.'); navigate('#/tournament/' + nt.id);
    };
  }

  function tabStats(body, t) {
    var matches = matchesOf(t.id);
    // Cloud: completed scorecards load on demand — fetch them first.
    var missing = matches.filter(function (m) { return m.status === 'completed' && !Storage.scoreLoaded(m.id); });
    if (missing.length) {
      body.innerHTML = '<div class="empty">Loading stats…</div>';
      var tok = renderToken;
      Storage.ensureScores(missing.map(function (m) { return m.id; }))
        .then(function () { if (tok === renderToken) render(); });
      return;
    }
    var scores = {};
    matches.forEach(function (m) { var s = Storage.loadScore(m.id); if (s) scores[m.id] = s; });
    var stats = Stats.computeTournamentStats(t, matches, scores, { globalSettings: Storage.loadSettings() });
    var html = '<h2>Stats</h2>';
    if (!stats.completedMatches) {
      body.innerHTML = html + '<div class="empty">Stats appear after the first completed match.</div>';
      return;
    }
    function num(v, digits) { return v == null ? '—' : Number(v).toFixed(digits == null ? 2 : digits); }
    var mr = stats.leaders.mostRuns, mw = stats.leaders.mostWickets;
    html += '<div class="grid grid-2">' +
      '<div class="card"><h3>🟠 Orange Cap — most runs</h3>' +
      (mr ? '<p><strong>' + esc(mr.name) + '</strong> (' + esc(mr.teamName || '—') + ') — ' + mr.runs + ' runs in ' + mr.inns + ' innings</p>'
          : '<p class="muted">No runs scored yet.</p>') + '</div>' +
      '<div class="card"><h3>🟣 Purple Cap — most wickets</h3>' +
      (mw ? '<p><strong>' + esc(mw.name) + '</strong> (' + esc(mw.teamName || '—') + ') — ' + mw.wkts + ' wickets in ' + mw.inns + ' innings</p>'
          : '<p class="muted">No wickets taken yet.</p>') + '</div></div>';

    html += '<div class="card"><h3>Batting</h3>';
    if (!stats.batting.length) html += '<div class="empty">No batting yet.</div>';
    else {
      html += '<div class="table-wrap"><table><thead><tr><th>Player</th><th>Team</th><th class="num">Mat</th><th class="num">Inns</th><th class="num">NO</th><th class="num">Runs</th><th class="num">HS</th><th class="num">Ave</th><th class="num">BF</th><th class="num">SR</th><th class="num">100s</th><th class="num">50s</th><th class="num">4s</th><th class="num">6s</th></tr></thead><tbody>' +
        stats.batting.map(function (r) {
          return '<tr><td>' + esc(r.name) + (mr && r.playerId === mr.playerId ? ' 🟠' : '') + '</td><td>' + esc(r.teamName || '—') + '</td>' +
            '<td class="num">' + r.mat + '</td><td class="num">' + r.inns + '</td><td class="num">' + r.no + '</td>' +
            '<td class="num"><strong>' + r.runs + '</strong></td><td class="num">' + r.hs + (r.hsNotOut ? '*' : '') + '</td>' +
            '<td class="num">' + num(r.ave) + '</td><td class="num">' + r.bf + '</td><td class="num">' + num(r.sr, 1) + '</td>' +
            '<td class="num">' + r.hundreds + '</td><td class="num">' + r.fifties + '</td><td class="num">' + r.fours + '</td><td class="num">' + r.sixes + '</td></tr>';
        }).join('') + '</tbody></table></div>';
    }
    html += '</div><div class="card"><h3>Bowling</h3>';
    if (!stats.bowling.length) html += '<div class="empty">No bowling yet.</div>';
    else {
      html += '<div class="table-wrap"><table><thead><tr><th>Player</th><th>Team</th><th class="num">Mat</th><th class="num">Inns</th><th class="num">Overs</th><th class="num">Mdns</th><th class="num">Runs</th><th class="num">Wkts</th><th class="num">BBI</th><th class="num">Ave</th><th class="num">Econ</th><th class="num">SR</th></tr></thead><tbody>' +
        stats.bowling.map(function (r) {
          return '<tr><td>' + esc(r.name) + (mw && r.playerId === mw.playerId ? ' 🟣' : '') + '</td><td>' + esc(r.teamName || '—') + '</td>' +
            '<td class="num">' + r.mat + '</td><td class="num">' + r.inns + '</td><td class="num">' + r.overs + '</td>' +
            '<td class="num">' + r.maidens + '</td><td class="num">' + r.runs + '</td><td class="num"><strong>' + r.wkts + '</strong></td>' +
            '<td class="num">' + esc(r.bbi || '—') + '</td><td class="num">' + num(r.ave) + '</td><td class="num">' + num(r.econ) + '</td><td class="num">' + num(r.sr, 1) + '</td></tr>';
        }).join('') + '</tbody></table></div>';
    }
    html += '</div>';
    if (stats.fielding.length) {
      html += '<div class="card"><h3>Fielding</h3><div class="table-wrap"><table><thead><tr><th>Player</th><th>Team</th><th class="num">Catches</th><th class="num">Stumpings</th><th class="num">Run-outs</th><th class="num">Total</th></tr></thead><tbody>' +
        stats.fielding.map(function (r) {
          return '<tr><td>' + esc(r.name) + '</td><td>' + esc(r.teamName || '—') + '</td><td class="num">' + r.catches + '</td>' +
            '<td class="num">' + r.stumpings + '</td><td class="num">' + r.runouts + '</td><td class="num"><strong>' + r.total + '</strong></td></tr>';
        }).join('') + '</tbody></table></div></div>';
    }
    html += '<div class="card"><h3>🏆 Man of the Match awards</h3>';
    if (!stats.momAwards.length) html += '<div class="empty">No Man of the Match awards yet.</div>';
    else {
      html += '<div class="table-wrap"><table><thead><tr><th>Match</th><th>Date</th><th>Player</th><th class="num">Points</th><th></th></tr></thead><tbody>' +
        stats.momAwards.map(function (a) {
          var m = matches.filter(function (x) { return x.id === a.matchId; })[0];
          return '<tr><td><a href="#/match/' + a.matchId + '">' + esc(m ? matchTitle(t, m) : a.matchId) + '</a></td>' +
            '<td>' + fmtDate(m && m.date) + '</td><td><strong>' + esc(playerName(t, a.playerId)) + '</strong></td>' +
            '<td class="num">' + a.points + '</td><td>' + (a.auto ? '<span class="badge">auto</span>' : '<span class="badge">organizer pick</span>') + '</td></tr>';
        }).join('') + '</tbody></table></div>';
    }
    html += '</div>';
    body.innerHTML = html;
  }

  function tabFixtures(body, t, matches) {
    var canGen = can('fixtures.generate', { tournament: t });
    var html = '<div class="row spread"><h2>Fixtures</h2>' +
      (can('match.create', { tournament: t }) ? '<a class="btn btn-sm btn-primary no-print" href="#/match/new?tournament=' + t.id + '">+ Add match</a>' : '') + '</div>';
    if (canGen) {
      html += '<div class="card no-print"><h3>Generate fixtures</h3><div class="row">' +
        '<button class="btn btn-sm" id="gen-rr">Round-robin (all pairs)</button>' +
        '<button class="btn btn-sm" id="gen-ko">Knockout bracket (SF + Final, TBD)</button></div>' +
        '<p class="small muted">Round-robin adds only missing pairings. Knockout adds TBD semi-finals and a final you fill in by editing each match.</p></div>';
    }
    if (!matches.length) html += '<div class="empty">No fixtures yet. ' + (canGen ? 'Generate a round-robin or add matches manually.' : '') + '</div>';
    else {
      html += '<div class="card"><div class="table-wrap"><table><thead><tr><th>Match</th><th>Date</th><th>Venue</th><th>Status</th><th>Result</th><th class="no-print"></th></tr></thead><tbody>';
      matches.forEach(function (m) {
        html += '<tr><td><a href="#/match/' + m.id + '">' + esc(matchTitle(t, m)) + '</a>' +
          (m.label && m.teamAId ? '<div class="small muted">' + esc(m.label) + '</div>' : '') + '</td>' +
          '<td>' + fmtDate(m.date) + '</td><td>' + esc(m.venue || '—') + '</td>' +
          '<td>' + (m.status === 'live' ? '<span class="badge badge-live">● LIVE</span>' : statusBadge(m.status)) + '</td>' +
          '<td>' + esc(m.result ? m.result.text : '—') + '</td>' +
          '<td class="no-print"><div class="row">' +
          (can('match.setup', { match: m, tournament: t }) && m.status === 'upcoming' ? '<a class="btn btn-sm" href="#/match/' + m.id + '/setup">Setup</a>' : '') +
          (can('match.score', { match: m, tournament: t }) && m.status !== 'completed' ? '<a class="btn btn-sm btn-primary" href="#/match/' + m.id + '/score">Score</a>' : '') +
          (can('match.edit', { match: m, tournament: t }) ? '<a class="btn btn-sm" href="#/match/' + m.id + '/edit">Edit</a>' : '') +
          (can('score.reset', { match: m, tournament: t }) && Storage.hasScore(m.id) ? '<button class="btn btn-sm" data-reset-score="' + m.id + '">Reset score</button>' : '') +
          (can('match.delete', { match: m, tournament: t }) ? '<button class="btn btn-sm btn-danger" data-del-match="' + m.id + '">Delete match</button>' : '') +
          '</div></td></tr>';
      });
      html += '</tbody></table></div></div>';
    }
    body.innerHTML = html;
    $all('[data-del-match]', body).forEach(function (btn) {
      btn.onclick = function () {
        var m = Storage.getMatch(btn.getAttribute('data-del-match'));
        if (m) deleteMatchFlow(t, m);
      };
    });
    $all('[data-reset-score]', body).forEach(function (btn) {
      btn.onclick = function () {
        var m = Storage.getMatch(btn.getAttribute('data-reset-score'));
        if (m) resetScoreFlow(t, m);
      };
    });
    var rr = $('#gen-rr');
    if (rr) rr.onclick = async function () {
      if ((t.teams || []).length < 2) return toast('Add at least 2 teams first.', 'error');
      var existing = {};
      matchesOf(t.id).forEach(function (m) { if (m.teamAId && m.teamBId) existing[[m.teamAId, m.teamBId].sort().join('|')] = 1; });
      var toAdd = [];
      Storage.roundRobinPairs(t.teams.map(function (x) { return x.id; })).forEach(function (pairs, ri) {
        pairs.forEach(function (pair) {
          var key = pair.slice().sort().join('|');
          if (existing[key]) return;
          existing[key] = 1;
          toAdd.push({ id: Storage.uid('m'), tournamentId: t.id, teamAId: pair[0], teamBId: pair[1],
            label: 'Round ' + (ri + 1), venue: '', date: t.startDate || '', overs: null, status: 'upcoming',
            toss: { winnerTeamId: null, decision: null }, playingXI: {}, battingFirstTeamId: null,
            scorers: [], settings: {}, result: null, createdAt: Storage.nowISO(), updatedAt: Storage.nowISO() });
        });
      });
      for (var i = 0; i < toAdd.length; i++) {
        var res = await Storage.saveMatch(toAdd[i]);
        if (saveFailed(res)) return;
      }
      Storage.logActivity(user().id, 'fixtures.roundRobin', t.name + ': added ' + toAdd.length + ' matches');
      toast(toAdd.length ? ('Added ' + toAdd.length + ' round-robin matches.') : 'All pairings already exist.');
      render();
    };
    var ko = $('#gen-ko');
    if (ko) ko.onclick = async function () {
      var labels = ['Semi-final 1 (1st vs 4th)', 'Semi-final 2 (2nd vs 3rd)', 'Final (Winner SF1 vs Winner SF2)'];
      for (var i = 0; i < labels.length; i++) {
        var res = await Storage.saveMatch({ id: Storage.uid('m'), tournamentId: t.id, teamAId: null, teamBId: null,
          label: labels[i], venue: '', date: t.endDate || '', overs: null, status: 'upcoming',
          toss: { winnerTeamId: null, decision: null }, playingXI: {}, battingFirstTeamId: null,
          scorers: [], settings: {}, result: null, createdAt: Storage.nowISO(), updatedAt: Storage.nowISO() });
        if (saveFailed(res)) return;
      }
      Storage.logActivity(user().id, 'fixtures.knockout', t.name + ': added SF + Final TBD matches');
      toast('Knockout bracket added. Edit each match to fill in teams.'); render();
    };
  }

  function tabTeams(body, t) {
    var canManage = can('team.manage', { tournament: t });
    var settings = effSettings(t, null);
    var html = '<h2>Teams &amp; players</h2><p class="small muted">Squad size limit: ' + settings.squadSize + ' per team (from settings).</p>';
    if (canManage) {
      html += '<div class="card no-print"><h3>Add team</h3><form id="team-form"><div class="row">' +
        '<input type="text" id="team-name" placeholder="Team name" required style="flex:1">' +
        '<button class="btn btn-primary" type="submit">Add team</button></div></form></div>';
    }
    if (canManage && (t.teams || []).length) {
      html += '<div class="card no-print"><h3>Add multiple players</h3>' +
        '<p class="small muted">Paste player names separated by commas or new lines — they are added all at once. ' +
        'Bulk-added players are set as <strong>All-rounder</strong>; edit individual roles later. ' +
        'Prefer one by one? Use the Add player form under each team.</p>' +
        '<form id="bulk-form"><div class="form-grid"><div><label for="bulk-team">Team</label><select id="bulk-team">' +
        (t.teams || []).map(function (team) { return '<option value="' + team.id + '">' + esc(team.name) + '</option>'; }).join('') +
        '</select></div></div>' +
        '<label for="bulk-names">Player names (comma or new line separated)</label>' +
        '<textarea id="bulk-names" rows="4" placeholder="Rahim, Karim, Jamal&#10;Sakib, Tamim"></textarea>' +
        '<button class="btn btn-primary" type="submit" style="margin-top:.6rem">Add players</button></form></div>';
    }
    if (!(t.teams || []).length) html += '<div class="empty">No teams yet.</div>';
    (t.teams || []).forEach(function (team) {
      var players = (t.players || []).filter(function (p) { return p.teamId === team.id; });
      html += '<div class="card"><div class="row spread"><h3>' + esc(team.name) + ' <span class="badge">' + players.length + '/' + settings.squadSize + '</span></h3>' +
        (canManage ? '<div class="row no-print"><button class="btn btn-sm" data-rename-team="' + team.id + '">Rename</button>' +
          '<button class="btn btn-sm btn-danger" data-del-team="' + team.id + '">Delete team</button></div>' : '') + '</div>';
      if (!players.length) html += '<div class="empty">No players in this team yet.</div>';
      else {
        html += '<div class="table-wrap"><table><thead><tr><th>Player</th><th>Role</th><th class="no-print"></th></tr></thead><tbody>';
        players.forEach(function (p) {
          html += '<tr><td>' + esc(p.name) + '</td><td>' + esc(p.role || 'Player') + '</td>' +
            '<td class="no-print">' + (canManage
              ? '<button class="btn btn-sm" data-edit-player="' + p.id + '">Edit</button> <button class="btn btn-sm btn-danger" data-del-player="' + p.id + '">Remove</button>' : '') + '</td></tr>';
        });
        html += '</tbody></table></div>';
      }
      if (canManage) {
        html += '<form class="player-form no-print" data-team="' + team.id + '"><div class="row" style="margin-top:.6rem">' +
          '<input type="text" name="pname" placeholder="Player name" required style="flex:2">' +
          '<select name="prole" style="flex:1;width:auto"><option>Batter</option><option>Bowler</option><option>All-rounder</option><option>Wicket-keeper</option><option>Player</option></select>' +
          '<button class="btn btn-sm btn-primary" type="submit">Add player</button></div></form>';
      }
      html += '</div>';
    });
    body.innerHTML = html;
    var tf = $('#team-form');
    if (tf) tf.onsubmit = async function (e) {
      e.preventDefault();
      if (!canManage) return toast('Not allowed.', 'error');
      var name = $('#team-name').value.trim(); if (!name) return;
      t.teams.push({ id: Storage.uid('team'), name: name });
      var res = await Storage.saveTournament(t);
      if (saveFailed(res)) return;
      Storage.logActivity(user().id, 'team.add', t.name + ': ' + name);
      toast('Team added.'); render();
    };
    var bulkForm = $('#bulk-form');
    if (bulkForm) bulkForm.onsubmit = async function (e) {
      e.preventDefault();
      if (!canManage) return toast('Not allowed.', 'error');
      var teamId = $('#bulk-team').value;
      var report = Storage.bulkAddPlayers(t, teamId, $('#bulk-names').value, settings.squadSize);
      if (!report.added.length && !report.notAdded.length && !report.duplicatesSkipped) {
        return toast('No names found — paste names separated by commas or new lines.', 'error');
      }
      if (report.added.length) {
        var res = await Storage.saveTournament(t);
        if (saveFailed(res)) return;
        Storage.logActivity(user().id, 'player.bulkAdd', t.name + ': added ' + report.added.length +
          ' player(s) to ' + teamName(t, teamId));
      }
      var msg = 'Added ' + report.added.length + ' player' + (report.added.length === 1 ? '' : 's') + '.';
      if (report.duplicatesSkipped) msg += ' ' + report.duplicatesSkipped + ' duplicate' + (report.duplicatesSkipped === 1 ? '' : 's') + ' skipped.';
      if (report.notAdded.length) msg += ' ' + report.notAdded.length + ' not added — squad full (max ' + settings.squadSize + '): ' + report.notAdded.join(', ') + '.';
      toast(msg, report.added.length ? undefined : 'error');
      render();
    };
    $all('.player-form', body).forEach(function (form) {
      form.onsubmit = async function (e) {
        e.preventDefault();
        if (!canManage) return toast('Not allowed.', 'error');
        var teamId = form.getAttribute('data-team');
        var count = (t.players || []).filter(function (p) { return p.teamId === teamId; }).length;
        if (count >= settings.squadSize) return toast('Squad is full (' + settings.squadSize + '). Increase squad size in Settings to add more.', 'error');
        var name = form.pname.value.trim(); if (!name) return;
        t.players.push({ id: Storage.uid('p'), name: name, teamId: teamId, role: form.prole.value });
        var res = await Storage.saveTournament(t);
        if (saveFailed(res)) return;
        Storage.logActivity(user().id, 'player.add', t.name + ': ' + name);
        toast('Player added.'); render();
      };
    });
    $all('[data-del-team]', body).forEach(function (btn) {
      btn.onclick = function () {
        var team = t.teams.filter(function (x) { return x.id === btn.getAttribute('data-del-team'); })[0];
        confirmModal('Delete team?', 'Delete "' + team.name + '" and its players?', 'Delete', async function () {
          if (!canManage) return toast('Not allowed.', 'error');
          t.teams = t.teams.filter(function (x) { return x.id !== team.id; });
          t.players = t.players.filter(function (p) { return p.teamId !== team.id; });
          var res = await Storage.saveTournament(t);
          if (saveFailed(res)) return;
          toast('Team deleted.'); render();
        });
      };
    });
    $all('[data-rename-team]', body).forEach(function (btn) {
      btn.onclick = function () {
        var team = t.teams.filter(function (x) { return x.id === btn.getAttribute('data-rename-team'); })[0];
        openModal('<h3>Rename team</h3><label for="rn-name">Team name</label><input type="text" id="rn-name" value="' + esc(team.name) + '">' +
          '<div class="row" style="justify-content:flex-end;margin-top:1rem"><button class="btn" id="rn-cancel">Cancel</button><button class="btn btn-primary" id="rn-ok">Save</button></div>');
        $('#rn-cancel').onclick = closeModal;
        $('#rn-ok').onclick = async function () {
          team.name = $('#rn-name').value.trim() || team.name;
          var res = await Storage.saveTournament(t);
          if (saveFailed(res)) return;
          closeModal(); toast('Team renamed.'); render();
        };
      };
    });
    $all('[data-edit-player]', body).forEach(function (btn) {
      btn.onclick = function () {
        var p = t.players.filter(function (x) { return x.id === btn.getAttribute('data-edit-player'); })[0];
        openModal('<h3>Edit player</h3><label for="ep-name">Name</label><input type="text" id="ep-name" value="' + esc(p.name) + '">' +
          '<label for="ep-role">Role</label><select id="ep-role">' + ['Batter', 'Bowler', 'All-rounder', 'Wicket-keeper', 'Player'].map(function (r) {
            return '<option' + (p.role === r ? ' selected' : '') + '>' + r + '</option>';
          }).join('') + '</select>' +
          '<label for="ep-team">Team</label><select id="ep-team">' + t.teams.map(function (team) {
            return '<option value="' + team.id + '"' + (p.teamId === team.id ? ' selected' : '') + '>' + esc(team.name) + '</option>';
          }).join('') + '</select>' +
          '<div class="row" style="justify-content:flex-end;margin-top:1rem"><button class="btn" id="ep-cancel">Cancel</button><button class="btn btn-primary" id="ep-ok">Save</button></div>');
        $('#ep-cancel').onclick = closeModal;
        $('#ep-ok').onclick = async function () {
          var newTeam = $('#ep-team').value;
          if (newTeam !== p.teamId) {
            var count = t.players.filter(function (x) { return x.teamId === newTeam; }).length;
            if (count >= settings.squadSize) return toast('Target squad is full.', 'error');
          }
          p.name = $('#ep-name').value.trim() || p.name; p.role = $('#ep-role').value; p.teamId = newTeam;
          var res = await Storage.saveTournament(t);
          if (saveFailed(res)) return;
          closeModal(); toast('Player updated.'); render();
        };
      };
    });
    $all('[data-del-player]', body).forEach(function (btn) {
      btn.onclick = function () {
        var p = t.players.filter(function (x) { return x.id === btn.getAttribute('data-del-player'); })[0];
        confirmModal('Remove player?', 'Remove "' + p.name + '" from the squad?', 'Remove', async function () {
          if (!canManage) return toast('Not allowed.', 'error');
          t.players = t.players.filter(function (x) { return x.id !== p.id; });
          var res = await Storage.saveTournament(t);
          if (saveFailed(res)) return;
          toast('Player removed.'); render();
        });
      };
    });
  }

  /* Settings editor — shared by global / tournament / match scopes.
   * scope: 'global' | 'tournament' | 'match'. Shows source badge per value;
   * "Set" writes an override at this scope, "Reset" clears it (inherit). */
  function settingsEditorHTML(scope, t, m) {
    var res = resolved(t, m);
    var overrides = scope === 'global' ? Storage.loadSettings() : (scope === 'tournament' ? (t.settings || {}) : (m.settings || {}));
    var defs = Settings.SETTING_DEFS.filter(function (d) {
      return scope !== 'match' || Settings.MATCH_ALLOWED.indexOf(d.key) !== -1;
    });
    var html = '';
    defs.forEach(function (def) {
      var hasOverride = Object.prototype.hasOwnProperty.call(overrides, def.key);
      var effVal = res.values[def.key];
      var inputVal = hasOverride ? overrides[def.key] : effVal;
      var input = '';
      if (def.type === 'checkbox') {
        input = '<select id="set-' + def.key + '" style="width:auto"><option value="true"' + (inputVal ? ' selected' : '') + '>Enabled</option><option value="false"' + (!inputVal ? ' selected' : '') + '>Disabled</option></select>';
      } else if (def.type === 'select') {
        input = '<select id="set-' + def.key + '" style="width:auto">' + def.options.map(function (o) {
          return '<option value="' + o + '"' + (inputVal === o ? ' selected' : '') + '>' + o + '</option>';
        }).join('') + '</select>';
      } else if (def.type === 'extras') {
        var ex = inputVal || {};
        input = ['byes', 'legByes', 'overthrows'].map(function (k) {
          return '<label class="check-line"><input type="checkbox" id="set-extras-' + k + '"' + (ex[k] ? ' checked' : '') + '> ' + k + '</label>';
        }).join(' ');
      } else if (def.type === 'tiebreakers') {
        input = '<input type="text" id="set-' + def.key + '" value="' + esc((inputVal || []).join(', ')) + '" style="max-width:320px">';
      } else {
        input = '<input type="number" id="set-' + def.key + '" value="' + (inputVal == null ? '' : inputVal) + '" placeholder="' + (def.type === 'numberOrNull' ? 'inherit' : '') + '" style="max-width:160px">';
      }
      html += '<div class="setting-row"><div class="setting-head"><strong>' + esc(def.label) + '</strong>' +
        '<span class="badge badge-src-' + res.sources[def.key] + '">' + esc(res.sources[def.key]) + '</span>' +
        (hasOverride && scope !== 'global' ? '<span class="badge badge-src-' + scope + '">override set</span>' : '') + '</div>' +
        (def.help ? '<div class="small muted">' + esc(def.help) + '</div>' : '') +
        '<div class="row" style="margin-top:.35rem">' + input +
        '<button class="btn btn-sm btn-primary" data-set-key="' + def.key + '">Set</button>' +
        (scope !== 'global' && hasOverride ? '<button class="btn btn-sm" data-reset-key="' + def.key + '">Reset to global</button>' : '') +
        (scope === 'global' ? '<button class="btn btn-sm" data-reset-key="' + def.key + '">Restore default</button>' : '') +
        '</div></div>';
    });
    return html;
  }
  function wireSettingsEditor(root, scope, t, m, canEdit) {
    if (!canEdit) return;
    $all('[data-set-key]', root).forEach(function (btn) {
      btn.onclick = async function () {
        var key = btn.getAttribute('data-set-key');
        var def = Settings.SETTING_DEFS.filter(function (d) { return d.key === key; })[0];
        var value;
        if (def.type === 'extras') {
          value = { byes: $('#set-extras-byes').checked, legByes: $('#set-extras-legByes').checked, overthrows: $('#set-extras-overthrows').checked };
        } else if (def.type === 'checkbox') {
          value = $('#set-' + key).value === 'true';
        } else {
          var parsed = Settings.parseValue(def, $('#set-' + key).value);
          if (!parsed.ok) return toast(parsed.error, 'error');
          value = parsed.value;
        }
        var res;
        if (scope === 'global') {
          if (!can('settings.global')) return toast('Admin only.', 'error');
          var g = Storage.loadSettings(); g[key] = value; res = await Storage.saveSettings(g);
          if (saveFailed(res)) return;
          Storage.logActivity(user().id, 'settings.global', key + ' = ' + JSON.stringify(value));
        } else if (scope === 'tournament') {
          if (!can('tournament.settings', { tournament: t })) return toast('Not allowed.', 'error');
          t.settings = t.settings || {}; t.settings[key] = value; res = await Storage.saveTournament(t);
          if (saveFailed(res)) return;
          Storage.logActivity(user().id, 'settings.tournament', t.name + ': ' + key + ' = ' + JSON.stringify(value));
        } else {
          if (!can('match.edit', { match: m, tournament: t })) return toast('Not allowed.', 'error');
          m.settings = m.settings || {}; m.settings[key] = value; res = await Storage.saveMatch(m);
          if (saveFailed(res)) return;
          Storage.logActivity(user().id, 'settings.match', matchTitle(t, m) + ': ' + key + ' = ' + JSON.stringify(value));
        }
        toast('Setting saved.'); render();
      };
    });
    $all('[data-reset-key]', root).forEach(function (btn) {
      btn.onclick = async function () {
        var key = btn.getAttribute('data-reset-key');
        var res;
        if (scope === 'global') {
          var g = Storage.loadSettings(); g[key] = JSON.parse(JSON.stringify(Settings.DEFAULT_SETTINGS[key])); res = await Storage.saveSettings(g);
        } else if (scope === 'tournament') { delete (t.settings || {})[key]; res = await Storage.saveTournament(t); }
        else { delete (m.settings || {})[key]; res = await Storage.saveMatch(m); }
        if (saveFailed(res)) return;
        toast('Reset.'); render();
      };
    });
  }

  function tabTournamentSettings(body, t) {
    var canEdit = can('tournament.settings', { tournament: t });
    var html = '<div class="card"><h2>Tournament settings</h2>' +
      '<p class="small muted">Values inherit Global → Tournament → Match. Badges show where each effective value comes from. ' +
      (canEdit ? 'Use Set to override at tournament level, Reset to go back to the global value.' : 'Only the owner, co-owners, co-organizers, or an admin can change these.') + '</p>' +
      settingsEditorHTML('tournament', t, null) + '</div>';
    if (can('tournament.delete', { tournament: t })) {
      var ms = matchesOf(t.id);
      var scoreCount = ms.filter(function (m) { return Storage.hasScore(m.id); }).length;
      html += '<div class="card card-danger"><h2>Danger zone</h2>' +
        '<p class="small muted">Deleting this tournament permanently removes it, its ' + ms.length +
        ' match(es), and ' + scoreCount + ' score record(s). This cannot be undone. ' +
        'Export the tournament JSON first if you might need it later.</p>' +
        '<button class="btn btn-danger" id="btn-delete-t-settings">Delete tournament</button></div>';
    }
    body.innerHTML = html;
    wireSettingsEditor(body, 'tournament', t, null, canEdit);
    var bd = $('#btn-delete-t-settings');
    if (bd) bd.onclick = function () { deleteTournamentFlow(t); };
  }

  function tabAssignments(body, t) {
    var me = user();
    var canAssign = can('tournament.assign', { tournament: t });
    var ownerLevel = Permissions.isOwnerLevel(me, t);
    var users = Storage.loadUsers();
    function roleOptions(selected) {
      var roles = ownerLevel ? Permissions.ASSIGNMENT_ROLES : ['co-organizer', 'scorer', 'viewer'];
      return roles.map(function (r) {
        var label = r === 'co-owner' ? 'Co-owner — full owner access' : Permissions.assignmentRoleLabel(r);
        return '<option value="' + r + '"' + (r === selected ? ' selected' : '') + '>' + esc(label) + '</option>';
      }).join('');
    }
    function reasonText(reason) {
      if (reason === 'owner-protected') return 'The tournament owner (creator) cannot be removed or demoted.';
      if (reason === 'owner-level-required') return 'Only the owner, a co-owner, or an admin can grant or change the Co-owner role.';
      if (reason === 'user-not-found') return 'That user does not exist.';
      if (reason === 'user-inactive') return 'That user account is deactivated.';
      if (reason === 'not-assigned') return 'That user is not assigned.';
      return 'Not allowed.';
    }
    var html = '<div class="card"><h2>Assigned to</h2>' +
      '<p class="small muted">The <strong>Owner (creator)</strong> always keeps full control and cannot be removed or demoted. ' +
      '<strong>Co-owners</strong> can do everything the owner can — score, edit, assign people, and delete the tournament. ' +
      'Co-organizers can edit and assign scorers/viewers; scorers can score any match; viewers can read private details. ' +
      'Only existing (admin-created) users can be assigned. Anyone assigned can leave the tournament.</p>';
    html += '<div class="table-wrap"><table><thead><tr><th>User</th><th>Role</th><th class="no-print"></th></tr></thead><tbody>';
    // Owner row pinned first, no controls.
    html += '<tr><td>' + esc(userName(t.ownerId)) + ' <span class="muted small">(' + esc((Auth.findUser(t.ownerId) || {}).username || '') + ')</span></td>' +
      '<td><span class="badge">Owner (creator)</span></td><td class="no-print"><span class="small muted">Creator</span></td></tr>';
    (t.assignments || []).forEach(function (a) {
      var canChange = Permissions.canManageAssignment(me, t, a.userId, a.role).ok && canAssign;
      var canRemove = Permissions.canManageAssignment(me, t, a.userId, null).ok;
      var isSelf = me && me.id === a.userId;
      html += '<tr><td>' + esc(userName(a.userId)) + ' <span class="muted small">(' + esc((Auth.findUser(a.userId) || {}).username || '') + ')</span></td><td>' +
        (canChange
          ? '<select data-role-for="' + a.userId + '" style="width:auto">' + roleOptions(a.role) + '</select>'
          : '<span class="badge">' + esc(Permissions.assignmentRoleLabel(a.role)) + '</span>') +
        '</td><td class="no-print">' +
        (canRemove ? '<button class="btn btn-sm btn-danger" data-unassign="' + a.userId + '">' + (isSelf ? 'Leave tournament' : 'Remove') + '</button>' : '') +
        '</td></tr>';
    });
    html += '</tbody></table></div>';
    if (!(t.assignments || []).length) html += '<div class="empty">No other assignments yet.</div>';
    if (canAssign) {
      var assignedIds = (t.assignments || []).map(function (a) { return a.userId; });
      var candidates = users.filter(function (u) { return u.active && u.id !== t.ownerId && assignedIds.indexOf(u.id) === -1; });
      html += '<h3>Add assignment</h3>' + (candidates.length
        ? '<form id="assign-form"><div class="row"><select id="assign-user" style="width:auto">' +
          candidates.map(function (u) { return '<option value="' + u.id + '">' + esc(u.displayName) + ' (' + esc(u.username) + ')</option>'; }).join('') +
          '</select><select id="assign-role" style="width:auto">' + roleOptions('scorer') + '</select>' +
          '<button class="btn btn-primary btn-sm" type="submit">Assign</button></div>' +
          '<p class="small muted" id="assign-role-hint"></p></form>'
        : '<div class="empty">No unassigned users available. An admin can create users under Admin → Users.</div>');
    }
    html += '</div>';
    body.innerHTML = html;
    function updateHint() {
      var sel = $('#assign-role'), hint = $('#assign-role-hint');
      if (!sel || !hint) return;
      hint.textContent = sel.value === 'co-owner'
        ? 'Co-owner — full owner access: can do everything the owner can, including deleting the tournament.'
        : (sel.value === 'co-organizer' ? 'Co-organizer: can edit the tournament and assign scorers/viewers, but cannot delete the tournament.'
          : (sel.value === 'scorer' ? 'Scorer: can score any match in this tournament.' : 'Viewer: read-only, including private tournament details.'));
    }
    var roleSel = $('#assign-role');
    if (roleSel) { roleSel.onchange = updateHint; updateHint(); }
    var form = $('#assign-form');
    if (form) form.onsubmit = async function (e) {
      e.preventDefault();
      var res = await Storage.setTournamentAssignment(t.id, me, $('#assign-user').value, $('#assign-role').value);
      if (!res.ok) return toast(reasonText(res.reason), 'error');
      toast('Assigned.'); render();
    };
    $all('[data-role-for]', body).forEach(function (sel) {
      sel.onchange = async function () {
        var res = await Storage.setTournamentAssignment(t.id, me, sel.getAttribute('data-role-for'), sel.value);
        if (!res.ok) { toast(reasonText(res.reason), 'error'); render(); return; }
        toast('Role updated.'); render();
      };
    });
    $all('[data-unassign]', body).forEach(function (btn) {
      btn.onclick = function () {
        var targetId = btn.getAttribute('data-unassign');
        var isSelf = me && me.id === targetId;
        var doRemove = async function () {
          var res = await Storage.removeTournamentAssignment(t.id, me, targetId);
          if (!res.ok) return toast(reasonText(res.reason), 'error');
          toast(isSelf ? 'You left the tournament.' : 'Assignment removed.');
          if (isSelf && !can('tournament.view', { tournament: Storage.getTournament(t.id) })) navigate('#/tournaments');
          render();
        };
        if (isSelf) {
          confirmModal('Leave tournament?', 'You will immediately lose your access to "' + t.name + '".', 'Leave tournament', doRemove);
        } else doRemove();
      };
    });
  }

  /* ---------- Tournament form ---------- */
  function viewTournamentForm(app, id) {
    var t = id ? Storage.getTournament(id) : null;
    if (id && (!t || !can('tournament.edit', { tournament: t }))) {
      app.innerHTML = '<div class="empty"><h2>Not allowed</h2><p>You cannot edit this tournament.</p></div>'; return;
    }
    if (!id && !can('tournament.create')) {
      app.innerHTML = '<div class="empty"><h2>Login required</h2><p>Log in to create a tournament.</p><p><a class="btn btn-primary" href="#/login">Login</a></p></div>'; return;
    }
    var s = t ? (t.settings || {}) : {};
    app.innerHTML = '<h1>' + (t ? 'Edit tournament' : 'Create tournament') + '</h1><div class="card"><form id="t-form">' +
      '<div class="form-grid"><div><label for="f-name">Name *</label><input type="text" id="f-name" required value="' + esc(t ? t.name : '') + '"></div>' +
      '<div><label for="f-format">Format</label><select id="f-format">' + ['T20', 'ODI', 'Test', 'Custom'].map(function (f) {
        return '<option' + (t && t.format === f ? ' selected' : '') + '>' + f + '</option>';
      }).join('') + '</select></div>' +
      '<div><label for="f-overs">Overs per innings (blank = unlimited)</label><input type="number" id="f-overs" min="1" value="' + (s.oversPerInnings == null ? '' : s.oversPerInnings) + '"></div>' +
      '<div><label for="f-squad">Squad size</label><input type="number" id="f-squad" min="2" value="' + (s.squadSize || 11) + '"></div>' +
      '<div><label for="f-ball">Ball type</label><select id="f-ball">' + ['white', 'red', 'pink'].map(function (b) {
        return '<option' + (s.ballType === b ? ' selected' : '') + '>' + b + '</option>';
      }).join('') + '</select></div>' +
      '<div><label for="f-vis">Visibility</label><select id="f-vis"><option value="public"' + (!t || t.visibility === 'public' ? ' selected' : '') + '>Public (anyone can watch)</option><option value="private"' + (t && t.visibility === 'private' ? ' selected' : '') + '>Private (assignees only)</option></select></div>' +
      '<div><label for="f-start">Start date</label><input type="date" id="f-start" value="' + esc(t ? t.startDate : '') + '"></div>' +
      '<div><label for="f-end">End date</label><input type="date" id="f-end" value="' + esc(t ? t.endDate : '') + '"></div>' +
      '<div><label for="f-pw">Points: win</label><input type="number" id="f-pw" min="0" value="' + (s.pointsWin == null ? 2 : s.pointsWin) + '"></div>' +
      '<div><label for="f-pt">Points: tie / no-result</label><input type="number" id="f-pt" min="0" value="' + (s.pointsTie == null ? 1 : s.pointsTie) + '"></div></div>' +
      (!t ? '<label for="f-teams">Teams (one per line, optional)</label><textarea id="f-teams" rows="4" placeholder="Team A&#10;Team B"></textarea>' : '') +
      '<div class="row" style="margin-top:1rem"><button class="btn btn-primary" type="submit">' + (t ? 'Save changes' : 'Create tournament') + '</button>' +
      '<a class="btn" href="' + (t ? '#/tournament/' + t.id : '#/tournaments') + '">Cancel</a>' +
      (t && can('tournament.delete', { tournament: t }) ? '<button class="btn btn-danger" type="button" id="f-delete">Delete tournament</button>' : '') +
      '</div><p class="small muted">More rules (extras, free hit, bonus points, tiebreakers…) live in the tournament Settings tab after creation.</p></form></div>';
    $('#f-format').onchange = function () {
      var preset = Settings.FORMAT_PRESETS[this.value];
      if (preset && preset.oversPerInnings !== undefined) $('#f-overs').value = preset.oversPerInnings == null ? '' : preset.oversPerInnings;
    };
    $('#t-form').onsubmit = async function (e) {
      e.preventDefault();
      var name = $('#f-name').value.trim(); if (!name) return toast('Name is required.', 'error');
      var oversRaw = $('#f-overs').value;
      var settings = t ? JSON.parse(JSON.stringify(t.settings || {})) : {};
      settings.oversPerInnings = oversRaw === '' ? null : Number(oversRaw);
      settings.squadSize = Number($('#f-squad').value) || 11;
      settings.ballType = $('#f-ball').value;
      settings.pointsWin = Number($('#f-pw').value);
      settings.pointsTie = Number($('#f-pt').value);
      settings.pointsNoResult = Number($('#f-pt').value);
      if (t) {
        t.name = name; t.format = $('#f-format').value; t.visibility = $('#f-vis').value;
        t.startDate = $('#f-start').value; t.endDate = $('#f-end').value; t.settings = settings;
        var res = await Storage.saveTournament(t);
        if (saveFailed(res)) return;
        Storage.logActivity(user().id, 'tournament.edit', name);
        toast('Tournament saved.'); navigate('#/tournament/' + t.id);
      } else {
        var nt = { id: Storage.uid('t'), name: name, format: $('#f-format').value, visibility: $('#f-vis').value,
          status: 'draft', ownerId: user().id, settings: settings, teams: [], players: [], assignments: [],
          startDate: $('#f-start').value, endDate: $('#f-end').value, createdAt: Storage.nowISO(), updatedAt: Storage.nowISO() };
        $('#f-teams').value.split('\n').map(function (x) { return x.trim(); }).filter(Boolean)
          .forEach(function (tn) { nt.teams.push({ id: Storage.uid('team'), name: tn }); });
        var res2 = await Storage.saveTournament(nt);
        if (saveFailed(res2)) return;
        Storage.logActivity(user().id, 'tournament.create', name);
        toast('Tournament created. Add players, then generate fixtures.'); navigate('#/tournament/' + nt.id + '?tab=teams');
      }
    };
    var del = $('#f-delete');
    if (del) del.onclick = function () { deleteTournamentFlow(t); };
  }

  /* ---------- Standalone match form ---------- */
  // Arrange a one-off match without creating a tournament. The match
  // carries its own two teams + player pool; setup/scoring/result/MoM/
  // PDF then work exactly like tournament matches.
  function viewStandaloneMatchForm(app) {
    if (!can('match.createStandalone')) {
      app.innerHTML = '<div class="empty"><h2>Login required</h2><p>Log in to arrange a standalone match.</p><p><a class="btn btn-primary" href="#/login">Login</a></p></div>';
      return;
    }
    var g = Storage.loadSettings();
    app.innerHTML = '<h1>New standalone match</h1>' +
      '<p class="muted">A one-off match with its own teams and players — no tournament needed. ' +
      'You become the match owner; standalone matches are public for spectators.</p>' +
      '<div class="card"><form id="sa-form"><div class="form-grid">' +
      '<div><label for="sa-a">Team A name *</label><input type="text" id="sa-a" required placeholder="e.g. Alpha"></div>' +
      '<div><label for="sa-b">Team B name *</label><input type="text" id="sa-b" required placeholder="e.g. Beta"></div>' +
      '<div><label for="sa-venue">Venue</label><input type="text" id="sa-venue"></div>' +
      '<div><label for="sa-date">Date</label><input type="date" id="sa-date"></div>' +
      '<div><label for="sa-overs">Overs per innings (blank = global default ' + (g.oversPerInnings == null ? 'unlimited' : g.oversPerInnings) + ')</label><input type="number" id="sa-overs" min="1"></div>' +
      '<div><label for="sa-ppt">Players per team (blank = global default)</label><input type="number" id="sa-ppt" min="2"></div>' +
      '<div><label for="sa-ball">Ball type</label><select id="sa-ball">' + ['white', 'red', 'pink'].map(function (b) {
        return '<option' + (g.ballType === b ? ' selected' : '') + '>' + b + '</option>';
      }).join('') + '</select></div></div>' +
      '<div class="row" style="margin-top:1rem"><button class="btn btn-primary" type="submit">Create standalone match</button>' +
      '<a class="btn" href="#/">Cancel</a></div>' +
      '<p class="small muted">Next: add players for both teams, then toss and playing XIs in setup.</p></form></div>';
    $('#sa-form').onsubmit = async function (e) {
      e.preventDefault();
      if (!can('match.createStandalone')) return toast('Not allowed.', 'error');
      var a = $('#sa-a').value.trim(), b = $('#sa-b').value.trim();
      if (!a || !b) return toast('Both team names are required.', 'error');
      if (a.toLowerCase() === b.toLowerCase()) return toast('Team names must differ.', 'error');
      var res = await Storage.createStandaloneMatch(user(), {
        teamAName: a, teamBName: b, venue: $('#sa-venue').value,
        date: $('#sa-date').value, overs: $('#sa-overs').value,
        playersPerTeam: $('#sa-ppt').value, ballType: $('#sa-ball').value
      });
      if (saveFailed(res)) return;
      var m = res.match;
      toast('Standalone match created. Add players, then set up the match.');
      navigate('#/match/' + m.id + '/setup');
    };
  }

  function viewStandaloneMatchEdit(app, m) {
    var t = tLike(m);
    var teamA = m.standalone.teams.filter(function (x) { return x.id === m.teamAId; })[0] || m.standalone.teams[0];
    var teamB = m.standalone.teams.filter(function (x) { return x.id === m.teamBId; })[0] || m.standalone.teams[1];
    app.innerHTML = '<h1>Edit standalone match</h1><div class="card"><form id="sa-edit-form"><div class="form-grid">' +
      '<div><label for="sae-a">Team A name</label><input type="text" id="sae-a" value="' + esc(teamA.name) + '"></div>' +
      '<div><label for="sae-b">Team B name</label><input type="text" id="sae-b" value="' + esc(teamB.name) + '"></div>' +
      '<div><label for="sae-venue">Venue</label><input type="text" id="sae-venue" value="' + esc(m.venue || '') + '"></div>' +
      '<div><label for="sae-date">Date</label><input type="date" id="sae-date" value="' + esc(m.date || '') + '"></div>' +
      '<div><label for="sae-overs">Overs override (blank = inherit)</label><input type="number" id="sae-overs" min="1" value="' + (m.settings && m.settings.oversPerInnings != null ? m.settings.oversPerInnings : '') + '"></div></div>' +
      '<div class="row" style="margin-top:1rem"><button class="btn btn-primary" type="submit">Save match</button>' +
      '<a class="btn" href="#/match/' + m.id + '">Cancel</a>' +
      (can('match.delete', { match: m, tournament: t }) ? '<button class="btn btn-danger" type="button" id="sae-delete">Delete match</button>' : '') +
      '</div></form></div>' +
      '<div class="card"><h3>Match settings (overrides)</h3><p class="small muted">Match-level overrides: overs, players per team, ball type. Everything else inherits the global defaults.</p><div id="sae-settings"></div></div>';
    $('#sae-settings').innerHTML = settingsEditorHTML('match', t, m);
    wireSettingsEditor($('#sae-settings'), 'match', t, m, can('match.edit', { match: m, tournament: t }));
    $('#sa-edit-form').onsubmit = async function (e) {
      e.preventDefault();
      if (!can('match.edit', { match: m, tournament: t })) return toast('Not allowed.', 'error');
      var a = $('#sae-a').value.trim(), b = $('#sae-b').value.trim();
      if (!a || !b) return toast('Both team names are required.', 'error');
      if (a.toLowerCase() === b.toLowerCase()) return toast('Team names must differ.', 'error');
      teamA.name = a; teamB.name = b;
      m.venue = $('#sae-venue').value.trim(); m.date = $('#sae-date').value;
      var oversRaw = $('#sae-overs').value;
      m.settings = m.settings || {};
      if (oversRaw === '') delete m.settings.oversPerInnings; else m.settings.oversPerInnings = Number(oversRaw);
      m.overs = oversRaw === '' ? null : Number(oversRaw);
      var res = await Storage.saveMatch(m);
      if (saveFailed(res)) return;
      Storage.logActivity(user().id, 'match.edit', matchTitle(t, m) + ' (standalone)');
      toast('Match saved.'); navigate('#/match/' + m.id);
    };
    var del = $('#sae-delete');
    if (del) del.onclick = function () {
      deleteMatchFlow(t, Storage.getMatch(m.id), function () { navigate('#/dashboard'); render(); });
    };
  }

  /* ---------- Match form / setup ---------- */
  function viewMatchForm(app, id, presetTournamentId) {
    var m = id ? Storage.getMatch(id) : null;
    var tournaments = Permissions.visibleTournaments(user(), Storage.loadTournaments())
      .filter(function (t) { return can('match.create', { tournament: t }) || (m && m.tournamentId === t.id); });
    if (id && !m) { app.innerHTML = '<div class="empty"><h2>Match not found</h2></div>'; return; }
    if (id && !can('match.edit', { match: m })) {
      app.innerHTML = '<div class="empty"><h2>Not allowed</h2><p>This match is locked (live/completed) or you lack permission. Admins can still edit.</p><p><a href="#/match/' + m.id + '">View scorecard</a></p></div>'; return;
    }
    if (m && Storage.isStandalone(m)) return viewStandaloneMatchEdit(app, m);
    if (!id && !tournaments.length) {
      app.innerHTML = '<div class="empty"><h2>No tournament available</h2><p>Create a tournament first (you need organizer rights on it).</p><p><a class="btn btn-primary" href="#/tournament/new">Create tournament</a></p></div>'; return;
    }
    var selT = m ? m.tournamentId : (presetTournamentId || (tournaments[0] && tournaments[0].id));
    function teamOptions(t, selected) {
      var opts = '<option value="">TBD</option>';
      (t.teams || []).forEach(function (team) {
        opts += '<option value="' + team.id + '"' + (selected === team.id ? ' selected' : '') + '>' + esc(team.name) + '</option>';
      });
      return opts;
    }
    function renderForm() {
      var t = Storage.getTournament($('#mf-tournament').value);
      $('#mf-teams').innerHTML =
        '<div><label for="mf-a">Team A</label><select id="mf-a">' + teamOptions(t, m && m.teamAId) + '</select></div>' +
        '<div><label for="mf-b">Team B</label><select id="mf-b">' + teamOptions(t, m && m.teamBId) + '</select></div>';
    }
    app.innerHTML = '<h1>' + (m ? 'Edit match' : 'New match') + '</h1><div class="card"><form id="m-form">' +
      '<label for="mf-tournament">Tournament</label><select id="mf-tournament"' + (m ? ' disabled' : '') + '>' +
      tournaments.map(function (t) { return '<option value="' + t.id + '"' + (t.id === selT ? ' selected' : '') + '>' + esc(t.name) + '</option>'; }).join('') + '</select>' +
      '<div class="form-grid" id="mf-teams"></div>' +
      '<label for="mf-label">Label (e.g. Semi-final 1)</label><input type="text" id="mf-label" value="' + esc(m ? (m.label || '') : '') + '">' +
      '<div class="form-grid"><div><label for="mf-venue">Venue</label><input type="text" id="mf-venue" value="' + esc(m ? (m.venue || '') : '') + '"></div>' +
      '<div><label for="mf-date">Date</label><input type="date" id="mf-date" value="' + esc(m ? (m.date || '') : '') + '"></div>' +
      '<div><label for="mf-overs">Overs override (blank = inherit)</label><input type="number" id="mf-overs" min="1" value="' + (m && m.settings && m.settings.oversPerInnings != null ? m.settings.oversPerInnings : '') + '"></div></div>' +
      '<div class="row" style="margin-top:1rem"><button class="btn btn-primary" type="submit">' + (m ? 'Save match' : 'Create match') + '</button>' +
      '<a class="btn" href="' + (m ? '#/match/' + m.id : '#/tournaments') + '">Cancel</a></div></form></div>' +
      (m ? '<div class="card"><h3>Match settings (overrides)</h3><p class="small muted">Match-level overrides: overs, players per team, ball type.</p><div id="mf-settings"></div></div>' : '');
    renderForm();
    $('#mf-tournament').onchange = renderForm;
    if (m) {
      var t0 = Storage.getTournament(m.tournamentId);
      $('#mf-settings').innerHTML = settingsEditorHTML('match', t0, m);
      wireSettingsEditor($('#mf-settings'), 'match', t0, m, can('match.edit', { match: m, tournament: t0 }));
    }
    $('#m-form').onsubmit = async function (e) {
      e.preventDefault();
      var t = Storage.getTournament($('#mf-tournament').value);
      var a = $('#mf-a').value || null, b = $('#mf-b').value || null;
      if (a && b && a === b) return toast('Team A and Team B must differ.', 'error');
      var oversRaw = $('#mf-overs').value;
      if (m) {
        if (!can('match.edit', { match: m, tournament: t })) return toast('Not allowed.', 'error');
        m.teamAId = a; m.teamBId = b; m.label = $('#mf-label').value.trim();
        m.venue = $('#mf-venue').value.trim(); m.date = $('#mf-date').value;
        m.settings = m.settings || {};
        if (oversRaw === '') delete m.settings.oversPerInnings; else m.settings.oversPerInnings = Number(oversRaw);
        m.overs = oversRaw === '' ? null : Number(oversRaw);
        var res = await Storage.saveMatch(m);
        if (saveFailed(res)) return;
        Storage.logActivity(user().id, 'match.edit', matchTitle(t, m));
        toast('Match saved.'); navigate('#/match/' + m.id);
      } else {
        if (!can('match.create', { tournament: t })) return toast('Not allowed.', 'error');
        var nm = { id: Storage.uid('m'), tournamentId: t.id, teamAId: a, teamBId: b,
          label: $('#mf-label').value.trim(), venue: $('#mf-venue').value.trim(), date: $('#mf-date').value,
          overs: oversRaw === '' ? null : Number(oversRaw), status: 'upcoming',
          toss: { winnerTeamId: null, decision: null }, playingXI: {}, battingFirstTeamId: null,
          scorers: [], settings: oversRaw === '' ? {} : { oversPerInnings: Number(oversRaw) },
          result: null, createdAt: Storage.nowISO(), updatedAt: Storage.nowISO() };
        var res2 = await Storage.saveMatch(nm);
        if (saveFailed(res2)) return;
        Storage.logActivity(user().id, 'match.create', matchTitle(t, nm));
        toast('Match created. Set up toss and playing XIs next.'); navigate('#/match/' + nm.id + '/setup');
      }
    };
  }

  function viewMatchSetup(app, id) {
    var m = Storage.getMatch(id);
    if (!m) { app.innerHTML = '<div class="empty"><h2>Match not found</h2></div>'; return; }
    var ctx = ctxOf(m);
    var t = tLike(m);
    if (!can('match.view', { match: m, tournament: t })) { app.innerHTML = '<div class="empty"><h2>Not found</h2></div>'; return; }
    var canSetup = can('match.setup', { match: m, tournament: t });
    var settings = effSettings(t, m);
    var ppt = settings.playersPerTeam;
    var locked = m.status !== 'upcoming' && !Permissions.isAdmin(user());
    var html = '<p class="small"><a href="#/match/' + m.id + '">← Scorecard</a> · ' +
      (ctx.isStandalone ? '<span class="badge badge-standalone">Standalone match</span>'
        : '<a href="#/tournament/' + t.id + '?tab=fixtures">' + esc(t.name) + ' fixtures</a>') + '</p>' +
      '<h1>Match setup</h1><p class="muted">' + esc(matchTitle(t, m)) + ' · ' + fmtDate(m.date) + (m.venue ? ' · ' + esc(m.venue) : '') +
      ' · ' + (settings.oversPerInnings == null ? 'Unlimited overs' : settings.oversPerInnings + ' overs') +
      ' · ' + ppt + ' players per team · ' + ballTypeIcon(settings.ballType) + ' ' + esc(settings.ballType) + ' ball</p>';
    if (!canSetup) html += '<div class="empty">Only organizers and assigned scorers can set up this match. You can still view the scorecard.</div>';
    if (locked) html += '<div class="card"><strong>Locked:</strong> this match is ' + esc(m.status) + '. Setup can no longer change (admins excepted). ' +
      (m.status === 'completed'
        ? 'The result is final, so undo/redo are locked — corrections need Reset score (admin/owner/co-owner/co-organizer), then re-score.'
        : 'Scoring corrections use Undo/Redo on the scoring page (unlimited while live).') + '</div>';
    if (!m.teamAId || !m.teamBId) {
      html += '<div class="card"><strong>Teams TBD.</strong> Edit the match to fill in both teams before setup.' +
        (can('match.edit', { match: m, tournament: t }) ? ' <a class="btn btn-sm btn-primary" href="#/match/' + m.id + '/edit">Edit match</a>' : '') + '</div>';
      app.innerHTML = html; return;
    }
    var editable = canSetup && !locked;
    // Standalone: Teams & Players management lives here (tournament
    // matches manage squads in the tournament's Teams & Players tab).
    if (ctx.isStandalone) html += standaloneTeamsHTML(m, ppt, editable);
    // Toss
    html += '<div class="card"><h2>1 · Toss</h2>';
    if (editable) {
      html += '<form id="toss-form"><div class="form-grid"><div><label for="toss-winner">Toss winner</label><select id="toss-winner">' +
        [m.teamAId, m.teamBId].map(function (tid) { return '<option value="' + tid + '"' + (m.toss.winnerTeamId === tid ? ' selected' : '') + '>' + esc(teamName(t, tid)) + '</option>'; }).join('') +
        '</select></div><div><label for="toss-decision">Decision</label><select id="toss-decision">' +
        '<option value="bat"' + (m.toss.decision === 'bat' ? ' selected' : '') + '>Bat first</option>' +
        '<option value="bowl"' + (m.toss.decision === 'bowl' ? ' selected' : '') + '>Bowl first</option></select></div></div>' +
        '<button class="btn btn-primary" type="submit" style="margin-top:.7rem">Save toss</button></form>';
    } else {
      html += '<p>' + (m.toss.winnerTeamId ? esc(teamName(t, m.toss.winnerTeamId)) + ' won the toss and chose to ' + esc(m.toss.decision) + '.' : 'Toss not recorded yet.') + '</p>';
    }
    if (m.battingFirstTeamId) html += '<p><strong>' + esc(teamName(t, m.battingFirstTeamId)) + '</strong> will bat first.</p>';
    html += '</div>';
    // Playing XIs + batting order
    html += '<div class="card"><h2>2 · Playing XIs &amp; batting order</h2><p class="small muted">Select exactly ' + ppt + ' players per team. Use ↑ ↓ to set batting order.</p>';
    [m.teamAId, m.teamBId].forEach(function (tid) {
      var squad = (t.players || []).filter(function (p) { return p.teamId === tid; });
      var xi = (m.playingXI && m.playingXI[tid]) || [];
      html += '<h3>' + esc(teamName(t, tid)) + ' <span class="badge">' + xi.length + '/' + ppt + ' selected</span></h3>';
      if (!squad.length) html += '<div class="empty">No players in this squad. ' +
        (ctx.isStandalone ? 'Add players in the Teams &amp; Players card above.' : 'Add players in Teams &amp; Players.') + '</div>';
      else {
        html += '<div class="table-wrap"><table><thead><tr><th>XI</th><th>Player</th><th>Role</th><th>Order</th></tr></thead><tbody>';
        // Selected first (in XI order), then unselected
        var ordered = xi.map(function (pid) { return squad.filter(function (p) { return p.id === pid; })[0]; }).filter(Boolean)
          .concat(squad.filter(function (p) { return xi.indexOf(p.id) === -1; }));
        ordered.forEach(function (p) {
          var idx = xi.indexOf(p.id);
          html += '<tr><td><input type="checkbox" data-xi-team="' + tid + '" data-xi-player="' + p.id + '"' + (idx !== -1 ? ' checked' : '') + (editable ? '' : ' disabled') + '></td>' +
            '<td>' + esc(p.name) + '</td><td>' + esc(p.role || 'Player') + '</td>' +
            '<td>' + (idx !== -1 && editable
              ? '<button class="btn btn-sm" data-move="-1" data-team="' + tid + '" data-player="' + p.id + '">↑</button> <span class="badge">' + (idx + 1) + '</span> <button class="btn btn-sm" data-move="1" data-team="' + tid + '" data-player="' + p.id + '">↓</button>'
              : (idx !== -1 ? '<span class="badge">' + (idx + 1) + '</span>' : '')) + '</td></tr>';
        });
        html += '</tbody></table></div>';
      }
    });
    if (editable) html += '<button class="btn btn-primary" id="xi-save" style="margin-top:.7rem">Save playing XIs</button>';
    html += '</div>';
    // Start innings
    var xiA = (m.playingXI && m.playingXI[m.teamAId]) || [], xiB = (m.playingXI && m.playingXI[m.teamBId]) || [];
    var ready = m.battingFirstTeamId && xiA.length === ppt && xiB.length === ppt;
    html += '<div class="card"><h2>3 · Start match</h2>';
    if (m.status === 'live') {
      html += '<p>Match is live.</p><a class="btn btn-primary" href="#/match/' + m.id + '/score">Open scoring</a>';
    } else if (m.status === 'completed') {
      html += '<p>Match completed. ' + esc(m.result ? m.result.text : '') + '</p>';
    } else if (editable && ready) {
      var batTeam = m.battingFirstTeamId, bowlTeam = batTeam === m.teamAId ? m.teamBId : m.teamAId;
      var batXI = m.playingXI[batTeam], bowlXI = m.playingXI[bowlTeam];
      function playerOpts(ids, sel) {
        return ids.map(function (pid) {
          var role = playerRole(t, pid);
          return '<option value="' + pid + '"' + (sel === pid ? ' selected' : '') + '>' + esc(playerName(t, pid)) + (role ? ' (' + esc(role) + ')' : '') + '</option>';
        }).join('');
      }
      html += '<form id="start-form"><div class="form-grid">' +
        '<div><label for="open-striker">Opening striker (' + esc(teamName(t, batTeam)) + ')</label><select id="open-striker">' + playerOpts(batXI, batXI[0]) + '</select></div>' +
        '<div><label for="open-nonstriker">Opening non-striker</label><select id="open-nonstriker">' + playerOpts(batXI, batXI[1]) + '</select></div>' +
        '<div><label for="open-bowler">Opening bowler (' + esc(teamName(t, bowlTeam)) + ')</label><select id="open-bowler">' + playerOpts(bowlXI, bowlXI[bowlXI.length - 1]) + '</select></div></div>' +
        '<button class="btn btn-primary" type="submit" style="margin-top:.7rem">Start innings 1 →</button></form>' +
        (Storage.redoCount(m.id) && can('match.score', { match: m, tournament: t })
          ? '<div class="row" style="margin-top:.6rem"><button class="btn" type="button" id="btn-redo-setup">↪ Redo (' + Storage.redoCount(m.id) + ') — restore undone balls</button></div>'
          : '');
    } else {
      html += '<p class="muted">Complete the toss and select ' + ppt + ' players per team to start.</p>';
    }
    html += '</div>';
    // Scorers panel
    html += scorersPanelHTML(t, m);
    app.innerHTML = html;

    var tf = $('#toss-form');
    if (tf) tf.onsubmit = async function (e) {
      e.preventDefault();
      if (!editable) return toast('Not allowed.', 'error');
      var winner = $('#toss-winner').value, decision = $('#toss-decision').value;
      m.toss = { winnerTeamId: winner, decision: decision };
      m.battingFirstTeamId = decision === 'bat' ? winner : (winner === m.teamAId ? m.teamBId : m.teamAId);
      var res = await Storage.saveMatch(m);
      if (saveFailed(res)) return;
      Storage.logActivity(user().id, 'match.toss', matchTitle(t, m));
      toast('Toss saved.'); render();
    };
    $all('[data-move]', app).forEach(function (btn) {
      btn.onclick = async function () {
        var tid = btn.getAttribute('data-team'), pid = btn.getAttribute('data-player'), dir = Number(btn.getAttribute('data-move'));
        var xi = m.playingXI[tid]; var i = xi.indexOf(pid); var j = i + dir;
        if (j < 0 || j >= xi.length) return;
        xi.splice(i, 1); xi.splice(j, 0, pid);
        var res = await Storage.saveMatch(m);
        if (saveFailed(res)) return;
        render();
      };
    });
    var xiSave = $('#xi-save');
    if (xiSave) xiSave.onclick = async function () {
      if (!editable) return toast('Not allowed.', 'error');
      var ok = true;
      [m.teamAId, m.teamBId].forEach(function (tid) {
        var checked = $all('[data-xi-team="' + tid + '"]:checked', app).map(function (c) { return c.getAttribute('data-xi-player'); });
        // Preserve previous batting order for still-selected players
        var prev = (m.playingXI && m.playingXI[tid]) || [];
        var ordered = prev.filter(function (pid) { return checked.indexOf(pid) !== -1; })
          .concat(checked.filter(function (pid) { return prev.indexOf(pid) === -1; }));
        if (ordered.length > ppt) { ok = false; toast(teamName(t, tid) + ': select at most ' + ppt + ' players.', 'error'); }
        m.playingXI[tid] = ordered;
      });
      if (!ok) return;
      var res = await Storage.saveMatch(m);
      if (saveFailed(res)) return;
      Storage.logActivity(user().id, 'match.xi', matchTitle(t, m));
      toast('Playing XIs saved.'); render();
    };
    var sf = $('#start-form');
    if (sf) sf.onsubmit = async function (e) {
      e.preventDefault();
      if (!can('match.setup', { match: m, tournament: t })) return toast('Not allowed.', 'error');
      var striker = $('#open-striker').value, nonStriker = $('#open-nonstriker').value, bowler = $('#open-bowler').value;
      if (striker === nonStriker) return toast('Opening batters must differ.', 'error');
      var batTeam = m.battingFirstTeamId, bowlTeam = batTeam === m.teamAId ? m.teamBId : m.teamAId;
      var score = Storage.loadScore(m.id) || Storage.newScoreRecord(m.id);
      score.innings = [{ battingTeamId: batTeam, bowlingTeamId: bowlTeam,
        battingOrder: m.playingXI[batTeam].slice(), bowlingXI: m.playingXI[bowlTeam].slice(),
        openingStrikerId: striker, openingNonStrikerId: nonStriker, openingBowlerId: bowler,
        target: null, balls: [] }];
      score.currentInnings = 0; score.status = 'live';
      // startMatch persists score + live status (+ tournament draft ->
      // ongoing) and clears the redo stack (manual start diverges).
      var res = await Storage.startMatch(m, score, ctx.isStandalone ? null : t);
      if (!res.ok) {
        if (res.reason === 'already-started') {
          toast('Match already started by another scorer — opening scoring.', 'error');
          navigate('#/match/' + m.id + '/score'); render(); return;
        }
        return toast(res.error || 'Could not start the match.', 'error');
      }
      Storage.logActivity(user().id, 'match.start', matchTitle(t, m));
      toast('Match started. Good luck!'); navigate('#/match/' + m.id + '/score');
    };
    var brs2 = $('#btn-redo-setup');
    if (brs2) brs2.onclick = async function () {
      var res = await Storage.scoreRedo(m.id, user(), null);
      if (!res.ok) {
        if (res.conflict) { toast('Score updated by another scorer — refreshed.', 'error'); render(); return; }
        return toast(res.reason === 'match-completed' ? 'Match is completed — redo is locked.' : 'Nothing to redo.', 'error');
      }
      Storage.logActivity(user().id, 'match.redo', matchTitle(t, m) + ' · match restarted from setup');
      toast('Match restarted — undone balls restored.');
      navigate('#/match/' + m.id + '/score'); render();
    };
    wireScorersPanel(app, t, m);
    if (ctx.isStandalone) wireStandaloneTeams(app, m, ppt, editable);
  }

  // Standalone Teams & Players card (setup page): rename teams, add
  // players one-by-one or in bulk (comma/newline, All-rounder default,
  // capped at players-per-team), remove players.
  function standaloneTeamsHTML(m, ppt, editable) {
    var html = '<div class="card"><h2>Teams &amp; players</h2>' +
      '<p class="small muted">Standalone match squads — up to ' + ppt + ' players per team (players-per-team setting). ' +
      'Bulk-added players are set as <strong>All-rounder</strong>.</p>';
    if (editable) {
      html += '<form id="sa-bulk-form"><div class="form-grid"><div><label for="sa-bulk-team">Team</label><select id="sa-bulk-team">' +
        m.standalone.teams.map(function (team) { return '<option value="' + team.id + '">' + esc(team.name) + '</option>'; }).join('') +
        '</select></div></div>' +
        '<label for="sa-bulk-names">Add multiple players (comma or new line separated)</label>' +
        '<textarea id="sa-bulk-names" rows="3" placeholder="Rahim, Karim, Jamal&#10;Sakib, Tamim"></textarea>' +
        '<button class="btn btn-primary" type="submit" style="margin-top:.6rem">Add players</button></form>';
    }
    m.standalone.teams.forEach(function (team) {
      var players = m.standalone.players.filter(function (p) { return p.teamId === team.id; });
      html += '<h3>' + esc(team.name) + ' <span class="badge">' + players.length + '/' + ppt + '</span></h3>';
      if (editable) {
        html += '<form class="sa-rename-form" data-team="' + team.id + '"><div class="row">' +
          '<input type="text" name="tname" value="' + esc(team.name) + '" style="flex:1">' +
          '<button class="btn btn-sm" type="submit">Rename team</button></div></form>';
      }
      if (!players.length) html += '<div class="empty">No players yet.</div>';
      else {
        html += '<div class="table-wrap"><table><thead><tr><th>Player</th><th>Role</th><th class="no-print"></th></tr></thead><tbody>' +
          players.map(function (p) {
            return '<tr><td>' + esc(p.name) + '</td><td>' + esc(p.role || 'Player') + '</td>' +
              '<td class="no-print">' + (editable ? '<button class="btn btn-sm btn-danger" data-sa-del-player="' + p.id + '">Remove</button>' : '') + '</td></tr>';
          }).join('') + '</tbody></table></div>';
      }
      if (editable) {
        html += '<form class="sa-player-form" data-team="' + team.id + '"><div class="row" style="margin-top:.6rem">' +
          '<input type="text" name="pname" placeholder="Player name" required style="flex:2">' +
          '<select name="prole" style="flex:1;width:auto"><option>Batter</option><option>Bowler</option><option>All-rounder</option><option>Wicket-keeper</option><option>Player</option></select>' +
          '<button class="btn btn-sm btn-primary" type="submit">Add player</button></div></form>';
      }
    });
    return html + '</div>';
  }
  function wireStandaloneTeams(app, m, ppt, editable) {
    if (!editable) return;
    var bulk = $('#sa-bulk-form', app);
    if (bulk) bulk.onsubmit = async function (e) {
      e.preventDefault();
      var mm = Storage.getMatch(m.id);
      var teamId = $('#sa-bulk-team').value;
      var report = Storage.bulkAddPlayers(mm.standalone, teamId, $('#sa-bulk-names').value, ppt);
      if (!report.added.length && !report.notAdded.length && !report.duplicatesSkipped) {
        return toast('No names found — paste names separated by commas or new lines.', 'error');
      }
      if (report.added.length) {
        var res = await Storage.saveMatch(mm);
        if (saveFailed(res)) return;
        Storage.logActivity(user().id, 'player.bulkAdd', matchTitle(tLike(mm), mm) + ': added ' + report.added.length + ' player(s) (standalone)');
      }
      var msg = 'Added ' + report.added.length + ' player' + (report.added.length === 1 ? '' : 's') + '.';
      if (report.duplicatesSkipped) msg += ' ' + report.duplicatesSkipped + ' duplicate' + (report.duplicatesSkipped === 1 ? '' : 's') + ' skipped.';
      if (report.notAdded.length) msg += ' ' + report.notAdded.length + ' not added — squad full (max ' + ppt + '): ' + report.notAdded.join(', ') + '.';
      toast(msg, report.added.length ? undefined : 'error');
      render();
    };
    $all('.sa-player-form', app).forEach(function (form) {
      form.onsubmit = async function (e) {
        e.preventDefault();
        var r = await Storage.addStandalonePlayer(m.id,
          { name: form.elements.namedItem('pname').value, teamId: form.getAttribute('data-team'),
            role: form.elements.namedItem('prole').value }, ppt);
        if (!r.ok) return toast(r.reason === 'squad-full' ? 'Squad is full (' + ppt + ').' : 'Could not add player.', 'error');
        Storage.logActivity(user().id, 'player.add', matchTitle(tLike(m), m) + ': ' + r.player.name + ' (standalone)');
        toast('Player added.'); render();
      };
    });
    $all('.sa-rename-form', app).forEach(function (form) {
      form.onsubmit = async function (e) {
        e.preventDefault();
        var mm = Storage.getMatch(m.id);
        var team = mm.standalone.teams.filter(function (x) { return x.id === form.getAttribute('data-team'); })[0];
        var name = form.elements.namedItem('tname').value.trim();
        if (!team || !name) return;
        team.name = name;
        var res = await Storage.saveMatch(mm);
        if (saveFailed(res)) return;
        Storage.logActivity(user().id, 'team.rename', 'Standalone team renamed to ' + name);
        toast('Team renamed.'); render();
      };
    });
    $all('[data-sa-del-player]', app).forEach(function (btn) {
      btn.onclick = function () {
        var mm = Storage.getMatch(m.id);
        var p = mm.standalone.players.filter(function (x) { return x.id === btn.getAttribute('data-sa-del-player'); })[0];
        if (!p) return;
        confirmModal('Remove player?', 'Remove "' + p.name + '" from the squad?', 'Remove', async function () {
          mm.standalone.players = mm.standalone.players.filter(function (x) { return x.id !== p.id; });
          var res = await Storage.saveMatch(mm);
          if (saveFailed(res)) return;
          toast('Player removed.'); render();
        });
      };
    });
  }

  function scorersPanelHTML(t, m) {
    var canAssign = can('match.assignScorer', { match: m, tournament: t });
    var users = Storage.loadUsers();
    var html = '<div class="card"><h3>Assigned scorers</h3>';
    if (!(m.scorers || []).length) html += '<div class="empty">No per-match scorers. ' +
      (Storage.isStandalone(m) ? 'The match owner and admins can still score.' : 'Tournament scorers and organizers can still score.') + '</div>';
    else {
      html += '<div class="row">' + m.scorers.map(function (uidSel) {
        return '<span class="badge" style="font-size:.85rem;padding:.35rem .6rem">' + esc(userName(uidSel)) +
          (canAssign ? ' <button class="btn btn-sm btn-danger" data-unscorer="' + uidSel + '" style="margin-left:.3rem">Remove</button>' : '') + '</span>';
      }).join('') + '</div>';
    }
    if (canAssign) {
      var candidates = users.filter(function (u) { return u.active && (m.scorers || []).indexOf(u.id) === -1; });
      html += candidates.length
        ? '<form id="scorer-form" style="margin-top:.7rem"><div class="row"><select id="scorer-user" style="width:auto">' +
          candidates.map(function (u) { return '<option value="' + u.id + '">' + esc(u.displayName) + ' (' + esc(u.username) + ')</option>'; }).join('') +
          '</select><button class="btn btn-sm btn-primary" type="submit">Assign scorer</button></div></form>'
        : '<div class="empty">No other users available to assign.</div>';
    }
    return html + '</div>';
  }
  function wireScorersPanel(root, t, m) {
    var form = $('#scorer-form', root);
    if (form) form.onsubmit = async function (e) {
      e.preventDefault();
      if (!can('match.assignScorer', { match: m, tournament: t })) return toast('Not allowed.', 'error');
      var uidSel = $('#scorer-user').value;
      if (!Auth.findUser(uidSel)) return toast('That user does not exist.', 'error');
      m.scorers = m.scorers || []; m.scorers.push(uidSel);
      var res = await Storage.saveMatch(m);
      if (saveFailed(res)) return;
      Storage.logActivity(user().id, 'match.assignScorer', matchTitle(t, m) + ': ' + userName(uidSel));
      toast('Scorer assigned.'); render();
    };
    $all('[data-unscorer]', root).forEach(function (btn) {
      btn.onclick = async function () {
        if (!can('match.assignScorer', { match: m, tournament: t })) return toast('Not allowed.', 'error');
        m.scorers = m.scorers.filter(function (x) { return x !== btn.getAttribute('data-unscorer'); });
        var res = await Storage.saveMatch(m);
        if (saveFailed(res)) return;
        toast('Scorer removed.'); render();
      };
    });
  }

  /* ---------- Scorecard (public + scoring share this) ---------- */
  function overHistoryHTML(state) {
    var overs = [];
    var current = [];
    state.balls.forEach(function (b) {
      current.push(b);
      if (b.computed && b.computed.isLegal && current.filter(function (x) { return x.computed.isLegal; }).length === 6) {
        overs.push(current); current = [];
      }
    });
    if (current.length) overs.push(current);
    if (!overs.length) return '<p class="muted small">No balls bowled yet.</p>';
    return overs.map(function (ov, i) {
      var runs = ov.reduce(function (a, b) { return a + (b.computed ? b.computed.totalRuns : 0); }, 0);
      var bowlerId = ov[0].bowlerId;
      return '<div class="over-line"><span class="small muted">Over ' + (i + 1) + ' · ' + esc(state.config.playerNames[bowlerId] || bowlerId) + ' · ' + runs + ' runs</span>' +
        '<div class="ball-chips">' + ov.map(function (b) {
          var d = b.computed ? b.computed.description : '?';
          var cls = b.wicket && b.wicket.type !== 'retiredhurt' ? ' wicket' : (d === '4' || d === '6' ? ' boundary' : '');
          return '<span class="ball-chip' + cls + '">' + esc(d) + '</span>';
        }).join('') + '</div></div>';
    }).reverse().join('');
  }

  function inningsScorecardHTML(t, m, innMeta, state) {
    var s = Scoring.summary(state);
    var batTeam = teamName(t, innMeta.battingTeamId);
    var html = '<div class="card"><div class="row spread"><div><span class="score-head">' + esc(batTeam) + ' ' + s.runs + '/' + s.wickets + '</span>' +
      ' <span class="score-sub">(' + s.overs + ' ov)</span></div>' +
      (state.freeHitNext && !s.inningsEnded ? '<span class="badge badge-freehit">FREE HIT next ball</span>' : '') + '</div>' +
      '<div class="score-sub">CRR ' + s.crr.toFixed(2) +
      (s.target != null ? ' · Target ' + s.target + (s.rrr != null && !s.inningsEnded ? ' · Need ' + s.runsNeeded + ' off ' + s.ballsRemaining + ' balls · RRR ' + s.rrr.toFixed(2) : '') : '') +
      ' · Partnership ' + s.partnership.runs + ' (' + s.partnership.balls + ' balls) · Last 5 overs: ' + s.lastFiveOversRuns + ' runs</div>';
    // Batting
    html += '<h3>Batting</h3><div class="table-wrap"><table><thead><tr><th>Batter</th><th>Dismissal</th><th class="num">R</th><th class="num">B</th><th class="num">4s</th><th class="num">6s</th><th class="num">SR</th></tr></thead><tbody>';
    var batCard = Scoring.battingCard(state);
    if (!batCard.length) html += '<tr><td colspan="7" class="muted">No batters yet.</td></tr>';
    batCard.forEach(function (b) {
      html += '<tr' + (b.isStriker ? ' class="striker-row"' : '') + '><td>' + esc(b.name) + (b.isStriker ? ' *' : '') + '</td>' +
        '<td class="small">' + esc(b.dismissal) + '</td><td class="num"><strong>' + b.runs + '</strong></td><td class="num">' + b.balls + '</td>' +
        '<td class="num">' + b.fours + '</td><td class="num">' + b.sixes + '</td><td class="num">' + b.strikeRate.toFixed(1) + '</td></tr>';
    });
    html += '</tbody></table></div>';
    var yetToBat = (innMeta.battingOrder || []).filter(function (pid) {
      return !batCard.some(function (b) { return b.playerId === pid; });
    });
    if (yetToBat.length) html += '<p class="small muted">Yet to bat: ' + yetToBat.map(function (pid) { return esc(playerName(t, pid)); }).join(', ') + '</p>';
    // Bowling
    html += '<h3>Bowling</h3><div class="table-wrap"><table><thead><tr><th>Bowler</th><th class="num">O</th><th class="num">M</th><th class="num">R</th><th class="num">W</th><th class="num">Econ</th></tr></thead><tbody>';
    var bowlCard = Scoring.bowlingCard(state);
    if (!bowlCard.length) html += '<tr><td colspan="6" class="muted">No bowling yet.</td></tr>';
    bowlCard.forEach(function (b) {
      html += '<tr><td>' + esc(b.name) + '</td><td class="num">' + b.overs + '</td><td class="num">' + b.maidens + '</td>' +
        '<td class="num">' + b.runs + '</td><td class="num"><strong>' + b.wickets + '</strong></td><td class="num">' + b.economy.toFixed(2) + '</td></tr>';
    });
    html += '</tbody></table></div>';
    // Extras + FoW
    var ex = s.extras;
    html += '<p class="small"><strong>Extras:</strong> ' + ex.total + ' (w ' + ex.wides.runs + ', nb ' + ex.noballs.runs +
      ', b ' + ex.byes.runs + ', lb ' + ex.legbyes.runs + (ex.overthrows.runs ? ', overthrow runs ' + ex.overthrows.runs + ' in batter runs' : '') + ')</p>';
    if (s.fallOfWickets.length) {
      html += '<p class="small"><strong>Fall of wickets:</strong> ' + s.fallOfWickets.map(function (f) {
        return f.wicket + '-' + f.score + ' (' + esc(playerName(t, f.playerId)) + ', ' + f.overs + ' ov)';
      }).join(' · ') + '</p>';
    }
    html += '<h3>Ball by ball</h3>' + overHistoryHTML(state);
    html += '</div>';
    return html;
  }

  function viewMatch(app, id) {
    var m = Storage.getMatch(id);
    if (!m) { app.innerHTML = '<div class="empty"><h2>Match not found</h2></div>'; return; }
    var ctx = ctxOf(m);
    var t = tLike(m);
    if (!can('match.view', { match: m, tournament: t })) { app.innerHTML = '<div class="empty"><h2>Match not found</h2><p>This tournament is private.</p></div>'; return; }
    var settings = effSettings(t, m);
    var score = Storage.loadScore(m.id);
    var html = '<p class="small">' + (ctx.isStandalone
      ? '<a href="#/">← Home</a> · <span class="badge badge-standalone">Standalone match</span> · Owner: ' + esc(userName(ctx.ownerId))
      : '<a href="#/tournament/' + t.id + '?tab=fixtures">← ' + esc(t.name) + '</a>') + '</p>' +
      '<div class="row spread"><h1>' + esc(matchTitle(t, m)) + '</h1>' +
      (m.status === 'live' ? '<span class="badge badge-live">● LIVE</span>' : statusBadge(m.status)) + '</div>' +
      '<p class="muted small">' + (m.label ? esc(m.label) + ' · ' : '') + fmtDate(m.date) + (m.venue ? ' · ' + esc(m.venue) : '') +
      ' · ' + (settings.oversPerInnings == null ? 'Unlimited overs' : settings.oversPerInnings + ' overs') +
      ' · ' + ballTypeIcon(settings.ballType) + ' ' + esc(settings.ballType) + ' ball' +
      (m.toss.winnerTeamId ? ' · Toss: ' + esc(teamName(t, m.toss.winnerTeamId)) + ' chose to ' + esc(m.toss.decision) : '') + '</p>' +
      '<div class="row no-print" style="margin-bottom:1rem">' +
      (can('match.score', { match: m, tournament: t }) && m.status !== 'completed' ? '<a class="btn btn-primary" href="#/match/' + m.id + '/score">Open scoring</a>' : '') +
      (can('match.setup', { match: m, tournament: t }) && m.status === 'upcoming' ? '<a class="btn" href="#/match/' + m.id + '/setup">Match setup</a>' : '') +
      (can('match.edit', { match: m, tournament: t }) ? '<a class="btn" href="#/match/' + m.id + '/edit">Edit match</a>' : '') +
      (can('score.reset', { match: m, tournament: t }) && score ? '<button class="btn" id="btn-reset-score">Reset score</button>' : '') +
      (can('match.delete', { match: m, tournament: t }) ? '<button class="btn btn-danger" id="btn-delete-match">Delete match</button>' : '') +
      '<button class="btn btn-primary" type="button" id="btn-pdf">⬇ Download PDF scorecard</button>' +
      '<button class="btn" type="button" id="btn-print">🖨 Print</button></div>';
    if (m.result) html += '<div class="result-banner">🏆 ' + esc(m.result.text) + '</div>';
    html += momCardHTML(t, m);
    if (m.status === 'completed' && can('match.score', { match: m, tournament: t })) {
      html += '<p class="small muted no-print">Undo/redo lock once the result is final. To correct this match, an admin, owner, co-owner, or co-organizer can use Reset score above and re-score it.</p>';
    }
    if (!score || !score.innings.length) {
      html += '<div class="empty">This match has not started yet.' +
        (m.battingFirstTeamId ? ' ' + esc(teamName(t, m.battingFirstTeamId)) + ' will bat first.' : '') + '</div>';
    } else {
      // Show latest innings first
      for (var i = score.innings.length - 1; i >= 0; i--) {
        html += '<h2>Innings ' + (i + 1) + '</h2>' + inningsScorecardHTML(t, m, score.innings[i], replayInnings(t, m, score.innings[i]));
      }
      html += '<p class="small muted">Last updated by ' + esc(userName(score.updatedBy)) + ' · ' + fmtTime(score.updatedAt) +
        (m.status === 'live' ? ' · This page updates automatically as the scorer enters balls.' : '') + '</p>';
    }
    // Playing XIs
    if (m.teamAId && m.teamBId && m.playingXI && (m.playingXI[m.teamAId] || m.playingXI[m.teamBId])) {
      html += '<div class="card"><h3>Playing XIs</h3><div class="grid grid-2">';
      [m.teamAId, m.teamBId].forEach(function (tid) {
        html += '<div><strong>' + esc(teamName(t, tid)) + '</strong><ol>' +
          ((m.playingXI[tid] || []).map(function (pid) { return '<li>' + esc(playerName(t, pid)) + '</li>'; }).join('') || '<li class="muted">Not selected</li>') + '</ol></div>';
      });
      html += '</div></div>';
    }
    if (ctx.isStandalone) {
      html += '<div class="card"><h3>Teams &amp; players</h3><div class="grid grid-2">' +
        m.standalone.teams.map(function (team) {
          var players = m.standalone.players.filter(function (p) { return p.teamId === team.id; });
          return '<div><strong>' + esc(team.name) + '</strong> <span class="badge">' + players.length + '</span>' +
            (players.length ? '<ol>' + players.map(function (p) { return '<li>' + esc(p.name) + ' <span class="muted small">(' + esc(p.role || 'Player') + ')</span></li>'; }).join('') + '</ol>'
              : '<p class="muted small">No players yet.</p>') + '</div>';
        }).join('') + '</div>' +
        (m.status === 'upcoming' && can('match.setup', { match: m, tournament: t })
          ? '<p class="no-print"><a class="btn btn-sm" href="#/match/' + m.id + '/setup">Manage teams &amp; players</a></p>' : '') +
        '</div>';
    }
    html += scorersPanelHTML(t, m);
    app.innerHTML = html;
    $('#btn-pdf').onclick = function () { downloadScorecardPdf(t, m); };
    $('#btn-print').onclick = function () { window.print(); };
    var brs = $('#btn-reset-score');
    if (brs) brs.onclick = function () { resetScoreFlow(t, Storage.getMatch(m.id)); };
    var bdm = $('#btn-delete-match');
    if (bdm) bdm.onclick = function () {
      deleteMatchFlow(t, Storage.getMatch(m.id), function () {
        navigate(ctx.isStandalone ? '#/dashboard' : '#/tournament/' + t.id + '?tab=fixtures'); render();
      });
    };
    wireScorersPanel(app, t, m);
    wireMoMCard(t, m);
    if (m.status === 'live' && !Backend.isCloud()) {
      var lastSeen = score ? score.updatedAt : '';
      pollTimer = setInterval(function () {
        if ($('#modal-backdrop')) return; // keep modal + scroll intact; retry next tick
        var s2 = Storage.loadScore(m.id);
        var m2 = Storage.getMatch(m.id);
        if ((s2 && s2.updatedAt !== lastSeen) || (m2 && m2.status !== 'live')) render();
      }, 2000);
    }
  }

  /* ---------- Live scoring ---------- */
  var scoringSession = null; // {matchId, loadedUpdatedAt, pickedBatterId, pickedBowlerId, inn2Order}

  // Unlimited undo/redo while live: Undo removes one ball per tap, all
  // the way back to ball zero (crossing innings boundaries); Redo
  // restores undone balls the same way. Labels show the remaining
  // depths. Both lock once the match is completed (Storage enforces it
  // too). Buttons are always rendered (disabled at zero) so the layout
  // never shifts under the scorer's thumb.
  function undoRedoHTML(score, matchId, labelPrefix) {
    var total = Storage.ballCount(score);       // balls only (label)
    var events = Storage.eventCount(score);     // balls + swaps (undo availability)
    var redoN = Storage.redoCount(matchId);
    var undo = events
      ? '<button class="btn" type="button" id="btn-undo">↩ ' +
        (total ? (labelPrefix || 'Undo last ball') + ' (' + total + ' ball' + (total === 1 ? '' : 's') + ' scored)'
               : 'Undo swap (0 balls scored)') + '</button>'
      : '<button class="btn" type="button" id="btn-undo" disabled>↩ Undo (no balls yet)</button>';
    var redo = '<button class="btn" type="button" id="btn-redo"' + (redoN ? '' : ' disabled') + '>↪ Redo (' + redoN + ')</button>';
    return undo + redo;
  }

  function loadScoringState(t, m) {
    var score = Storage.loadScore(m.id);
    if (!score || !score.innings.length) return { score: score, state: null };
    var innMeta = score.innings[score.currentInnings];
    var state = replayInnings(t, m, innMeta);
    // Re-apply pending picks chosen in this session (encoded into next ball snapshot)
    if (scoringSession && scoringSession.matchId === m.id) {
      if (state.pendingBatterEnd && scoringSession.pickedBatterId) Scoring.setIncomingBatter(state, scoringSession.pickedBatterId);
      if (state.pendingBowler && scoringSession.pickedBowlerId) Scoring.setBowler(state, scoringSession.pickedBowlerId);
    }
    return { score: score, state: state, innMeta: innMeta };
  }

  function viewScoring(app, id) {
    var m = Storage.getMatch(id);
    if (!m) { app.innerHTML = '<div class="empty"><h2>Match not found</h2></div>'; return; }
    var ctx = ctxOf(m);
    var t = tLike(m);
    if (!can('match.score', { match: m, tournament: t })) {
      app.innerHTML = '<div class="empty"><h2>Scoring not available</h2><p>Only organizers and assigned scorers can score this match. ' +
        'You can watch it live on the scorecard.</p><p><a class="btn btn-primary" href="#/match/' + m.id + '">Watch scorecard</a></p></div>';
      return;
    }
    if (m.status === 'completed') {
      app.innerHTML = '<div class="empty"><h2>Match completed</h2><p>' + esc(m.result ? m.result.text : '') + '</p>' +
        '<p class="small muted">Undo/redo lock once the result is final. To correct this match, an admin, owner, co-owner, or co-organizer can use Reset score on the scorecard and re-score it.</p>' +
        '<p><a class="btn" href="#/match/' + m.id + '">View scorecard</a></p></div>';
      return;
    }
    if (m.status === 'upcoming') {
      app.innerHTML = '<div class="empty"><h2>Match not started</h2><p>Complete toss, playing XIs, and start innings 1 in setup.</p>' +
        '<p><a class="btn btn-primary" href="#/match/' + m.id + '/setup">Go to setup</a></p></div>';
      return;
    }
    if (!scoringSession || scoringSession.matchId !== m.id) {
      var s0 = Storage.loadScore(m.id);
      scoringSession = { matchId: m.id, loadedUpdatedAt: s0 ? s0.updatedAt : null, pickedBatterId: null, pickedBowlerId: null, inn2Order: null };
    }
    var loaded = loadScoringState(t, m);
    var score = loaded.score, state = loaded.state, innMeta = loaded.innMeta;
    var settings = effSettings(t, m);
    var s = Scoring.summary(state);
    var batTeamName = teamName(t, innMeta.battingTeamId);

    var html = '<p class="small"><a href="#/match/' + m.id + '">← Public scorecard</a> · ' + esc(t.name) + '</p>' +
      '<div class="row spread"><h1>Scoring · Innings ' + (score.currentInnings + 1) + '</h1><span class="badge badge-live">● LIVE</span></div>' +
      (can('score.reset', { match: m, tournament: t }) ? '<div class="row no-print" style="margin-bottom:.6rem"><button class="btn btn-sm" id="btn-reset-score-scoring">Reset score (start over)</button></div>' : '') +
      '<div class="card"><span class="score-head">' + esc(batTeamName) + ' ' + s.runs + '/' + s.wickets + '</span> <span class="score-sub">(' + s.overs + ' ov)</span>' +
      (s.freeHitNext && !s.inningsEnded ? ' <span class="badge badge-freehit">FREE HIT</span>' : '') +
      '<div class="score-sub">CRR ' + s.crr.toFixed(2) +
      (s.target != null ? ' · Target ' + s.target + (s.rrr != null && !s.inningsEnded ? ' · Need ' + s.runsNeeded + ' off ' + s.ballsRemaining + ' · RRR ' + s.rrr.toFixed(2) : '') : '') +
      ' · Partnership ' + s.partnership.runs + ' (' + s.partnership.balls + ')</div>' +
      '<div class="small muted" style="margin-top:.4rem">' +
      (state.strikerId ? '🏏 <strong>' + esc(playerName(t, state.strikerId)) + '</strong> *' : '🏏 —') +
      ' · ' + (state.nonStrikerId ? esc(playerName(t, state.nonStrikerId)) : '—') +
      ' · 🎳 ' + (state.bowlerId ? esc(playerName(t, state.bowlerId)) : 'choose bowler') +
      '<br>Last updated by ' + esc(userName(score.updatedBy)) + ' · ' + fmtTime(score.updatedAt) + '</div>' +
      '<div class="ball-chips" style="margin-top:.5rem">' +
      (state.currentOver.descriptions.length ? state.currentOver.descriptions.map(function (d) {
        return '<span class="ball-chip' + (d.indexOf('W') === 0 ? ' wicket' : (d === '4' || d === '6' ? ' boundary' : '')) + '">' + esc(d) + '</span>';
      }).join('') : '<span class="small muted">This over: —</span>') + '</div>' +
      // Swap batters: exchanges striker/non-striker ends immediately.
      // Available while an innings is in progress with both batters at
      // the crease (incl. while choosing the next bowler); hidden while
      // a new-batter pick is pending or the innings has ended.
      (!s.inningsEnded && state.strikerId && state.nonStrikerId && !state.pendingBatterEnd
        ? '<div class="row" style="margin-top:.6rem"><button class="btn" type="button" id="btn-swap">⇄ Swap batters</button>' +
          '<span class="small muted">' + esc(playerName(t, state.nonStrikerId)) + ' would face the next ball</span></div>'
        : '') + '</div>';

    if (s.inningsEnded) {
      if (score.currentInnings === 0) {
        html += inningsBreakHTML(t, m, score, state);
      } else {
        html += '<div class="card"><h2>Innings complete</h2><p>Final score: ' + s.runs + '/' + s.wickets + ' (' + s.overs + ' ov).</p>' +
          '<div class="row"><button class="btn btn-primary" type="button" id="btn-finish">Finish match &amp; compute result</button>' +
          undoRedoHTML(score, m.id) + '</div>' +
          '<p class="small muted">Undo and redo stay available until you finish the match — once the result is final they lock, and corrections need Reset score.</p></div>';
      }
    } else if (state.pendingBatterEnd) {
      var avail = Scoring.getAvailableBatters(state);
      html += '<div class="card"><h2>New batter</h2><p class="muted">Wicket/retirement — choose who comes in at the ' + esc(state.pendingBatterEnd) + ' end:</p><div class="row">' +
        (avail.length ? avail.map(function (pid) {
          var b = state.batting[pid];
          return '<button class="btn" type="button" data-pick-batter="' + pid + '">' + esc(playerName(t, pid)) + (b && b.retiredHurt ? ' (retired hurt — returning)' : '') + '</button>';
        }).join('') : '<span class="muted">No batters available.</span>') + '</div>' +
        '<div class="row" style="margin-top:.7rem">' + undoRedoHTML(score, m.id) + '</div></div>';
    } else if (state.pendingBowler) {
      var elig = Scoring.getEligibleBowlers(state, innMeta.bowlingXI);
      html += '<div class="card"><h2>Next bowler</h2><p class="muted">Over complete. Any player in the XI can bowl — including the wicket-keeper. Only bowlers who bowled the previous over or hit the max-overs limit are disabled.</p><div class="row">' +
        elig.map(function (e) {
          var role = playerRole(t, e.playerId);
          return '<button class="btn" type="button" data-pick-bowler="' + e.playerId + '"' + (e.eligible ? '' : ' disabled title="' + esc(e.reason) + '"') + '>' +
            esc(playerName(t, e.playerId)) + (role ? ' <span class="small muted">(' + esc(role) + ')</span>' : '') +
            (e.eligible ? '' : ' <span class="small">(' + esc(e.reason) + ')</span>') + '</button>';
        }).join('') + '</div>' +
        '<div class="row" style="margin-top:.7rem">' + undoRedoHTML(score, m.id) + '</div></div>';
    } else {
      var ex = settings.extrasEnabled || {};
      html += '<div class="card"><h2 style="margin-top:0">Ball</h2>' +
        '<div class="score-pad">' +
        [0, 1, 2, 3].map(function (r) { return '<button class="score-btn" type="button" data-runs="' + r + '">' + r + '</button>'; }).join('') +
        '<button class="score-btn boundary" type="button" data-runs="' + settings.boundaryFourRuns + '">' + settings.boundaryFourRuns + '</button>' +
        '<button class="score-btn boundary" type="button" data-runs="' + settings.boundarySixRuns + '">' + settings.boundarySixRuns + '</button>' +
        '</div><div class="extra-pad">' +
        '<button class="extra-btn" type="button" data-extra="wide">Wide</button>' +
        '<button class="extra-btn" type="button" data-extra="noball">No-ball</button>' +
        (ex.byes ? '<button class="extra-btn" type="button" data-extra="bye">Bye</button>' : '') +
        (ex.legByes ? '<button class="extra-btn" type="button" data-extra="legbye">Leg-bye</button>' : '') +
        (ex.overthrows ? '<button class="extra-btn" type="button" data-extra="overthrow">Overthrow</button>' : '') +
        '</div>' +
        '<button class="score-btn wicket-btn" type="button" id="btn-wicket" style="width:100%;margin-top:.6rem">WICKET</button>' +
        '<div class="row" style="margin-top:.8rem">' + undoRedoHTML(score, m.id) +
        '<button class="btn" type="button" id="btn-end-innings">End innings</button>' +
        '<button class="btn btn-danger" type="button" id="btn-nr">No result</button></div></div>';
    }

    html += '<h2>Scorecard</h2>' + inningsScorecardHTML(t, m, innMeta, state);
    if (score.innings.length > 1) {
      html += '<h2>Innings 1</h2>' + inningsScorecardHTML(t, m, score.innings[0], replayInnings(t, m, score.innings[0]));
    }
    app.innerHTML = html;

    function refreshAfterSave() {
      var sc = Storage.loadScore(m.id);
      scoringSession.loadedUpdatedAt = sc ? sc.updatedAt : null;
      scoringSession.pickedBatterId = null; scoringSession.pickedBowlerId = null;
      render();
    }
    var brss = $('#btn-reset-score-scoring');
    if (brss) brss.onclick = function () {
      resetScoreFlow(t, Storage.getMatch(m.id), function () {
        scoringSession = null;
        navigate('#/match/' + m.id + '/setup'); render();
      });
    };
    async function applyAndSave(ball) {
      if (!can('match.score', { match: Storage.getMatch(m.id), tournament: t })) return toast('Not allowed.', 'error');
      // Multi-scorer safety. Local mode: abort if another tab scored
      // since we loaded. Cloud mode: the backend recomputes the ball
      // against the freshest state (version-checked PUT + one retry)
      // and refuses it only if the striker/bowler snapshots no longer
      // match — so two scorers never lose or mis-credit a ball.
      var fresh = Storage.loadScore(m.id);
      if (!Backend.isCloud() && fresh && scoringSession.loadedUpdatedAt && fresh.updatedAt !== scoringSession.loadedUpdatedAt) {
        toast('Score was updated by ' + userName(fresh.updatedBy) + ' at ' + fmtTime(fresh.updatedAt) + ' — reloading latest.', 'error');
        scoringSession.loadedUpdatedAt = fresh.updatedAt;
        scoringSession.pickedBatterId = null; scoringSession.pickedBowlerId = null;
        render(); return;
      }
      var cur = loadScoringState(t, Storage.getMatch(m.id));
      var res = Scoring.applyBall(cur.state, ball);
      if (!res.ok) return toast(res.error, 'error');
      var intent = { batRuns: ball.batRuns || 0, extraType: ball.extraType || null, extraRuns: ball.extraRuns || 0,
        wicket: ball.wicket || null, bowlerId: ball.bowlerId, strikerId: ball.strikerId, nonStrikerId: ball.nonStrikerId,
        inningsIndex: cur.score ? cur.score.currentInnings : 0 };
      // scoreBall persists the ball and clears the redo stack (a new
      // ball diverges from any undone timeline).
      var saved = await Storage.scoreBall(m.id, intent, user().id);
      if (!saved.ok) {
        if (saved.conflict || saved.reason === 'stale-state') {
          toast('Score updated by another scorer — refreshed. Please re-enter the ball.', 'error');
          var scNow = Storage.loadScore(m.id);
          scoringSession.loadedUpdatedAt = scNow ? scNow.updatedAt : null;
          scoringSession.pickedBatterId = null; scoringSession.pickedBowlerId = null;
          render(); return;
        }
        if (saved.reason === 'match-completed') { toast('Match is completed — scoring is locked.', 'error'); render(); return; }
        return toast(saved.error || 'Could not record the ball.', 'error');
      }
      Storage.logActivity(user().id, 'match.ball', matchTitle(t, m) + ' · ' + (saved.description || res.computed.description));
      refreshAfterSave();
    }
    function baseBall() {
      var cur = loadScoringState(t, Storage.getMatch(m.id));
      return { batRuns: 0, extraType: null, extraRuns: 0, wicket: null,
        bowlerId: cur.state.bowlerId, strikerId: cur.state.strikerId, nonStrikerId: cur.state.nonStrikerId };
    }

    var bsw = $('#btn-swap');
    if (bsw) bsw.onclick = async function () {
      if (!can('match.score', { match: Storage.getMatch(m.id), tournament: t })) return toast('Not allowed.', 'error');
      // Multi-scorer safety, same as ball entry (cloud recomputes).
      var fresh = Storage.loadScore(m.id);
      if (!Backend.isCloud() && fresh && scoringSession.loadedUpdatedAt && fresh.updatedAt !== scoringSession.loadedUpdatedAt) {
        toast('Score was updated by ' + userName(fresh.updatedBy) + ' at ' + fmtTime(fresh.updatedAt) + ' — reloading latest.', 'error');
        scoringSession.loadedUpdatedAt = fresh.updatedAt;
        scoringSession.pickedBatterId = null; scoringSession.pickedBowlerId = null;
        render(); return;
      }
      var cur = loadScoringState(t, Storage.getMatch(m.id));
      var v = Scoring.validateSwap(cur.state);
      if (!v.ok) return toast(v.error, 'error');
      var saved = await Storage.scoreSwap(m.id, user().id);
      if (!saved.ok) {
        if (saved.conflict) {
          toast('Score updated by another scorer — refreshed.', 'error');
          var scNow = Storage.loadScore(m.id);
          scoringSession.loadedUpdatedAt = scNow ? scNow.updatedAt : null;
          scoringSession.pickedBatterId = null; scoringSession.pickedBowlerId = null;
          render(); return;
        }
        return toast(saved.error || 'Could not swap batters.', 'error');
      }
      var after = loadScoringState(t, Storage.getMatch(m.id));
      Storage.logActivity(user().id, 'match.swap', matchTitle(t, m) + ' · batters swapped');
      toast('Batters swapped — ' + playerName(t, after.state.strikerId) + ' now on strike');
      // Refresh without clearing pending picks (e.g. a bowler already
      // chosen for the next over stays chosen across a swap).
      var scNow = Storage.loadScore(m.id);
      scoringSession.loadedUpdatedAt = scNow ? scNow.updatedAt : null;
      render();
    };
    $all('[data-runs]', app).forEach(function (btn) {
      btn.onclick = function () { var b = baseBall(); b.batRuns = Number(btn.getAttribute('data-runs')); applyAndSave(b); };
    });
    $all('[data-extra]', app).forEach(function (btn) {
      btn.onclick = function () { extraModal(btn.getAttribute('data-extra'), t, m, baseBall, applyAndSave); };
    });
    var bw = $('#btn-wicket');
    if (bw) bw.onclick = function () { wicketModal(t, m, baseBall, applyAndSave); };
    $all('[data-pick-batter]', app).forEach(function (btn) {
      btn.onclick = function () { scoringSession.pickedBatterId = btn.getAttribute('data-pick-batter'); render(); };
    });
    $all('[data-pick-bowler]', app).forEach(function (btn) {
      btn.onclick = function () { scoringSession.pickedBowlerId = btn.getAttribute('data-pick-bowler'); render(); };
    });
    var bu = $('#btn-undo');
    if (bu) bu.onclick = async function () {
      if (bu.disabled) return;
      var wasEnded = s.inningsEnded, wasInnings = score.currentInnings;
      var res = await Storage.scoreUndo(m.id, user(), scoringSession.loadedUpdatedAt);
      if (!res.ok) {
        if (res.conflict || res.reason === 'conflict') {
          toast(res.conflict ? 'Score updated by another scorer — refreshed.'
            : 'Score was updated by ' + userName(res.updatedBy) + ' at ' + fmtTime(res.updatedAt) + ' — reloading latest.', 'error');
          var scU = Storage.loadScore(m.id);
          scoringSession.loadedUpdatedAt = res.updatedAt || (scU ? scU.updatedAt : null);
          scoringSession.pickedBatterId = null; scoringSession.pickedBowlerId = null;
          render();
        } else if (res.reason === 'match-completed') {
          toast('Match is completed — undo/redo are locked. Use Reset score to correct it.', 'error');
        } else if (res.reason === 'not-allowed') {
          toast('Not allowed.', 'error');
        } else {
          toast('Nothing to undo.', 'error');
        }
        return;
      }
      Storage.logActivity(user().id, 'match.undo', matchTitle(t, m) + ' · ' + res.ballsRemaining +
        ' ball(s) remain' + (res.matchResetToUpcoming ? ' · reset to start' : res.inningsReopened ? ' · innings reopened' : ''));
      if (res.matchResetToUpcoming) {
        toast('Match reset to start — setup kept.');
        scoringSession = null;
        navigate('#/match/' + m.id + '/setup'); render();
        return;
      }
      // Reopened = crossed back into innings 1, cleared a manual end, or
      // removed the ball that had ended the current innings.
      if (res.undoneSwap) {
        toast('Swap undone — ends restored.');
      } else if (res.inningsReopened || (wasEnded && res.currentInnings === wasInnings)) {
        toast('Innings ' + (res.currentInnings + 1) + ' reopened.');
      } else {
        toast('Last ball undone.');
      }
      refreshAfterSave();
    };
    var brd = $('#btn-redo');
    if (brd) brd.onclick = async function () {
      if (brd.disabled) return;
      var res = await Storage.scoreRedo(m.id, user(), scoringSession.loadedUpdatedAt);
      if (!res.ok) {
        if (res.conflict || res.reason === 'conflict') {
          toast(res.conflict ? 'Score updated by another scorer — refreshed.'
            : 'Score was updated by ' + userName(res.updatedBy) + ' at ' + fmtTime(res.updatedAt) + ' — reloading latest.', 'error');
          var scR = Storage.loadScore(m.id);
          scoringSession.loadedUpdatedAt = res.updatedAt || (scR ? scR.updatedAt : null);
          scoringSession.pickedBatterId = null; scoringSession.pickedBowlerId = null;
          render();
        } else if (res.reason === 'match-completed') {
          toast('Match is completed — redo is locked. Use Reset score to correct it.', 'error');
        } else if (res.reason === 'not-allowed') {
          toast('Not allowed.', 'error');
        } else {
          toast('Nothing to redo.', 'error');
        }
        return;
      }
      Storage.logActivity(user().id, 'match.redo', matchTitle(t, m) + ' · ' + res.ballsRemaining +
        ' ball(s) scored' + (res.matchRestarted ? ' · match restarted' : res.inningsRestored ? ' · innings restored' : ''));
      if (res.matchRestarted) toast('Match restarted — undone balls restored.');
      else if (res.redoneSwap) toast('Batters swapped again.');
      else if (res.inningsRestored) toast('Innings ' + (res.currentInnings + 1) + ' restored.');
      else toast('Ball redone.');
      refreshAfterSave();
    };
    var bei = $('#btn-end-innings');
    if (bei) bei.onclick = function () {
      confirmModal('End innings?', 'Close this innings now (e.g. declaration / rain-shortened)? The other innings or result follows.', 'End innings', async function () {
        // endInnings sets endedManually and clears the redo stack
        // (manual end diverges from any undone timeline).
        var res = await Storage.endInnings(m.id, user().id);
        if (!res.ok) {
          toast(res.conflict || res.reason === 'already-ended'
            ? 'Score updated by another scorer — refreshed.' : (res.error || 'Could not end the innings.'), 'error');
          refreshAfterSave(); return;
        }
        Storage.logActivity(user().id, 'match.endInnings', matchTitle(t, m));
        refreshAfterSave();
      });
    };
    var bnr = $('#btn-nr');
    if (bnr) bnr.onclick = function () {
      confirmModal('No result?', 'Mark this match as no-result (e.g. washed out)? Points: no-result points each.', 'Mark no result', async function () {
        var res = await Storage.finishMatch(m.id, function (mm, sc) { return computeNoResult(t, mm, sc); }, user().id);
        if (!res.ok) {
          toast(res.reason === 'already-completed' ? 'Match already finished by another scorer.' : (res.error || 'Could not mark no-result.'), 'error');
          navigate('#/match/' + m.id); render(); return;
        }
        Storage.logActivity(user().id, 'match.noResult', matchTitle(t, m));
        toast('Match marked no-result.'); navigate('#/match/' + m.id);
      });
    };
    var bf = $('#btn-finish');
    if (bf) bf.onclick = async function () {
      var res = await Storage.finishMatch(m.id, function (mm, sc) { return computeFinalResult(t, mm, sc); }, user().id);
      if (!res.ok) {
        toast(res.reason === 'already-completed' ? 'Match already finished by another scorer.' : (res.error || 'Could not finish the match.'), 'error');
        navigate('#/match/' + m.id); render(); return;
      }
      Storage.logActivity(user().id, 'match.complete', matchTitle(t, m) + ' — ' + res.result.text);
      toast(res.result.text); navigate('#/match/' + m.id);
    };
    wireInningsBreak(app, t, m, refreshAfterSave);
  }

  function inningsBreakHTML(t, m, score, state1) {
    var s1 = Scoring.summary(state1);
    var batTeam = score.innings[0].bowlingTeamId, bowlTeam = score.innings[0].battingTeamId;
    if (!scoringSession.inn2Order) scoringSession.inn2Order = (m.playingXI[batTeam] || []).slice();
    var order = scoringSession.inn2Order;
    function opts(ids, sel) {
      return ids.map(function (pid) {
        var role = playerRole(t, pid);
        return '<option value="' + pid + '"' + (sel === pid ? ' selected' : '') + '>' + esc(playerName(t, pid)) + (role ? ' (' + esc(role) + ')' : '') + '</option>';
      }).join('');
    }
    return '<div class="card"><h2>Innings break</h2><p><strong>' + esc(teamName(t, bowlTeam)) + '</strong> scored ' +
      s1.runs + '/' + s1.wickets + ' (' + s1.overs + ' ov). <strong>' + esc(teamName(t, batTeam)) + '</strong> need ' + (s1.runs + 1) + ' to win.</p>' +
      '<h3>' + esc(teamName(t, batTeam)) + ' batting order</h3>' +
      order.map(function (pid, i) {
        return '<div class="row"><span class="badge">' + (i + 1) + '</span><span style="flex:1">' + esc(playerName(t, pid)) + '</span>' +
          '<button class="btn btn-sm" data-inn2-move="-1" data-player="' + pid + '">↑</button><button class="btn btn-sm" data-inn2-move="1" data-player="' + pid + '">↓</button></div>';
      }).join('') +
      '<form id="inn2-form"><div class="form-grid">' +
      '<div><label for="inn2-striker">Opening striker</label><select id="inn2-striker">' + opts(order, order[0]) + '</select></div>' +
      '<div><label for="inn2-nonstriker">Opening non-striker</label><select id="inn2-nonstriker">' + opts(order, order[1]) + '</select></div>' +
      '<div><label for="inn2-bowler">Opening bowler (' + esc(teamName(t, bowlTeam)) + ')</label><select id="inn2-bowler">' + opts(m.playingXI[bowlTeam] || [], (m.playingXI[bowlTeam] || []).slice(-1)[0]) + '</select></div></div>' +
      '<div class="row" style="margin-top:.8rem"><button class="btn btn-primary" type="submit">Start innings 2 →</button>' +
      undoRedoHTML(score, m.id, 'Undo last ball of innings 1') + '</div></form></div>';
  }
  function wireInningsBreak(app, t, m, refreshAfterSave) {
    $all('[data-inn2-move]', app).forEach(function (btn) {
      btn.onclick = function () {
        var pid = btn.getAttribute('data-player'), dir = Number(btn.getAttribute('data-inn2-move'));
        var order = scoringSession.inn2Order; var i = order.indexOf(pid), j = i + dir;
        if (j < 0 || j >= order.length) return;
        order.splice(i, 1); order.splice(j, 0, pid); render();
      };
    });
    // The break's Undo button (id btn-undo) is wired by viewScoring's
    // shared undo handler — Storage.undoLastBall reopens innings 1.
    var form = $('#inn2-form');
    if (form) form.onsubmit = async function (e) {
      e.preventDefault();
      if (!can('match.setup', { match: m, tournament: t })) return toast('Not allowed.', 'error');
      var striker = $('#inn2-striker').value, nonStriker = $('#inn2-nonstriker').value, bowler = $('#inn2-bowler').value;
      if (striker === nonStriker) return toast('Opening batters must differ.', 'error');
      // buildMeta runs against the freshest score (cloud recompute on
      // conflict), so the target always matches innings 1 as stored.
      var res = await Storage.startInnings2(m.id, function (sc) {
        var s1 = Scoring.summary(replayInnings(t, m, sc.innings[0]));
        var batTeam = sc.innings[0].bowlingTeamId, bowlTeam = sc.innings[0].battingTeamId;
        return { battingTeamId: batTeam, bowlingTeamId: bowlTeam,
          battingOrder: scoringSession.inn2Order.slice(), bowlingXI: (m.playingXI[bowlTeam] || []).slice(),
          openingStrikerId: striker, openingNonStrikerId: nonStriker, openingBowlerId: bowler,
          target: s1.runs + 1, balls: [] };
      }, user().id);
      if (!res.ok) {
        toast(res.reason === 'already-started' ? 'Innings 2 already started by another scorer — refreshed.'
          : (res.error || 'Could not start innings 2.'), 'error');
        refreshAfterSave(); return;
      }
      Storage.logActivity(user().id, 'match.innings2', matchTitle(t, m) + ' · target ' + res.target);
      scoringSession.inn2Order = null;
      refreshAfterSave();
    };
  }

  function extraModal(type, t, m, baseBall, applyAndSave) {
    var settings = effSettings(t, m);
    var fields = '';
    if (type === 'wide') {
      fields = '<p class="small muted">Penalty: ' + settings.widePenaltyRuns + ' run(s), plus any runs run.</p>' +
        '<label for="ex-extra">Additional runs run (0–4)</label><input type="number" id="ex-extra" min="0" max="4" value="0">';
    } else if (type === 'noball') {
      fields = '<p class="small muted">Penalty: ' + settings.noBallPenaltyRuns + ' run(s)' + (settings.freeHitEnabled ? ' · next ball is a FREE HIT' : '') + '.</p>' +
        '<label for="ex-bat">Runs off the bat (0–6)</label><input type="number" id="ex-bat" min="0" max="6" value="0">' +
        '<label for="ex-extra">Bye runs on the no-ball (0–4)</label><input type="number" id="ex-extra" min="0" max="4" value="0">';
    } else if (type === 'overthrow') {
      fields = '<label for="ex-bat">Runs before overthrow (0–6)</label><input type="number" id="ex-bat" min="0" max="6" value="1">' +
        '<label for="ex-extra">Overthrow runs (1–4)</label><input type="number" id="ex-extra" min="1" max="4" value="1">';
    } else {
      fields = '<label for="ex-extra">' + (type === 'bye' ? 'Bye' : 'Leg-bye') + ' runs (1–4)</label><input type="number" id="ex-extra" min="1" max="4" value="1">';
    }
    openModal('<h3>' + esc({ wide: 'Wide', noball: 'No-ball', bye: 'Bye', legbye: 'Leg-bye', overthrow: 'Overthrow' }[type]) + '</h3>' + fields +
      '<div class="row" style="justify-content:flex-end;margin-top:1rem"><button class="btn" id="ex-cancel">Cancel</button>' +
      '<button class="btn btn-primary" id="ex-ok">Record ball</button></div>');
    $('#ex-cancel').onclick = closeModal;
    $('#ex-ok').onclick = function () {
      var b = baseBall();
      b.extraType = type;
      b.extraRuns = Math.max(0, Number(($('#ex-extra') || {}).value || 0));
      if ($('#ex-bat')) b.batRuns = Math.max(0, Number($('#ex-bat').value || 0));
      closeModal(); applyAndSave(b);
    };
  }

  function wicketModal(t, m, baseBall, applyAndSave) {
    var cur = loadScoringState(t, m);
    var state = cur.state;
    var bowlingXI = cur.innMeta.bowlingXI;
    openModal('<h3>Wicket</h3>' +
      (state.freeHitNext ? '<p><span class="badge badge-freehit">FREE HIT</span> Only run-out / retired hurt allowed.</p>' : '') +
      '<label for="wk-type">Dismissal</label><select id="wk-type">' +
      ['bowled', 'caught', 'lbw', 'runout', 'stumped', 'hitwicket', 'retiredhurt'].map(function (x) {
        var disabled = state.freeHitNext && x !== 'runout' && x !== 'retiredhurt';
        return '<option value="' + x + '"' + (disabled ? ' disabled' : '') + '>' + x + '</option>';
      }).join('') + '</select>' +
      '<label for="wk-out">Batter out</label><select id="wk-out">' +
      '<option value="striker">Striker — ' + esc(playerName(t, state.strikerId)) + '</option>' +
      '<option value="nonstriker">Non-striker — ' + esc(playerName(t, state.nonStrikerId)) + '</option></select>' +
      '<label for="wk-fielder">Fielder (caught / stumped / run-out)</label><select id="wk-fielder"><option value="">—</option>' +
      bowlingXI.map(function (pid) { return '<option value="' + pid + '">' + esc(playerName(t, pid)) + '</option>'; }).join('') + '</select>' +
      '<label for="wk-delivery">Delivery</label><select id="wk-delivery">' +
      '<option value="">Normal</option><option value="wide">Wide (e.g. stumped)</option><option value="noball">No-ball (run-out only)</option>' +
      '<option value="bye">Bye</option><option value="legbye">Leg-bye</option></select>' +
      '<label for="wk-runs">Runs completed (run-out)</label><input type="number" id="wk-runs" min="0" max="3" value="0">' +
      '<div class="row" style="justify-content:flex-end;margin-top:1rem"><button class="btn" id="wk-cancel">Cancel</button>' +
      '<button class="btn btn-danger" id="wk-ok">Record wicket</button></div>');
    $('#wk-cancel').onclick = closeModal;
    $('#wk-ok').onclick = function () {
      var b = baseBall();
      var outEnd = $('#wk-out').value;
      var delivery = $('#wk-delivery').value;
      var runs = Math.max(0, Number($('#wk-runs').value || 0));
      b.wicket = { type: $('#wk-type').value, outEnd: outEnd,
        outPlayerId: outEnd === 'striker' ? b.strikerId : b.nonStrikerId,
        fielderId: $('#wk-fielder').value || null };
      if (delivery === 'wide') { b.extraType = 'wide'; b.extraRuns = 0; }
      else if (delivery === 'noball') { b.extraType = 'noball'; b.batRuns = runs; }
      else if (delivery === 'bye' || delivery === 'legbye') { b.extraType = delivery; b.extraRuns = runs; }
      else b.batRuns = runs;
      closeModal(); applyAndSave(b);
    };
  }

  /* ---------- Auth / dashboard ---------- */
  function viewLogin(app) {
    if (user()) { navigate('#/dashboard'); return; }
    app.innerHTML = '<h1>Login</h1><div class="card" style="max-width:440px"><form id="login-form">' +
      '<label for="li-user">Username</label><input type="text" id="li-user" autocomplete="username" required>' +
      '<label for="li-pass">Password</label><input type="password" id="li-pass" autocomplete="current-password" required>' +
      '<button class="btn btn-primary" type="submit" style="margin-top:1rem;width:100%">Login</button></form>' +
      '<p class="small muted" style="margin-top:1rem">Fresh install? Log in as <strong>admin / admin123</strong>, then change the password and create accounts for your scorers.<br>' +
      'There is no public sign-up: an admin creates accounts. Visitors can watch matches without logging in.</p></div>';
    $('#login-form').onsubmit = async function (e) {
      e.preventDefault();
      var r = await Auth.login($('#li-user').value, $('#li-pass').value);
      if (!r.ok) return toast(r.error, 'error');
      toast('Welcome, ' + r.user.displayName + '.'); navigate('#/dashboard'); render();
    };
  }

  function viewDashboard(app) {
    var u = user();
    if (!u) { navigate('#/login'); return; }
    var tournaments = Storage.loadTournaments();
    var mine = tournaments.filter(function (t) {
      return t.ownerId === u.id || Permissions.tournamentRole(u, t) === 'co-owner';
    });
    var assigned = tournaments.filter(function (t) {
      var r = Permissions.tournamentRole(u, t);
      return t.ownerId !== u.id && (r === 'co-organizer' || r === 'scorer' || r === 'viewer');
    });
    var allMatches = Storage.loadMatches();
    var scorable = allMatches.filter(function (m) {
      return m.status !== 'completed' && can('match.score', { match: m, tournament: tLike(m) });
    });
    var myStandalone = allMatches.filter(function (m) {
      return Storage.isStandalone(m) && m.standalone.ownerId === u.id;
    });
    var html = '<h1>Dashboard</h1><p class="muted">Hello, ' + esc(u.displayName) + ' (' + esc(u.username) + ')' +
      (u.role === 'admin' ? ' · <span class="badge">Admin</span>' : '') + '</p>' +
      '<div class="row"><a class="btn btn-primary" href="#/tournament/new">+ New tournament</a>' +
      '<a class="btn" href="#/match/new-standalone">+ New standalone match</a>' +
      '<a class="btn" href="#/tournaments">Browse tournaments</a></div>' +
      '<h2>Matches you can score</h2>' +
      (scorable.length ? '<div class="grid grid-2">' + scorable.map(function (m) { return matchCard(tLike(m), m); }).join('') + '</div>'
        : '<div class="empty">No matches awaiting your scoring. Matches you own or are assigned to appear here.</div>') +
      '<h2>My standalone matches</h2>' +
      (myStandalone.length ? '<div class="grid grid-2">' + myStandalone.map(function (m) { return matchCard(tLike(m), m); }).join('') + '</div>'
        : '<div class="empty">No standalone matches yet. Arrange a one-off match without a tournament.</div>') +
      '<h2>My tournaments</h2>' +
      (mine.length ? '<div class="grid grid-2">' + mine.map(tournamentCard).join('') + '</div>' : '<div class="empty">You have not created or co-own a tournament yet.</div>') +
      '<h2>Assigned to me</h2>' +
      (assigned.length ? '<div class="grid grid-2">' + assigned.map(tournamentCard).join('') + '</div>' : '<div class="empty">No tournament assignments yet.</div>') +
      '<div class="card"><h3>Change password</h3><form id="pw-form"><div class="form-grid">' +
      '<div><label for="pw-cur">Current password</label><input type="password" id="pw-cur" required></div>' +
      '<div><label for="pw-new">New password (min 6)</label><input type="password" id="pw-new" required></div></div>' +
      '<button class="btn btn-primary" type="submit" style="margin-top:.7rem">Change password</button></form></div>';
    app.innerHTML = html;
    $('#pw-form').onsubmit = async function (e) {
      e.preventDefault();
      var r = await Auth.changeOwnPassword(u, $('#pw-cur').value, $('#pw-new').value);
      if (!r.ok) return toast(r.error, 'error');
      toast('Password changed.'); render();
    };
  }

  /* ---------- Admin ---------- */
  function adminGuard(app) {
    if (!Permissions.isAdmin(user())) {
      app.innerHTML = '<div class="empty"><h2>Admin only</h2><p>Log in as an admin to use this page.</p><p><a class="btn btn-primary" href="#/login">Login</a></p></div>';
      return false;
    }
    return true;
  }
  function viewAdminUsers(app) {
    if (!adminGuard(app)) return;
    var users = Storage.loadUsers();
    var html = '<h1>User management</h1><div class="card"><h3>Create user</h3><form id="nu-form"><div class="form-grid">' +
      '<div><label for="nu-user">Username *</label><input type="text" id="nu-user" required></div>' +
      '<div><label for="nu-name">Display name</label><input type="text" id="nu-name"></div>' +
      '<div><label for="nu-pass">Password (min 6) *</label><input type="text" id="nu-pass" required></div>' +
      '<div><label for="nu-role">Role</label><select id="nu-role"><option value="user">User</option><option value="admin">Admin</option></select></div></div>' +
      '<button class="btn btn-primary" type="submit" style="margin-top:.7rem">Create user</button></form></div>' +
      '<div class="card"><div class="table-wrap"><table><thead><tr><th>User</th><th>Role</th><th>Status</th><th>Created</th><th></th></tr></thead><tbody>';
    users.forEach(function (u) {
      html += '<tr><td><strong>' + esc(u.displayName) + '</strong> <span class="muted small">(' + esc(u.username) + ')</span></td>' +
        '<td><span class="badge">' + esc(u.role) + '</span></td><td>' + (u.active ? 'Active' : '<span style="color:var(--danger);font-weight:700">Deactivated</span>') + '</td>' +
        '<td class="small">' + fmtTime(u.createdAt) + '</td><td><div class="row">' +
        '<button class="btn btn-sm" data-edit-user="' + u.id + '">Edit</button>' +
        '<button class="btn btn-sm" data-reset-user="' + u.id + '">Reset password</button>' +
        (u.id !== user().id ? '<button class="btn btn-sm btn-danger" data-del-user="' + u.id + '">Delete</button>' : '') +
        '</div></td></tr>';
    });
    html += '</tbody></table></div></div>';
    app.innerHTML = html;
    $('#nu-form').onsubmit = async function (e) {
      e.preventDefault();
      var r = await Auth.createUser(user(), { username: $('#nu-user').value, displayName: $('#nu-name').value,
        password: $('#nu-pass').value, role: $('#nu-role').value });
      if (!r.ok) return toast(r.error, 'error');
      toast('User created.'); render();
    };
    $all('[data-edit-user]', app).forEach(function (btn) {
      btn.onclick = function () {
        var u = Auth.findUser(btn.getAttribute('data-edit-user'));
        openModal('<h3>Edit user — ' + esc(u.username) + '</h3>' +
          '<label for="eu-name">Display name</label><input type="text" id="eu-name" value="' + esc(u.displayName) + '">' +
          '<label for="eu-role">Role</label><select id="eu-role"><option value="user"' + (u.role === 'user' ? ' selected' : '') + '>User</option><option value="admin"' + (u.role === 'admin' ? ' selected' : '') + '>Admin</option></select>' +
          '<label class="check-line" style="margin-top:.7rem"><input type="checkbox" id="eu-active"' + (u.active ? ' checked' : '') + '> Active (deactivated users cannot log in)</label>' +
          '<div class="row" style="justify-content:flex-end;margin-top:1rem"><button class="btn" id="eu-cancel">Cancel</button><button class="btn btn-primary" id="eu-ok">Save</button></div>');
        $('#eu-cancel').onclick = closeModal;
        $('#eu-ok').onclick = async function () {
          var r = await Auth.updateUser(user(), u.id, { displayName: $('#eu-name').value, role: $('#eu-role').value, active: $('#eu-active').checked });
          if (!r.ok) return toast(r.error, 'error');
          closeModal(); toast('User updated.'); render();
        };
      };
    });
    $all('[data-reset-user]', app).forEach(function (btn) {
      btn.onclick = function () {
        var u = Auth.findUser(btn.getAttribute('data-reset-user'));
        openModal('<h3>Reset password — ' + esc(u.username) + '</h3>' +
          '<label for="rp-pass">New password (min 6)</label><input type="text" id="rp-pass">' +
          '<div class="row" style="justify-content:flex-end;margin-top:1rem"><button class="btn" id="rp-cancel">Cancel</button><button class="btn btn-primary" id="rp-ok">Reset</button></div>');
        $('#rp-cancel').onclick = closeModal;
        $('#rp-ok').onclick = async function () {
          var r = await Auth.resetPassword(user(), u.id, $('#rp-pass').value);
          if (!r.ok) return toast(r.error, 'error');
          closeModal(); toast('Password reset for ' + u.username + '.'); render();
        };
      };
    });
    $all('[data-del-user]', app).forEach(function (btn) {
      btn.onclick = function () {
        var u = Auth.findUser(btn.getAttribute('data-del-user'));
        confirmModal('Delete user?', 'Delete "' + u.username + '"? Their tournaments remain but lose their owner account.', 'Delete', async function () {
          var r = await Auth.deleteUser(user(), u.id);
          if (!r.ok) return toast(r.error, 'error');
          toast('User deleted.'); render();
        });
      };
    });
  }

  function viewAdminSettings(app) {
    if (!adminGuard(app)) return;
    app.innerHTML = '<h1>Global settings</h1><div class="card"><p class="small muted">These defaults apply to every tournament unless overridden at tournament or match level.</p>' +
      settingsEditorHTML('global', null, null) + '</div>';
    wireSettingsEditor(app, 'global', null, null, true);
  }

  function viewAdminActivity(app) {
    if (!adminGuard(app)) return;
    var log = Storage.loadActivity().slice(0, 200);
    var html = '<h1>Activity log</h1><div class="card">';
    if (!log.length) html += '<div class="empty">No activity recorded yet.</div>';
    else {
      html += '<div class="table-wrap"><table><thead><tr><th>When</th><th>Who</th><th>Action</th><th>Details</th></tr></thead><tbody>' +
        log.map(function (e) {
          return '<tr><td class="small">' + fmtTime(e.at) + '</td><td>' + esc(userName(e.userId)) + '</td>' +
            '<td><span class="badge">' + esc(e.action) + '</span></td><td class="small">' + esc(e.details) + '</td></tr>';
        }).join('') + '</tbody></table></div>';
    }
    app.innerHTML = html + '</div>';
  }

  function viewAdminData(app) {
    if (!adminGuard(app)) return;
    var tournaments = Storage.loadTournaments();
    var where = Backend.isCloud() ? 'on the server (shared by every device)' : 'in this browser';
    app.innerHTML = '<h1>Data — backup &amp; restore</h1>' +
      '<div class="card"><h3>Full backup</h3><p class="small muted">Downloads the full dataset (users, tournaments, matches, scores, settings, activity) as one JSON file. ' +
      'Importing replaces the whole dataset ' + where + '. The same file format works in both modes — export locally, import in the cloud to migrate.</p>' +
      '<div class="row"><button class="btn btn-primary" id="btn-export-all">Export full dataset JSON</button></div>' +
      '<label for="import-file" style="margin-top:1rem">Import backup JSON</label>' +
      '<input type="file" id="import-file" accept=".json,application/json">' +
      '<button class="btn btn-danger" id="btn-import" style="margin-top:.7rem">Import &amp; replace dataset</button></div>' +
      '<div class="card"><h3>Per-tournament export</h3>' +
      (tournaments.length ? tournaments.map(function (t) {
        return '<div class="row spread" style="border-bottom:1px solid var(--line);padding:.4rem 0"><span>' + esc(t.name) + '</span>' +
          '<button class="btn btn-sm" data-export-t="' + t.id + '">Export JSON</button></div>';
      }).join('') : '<div class="empty">No tournaments.</div>') + '</div>' +
      '<div class="card card-danger"><h3>Danger zone — factory reset</h3>' +
      '<p class="small muted">Erase <strong>all</strong> cricket data ' + where + ' — every user, tournament, match, and score — ' +
      'and start completely fresh with only the default admin account (<code>admin</code> / <code>admin123</code>). ' +
      'Export a full backup first if you might need this data again.</p>' +
      '<button class="btn btn-danger" id="btn-factory-reset">Reset app data…</button></div>';
    $('#btn-export-all').onclick = async function () {
      try {
        downloadJSON('cricket-backup-' + new Date().toISOString().slice(0, 10) + '.json', await Storage.exportDataset());
        Storage.logActivity(user().id, 'data.export', 'Full dataset exported');
        toast('Backup downloaded.');
      } catch (e) { toast(e.message || 'Export failed.', 'error'); }
    };
    $('#btn-import').onclick = function () {
      var file = $('#import-file').files[0];
      if (!file) return toast('Choose a backup file first.', 'error');
      var reader = new FileReader();
      reader.onload = function () {
        var data;
        try { data = JSON.parse(reader.result); } catch (e) { return toast('File is not valid JSON.', 'error'); }
        var v = Storage.validateDataset(data);
        if (!v.ok) return toast(v.error, 'error');
        confirmModal('Replace dataset?', 'Importing replaces ALL cricket data ' + where + ' (users, tournaments, matches, scores). Continue?', 'Replace dataset', async function () {
          var r = await Storage.importDataset(data);
          if (!r.ok) return toast(r.error, 'error');
          toast('Dataset imported. Please log in again.'); navigate('#/login'); render();
        });
      };
      reader.readAsText(file);
    };
    $all('[data-export-t]', app).forEach(function (btn) {
      btn.onclick = async function () {
        var t = Storage.getTournament(btn.getAttribute('data-export-t'));
        try {
          downloadJSON('tournament-' + t.id + '.json', await Storage.exportTournament(t.id));
          toast('Tournament exported.');
        } catch (e) { toast(e.message || 'Export failed.', 'error'); }
      };
    });
    $('#btn-factory-reset').onclick = function () {
      typedConfirmModal('Reset app data?',
        'This permanently deletes every user, tournament, match, and score stored ' + where + ', then reseeds a fresh app with only the admin account. You will be logged out.',
        'RESET', 'Reset everything', async function () {
          if (!can('data.reset')) return toast('Admin only.', 'error');
          var r = await Storage.factoryReset();
          if (r && !r.ok) return toast(r.error || 'Reset failed.', 'error');
          toast('App reset — fresh start. Log in as admin / admin123.');
          navigate('#/'); render();
        });
    };
  }

  /* ---------- init ---------- */
  // Cloud live updates: the backend polls /api/changes and reports
  // what changed. Never clobber an open modal (defer to closeModal);
  // on the scoring page, warn + reset picks when another scorer's
  // ball lands, mirroring the local cross-tab behavior.
  function handleRemoteChange(info) {
    if ($('#modal-backdrop')) { pendingRemoteRender = true; return; }
    var seg = currentRoute.segments || [];
    if (seg[0] === 'match' && seg[2] === 'score' && scoringSession) {
      var fresh = Storage.loadScore(seg[1]);
      var freshAt = fresh ? fresh.updatedAt : null;
      if (freshAt !== scoringSession.loadedUpdatedAt) {
        toast('Score updated by ' + userName(fresh && fresh.updatedBy) + ' — refreshed.', 'error');
        scoringSession.loadedUpdatedAt = freshAt;
        scoringSession.pickedBatterId = null; scoringSession.pickedBowlerId = null;
      }
    }
    render();
  }
  Backend.setHandlers({
    onRemoteChange: handleRemoteChange,
    onAuthLost: function () {
      toast('Session expired — please log in again.', 'error');
      var seg = currentRoute.segments || [];
      if (seg[0] === 'admin' || seg[0] === 'dashboard') navigate('#/login');
      render();
    },
    onModeChange: updateModeBadge
  });
  window.addEventListener('hashchange', render);
  window.addEventListener('storage', function (e) {
    // Cross-tab live updates (local mode only; cloud polls instead).
    if (Backend.isCloud()) return;
    if (!e.key || e.key.indexOf('cricket_') !== 0) return;
    var seg = currentRoute.segments || [];
    var modalOpen = !!$('#modal-backdrop');
    if (modalOpen) return;
    if (seg[0] === 'match' && seg[2] === 'score') {
      // Scoring tab: warn instead of clobbering in-progress work
      var fresh = Storage.loadScore(seg[1]);
      if (fresh && scoringSession && fresh.updatedAt !== scoringSession.loadedUpdatedAt) {
        toast('Score updated in another tab by ' + userName(fresh.updatedBy) + ' — reloading.', 'error');
        scoringSession.loadedUpdatedAt = fresh.updatedAt;
        scoringSession.pickedBatterId = null; scoringSession.pickedBowlerId = null;
        render();
      }
      return;
    }
    render();
  });
  var appEl = $('#app');
  if (appEl) appEl.innerHTML = '<div class="empty">Loading…</div>';
  Backend.init().then(function () { render(); });
})();

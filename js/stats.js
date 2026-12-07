/*
 * stats.js — Player statistics: Man of the Match impact points and
 * tournament aggregates (batting / bowling / fielding tables, Orange
 * Cap = most runs, Purple Cap = most wickets).
 *
 * Pure module (no DOM): loadable in the browser (window.Stats) and in
 * Node (module.exports). Derived innings state comes from replaying
 * ball events through Scoring.replay(), exactly like the scorecard.
 *
 * MAN OF THE MATCH POINTS FORMULA
 *   Batting:  1 pt per run; +1 per four; +2 per six;
 *             milestone +10 at 50 runs and +15 more at 100;
 *             strike-rate bonus (min 10 balls faced): SR >= 150 -> +10,
 *             SR >= 200 -> +20 (highest tier only);
 *             not out at innings end -> +5.
 *   Bowling:  25 pts per wicket; haul bonus: 3 wickets -> +10,
 *             5 wickets -> +20 (highest tier only); +5 per maiden;
 *             economy bonus (min 2 overs bowled): econ <= 6 -> +10,
 *             econ <= 4 -> +20 (highest tier only).
 *   Fielding: +10 per catch, +10 per stumping, +10 per run-out
 *             credited to the fielder.
 *   Winning-team bonus: +10 to every player in the winning team's
 *             playing XI (no bonus for ties / no-results).
 *   MoM = highest total. Tie-breaks, in order: player from the winning
 *   team; more wickets; more runs; fewer balls faced; earlier batting
 *   order; then name (deterministic last resort).
 *
 * Context (ctx) accepted by both entry points:
 *   { settings }          effective settings for the match, OR
 *   { globalSettings, tournament } to resolve via Settings.effective
 *   { playerNames: {id: name}, teamNames: {id: name} } for display names
 * computeTournamentStats resolves settings per match from
 * ctx.globalSettings + the tournament when ctx.settings is absent.
 */
(function (global) {
  'use strict';

  var Scoring = (typeof module !== 'undefined' && module.exports)
    ? require('./scoring.js') : global.Scoring;
  var Settings = (typeof module !== 'undefined' && module.exports)
    ? require('./settings.js') : global.Settings;

  function effectiveSettings(match, ctx) {
    ctx = ctx || {};
    if (ctx.settings) return ctx.settings;
    if (Settings) return Settings.effective(ctx.globalSettings || null, ctx.tournament || null, match || null);
    return {};
  }

  function inningsState(match, innMeta, settings, playerNames) {
    var state = Scoring.replay({
      battingTeamId: innMeta.battingTeamId, bowlingTeamId: innMeta.bowlingTeamId,
      battingOrder: innMeta.battingOrder, bowlingXI: innMeta.bowlingXI,
      openingStrikerId: innMeta.openingStrikerId, openingNonStrikerId: innMeta.openingNonStrikerId,
      openingBowlerId: innMeta.openingBowlerId,
      settings: settings, target: innMeta.target == null ? null : innMeta.target,
      playerNames: playerNames || {}
    }, innMeta.balls || []);
    if (innMeta.endedManually) {
      state.inningsEnded = true; state.endReason = 'declared';
      state.pendingBatterEnd = null; state.pendingBowler = false;
    }
    return state;
  }

  function fmt1(n) { return Math.round(n * 10) / 10; }

  /*
   * computeMatchImpact(match, score, ctx)
   * Returns { mom: {playerId, points, breakdown} | null, ranked: [...] }.
   * mom is null when no ball was bowled (e.g. no-result washout).
   * Each ranked entry: {playerId, name, teamId, teamName,
   *   batting, bowling, fielding, bonus, total, detail:[lines],
   *   breakdown:{batting,bowling,fielding,bonus,total,detail},
   *   runs, wickets, ballsFaced, battingPos}
   */
  function computeMatchImpact(match, score, ctx) {
    ctx = ctx || {};
    var settings = effectiveSettings(match, ctx);
    var playerNames = ctx.playerNames || {};
    var teamNames = ctx.teamNames || {};
    var entries = {};
    function entry(pid) {
      if (!entries[pid]) {
        entries[pid] = {
          playerId: pid, name: playerNames[pid] || pid, teamId: null,
          teamName: null, xiIndex: 99, battingPos: null,
          runs: 0, ballsFaced: 0, wickets: 0,
          fielding: { catches: 0, stumpings: 0, runouts: 0 },
          points: { batting: 0, bowling: 0, fielding: 0, bonus: 0 },
          detail: []
        };
      }
      return entries[pid];
    }
    // Seed every playing-XI member (winning-team bonus applies to all).
    [match.teamAId, match.teamBId].forEach(function (tid) {
      if (!tid) return;
      ((match.playingXI || {})[tid] || []).forEach(function (pid, i) {
        var e = entry(pid); e.teamId = tid; e.xiIndex = i;
      });
    });

    var totalBalls = 0;
    ((score && score.innings) || []).forEach(function (inn) {
      // Swap events are not balls bowled — they must not make a
      // ball-less match look played for MoM purposes.
      totalBalls += (inn.balls || []).filter(function (x) { return !Scoring.isSwapEvent(x); }).length;
      var st = inningsState(match, inn, settings, playerNames);

      // Batting points
      Object.keys(st.batting).forEach(function (pid) {
        var b = st.batting[pid];
        if (!b.batted) return;
        var e = entry(pid);
        e.teamId = inn.battingTeamId;
        e.runs = b.runs; e.ballsFaced = b.balls;
        if (b.battingPos != null) e.battingPos = b.battingPos;
        var pts = b.runs;
        e.detail.push('Runs ' + b.runs + ' (+' + b.runs + ')');
        if (b.fours) { pts += b.fours; e.detail.push('Fours ' + b.fours + ' (+' + b.fours + ')'); }
        if (b.sixes) { pts += 2 * b.sixes; e.detail.push('Sixes ' + b.sixes + ' (+' + (2 * b.sixes) + ')'); }
        if (b.runs >= 50) { pts += 10; e.detail.push('Fifty milestone (+10)'); }
        if (b.runs >= 100) { pts += 15; e.detail.push('Century milestone (+15)'); }
        if (b.balls >= 10) {
          var sr = b.runs * 100 / b.balls;
          if (sr >= 200) { pts += 20; e.detail.push('Strike rate ' + fmt1(sr) + ' (+20)'); }
          else if (sr >= 150) { pts += 10; e.detail.push('Strike rate ' + fmt1(sr) + ' (+10)'); }
        }
        if (!b.out && st.inningsEnded) { pts += 5; e.detail.push('Not out (+5)'); }
        e.points.batting = pts;
      });

      // Bowling points
      Object.keys(st.bowling).forEach(function (pid) {
        var bw = st.bowling[pid];
        var ballsBowled = (inn.balls || []).filter(function (x) { return x.bowlerId === pid; }).length;
        if (!ballsBowled && !bw.legalBalls && !bw.runs && !bw.wickets) return;
        var e = entry(pid);
        e.teamId = inn.bowlingTeamId;
        e.wickets = bw.wickets;
        var pts = 25 * bw.wickets;
        if (bw.wickets) e.detail.push('Wickets ' + bw.wickets + ' (+' + pts + ')');
        if (bw.wickets >= 5) { pts += 20; e.detail.push('5-wicket haul (+20)'); }
        else if (bw.wickets >= 3) { pts += 10; e.detail.push('3-wicket haul (+10)'); }
        if (bw.maidens) { pts += 5 * bw.maidens; e.detail.push('Maidens ' + bw.maidens + ' (+' + (5 * bw.maidens) + ')'); }
        if (bw.legalBalls >= 12) {
          var econ = bw.runs / (bw.legalBalls / 6);
          if (econ <= 4) { pts += 20; e.detail.push('Economy ' + fmt1(econ) + ' (+20)'); }
          else if (econ <= 6) { pts += 10; e.detail.push('Economy ' + fmt1(econ) + ' (+10)'); }
        }
        e.points.bowling = pts;
      });

      // Fielding credits
      (inn.balls || []).forEach(function (ball) {
        if (!ball.wicket || !ball.wicket.fielderId) return;
        var e = entry(ball.wicket.fielderId);
        e.teamId = inn.bowlingTeamId;
        if (ball.wicket.type === 'caught') e.fielding.catches++;
        else if (ball.wicket.type === 'stumped') e.fielding.stumpings++;
        else if (ball.wicket.type === 'runout') e.fielding.runouts++;
      });
    });

    var winner = (match.result && match.result.type === 'win') ? match.result.winnerTeamId : null;
    var ranked = Object.keys(entries).map(function (pid) {
      var e = entries[pid];
      var f = e.fielding;
      if (f.catches) e.detail.push('Catches ' + f.catches + ' (+' + (10 * f.catches) + ')');
      if (f.stumpings) e.detail.push('Stumpings ' + f.stumpings + ' (+' + (10 * f.stumpings) + ')');
      if (f.runouts) e.detail.push('Run-outs ' + f.runouts + ' (+' + (10 * f.runouts) + ')');
      e.points.fielding = 10 * (f.catches + f.stumpings + f.runouts);
      if (winner && e.teamId === winner) {
        e.points.bonus = 10;
        e.detail.push('Winning team (+10)');
      }
      e.teamName = e.teamId ? (teamNames[e.teamId] || e.teamId) : null;
      var total = e.points.batting + e.points.bowling + e.points.fielding + e.points.bonus;
      return {
        playerId: e.playerId, name: e.name, teamId: e.teamId, teamName: e.teamName,
        batting: e.points.batting, bowling: e.points.bowling,
        fielding: e.points.fielding, bonus: e.points.bonus, total: total,
        detail: e.detail,
        breakdown: { batting: e.points.batting, bowling: e.points.bowling,
          fielding: e.points.fielding, bonus: e.points.bonus, total: total, detail: e.detail.slice() },
        runs: e.runs, wickets: e.wickets, ballsFaced: e.ballsFaced,
        battingPos: e.battingPos != null ? e.battingPos : 50 + e.xiIndex
      };
    });
    ranked.sort(function (a, b) {
      if (b.total !== a.total) return b.total - a.total;
      var aw = winner && a.teamId === winner ? 1 : 0;
      var bw = winner && b.teamId === winner ? 1 : 0;
      if (bw !== aw) return bw - aw;
      if (b.wickets !== a.wickets) return b.wickets - a.wickets;
      if (b.runs !== a.runs) return b.runs - a.runs;
      if (a.ballsFaced !== b.ballsFaced) return a.ballsFaced - b.ballsFaced;
      if (a.battingPos !== b.battingPos) return a.battingPos - b.battingPos;
      return String(a.name).localeCompare(String(b.name));
    });

    var mom = null;
    if (totalBalls > 0 && ranked.length) {
      var top = ranked[0];
      mom = { playerId: top.playerId, points: top.total, breakdown: top.breakdown };
    }
    return { mom: mom, ranked: ranked };
  }

  /*
   * computeTournamentStats(tournament, matches, scoresByMatchId, ctx)
   * Aggregates COMPLETED matches only. Returns:
   * { completedMatches, batting:[rows], bowling:[rows], fielding:[rows],
   *   leaders:{mostRuns, mostWickets}, momAwards:[{matchId, playerId, points, auto}] }
   * Batting row: {playerId,name,teamId,teamName,mat,inns,no,runs,hs,hsNotOut,ave,bf,sr,hundreds,fifties,fours,sixes}
   * Bowling row: {playerId,name,teamId,teamName,mat,inns,overs,legalBalls,maidens,runs,wkts,bbi,ave,econ,sr}
   * Averages/economy/SR are null when undefined (rendered as '—').
   */
  function computeTournamentStats(tournament, matches, scoresByMatchId, ctx) {
    ctx = ctx || {};
    var playerNames = {}, teamNames = {}, playerTeam = {};
    (tournament.players || []).forEach(function (p) {
      playerNames[p.id] = p.name; playerTeam[p.id] = p.teamId;
    });
    (tournament.teams || []).forEach(function (t) { teamNames[t.id] = t.name; });

    var completed = (matches || []).filter(function (m) { return m.status === 'completed'; });
    var bat = {}, bowl = {}, field = {}, momAwards = [];
    function batRow(pid) {
      if (!bat[pid]) bat[pid] = { playerId: pid, mat: 0, inns: 0, no: 0, runs: 0, hs: 0, hsNotOut: false, bf: 0, hundreds: 0, fifties: 0, fours: 0, sixes: 0 };
      return bat[pid];
    }
    function bowlRow(pid) {
      if (!bowl[pid]) bowl[pid] = { playerId: pid, mat: 0, inns: 0, legalBalls: 0, maidens: 0, runs: 0, wkts: 0, bbiWkts: -1, bbiRuns: 0 };
      return bowl[pid];
    }
    function fieldRow(pid) {
      if (!field[pid]) field[pid] = { playerId: pid, catches: 0, stumpings: 0, runouts: 0 };
      return field[pid];
    }

    completed.forEach(function (m) {
      var score = (scoresByMatchId || {})[m.id] || null;
      [m.teamAId, m.teamBId].forEach(function (tid) {
        if (!tid) return;
        ((m.playingXI || {})[tid] || []).forEach(function (pid) {
          batRow(pid).mat++; bowlRow(pid).mat++;
          if (!playerTeam[pid]) playerTeam[pid] = tid;
        });
      });
      if (m.result && m.result.mom) {
        momAwards.push({ matchId: m.id, playerId: m.result.mom.playerId,
          points: m.result.mom.points, auto: m.result.mom.auto !== false });
      }
      if (!score || !score.innings) return;
      var settings = effectiveSettings(m, { globalSettings: ctx.globalSettings, tournament: tournament, settings: ctx.settings });
      score.innings.forEach(function (inn) {
        var st = inningsState(m, inn, settings, playerNames);
        Object.keys(st.batting).forEach(function (pid) {
          var b = st.batting[pid];
          if (!b.batted) return;
          var r = batRow(pid);
          r.inns++; r.runs += b.runs; r.bf += b.balls;
          r.fours += b.fours; r.sixes += b.sixes;
          if (!b.out) r.no++;
          if (b.runs > r.hs || (b.runs === r.hs && !b.out && !r.hsNotOut)) { r.hs = b.runs; r.hsNotOut = !b.out; }
          if (b.runs >= 100) r.hundreds++;
          else if (b.runs >= 50) r.fifties++;
        });
        Object.keys(st.bowling).forEach(function (pid) {
          var bw = st.bowling[pid];
          var ballsBowled = (inn.balls || []).filter(function (x) { return x.bowlerId === pid; }).length;
          if (!ballsBowled) return;
          var r = bowlRow(pid);
          r.inns++; r.legalBalls += bw.legalBalls; r.maidens += bw.maidens;
          r.runs += bw.runs; r.wkts += bw.wickets;
          if (bw.wickets > r.bbiWkts || (bw.wickets === r.bbiWkts && bw.runs < r.bbiRuns)) {
            r.bbiWkts = bw.wickets; r.bbiRuns = bw.runs;
          }
        });
        (inn.balls || []).forEach(function (ball) {
          if (!ball.wicket || !ball.wicket.fielderId) return;
          var r = fieldRow(ball.wicket.fielderId);
          if (ball.wicket.type === 'caught') r.catches++;
          else if (ball.wicket.type === 'stumped') r.stumpings++;
          else if (ball.wicket.type === 'runout') r.runouts++;
        });
      });
    });

    function decorate(r) {
      r.name = playerNames[r.playerId] || r.playerId;
      r.teamId = playerTeam[r.playerId] || null;
      r.teamName = r.teamId ? (teamNames[r.teamId] || r.teamId) : null;
      return r;
    }
    var batting = Object.keys(bat).map(function (pid) { return bat[pid]; })
      .filter(function (r) { return r.inns > 0; })
      .map(function (r) {
        decorate(r);
        var dismissals = r.inns - r.no;
        r.ave = dismissals > 0 ? r.runs / dismissals : null;
        r.sr = r.bf > 0 ? r.runs * 100 / r.bf : null;
        return r;
      })
      .sort(function (a, b) {
        if (b.runs !== a.runs) return b.runs - a.runs;
        return (b.sr || 0) - (a.sr || 0) || String(a.name).localeCompare(String(b.name));
      });
    var bowling = Object.keys(bowl).map(function (pid) { return bowl[pid]; })
      .filter(function (r) { return r.inns > 0; })
      .map(function (r) {
        decorate(r);
        r.overs = Scoring.oversString(r.legalBalls);
        r.bbi = r.bbiWkts >= 0 ? (r.bbiWkts + '/' + r.bbiRuns) : null;
        r.ave = r.wkts > 0 ? r.runs / r.wkts : null;
        r.econ = r.legalBalls > 0 ? r.runs / (r.legalBalls / 6) : null;
        r.sr = r.wkts > 0 ? r.legalBalls / r.wkts : null;
        return r;
      })
      .sort(function (a, b) {
        if (b.wkts !== a.wkts) return b.wkts - a.wkts;
        var av = a.ave == null ? Infinity : a.ave, bv = b.ave == null ? Infinity : b.ave;
        if (av !== bv) return av - bv;
        return String(a.name).localeCompare(String(b.name));
      });
    var fielding = Object.keys(field).map(function (pid) { return field[pid]; })
      .map(function (r) { decorate(r); r.total = r.catches + r.stumpings + r.runouts; return r; })
      .filter(function (r) { return r.total > 0; })
      .sort(function (a, b) { return b.total - a.total || String(a.name).localeCompare(String(b.name)); });

    // Leaders with documented tie-breaks.
    var mostRuns = null;
    batting.forEach(function (r) {
      if (r.runs <= 0) return;
      if (!mostRuns || r.runs > mostRuns.runs ||
          (r.runs === mostRuns.runs && (r.inns < mostRuns.inns ||
            (r.inns === mostRuns.inns && (r.sr || 0) > (mostRuns.sr || 0))))) mostRuns = r;
    });
    var mostWickets = null;
    bowling.forEach(function (r) {
      if (r.wkts <= 0) return;
      if (!mostWickets || r.wkts > mostWickets.wkts) { mostWickets = r; return; }
      if (r.wkts === mostWickets.wkts) {
        var av = r.ave == null ? Infinity : r.ave, bv = mostWickets.ave == null ? Infinity : mostWickets.ave;
        if (av < bv) { mostWickets = r; return; }
        if (av === bv) {
          var ae = r.econ == null ? Infinity : r.econ, be = mostWickets.econ == null ? Infinity : mostWickets.econ;
          if (ae < be) mostWickets = r;
        }
      }
    });

    return { completedMatches: completed.length, batting: batting, bowling: bowling,
      fielding: fielding, leaders: { mostRuns: mostRuns, mostWickets: mostWickets },
      momAwards: momAwards };
  }

  var api = { computeMatchImpact: computeMatchImpact, computeTournamentStats: computeTournamentStats };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.Stats = api;
})(typeof window !== 'undefined' ? window : globalThis);

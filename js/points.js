/*
 * points.js — Points table + Net Run Rate (pure, Node-testable).
 *
 * Method (documented):
 *  - Only matches with status 'completed' count. P = played.
 *  - Win = pointsWin, Tie = pointsTie, No-result = pointsNoResult (from settings).
 *  - Bonus point (if bonusPointEnabled): +1 to the winner when the winner's
 *    run rate >= 1.25 x loser's run rate. Run rates use NRR-adjusted overs
 *    (all-out innings count the full overs quota).
 *  - NRR = (runsFor / oversFaced) - (runsAgainst / oversBowled), where a
 *    side bowled out is charged its FULL overs quota for oversFaced, and
 *    the bowling side is credited the same full quota for oversBowled.
 *    No-result matches are excluded from NRR aggregates entirely.
 *  - Sorting: points desc, then the configured tiebreakers in order:
 *      'nrr'        -> higher NRR first
 *      'headToHead' -> more points earned in matches between the two tied
 *                      teams (pairwise mini-league, incl. bonus points)
 *      'wins'       -> more wins first
 *    Final fallback: team name A-Z (stable, deterministic).
 *
 * Input matches must carry result.innings:
 *   [{ teamId, runs, wickets, legalBalls, allOut, oversQuota }, ...]
 * (the app stores this when a match completes; tests construct it directly).
 */
(function (global) {
  'use strict';

  function adjustedBalls(inn) {
    if (inn.allOut && inn.oversQuota != null) return inn.oversQuota * 6;
    return inn.legalBalls || 0;
  }
  function runRate(inn) {
    var b = adjustedBalls(inn);
    return b ? inn.runs / (b / 6) : 0;
  }

  function computePointsTable(teams, matches, settings) {
    var s = settings || {};
    var ptsWin = s.pointsWin == null ? 2 : s.pointsWin;
    var ptsTie = s.pointsTie == null ? 1 : s.pointsTie;
    var ptsNR = s.pointsNoResult == null ? 1 : s.pointsNoResult;
    var bonusOn = !!s.bonusPointEnabled;

    var rows = {};
    (teams || []).forEach(function (t) {
      rows[t.id] = { teamId: t.id, name: t.name, P: 0, W: 0, L: 0, T: 0, NR: 0,
        Pts: 0, bonus: 0, runsFor: 0, ballsFaced: 0, runsAgainst: 0, ballsBowled: 0, NRR: 0 };
    });

    // Per-match points ledger (for head-to-head)
    var ledger = []; // {aId,bId,aPts,bPts}

    (matches || []).filter(function (m) { return m.status === 'completed' && m.result; })
      .forEach(function (m) {
        var a = rows[m.teamAId], b = rows[m.teamBId];
        if (!a || !b) return;
        a.P++; b.P++;
        var r = m.result;
        var aPts = 0, bPts = 0;
        if (r.type === 'nr') {
          a.NR++; b.NR++; aPts = ptsNR; bPts = ptsNR;
        } else if (r.type === 'tie') {
          a.T++; b.T++; aPts = ptsTie; bPts = ptsTie;
        } else if (r.type === 'win') {
          var winner = r.winnerTeamId === m.teamAId ? a : b;
          var loser = winner === a ? b : a;
          winner.W++; loser.L++;
          var wPts = ptsWin, bonus = 0;
          if (bonusOn && r.innings && r.innings.length === 2) {
            var wInn = r.innings.filter(function (i) { return i.teamId === r.winnerTeamId; })[0];
            var lInn = r.innings.filter(function (i) { return i.teamId !== r.winnerTeamId; })[0];
            if (wInn && lInn && runRate(lInn) > 0 && runRate(wInn) >= 1.25 * runRate(lInn)) bonus = 1;
            if (wInn && lInn && runRate(lInn) === 0 && runRate(wInn) > 0) bonus = 1;
          }
          winner.bonus += bonus; wPts += bonus;
          if (winner === a) aPts = wPts; else bPts = wPts;
        }
        a.Pts += aPts; b.Pts += bPts;
        ledger.push({ aId: m.teamAId, bId: m.teamBId, aPts: aPts, bPts: bPts });

        // NRR aggregates (skip no-result matches)
        if (r.type !== 'nr' && r.innings) {
          r.innings.forEach(function (inn) {
            var batRow = rows[inn.teamId];
            var bowlRow = inn.teamId === m.teamAId ? b : a;
            if (!batRow || !bowlRow) return;
            var balls = adjustedBalls(inn);
            batRow.runsFor += inn.runs; batRow.ballsFaced += balls;
            bowlRow.runsAgainst += inn.runs; bowlRow.ballsBowled += balls;
          });
        }
      });

    Object.keys(rows).forEach(function (id) {
      var r = rows[id];
      var rf = r.ballsFaced ? r.runsFor / (r.ballsFaced / 6) : 0;
      var ra = r.ballsBowled ? r.runsAgainst / (r.ballsBowled / 6) : 0;
      r.NRR = rf - ra;
    });

    function headToHeadPoints(teamId, oppId) {
      var pts = 0;
      ledger.forEach(function (e) {
        if (e.aId === teamId && e.bId === oppId) pts += e.aPts;
        if (e.bId === teamId && e.aId === oppId) pts += e.bPts;
      });
      return pts;
    }

    var tiebreakers = s.tiebreakers && s.tiebreakers.length ? s.tiebreakers : ['nrr', 'headToHead', 'wins'];
    var sorted = Object.keys(rows).map(function (id) { return rows[id]; });
    sorted.sort(function (x, y) {
      if (y.Pts !== x.Pts) return y.Pts - x.Pts;
      for (var i = 0; i < tiebreakers.length; i++) {
        var tb = tiebreakers[i], d = 0;
        if (tb === 'nrr') d = y.NRR - x.NRR;
        else if (tb === 'wins') d = y.W - x.W;
        else if (tb === 'headToHead') d = headToHeadPoints(y.teamId, x.teamId) - headToHeadPoints(x.teamId, y.teamId);
        if (d !== 0) return d;
      }
      return x.name < y.name ? -1 : (x.name > y.name ? 1 : 0);
    });
    sorted.forEach(function (r, i) { r.position = i + 1; });
    return sorted;
  }

  var api = { computePointsTable: computePointsTable, adjustedBalls: adjustedBalls, runRate: runRate };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.Points = api;
})(typeof window !== 'undefined' ? window : globalThis);

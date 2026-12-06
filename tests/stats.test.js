/*
 * tests/stats.test.js — Node tests for js/stats.js: Man of the Match
 * impact points (formula, tie-breaks) and tournament aggregates
 * (batting/bowling tables, Orange/Purple Cap leaders).
 * Run: node tests/stats.test.js   (exit code 0 = all pass)
 */
'use strict';

const Settings = require('../js/settings.js');
const Scoring = require('../js/scoring.js');
const Stats = require('../js/stats.js');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok - ' + name); }
  catch (e) { failed++; console.log('  FAIL - ' + name + '\n       ' + e.message); }
}
function eq(actual, expected, msg) {
  if (actual !== expected) throw new Error((msg || '') + ' expected ' + JSON.stringify(expected) + ' got ' + JSON.stringify(actual));
}
function ok(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

function mkSettings(over) {
  return Object.assign({}, Settings.DEFAULT_SETTINGS,
    { oversPerInnings: 2, playersPerTeam: 5, squadSize: 5 }, over || {});
}
const NAMES = {};
['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'b1', 'b2', 'b3', 'b4', 'b5', 'b6'].forEach(id => { NAMES[id] = id.toUpperCase(); });
const TEAM_NAMES = { A: 'Alpha', B: 'Beta' };

// Build one innings meta by applying ball specs through the real engine.
// spec: {batRuns, extraType, extraRuns, wicket:{type, fielderId, outEnd}, incoming, nextBowler}
function makeInnings(opts) {
  const cfg = { battingTeamId: opts.battingTeamId, bowlingTeamId: opts.bowlingTeamId,
    battingOrder: opts.battingOrder, bowlingXI: opts.bowlingXI,
    openingStrikerId: opts.striker, openingNonStrikerId: opts.nonStriker,
    openingBowlerId: opts.bowler, settings: opts.settings,
    target: opts.target == null ? null : opts.target, playerNames: NAMES };
  const st = Scoring.createState(cfg);
  const stored = [];
  opts.balls.forEach(spec => {
    const b = { batRuns: spec.batRuns || 0, extraType: spec.extraType || null,
      extraRuns: spec.extraRuns || 0, wicket: null,
      bowlerId: spec.nextBowler || st.bowlerId, strikerId: st.strikerId, nonStrikerId: st.nonStrikerId };
    if (st.pendingBatterEnd === 'striker') b.strikerId = spec.incoming;
    if (st.pendingBatterEnd === 'nonstriker') b.nonStrikerId = spec.incoming;
    if (spec.wicket) {
      const outEnd = spec.wicket.outEnd || 'striker';
      b.wicket = { type: spec.wicket.type, outEnd,
        outPlayerId: outEnd === 'nonstriker' ? b.nonStrikerId : b.strikerId,
        fielderId: spec.wicket.fielderId || null };
    }
    const r = Scoring.applyBall(st, JSON.parse(JSON.stringify(b)));
    if (!r.ok) throw new Error('ball failed: ' + r.error + ' spec=' + JSON.stringify(spec));
    stored.push(b);
  });
  return { battingTeamId: opts.battingTeamId, bowlingTeamId: opts.bowlingTeamId,
    battingOrder: opts.battingOrder, bowlingXI: opts.bowlingXI,
    openingStrikerId: opts.striker, openingNonStrikerId: opts.nonStriker,
    openingBowlerId: opts.bowler, target: opts.target == null ? null : opts.target, balls: stored };
}
const A5 = ['a1', 'a2', 'a3', 'a4', 'a5'], B5 = ['b1', 'b2', 'b3', 'b4', 'b5'];
function mkMatch(id, innings, result, xiOver) {
  return { id, tournamentId: 't1', teamAId: 'A', teamBId: 'B', status: 'completed',
    playingXI: xiOver || { A: A5.slice(), B: B5.slice() }, result,
    _score: { matchId: id, innings, currentInnings: innings.length - 1, status: 'completed' } };
}
function impactOf(match, settings) {
  return Stats.computeMatchImpact(match, match._score,
    { settings, playerNames: NAMES, teamNames: TEAM_NAMES });
}
function byId(ranked, pid) { return ranked.filter(r => r.playerId === pid)[0]; }

/* Match 1: A 52/0 (a1: 52 off 12, 7x4, 3x6) beat B 1/3 (a5: 3 wkts, a4: maiden). */
function match1() {
  const settings = mkSettings();
  const inn1 = makeInnings({ battingTeamId: 'A', bowlingTeamId: 'B', battingOrder: A5, bowlingXI: B5,
    striker: 'a1', nonStriker: 'a2', bowler: 'b5', settings, balls: [
      // a1: 52 off 12 (7 fours, 3 sixes); single off ball 6 keeps him on strike after the over-end swap.
      { batRuns: 4 }, { batRuns: 4 }, { batRuns: 4 }, { batRuns: 4 }, { batRuns: 6 }, { batRuns: 1 },
      { batRuns: 6, nextBowler: 'b4' }, { batRuns: 6 }, { batRuns: 4 }, { batRuns: 4 }, { batRuns: 4 }, { batRuns: 5 }
    ] });
  const inn2 = makeInnings({ battingTeamId: 'B', bowlingTeamId: 'A', battingOrder: B5, bowlingXI: A5,
    striker: 'b1', nonStriker: 'b2', bowler: 'a5', settings, target: 53, balls: [
      { wicket: { type: 'bowled' } },
      { wicket: { type: 'caught', fielderId: 'a2' }, incoming: 'b3' },
      { wicket: { type: 'lbw' }, incoming: 'b4' },
      { batRuns: 1, incoming: 'b5' }, { batRuns: 0 }, { batRuns: 0 },
      { batRuns: 0, nextBowler: 'a4' }, { batRuns: 0 }, { batRuns: 0 }, { batRuns: 0 }, { batRuns: 0 }, { batRuns: 0 }
    ] });
  return mkMatch('m1', [inn1, inn2],
    { type: 'win', winnerTeamId: 'A', loserTeamId: 'B', marginType: 'runs', margin: 51, text: 'Alpha won by 51 runs' });
}

test('impact: batting milestones/SR tiers, bowling haul, fielding, winning bonus', () => {
  const settings = mkSettings();
  const impact = impactOf(match1(), settings);
  const a1 = byId(impact.ranked, 'a1');
  // 52 runs + 7 fours + 3*2 sixes + 10 fifty + 20 SR(433) + 5 not out = 100; +10 win = 110
  eq(a1.batting, 100, 'a1 batting points');
  eq(a1.bonus, 10, 'a1 winning bonus');
  eq(a1.total, 110, 'a1 total');
  ok(a1.detail.some(d => d.indexOf('Fifty milestone') === 0), 'fifty milestone line');
  ok(a1.detail.some(d => d.indexOf('Strike rate') === 0), 'SR bonus line');
  const a5 = byId(impact.ranked, 'a5');
  eq(a5.bowling, 85, 'a5 bowling: 3*25 + 10 haul');
  eq(a5.total, 95, 'a5 total with winning bonus');
  const a4 = byId(impact.ranked, 'a4');
  eq(a4.bowling, 5, 'a4 maiden points');
  eq(a4.total, 15, 'a4 total');
  const a2 = byId(impact.ranked, 'a2');
  eq(a2.batting, 5, 'a2 not-out points');
  eq(a2.fielding, 10, 'a2 catch points');
  eq(a2.total, 25, 'a2 total');
  eq(impact.mom.playerId, 'a1', 'MoM is a1');
  eq(impact.mom.points, 110, 'MoM points');
  eq(impact.mom.breakdown.total, 110, 'MoM breakdown total');
});

test('impact: 5-wicket haul bowler beats batters for MoM', () => {
  const settings = mkSettings({ playersPerTeam: 6, squadSize: 6, oversPerInnings: 3 });
  const A6 = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6'], B6 = ['b1', 'b2', 'b3', 'b4', 'b5', 'b6'];
  const inn1 = makeInnings({ battingTeamId: 'A', bowlingTeamId: 'B', battingOrder: A6, bowlingXI: B6,
    striker: 'a1', nonStriker: 'a2', bowler: 'b5', settings, balls: [
      { wicket: { type: 'bowled' } },
      { wicket: { type: 'bowled' }, incoming: 'a3' },
      { wicket: { type: 'bowled' }, incoming: 'a4' },
      { wicket: { type: 'bowled' }, incoming: 'a5' },
      { wicket: { type: 'bowled' }, incoming: 'a6' }
    ] });
  const inn2 = makeInnings({ battingTeamId: 'B', bowlingTeamId: 'A', battingOrder: B6, bowlingXI: A6,
    striker: 'b1', nonStriker: 'b2', bowler: 'a5', settings, target: 1, balls: [{ batRuns: 4 }] });
  const m = mkMatch('m2', [inn1, inn2],
    { type: 'win', winnerTeamId: 'B', loserTeamId: 'A', marginType: 'wickets', margin: 5, text: 'Beta won by 5 wickets' },
    { A: A6.slice(), B: B6.slice() });
  const impact = impactOf(m, settings);
  const b5 = byId(impact.ranked, 'b5');
  // 5*25 + 20 haul = 145 (innings ends mid-over, so no maiden); +10 win = 155
  eq(b5.bowling, 145, 'b5 bowling points');
  eq(impact.mom.playerId, 'b5', 'MoM is the 5-wicket bowler');
  eq(impact.mom.points, 155, 'MoM points');
  ok(b5.detail.some(d => d.indexOf('5-wicket haul') === 0), 'haul line present');
});

test('impact: tie on points breaks to the winning-team player', () => {
  const settings = mkSettings({ playersPerTeam: 4, squadSize: 4 });
  const A4 = ['a1', 'a2', 'a3', 'a4'], B4 = ['b1', 'b2', 'b3', 'b4'];
  // A: 1/3 all out. b2 fields 3 run-outs (30 pts). a2 out for 0.
  const inn1 = makeInnings({ battingTeamId: 'A', bowlingTeamId: 'B', battingOrder: A4, bowlingXI: B4,
    striker: 'a1', nonStriker: 'a2', bowler: 'b4', settings, balls: [
      { wicket: { type: 'runout', fielderId: 'b2' } },
      { batRuns: 1, incoming: 'a3' },
      { wicket: { type: 'runout', fielderId: 'b2' } },
      { wicket: { type: 'runout', fielderId: 'b2' }, incoming: 'a4' }
    ] });
  // B: 0/3 all out. a2 fields 2 run-outs (20) + 10 winning bonus = 30. b2 out for 0.
  const inn2 = makeInnings({ battingTeamId: 'B', bowlingTeamId: 'A', battingOrder: B4, bowlingXI: A4,
    striker: 'b1', nonStriker: 'b2', bowler: 'a4', settings, target: 2, balls: [
      { wicket: { type: 'runout', fielderId: 'a2' } },
      { wicket: { type: 'runout', fielderId: 'a3', outEnd: 'nonstriker' }, incoming: 'b3' },
      { wicket: { type: 'runout', fielderId: 'a2' }, incoming: 'b4' }
    ] });
  const m = mkMatch('m3', [inn1, inn2],
    { type: 'win', winnerTeamId: 'A', loserTeamId: 'B', marginType: 'runs', margin: 1, text: 'Alpha won by 1 run' },
    { A: A4.slice(), B: B4.slice() });
  const impact = impactOf(m, settings);
  eq(byId(impact.ranked, 'a2').total, 30, 'a2 total 30 (20 fielding + 10 win)');
  eq(byId(impact.ranked, 'b2').total, 30, 'b2 total 30 (30 fielding)');
  eq(impact.ranked[0].playerId, 'a2', 'winning-team player wins the tie');
  eq(impact.mom.playerId, 'a2', 'MoM is a2');
});

test('impact: no-result with no play has no MoM; tie gives no winning bonus', () => {
  const settings = mkSettings();
  const nr = mkMatch('mnr', [], { type: 'nr', winnerTeamId: null, text: 'No result' });
  eq(impactOf(nr, settings).mom, null, 'NR washout -> no MoM');
  const tied = match1();
  tied.result = { type: 'tie', winnerTeamId: null, text: 'Match tied' };
  const impact = impactOf(tied, settings);
  eq(byId(impact.ranked, 'a1').bonus, 0, 'no winning bonus on a tie');
  eq(byId(impact.ranked, 'a1').total, 100, 'a1 total without bonus');
  eq(impact.mom.playerId, 'a1', 'MoM still computed for a tie');
});

/* Match 2 for aggregates: B 30/0 (b1: 30 off 12), A chase 31 (a1: 31 off 6, 5 sixes). */
function match2() {
  const settings = mkSettings();
  const inn1 = makeInnings({ battingTeamId: 'B', bowlingTeamId: 'A', battingOrder: B5, bowlingXI: A5,
    striker: 'b1', nonStriker: 'b2', bowler: 'a5', settings, balls: [
      // b1: 30 off 12 (5 fours, 1 six)
      { batRuns: 4 }, { batRuns: 4 }, { batRuns: 4 }, { batRuns: 4 }, { batRuns: 4 }, { batRuns: 1 },
      { batRuns: 6, nextBowler: 'a4' }, { batRuns: 3 }, { batRuns: 0 }, { batRuns: 0 }, { batRuns: 0 }, { batRuns: 0 }
    ] });
  const inn2 = makeInnings({ battingTeamId: 'A', bowlingTeamId: 'B', battingOrder: A5, bowlingXI: B5,
    striker: 'a1', nonStriker: 'a2', bowler: 'b5', settings, target: 31, balls: [
      { batRuns: 6 }, { batRuns: 6 }, { batRuns: 6 }, { batRuns: 6 }, { batRuns: 6 }, { batRuns: 1 }
    ] });
  return mkMatch('m4', [inn1, inn2],
    { type: 'win', winnerTeamId: 'A', loserTeamId: 'B', marginType: 'wickets', margin: 4, text: 'Alpha won by 4 wickets' });
}

test('tournament stats: aggregates, HS*, averages, BBI, caps, MoM awards', () => {
  const settings = mkSettings();
  const tournament = { id: 't1', name: 'Cup',
    teams: [{ id: 'A', name: 'Alpha' }, { id: 'B', name: 'Beta' }],
    players: A5.map(id => ({ id, name: NAMES[id], teamId: 'A', role: '' }))
      .concat(B5.map(id => ({ id, name: NAMES[id], teamId: 'B', role: '' }))) };
  const m1 = match1(), m2 = match2();
  [m1, m2].forEach(m => {
    const imp = impactOf(m, settings);
    m.result.mom = { playerId: imp.mom.playerId, points: imp.mom.points, breakdown: imp.mom.breakdown, auto: true };
  });
  const stats = Stats.computeTournamentStats(tournament, [m1, m2],
    { m1: m1._score, m4: m2._score }, { globalSettings: Settings.DEFAULT_SETTINGS });
  eq(stats.completedMatches, 2, 'two completed matches');
  const bat = pid => stats.batting.filter(r => r.playerId === pid)[0];
  const bowl = pid => stats.bowling.filter(r => r.playerId === pid)[0];
  eq(stats.batting[0].playerId, 'a1', 'batting table sorted by runs');
  eq(bat('a1').runs, 83, 'a1 runs 52+31');
  eq(bat('a1').inns, 2, 'a1 innings');
  eq(bat('a1').no, 2, 'a1 not-outs');
  eq(bat('a1').hs, 52, 'a1 HS');
  eq(bat('a1').hsNotOut, true, 'a1 HS was not out');
  eq(bat('a1').ave, null, 'a1 average undefined (never out)');
  eq(bat('a1').fifties, 1, 'a1 fifties');
  eq(bat('a1').sixes, 8, 'a1 sixes 3+5');
  eq(bat('b1').runs, 30, 'b1 runs 0+30');
  eq(bat('b1').ave, 30, 'b1 average 30/(2-1)');
  eq(bowl('a5').wkts, 3, 'a5 wickets');
  eq(bowl('a5').bbi, '3/1', 'a5 BBI');
  eq(bowl('a5').ave, 22 / 3, 'a5 bowling average (1+21 runs)');
  eq(bowl('a4').maidens, 1, 'a4 maidens');
  eq(stats.leaders.mostRuns.playerId, 'a1', 'Orange Cap a1');
  eq(stats.leaders.mostWickets.playerId, 'a5', 'Purple Cap a5');
  eq(stats.momAwards.length, 2, 'two MoM awards');
  ok(stats.momAwards.every(a => a.playerId === 'a1'), 'a1 won both MoMs');
  eq(stats.fielding[0].playerId, 'a2', 'fielding leader a2 (1 catch)');
});

test('tournament stats: Orange Cap tie-break prefers fewer innings', () => {
  const settings = mkSettings();
  const tournament = { id: 't1', name: 'Cup',
    teams: [{ id: 'A', name: 'Alpha' }, { id: 'B', name: 'Beta' }],
    players: A5.map(id => ({ id, name: NAMES[id], teamId: 'A', role: '' }))
      .concat(B5.map(id => ({ id, name: NAMES[id], teamId: 'B', role: '' }))) };
  // M1: a1 scores 40 in his only innings of the tournament; B collapse, b1 did not bat.
  const m1inn1 = makeInnings({ battingTeamId: 'A', bowlingTeamId: 'B', battingOrder: A5, bowlingXI: B5,
    striker: 'a1', nonStriker: 'a2', bowler: 'b5', settings, balls: [
      // a1: 40 off 12
      { batRuns: 4 }, { batRuns: 4 }, { batRuns: 4 }, { batRuns: 4 }, { batRuns: 4 }, { batRuns: 1 },
      { batRuns: 4, nextBowler: 'b4' }, { batRuns: 4 }, { batRuns: 4 }, { batRuns: 4 }, { batRuns: 3 }, { batRuns: 0 }
    ] });
  const m1inn2 = makeInnings({ battingTeamId: 'B', bowlingTeamId: 'A',
    battingOrder: ['b2', 'b3', 'b4', 'b5', 'b1'], bowlingXI: A5,
    striker: 'b2', nonStriker: 'b3', bowler: 'a5', settings, target: 41, balls: [
      // a5 takes 2 wickets; b1 (last in order) never bats.
      { wicket: { type: 'bowled' } },
      { batRuns: 0, incoming: 'b4' }, { batRuns: 0 }, { batRuns: 0 }, { batRuns: 0 },
      { wicket: { type: 'bowled' } },
      { batRuns: 0, nextBowler: 'a4', incoming: 'b5' }, { batRuns: 0 }, { batRuns: 0 }, { batRuns: 0 }, { batRuns: 0 }, { batRuns: 0 }
    ] });
  const m1 = mkMatch('mx1', [m1inn1, m1inn2], { type: 'win', winnerTeamId: 'A', text: 'Alpha won by 40 runs' });
  // M2/M3: b1 scores 20 each; A chase without a1 batting (a3/a4 finish it).
  function chaseMatch(id) {
    const inn1 = makeInnings({ battingTeamId: 'B', bowlingTeamId: 'A', battingOrder: B5, bowlingXI: A5,
      striker: 'b1', nonStriker: 'b2', bowler: 'a5', settings, balls: [
        // b1: 20 off 6 (partner faces the scoreless second over)
        { batRuns: 4 }, { batRuns: 4 }, { batRuns: 4 }, { batRuns: 4 }, { batRuns: 4 }, { batRuns: 0 },
        { batRuns: 0, nextBowler: 'a4' }, { batRuns: 0 }, { batRuns: 0 }, { batRuns: 0 }, { batRuns: 0 }, { batRuns: 0 }
      ] });
    const inn2 = makeInnings({ battingTeamId: 'A', bowlingTeamId: 'B',
      battingOrder: ['a3', 'a4', 'a5', 'a2', 'a1'], bowlingXI: B5,
      striker: 'a3', nonStriker: 'a4', bowler: 'b5', settings, target: 21, balls: [
        { batRuns: 4 }, { batRuns: 4 }, { batRuns: 4 }, { batRuns: 4 }, { batRuns: 1 }, { batRuns: 4 }
      ] });
    return mkMatch(id, [inn1, inn2], { type: 'win', winnerTeamId: 'A', text: 'Alpha won by 4 wickets' });
  }
  const m2 = chaseMatch('mx2'), m3 = chaseMatch('mx3');
  const scores = {}; [m1, m2, m3].forEach(m => { scores[m.id] = m._score; });
  const stats = Stats.computeTournamentStats(tournament, [m1, m2, m3], scores,
    { globalSettings: Settings.DEFAULT_SETTINGS });
  const bat = pid => stats.batting.filter(r => r.playerId === pid)[0];
  eq(bat('a1').runs, 40, 'a1 total runs');
  eq(bat('a1').inns, 1, 'a1 batted once');
  eq(bat('b1').runs, 40, 'b1 total runs');
  eq(bat('b1').inns, 2, 'b1 batted twice');
  eq(stats.leaders.mostRuns.playerId, 'a1', 'Orange Cap tie-break: fewer innings wins');
  eq(stats.leaders.mostWickets.playerId, 'a5', 'Purple Cap a5 (2 wickets)');
});

test('tournament stats: no completed matches -> empty tables, null leaders', () => {
  const tournament = { id: 't1', name: 'Cup', teams: [], players: [] };
  const stats = Stats.computeTournamentStats(tournament,
    [{ id: 'mx', status: 'upcoming', playingXI: {}, result: null }], {}, {});
  eq(stats.completedMatches, 0, 'no completed matches');
  eq(stats.batting.length, 0, 'empty batting table');
  eq(stats.leaders.mostRuns, null, 'no Orange Cap');
  eq(stats.leaders.mostWickets, null, 'no Purple Cap');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);

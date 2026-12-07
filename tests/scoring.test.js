/*
 * tests/scoring.test.js — Node tests for the pure scoring engine + points.
 * Run: node tests/scoring.test.js   (exit code 0 = all pass)
 */
'use strict';
const Scoring = require('../js/scoring.js');
const Points = require('../js/points.js');
const Settings = require('../js/settings.js');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok - ' + name); }
  catch (e) { failed++; console.log('  FAIL - ' + name + '\n       ' + e.message); }
}
function eq(actual, expected, msg) {
  if (actual !== expected) throw new Error((msg || '') + ' expected ' + JSON.stringify(expected) + ' got ' + JSON.stringify(actual));
}
function ok(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

function makeSettings(over) {
  return Object.assign({}, Settings.DEFAULT_SETTINGS, over || {});
}
function makeState(over) {
  over = over || {};
  const order = over.battingOrder || ['b1', 'b2', 'b3', 'b4', 'b5', 'b6', 'b7', 'b8', 'b9', 'b10', 'b11'];
  const bowlingXI = over.bowlingXI || ['w1', 'w2', 'w3', 'w4', 'w5', 'w6', 'w7', 'w8', 'w9', 'w10', 'w11'];
  const names = {};
  order.concat(bowlingXI).forEach(id => { names[id] = id.toUpperCase(); });
  return Scoring.createState({
    battingTeamId: 'A', bowlingTeamId: 'B', battingOrder: order, bowlingXI,
    openingStrikerId: order[0], openingNonStrikerId: order[1], openingBowlerId: bowlingXI[10],
    settings: over.settings || makeSettings(), target: over.target || null, playerNames: names
  });
}
function ball(st, partial) {
  const b = Object.assign({ batRuns: 0, extraType: null, extraRuns: 0, wicket: null,
    bowlerId: st.bowlerId, strikerId: st.strikerId, nonStrikerId: st.nonStrikerId }, partial || {});
  return Scoring.applyBall(st, b);
}
function dots(st, n) { for (let i = 0; i < n; i++) { const r = ball(st, { batRuns: 0 }); if (!r.ok) throw new Error(r.error); } }

console.log('Scoring engine tests');

test('legal-ball counting with wides and no-balls', () => {
  const st = makeState();
  ball(st, { extraType: 'wide', extraRuns: 0 });          // wide: not legal
  ball(st, { extraType: 'noball', batRuns: 1 });          // no-ball: not legal
  eq(st.legalBalls, 0, 'legal balls after wide+noball');
  eq(st.totalRuns, 1 + 2, 'total runs');                   // wide 1 + noball(1+1)
  eq(st.batting.b1.balls, 1, 'balls faced: wide does not count, noball does');
  eq(st.batting.b1.runs, 1, 'batter runs from noball');
  ball(st, { extraType: 'bye', extraRuns: 2 });            // bye: legal
  eq(st.legalBalls, 1, 'bye is a legal ball');
  eq(st.totalRuns, 5, 'total after bye');
  eq(st.bowling.w11.runs, 3, 'bowler charged wide+noball penalty+bat, not byes'); // 1 wide + 2 noball
});

test('strike rotation on odd runs and over end', () => {
  const st = makeState();
  ball(st, { batRuns: 1 });
  eq(st.strikerId, 'b2', 'odd run swaps strike');
  ball(st, { batRuns: 2 });
  eq(st.strikerId, 'b2', 'even runs keep strike');
  // wide with 1 extra run crosses once (penalty does not cross)
  ball(st, { extraType: 'wide', extraRuns: 1 });
  eq(st.strikerId, 'b1', 'wide+1 swaps strike');
  // finish the over: 4 legal balls so far? legal: 1,2 =2 + wide not legal => 2 legal. Need 4 more dots.
  dots(st, 4);
  eq(st.legalBalls, 6, 'over complete');
  eq(st.strikerId, 'b2', 'over-end swap puts b2 on strike');
  eq(st.pendingBowler, true, 'new bowler due');
});

test('wicket replacement end (run-out of non-striker)', () => {
  const st = makeState();
  const r = ball(st, { batRuns: 1, wicket: { type: 'runout', outPlayerId: 'b2', outEnd: 'nonstriker', fielderId: 'w3' } });
  ok(r.ok, r.error);
  eq(st.wickets, 1, 'one wicket');
  // b2 out at non-striker end; 1 completed run swaps ends -> vacant end becomes striker end
  eq(st.pendingBatterEnd, 'striker', 'replacement due at striker end after crossing');
  const avail = Scoring.getAvailableBatters(st);
  ok(avail.includes('b3') && !avail.includes('b2'), 'available batters exclude out player');
  const set = Scoring.setIncomingBatter(st, 'b3');
  ok(set.ok, set.error);
  eq(st.strikerId, 'b3', 'new batter at striker end');
  eq(st.batting.b2.out, true, 'b2 marked out');
  eq(st.bowling.w11.wickets, 0, 'run-out not credited to bowler');
});

test('free-hit dismissal restriction', () => {
  const st = makeState();
  ball(st, { extraType: 'noball', batRuns: 0 });
  eq(st.freeHitNext, true, 'free hit armed after no-ball');
  const bad = ball(st, { wicket: { type: 'bowled', outPlayerId: 'b1', outEnd: 'striker' } });
  eq(bad.ok, false, 'bowled on free hit rejected');
  // wide on free hit keeps it alive
  const wd = ball(st, { extraType: 'wide', extraRuns: 0 });
  ok(wd.ok, wd.error);
  eq(st.freeHitNext, true, 'wide keeps free hit alive');
  const ro = ball(st, { batRuns: 0, wicket: { type: 'runout', outPlayerId: 'b1', outEnd: 'striker', fielderId: 'w2' } });
  ok(ro.ok, 'run-out allowed on free hit: ' + ro.error);
  eq(st.wickets, 1, 'run-out counts');
});

test('bowler consecutive-over and max-overs blocking', () => {
  const st = makeState({ settings: makeSettings({ oversPerInnings: 10, maxOversPerBowlerMode: 'auto' }) }); // auto max = 2
  dots(st, 6);
  const elig1 = Scoring.getEligibleBowlers(st, st.config.bowlingXI);
  const prev = elig1.find(e => e.playerId === 'w11');
  eq(prev.eligible, false, 'previous bowler blocked from consecutive over');
  ok(/previous over/.test(prev.reason), 'reason mentions previous over');
  Scoring.setBowler(st, 'w10'); dots(st, 6);
  Scoring.setBowler(st, 'w11'); dots(st, 6); // w11 now has 2 overs = max
  const elig2 = Scoring.getEligibleBowlers(st, st.config.bowlingXI);
  const maxed = elig2.find(e => e.playerId === 'w11');
  eq(maxed.eligible, false, 'max-overs bowler blocked');
  ok(/max 2 overs/.test(maxed.reason), 'reason mentions max overs, got: ' + maxed.reason);
  const bad = Scoring.setBowler(st, 'w11');
  eq(bad.ok, false, 'setBowler rejects ineligible bowler');
});

test('maiden logic with byes', () => {
  const st = makeState();
  ball(st, { extraType: 'bye', extraRuns: 1 });   // bye does not break maiden
  ball(st, { extraType: 'legbye', extraRuns: 1 });
  dots(st, 4);
  eq(st.bowling.w11.maidens, 1, 'over with only byes/leg-byes is a maiden');
  eq(st.bowling.w11.runs, 0, 'no runs charged to bowler');
  // Second over: a wide breaks the maiden
  Scoring.setBowler(st, 'w10');
  ball(st, { extraType: 'wide', extraRuns: 0 });
  dots(st, 6);
  eq(st.bowling.w10.maidens, 0, 'wide breaks maiden');
});

test('innings end on all-out (8-player match -> 7 wickets)', () => {
  const order = ['b1', 'b2', 'b3', 'b4', 'b5', 'b6', 'b7', 'b8'];
  const st = makeState({ battingOrder: order, settings: makeSettings({ squadSize: 8, playersPerTeam: 8, oversPerInnings: 6 }) });
  eq(Scoring.maxWicketsOf(st), 7, 'max wickets = players - 1');
  let guard = 0;
  while (!st.inningsEnded && guard++ < 100) {
    if (st.pendingBatterEnd) Scoring.setIncomingBatter(st, Scoring.getAvailableBatters(st)[0]);
    if (st.pendingBowler) {
      const e = Scoring.getEligibleBowlers(st, st.config.bowlingXI).find(x => x.eligible);
      Scoring.setBowler(st, e.playerId);
    }
    const r = ball(st, { wicket: { type: 'bowled', outPlayerId: st.strikerId, outEnd: 'striker' } });
    ok(r.ok, r.error);
  }
  eq(st.wickets, 7, '7 wickets fell');
  eq(st.inningsEnded, true, 'innings ended');
  eq(st.endReason, 'allout', 'ended all-out');
});

test('target chase win by wickets', () => {
  const s = makeSettings({ oversPerInnings: 5 });
  const inn1 = makeState({ settings: s });
  // Score 30 in innings 1: 5 sixes then dots to end overs
  for (let i = 0; i < 5; i++) ball(inn1, { batRuns: 6 });
  let g = 0;
  while (!inn1.inningsEnded && g++ < 100) {
    if (inn1.pendingBowler) Scoring.setBowler(inn1, Scoring.getEligibleBowlers(inn1, inn1.config.bowlingXI).find(x => x.eligible).playerId);
    ball(inn1, { batRuns: 0 });
  }
  const sum1 = Scoring.summary(inn1);
  eq(sum1.runs, 30, 'innings 1 total');
  const inn2 = makeState({ settings: s, target: 31 });
  ball(inn2, { wicket: { type: 'caught', outPlayerId: 'b1', outEnd: 'striker', fielderId: 'w5' } });
  Scoring.setIncomingBatter(inn2, 'b3');
  for (let i = 0; i < 5; i++) ball(inn2, { batRuns: 6 });
  if (inn2.pendingBowler) Scoring.setBowler(inn2, 'w10');
  ball(inn2, { batRuns: 1 });
  eq(inn2.inningsEnded, true, 'chase ends when target reached');
  eq(inn2.endReason, 'target', 'ended by target');
  const sum2 = Scoring.summary(inn2);
  const result = Scoring.computeResult(sum1, sum2, { team1Id: 'A', team2Id: 'B', team1Name: 'Alpha', team2Name: 'Beta', maxWickets: 10 });
  eq(result.type, 'win', 'result type');
  eq(result.winnerTeamId, 'B', 'chasing team wins');
  eq(result.marginType, 'wickets', 'win by wickets');
  eq(result.margin, 9, '9 wickets in hand');
});

test('tie result', () => {
  const s = makeSettings({ oversPerInnings: 1 });
  const inn1 = makeState({ settings: s });
  ball(inn1, { batRuns: 4 }); dots(inn1, 5);
  const inn2 = makeState({ settings: s, target: 5 });
  ball(inn2, { batRuns: 4 }); dots(inn2, 5);
  const result = Scoring.computeResult(Scoring.summary(inn1), Scoring.summary(inn2),
    { team1Id: 'A', team2Id: 'B', team1Name: 'Alpha', team2Name: 'Beta', maxWickets: 10 });
  eq(result.type, 'tie', 'equal scores tie');
  eq(result.winnerTeamId, null, 'no winner on tie');
});

test('retired hurt: not a wicket, may return', () => {
  const st = makeState();
  const r = ball(st, { wicket: { type: 'retiredhurt', outPlayerId: 'b1', outEnd: 'striker' } });
  ok(r.ok, r.error);
  eq(st.wickets, 0, 'retired hurt is not a wicket');
  eq(st.fallOfWickets.length, 0, 'no fall-of-wicket entry');
  Scoring.setIncomingBatter(st, 'b3');
  // b1 later returns after another wicket
  ball(st, { wicket: { type: 'bowled', outPlayerId: st.strikerId, outEnd: 'striker' } });
  ok(Scoring.getAvailableBatters(st).includes('b1'), 'retired-hurt batter available to return');
  const back = Scoring.setIncomingBatter(st, 'b1');
  ok(back.ok, back.error);
  eq(st.batting.b1.retiredHurt, false, 'retired flag cleared on return');
});

test('undo via replay (pop last ball)', () => {
  const st = makeState();
  ball(st, { batRuns: 4 }); ball(st, { batRuns: 1 }); ball(st, { batRuns: 6 });
  eq(st.totalRuns, 11, 'score before undo');
  const events = st.balls.map(b => ({ batRuns: b.batRuns, extraType: b.extraType, extraRuns: b.extraRuns,
    wicket: b.wicket, bowlerId: b.bowlerId, strikerId: b.strikerId, nonStrikerId: b.nonStrikerId }));
  events.pop();
  const replayed = Scoring.replay(st.config, events);
  eq(replayed.totalRuns, 5, 'score after undo');
  eq(replayed.strikerId, 'b2', 'strike restored by replay');
});

console.log('Points / NRR tests');

function completedMatch(id, a, b, winner, innA, innB) {
  // innA/innB: {runs, wickets, legalBalls, allOut, oversQuota} for teamA innings / teamB innings
  const result = winner === 'tie'
    ? { type: 'tie', winnerTeamId: null }
    : { type: 'win', winnerTeamId: winner };
  result.innings = [
    Object.assign({ teamId: a }, innA),
    Object.assign({ teamId: b }, innB)
  ];
  return { id, teamAId: a, teamBId: b, status: 'completed', result };
}

test('NRR all-out full-quota rule', () => {
  const teams = [{ id: 'A', name: 'Alpha' }, { id: 'B', name: 'Beta' }];
  // A: 100 all out in 10 overs (quota 20) -> charged 20 overs. B: 101/2 in 10 overs.
  const m = completedMatch('m1', 'A', 'B', 'B',
    { runs: 100, wickets: 10, legalBalls: 60, allOut: true, oversQuota: 20 },
    { runs: 101, wickets: 2, legalBalls: 60, allOut: false, oversQuota: 20 });
  const table = Points.computePointsTable(teams, [m], makeSettings());
  const A = table.find(r => r.teamId === 'A'), B = table.find(r => r.teamId === 'B');
  // A NRR = 100/20 - 101/10 = 5 - 10.1 = -5.1 ; B NRR = 101/10 - 100/20 = 10.1 - 5 = +5.1
  ok(Math.abs(A.NRR - (-5.1)) < 1e-9, 'A NRR uses full quota, got ' + A.NRR);
  ok(Math.abs(B.NRR - 5.1) < 1e-9, 'B NRR credited full quota, got ' + B.NRR);
  eq(B.position, 1, 'winner tops table');
});

test('points table with bonus point', () => {
  const teams = [{ id: 'A', name: 'Alpha' }, { id: 'B', name: 'Beta' }, { id: 'C', name: 'Gamma' }];
  // A beats B heavily: A 200/5 (20 ov, RR 10), B 100 all out (quota 20, RR 5) -> bonus (10 >= 6.25)
  const m1 = completedMatch('m1', 'A', 'B', 'A',
    { runs: 200, wickets: 5, legalBalls: 120, allOut: false, oversQuota: 20 },
    { runs: 100, wickets: 10, legalBalls: 90, allOut: true, oversQuota: 20 });
  // C beats B narrowly: C 151/8 (RR 7.55), B 150/9 (RR 7.5) -> no bonus
  const m2 = completedMatch('m2', 'C', 'B', 'C',
    { runs: 151, wickets: 8, legalBalls: 120, allOut: false, oversQuota: 20 },
    { runs: 150, wickets: 9, legalBalls: 120, allOut: false, oversQuota: 20 });
  const table = Points.computePointsTable(teams, [m1, m2], makeSettings({ bonusPointEnabled: true }));
  const A = table.find(r => r.teamId === 'A'), C = table.find(r => r.teamId === 'C'), B = table.find(r => r.teamId === 'B');
  eq(A.Pts, 3, 'A: 2 win + 1 bonus');
  eq(A.bonus, 1, 'A bonus counted');
  eq(C.Pts, 2, 'C: win without bonus');
  eq(B.Pts, 0, 'B: no points');
  eq(table[0].teamId, 'A', 'A first');
  eq(B.P, 2, 'B played 2');
  eq(B.L, 2, 'B lost 2');
});

test('tiebreakers: head-to-head before NRR when configured', () => {
  const teams = [{ id: 'A', name: 'Alpha' }, { id: 'B', name: 'Beta' }, { id: 'C', name: 'Gamma' }];
  // A beats B narrowly; B thrashes C (huge NRR); C beats A narrowly. All on 2 pts.
  // Head-to-head cycle is even pairwise except direct results: A>B, B>C, C>A.
  // With ['headToHead','nrr']: pairwise h2h decides each pair -> order depends on sort stability;
  // instead test a clean case: A and B tied on points, A beat B head-to-head but B has better NRR.
  const m1 = completedMatch('m1', 'A', 'B', 'A',
    { runs: 120, wickets: 5, legalBalls: 120, allOut: false, oversQuota: 20 },
    { runs: 119, wickets: 9, legalBalls: 120, allOut: false, oversQuota: 20 });
  const m2 = completedMatch('m2', 'B', 'C', 'B',
    { runs: 250, wickets: 2, legalBalls: 120, allOut: false, oversQuota: 20 },
    { runs: 50, wickets: 10, legalBalls: 60, allOut: true, oversQuota: 20 });
  const m3 = completedMatch('m3', 'A', 'C', 'C',
    { runs: 100, wickets: 10, legalBalls: 120, allOut: true, oversQuota: 20 },
    { runs: 101, wickets: 9, legalBalls: 120, allOut: false, oversQuota: 20 });
  // Points: A 2, B 2, C 2. B NRR is far best. h2h: A beat B, so A above B with h2h first.
  const table = Points.computePointsTable(teams, [m1, m2, m3],
    makeSettings({ tiebreakers: ['headToHead', 'nrr', 'wins'] }));
  const posA = table.find(r => r.teamId === 'A').position;
  const posB = table.find(r => r.teamId === 'B').position;
  ok(posA < posB, 'head-to-head puts A above B despite B better NRR (A:' + posA + ' B:' + posB + ')');
});

test('settings inheritance: global -> tournament -> match with sources', () => {
  const global = makeSettings({ oversPerInnings: 20, squadSize: 11 });
  const tournament = { settings: { oversPerInnings: 6, squadSize: 8, playersPerTeam: 8 } };
  const match = { settings: { oversPerInnings: 10 } };
  const r = Settings.resolveSettings(global, tournament, match);
  eq(r.values.oversPerInnings, 10, 'match override wins');
  eq(r.sources.oversPerInnings, 'match', 'source = match');
  eq(r.values.squadSize, 8, 'tournament override');
  eq(r.sources.squadSize, 'tournament', 'source = tournament');
  eq(r.values.ballType, 'white', 'global/default value');
  eq(r.values.playersPerTeam, 8, 'playersPerTeam from tournament');
  const r2 = Settings.resolveSettings(global, { settings: { squadSize: 9 } }, null);
  eq(r2.values.playersPerTeam, 9, 'playersPerTeam null inherits squadSize');
});

/* ---------------- Swap batters ---------------- */

test('swap: exchanges ends; next ball is credited to the new striker', () => {
  const st = makeState();
  eq(st.strikerId, 'b1', 'b1 on strike initially');
  const r = Scoring.applySwap(st, { type: 'swap', at: '2026-01-01T00:00:00.000Z' });
  ok(r.ok, 'swap ok');
  eq(st.strikerId, 'b2', 'b2 now on strike');
  eq(st.nonStrikerId, 'b1', 'b1 at non-striker end');
  ball(st, { batRuns: 4 });
  eq(st.batting.b2.runs, 4, 'runs credited to new striker b2');
  eq(st.batting.b2.balls, 1, 'ball faced credited to b2');
  eq(st.batting.b1.balls, 0, 'b1 has faced nothing');
  eq(st.totalRuns, 4, 'team total correct');
});

test('swap: not a legal ball — over, bowler, partnership, extras untouched', () => {
  const st = makeState();
  ball(st, { batRuns: 2 });
  const before = JSON.stringify({ runs: st.totalRuns, legal: st.legalBalls,
    over: st.currentOver.legalBalls, part: st.partnership, extras: st.extras,
    bowlRuns: st.bowling.w11.runs, freeHit: st.freeHitNext });
  ok(Scoring.applySwap(st, { type: 'swap' }).ok, 'swap ok');
  const after = JSON.stringify({ runs: st.totalRuns, legal: st.legalBalls,
    over: st.currentOver.legalBalls, part: st.partnership, extras: st.extras,
    bowlRuns: st.bowling.w11.runs, freeHit: st.freeHitNext });
  eq(after, before, 'swap changed nothing except ends');
  eq(st.currentOver.descriptions.length, 1, 'swap adds no over description');
  // A free hit survives a swap (swap is not a delivery).
  ball(st, { extraType: 'noball', batRuns: 0 });
  eq(st.freeHitNext, true, 'free hit armed');
  ok(Scoring.applySwap(st, { type: 'swap' }).ok, 'swap during free-hit wait ok');
  eq(st.freeHitNext, true, 'free hit still armed after swap');
  const bad = ball(st, { wicket: { type: 'bowled', outPlayerId: st.strikerId, outEnd: 'striker' } });
  eq(bad.ok, false, 'bowled still blocked on the free hit after swap');
});

test('swap: twice is identity; replay of swap events is exact', () => {
  const st = makeState();
  ok(Scoring.applySwap(st, { type: 'swap' }).ok, 'swap 1');
  ok(Scoring.applySwap(st, { type: 'swap' }).ok, 'swap 2');
  eq(st.strikerId, 'b1', 'double swap restores striker');
  ball(st, { batRuns: 1 }); // b1 scores, ends swap by runs
  ok(Scoring.applySwap(st, { type: 'swap' }).ok, 'swap after ball');
  eq(st.strikerId, 'b1', 'swap puts b1 back on strike');
  const replayed = Scoring.replay(st.config, st.balls);
  eq(replayed.replayErrors.length, 0, 'no replay errors');
  eq(replayed.strikerId, st.strikerId, 'replayed striker matches');
  eq(replayed.totalRuns, st.totalRuns, 'replayed total matches');
  eq(replayed.batting.b1.runs, 1, 'replayed b1 runs');
  eq(replayed.balls.length, st.balls.length, 'event log length preserved');
});

test('swap: rejected when innings not in progress or batter pending', () => {
  const st = makeState();
  ball(st, { wicket: { type: 'bowled', outPlayerId: 'b1', outEnd: 'striker' } });
  eq(st.pendingBatterEnd, 'striker', 'new batter pending');
  const r1 = Scoring.applySwap(st, { type: 'swap' });
  eq(r1.ok, false, 'swap blocked while batter pending');
  eq(st.strikerId, null, 'ends unchanged by refused swap');
  Scoring.setIncomingBatter(st, 'b3');
  ok(Scoring.applySwap(st, { type: 'swap' }).ok, 'swap allowed once batter is in');
  eq(st.strikerId, 'b2', 'b2 on strike after swap');
  // Innings ended -> swap rejected.
  const st2 = makeState({ settings: makeSettings({ oversPerInnings: 1, playersPerTeam: 11 }) });
  dots(st2, 6);
  eq(st2.inningsEnded, true, 'innings ended');
  eq(Scoring.applySwap(st2, { type: 'swap' }).ok, false, 'swap blocked after innings end');
  // No openers set -> rejected.
  const st3 = Scoring.createState({ battingTeamId: 'A', bowlingTeamId: 'B',
    battingOrder: ['b1', 'b2'], bowlingXI: ['w1'], openingStrikerId: null,
    openingNonStrikerId: null, openingBowlerId: 'w1', settings: makeSettings(), target: null, playerNames: {} });
  eq(Scoring.applySwap(st3, { type: 'swap' }).ok, false, 'swap blocked before openers set');
});

test('swap: allowed while choosing the next bowler', () => {
  const st = makeState();
  dots(st, 6);
  eq(st.pendingBowler, true, 'bowler change due');
  const strikerBefore = st.strikerId;
  ok(Scoring.applySwap(st, { type: 'swap' }).ok, 'swap allowed during bowler selection');
  ok(st.strikerId !== strikerBefore, 'ends exchanged');
  ok(Scoring.setBowler(st, 'w10').ok, 'bowler selection still works after swap');
  ball(st, { batRuns: 3 });
  eq(st.batting[st.strikerId === 'b1' ? 'b2' : 'b1'].runs >= 0, true, 'ball scored after swap+bowler pick');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);

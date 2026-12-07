/*
 * scoring.js — Pure ball-by-ball cricket scoring engine.
 *
 * No DOM access. Loadable in the browser (window.Scoring) and in Node
 * (module.exports) via a UMD-style guard, so tests/scoring.test.js can
 * exercise the exact same code the UI uses.
 *
 * Core idea: an innings is fully derived by REPLAYING its ball events.
 * Storage keeps only events + minimal meta (batting order, openers,
 * target); derived state (score, cards, partnerships...) is recomputed
 * on load. That makes refresh-resume and undo trivial and safe.
 *
 * Ball event shape:
 * {
 *   batRuns: number,                       // runs credited to batter (before overthrow extra)
 *   extraType: null|'wide'|'noball'|'bye'|'legbye'|'overthrow',
 *   extraRuns: number,                     // runs beyond penalty / beyond batRuns, per type
 *   wicket: null|{ type:'bowled'|'caught'|'lbw'|'runout'|'stumped'|'hitwicket'|'retiredhurt',
 *                  outPlayerId, outEnd:'striker'|'nonstriker', fielderId? },
 *   bowlerId, strikerId, nonStrikerId      // snapshot at ball start
 * }
 *
 * The event log may also contain NON-BALL swap events (scorer pressed
 * "Swap batters"): { type:'swap', at:ISO }. A swap exchanges the
 * striker/non-striker ends; it is not a legal ball, does not count as
 * a ball faced, and does not affect the over, bowler, partnership, or
 * stats — it only changes who faces the next ball. Keeping it in the
 * event log makes replay, undo, and redo exact.
 *
 * Run accounting:
 *   normal:    total = batRuns; batter += batRuns; bowler += batRuns
 *   wide:      total = widePenalty + extraRuns; bowler += total; batter += 0; not a legal ball, not a ball faced
 *   noball:    total = noBallPenalty + batRuns + extraRuns(byes); batter += batRuns;
 *              bowler += penalty + batRuns; not legal, but counts as ball faced
 *   bye/legbye:total = extraRuns; bowler += 0; legal ball, ball faced
 *   overthrow: total = batRuns + extraRuns; batter += total; bowler += total; legal ball
 * Strike swaps when runs CROSSED is odd. The penalty run itself never
 * crosses: wide crosses extraRuns only; noball crosses batRuns+extraRuns.
 * Ends also swap at over completion. On a wicket, the replacement takes
 * the out batter's end, then the crossed-runs swap and over-end swap apply.
 */
(function (global) {
  'use strict';

  var BOWLER_WICKET_TYPES = { bowled: 1, caught: 1, lbw: 1, stumped: 1, hitwicket: 1 };

  function clone(obj) { return JSON.parse(JSON.stringify(obj)); }

  function oversString(legalBalls) {
    var o = Math.floor(legalBalls / 6), b = legalBalls % 6;
    return o + '.' + b;
  }
  function oversDecimal(legalBalls) { return legalBalls / 6; }

  function maxOversForBowler(settings, oversPerInnings) {
    var mode = settings.maxOversPerBowlerMode || 'auto';
    if (mode === 'off') return Infinity;
    if (mode === 'custom') {
      var c = Number(settings.maxOversPerBowler);
      return (isFinite(c) && c > 0) ? c : Infinity;
    }
    // auto: ceil(overs/5); unlimited overs -> no cap
    if (oversPerInnings == null || !isFinite(oversPerInnings)) return Infinity;
    return Math.ceil(oversPerInnings / 5);
  }

  function newBatterStat(playerId, pos) {
    return { playerId: playerId, runs: 0, balls: 0, fours: 0, sixes: 0,
      out: false, retiredHurt: false, batted: false, battingPos: pos || null,
      dismissalType: null, dismissalBowlerId: null, dismissalFielderId: null };
  }
  function newBowlerStat(playerId) {
    return { playerId: playerId, legalBalls: 0, runs: 0, wickets: 0, maidens: 0 };
  }

  /*
   * createState(config)
   * config: { battingTeamId, bowlingTeamId, battingOrder:[ids], bowlingXI:[ids],
   *   openingStrikerId, openingNonStrikerId, openingBowlerId,
   *   settings:{...effective settings}, target:number|null, playerNames:{id:name} }
   */
  function createState(config) {
    var batting = {};
    (config.battingOrder || []).forEach(function (id, i) { batting[id] = newBatterStat(id, i + 1); });
    var st = {
      config: config,
      settings: config.settings || {},
      target: (config.target == null ? null : config.target),
      balls: [],
      totalRuns: 0, wickets: 0, legalBalls: 0,
      batting: batting, bowling: {},
      strikerId: config.openingStrikerId || null,
      nonStrikerId: config.openingNonStrikerId || null,
      bowlerId: config.openingBowlerId || null,
      lastBowlerId: null,
      currentOver: { bowlerId: config.openingBowlerId || null, legalBalls: 0, bowlerRuns: 0, teamRuns: 0, descriptions: [] },
      overRunsList: [],
      extras: {
        wides: { count: 0, runs: 0 }, noballs: { count: 0, runs: 0 },
        byes: { count: 0, runs: 0 }, legbyes: { count: 0, runs: 0 },
        overthrows: { count: 0, runs: 0 }, total: 0
      },
      fallOfWickets: [],
      partnership: { runs: 0, balls: 0 },
      freeHitNext: false, lastBallWasFreeHit: false,
      pendingBatterEnd: null, pendingBowler: false,
      inningsEnded: false, endReason: null,
      nextBattingPos: 3
    };
    if (st.strikerId && batting[st.strikerId]) { batting[st.strikerId].batted = true; batting[st.strikerId].battingPos = 1; }
    if (st.nonStrikerId && batting[st.nonStrikerId]) { batting[st.nonStrikerId].batted = true; batting[st.nonStrikerId].battingPos = 2; }
    if (st.bowlerId) st.bowling[st.bowlerId] = newBowlerStat(st.bowlerId);
    return st;
  }

  function playersPerTeamOf(state) {
    var s = state.settings;
    if (s.playersPerTeam != null) return s.playersPerTeam;
    if (s.squadSize != null) return s.squadSize;
    return (state.config.battingOrder || []).length || 11;
  }
  function maxWicketsOf(state) { return playersPerTeamOf(state) - 1; }

  function getAvailableBatters(state) {
    var out = [];
    (state.config.battingOrder || []).forEach(function (id) {
      var b = state.batting[id];
      if (!b || b.out) return;
      if (id === state.strikerId || id === state.nonStrikerId) return;
      out.push(id); // not-yet-batted + retired-hurt (may return)
    });
    return out;
  }

  function bowlerOversBowled(state, bowlerId) {
    var b = state.bowling[bowlerId];
    return b ? b.legalBalls / 6 : 0;
  }

  // Bowler eligibility. A player's role (Batter / Bowler / All-rounder /
  // Wicket-keeper) is a descriptive label only and is NEVER consulted
  // here: any player in the playing XI may bowl, including the
  // wicket-keeper. Only two rules restrict eligibility — a bowler may
  // not bowl consecutive overs, and the max-overs-per-bowler limit.
  function getEligibleBowlers(state, bowlingXI) {
    var max = maxOversForBowler(state.settings, state.settings.oversPerInnings);
    return (bowlingXI || state.config.bowlingXI || []).map(function (id) {
      var reasons = [];
      if (state.pendingBowler && state.lastBowlerId === id) reasons.push('bowled the previous over');
      if (bowlerOversBowled(state, id) >= max) reasons.push('reached max ' + max + ' overs');
      return { playerId: id, eligible: reasons.length === 0, reason: reasons.join('; ') };
    });
  }

  function setIncomingBatter(state, playerId) {
    if (!state.pendingBatterEnd) return { ok: false, error: 'No batter is due in.' };
    if (getAvailableBatters(state).indexOf(playerId) === -1) return { ok: false, error: 'That player is not available to bat.' };
    if (state.pendingBatterEnd === 'striker') state.strikerId = playerId; else state.nonStrikerId = playerId;
    var b = state.batting[playerId];
    if (b) {
      if (!b.batted) { b.batted = true; b.battingPos = state.nextBattingPos++; }
      b.retiredHurt = false; // returning after retiring hurt
    }
    state.pendingBatterEnd = null;
    state.partnership = { runs: 0, balls: 0 };
    return { ok: true };
  }

  function setBowler(state, bowlerId) {
    if (!state.pendingBowler) return { ok: false, error: 'A bowler change is not due.' };
    var elig = getEligibleBowlers(state).filter(function (e) { return e.playerId === bowlerId; })[0];
    if (elig && !elig.eligible) return { ok: false, error: 'Bowler ineligible: ' + elig.reason };
    state.bowlerId = bowlerId;
    state.currentOver = { bowlerId: bowlerId, legalBalls: 0, bowlerRuns: 0, teamRuns: 0, descriptions: [] };
    if (!state.bowling[bowlerId]) state.bowling[bowlerId] = newBowlerStat(bowlerId);
    state.pendingBowler = false;
    return { ok: true };
  }

  function validateBall(state, ball) {
    if (state.inningsEnded) return { ok: false, error: 'Innings has ended.' };
    if (state.pendingBatterEnd) return { ok: false, error: 'Choose the incoming batter first.' };
    if (state.pendingBowler) return { ok: false, error: 'Choose the next bowler first.' };
    var strikerId = ball.strikerId || state.strikerId;
    var nonStrikerId = ball.nonStrikerId || state.nonStrikerId;
    var bowlerId = ball.bowlerId || state.bowlerId;
    if (!strikerId || !nonStrikerId) return { ok: false, error: 'Both batters must be set.' };
    if (strikerId === nonStrikerId) return { ok: false, error: 'Striker and non-striker cannot be the same player.' };
    if (!bowlerId) return { ok: false, error: 'Bowler must be set.' };
    if (ball.extraType === 'wide' && ball.batRuns) return { ok: false, error: 'A wide cannot have bat runs.' };
    if (ball.wicket && state.freeHitNext) {
      var t = ball.wicket.type;
      if (t !== 'runout' && t !== 'retiredhurt') {
        return { ok: false, error: 'Free hit: only run-out (or retired hurt) dismissals are allowed.' };
      }
    }
    // Bowler eligibility at over start
    if (state.currentOver.legalBalls === 0 && state.balls.length > 0) {
      // bowler was validated by setBowler; re-check max overs defensively
      var max = maxOversForBowler(state.settings, state.settings.oversPerInnings);
      if (bowlerOversBowled(state, bowlerId) >= max) return { ok: false, error: 'Bowler has reached the max-overs limit.' };
    }
    return { ok: true };
  }

  function ballDescription(ball, computed) {
    if (ball.wicket && ball.wicket.type !== 'retiredhurt') {
      var base = 'W';
      if (computed.totalRuns > 0) base += '+' + computed.totalRuns;
      return base;
    }
    if (ball.wicket && ball.wicket.type === 'retiredhurt') return 'ret';
    switch (ball.extraType) {
      case 'wide': return 'wd' + (ball.extraRuns ? '+' + ball.extraRuns : '');
      case 'noball': return 'nb' + (computed.totalRuns > (computed.penalty || 1) ? '+' + (computed.totalRuns - (computed.penalty || 1)) : '');
      case 'bye': return ball.extraRuns + 'b';
      case 'legbye': return ball.extraRuns + 'lb';
      case 'overthrow': return computed.totalRuns + 'ot';
      default: return String(ball.batRuns || 0);
    }
  }

  function swapEnds(state) {
    var tmp = state.strikerId; state.strikerId = state.nonStrikerId; state.nonStrikerId = tmp;
  }

  function isSwapEvent(ev) { return !!ev && ev.type === 'swap'; }

  // A swap is only meaningful with both batters at the crease during a
  // live innings: not before openers are set, not after the innings
  // ends, and not while a new-batter selection is pending. A pending
  // bowler change does NOT block a swap (both ends are occupied).
  function validateSwap(state) {
    if (state.inningsEnded) return { ok: false, error: 'Innings has ended.' };
    if (state.pendingBatterEnd) return { ok: false, error: 'Choose the incoming batter first.' };
    if (!state.strikerId || !state.nonStrikerId) return { ok: false, error: 'Both batters must be set.' };
    if (state.strikerId === state.nonStrikerId) return { ok: false, error: 'Striker and non-striker cannot be the same player.' };
    return { ok: true };
  }

  // Apply a swap event: exchange ends and record the event (with a
  // zero-run, non-legal computed block so over history / last-5-overs
  // derivations treat it uniformly). The partnership is unchanged —
  // the same pair is still batting.
  function applySwap(state, rawEvent) {
    var v = validateSwap(state);
    if (!v.ok) return { ok: false, error: v.error, state: state };
    swapEnds(state);
    var ev = { type: 'swap', at: (rawEvent && rawEvent.at) || null,
      computed: { totalRuns: 0, isLegal: false, wasFreeHit: false, penalty: 0, description: '⇄' } };
    state.balls.push(ev);
    return { ok: true, state: state, computed: ev.computed };
  }

  function applyBall(state, rawBall) {
    var ball = clone(rawBall);
    ball.batRuns = ball.batRuns || 0; ball.extraRuns = ball.extraRuns || 0;
    ball.extraType = ball.extraType || null; ball.wicket = ball.wicket || null;

    // Replay support: fill pending slots from the ball snapshot.
    if (state.pendingBatterEnd) {
      var incoming = state.pendingBatterEnd === 'striker' ? ball.strikerId : ball.nonStrikerId;
      if (incoming) setIncomingBatter(state, incoming);
    }
    if (state.pendingBowler && ball.bowlerId) setBowler(state, ball.bowlerId);
    if (!ball.strikerId) ball.strikerId = state.strikerId;
    if (!ball.nonStrikerId) ball.nonStrikerId = state.nonStrikerId;
    if (!ball.bowlerId) ball.bowlerId = state.bowlerId;

    var v = validateBall(state, ball);
    if (!v.ok) return { ok: false, error: v.error, state: state };

    var s = state.settings;
    var widePen = (s.widePenaltyRuns == null ? 1 : s.widePenaltyRuns);
    var nbPen = (s.noBallPenaltyRuns == null ? 1 : s.noBallPenaltyRuns);
    var fourVal = (s.boundaryFourRuns == null ? 4 : s.boundaryFourRuns);
    var sixVal = (s.boundarySixRuns == null ? 6 : s.boundarySixRuns);

    var total = 0, crossed = 0, bowlerRuns = 0, batterRuns = 0, penalty = 0;
    var isLegal = !(ball.extraType === 'wide' || ball.extraType === 'noball');
    var ballFaced = ball.extraType === 'wide' ? 0 : 1;

    switch (ball.extraType) {
      case 'wide':
        penalty = widePen; total = widePen + ball.extraRuns; crossed = ball.extraRuns;
        bowlerRuns = total; batterRuns = 0;
        state.extras.wides.count++; state.extras.wides.runs += total;
        break;
      case 'noball':
        penalty = nbPen; total = nbPen + ball.batRuns + ball.extraRuns;
        crossed = ball.batRuns + ball.extraRuns; bowlerRuns = nbPen + ball.batRuns; batterRuns = ball.batRuns;
        state.extras.noballs.count++; state.extras.noballs.runs += nbPen;
        if (ball.extraRuns > 0) { state.extras.byes.count++; state.extras.byes.runs += ball.extraRuns; }
        break;
      case 'bye':
        total = ball.extraRuns; crossed = ball.extraRuns; bowlerRuns = 0; batterRuns = 0;
        state.extras.byes.count++; state.extras.byes.runs += total;
        break;
      case 'legbye':
        total = ball.extraRuns; crossed = ball.extraRuns; bowlerRuns = 0; batterRuns = 0;
        state.extras.legbyes.count++; state.extras.legbyes.runs += total;
        break;
      case 'overthrow':
        total = ball.batRuns + ball.extraRuns; crossed = total; bowlerRuns = total; batterRuns = total;
        state.extras.overthrows.count++; state.extras.overthrows.runs += ball.extraRuns;
        break;
      default:
        total = ball.batRuns; crossed = ball.batRuns; bowlerRuns = ball.batRuns; batterRuns = ball.batRuns;
    }
    state.extras.total = state.extras.wides.runs + state.extras.noballs.runs +
      state.extras.byes.runs + state.extras.legbyes.runs; // overthrow runs sit in batter runs

    var wasFreeHit = state.freeHitNext;

    // Totals
    state.totalRuns += total;
    if (isLegal) state.legalBalls++;

    // Batting (striker faces)
    var bat = state.batting[ball.strikerId];
    if (bat) {
      bat.batted = true;
      bat.balls += ballFaced;
      bat.runs += batterRuns;
      if (ball.batRuns === fourVal && (ball.extraType === null || ball.extraType === 'noball')) bat.fours++;
      if (ball.batRuns === sixVal && (ball.extraType === null || ball.extraType === 'noball')) bat.sixes++;
    }
    // Bowling
    if (!state.bowling[ball.bowlerId]) state.bowling[ball.bowlerId] = newBowlerStat(ball.bowlerId);
    var bowl = state.bowling[ball.bowlerId];
    if (isLegal) bowl.legalBalls++;
    bowl.runs += bowlerRuns;

    // Current over
    state.currentOver.bowlerId = ball.bowlerId;
    if (isLegal) state.currentOver.legalBalls++;
    state.currentOver.bowlerRuns += bowlerRuns;
    state.currentOver.teamRuns += total;

    // Partnership (runs off the ball count; balls = balls faced)
    state.partnership.runs += total;
    state.partnership.balls += ballFaced;

    // Wicket / strike rotation
    var wicketFell = false;
    if (ball.wicket) {
      var w = ball.wicket;
      var outId = w.outPlayerId || (w.outEnd === 'nonstriker' ? ball.nonStrikerId : ball.strikerId);
      var outBat = state.batting[outId];
      if (w.type === 'retiredhurt') {
        if (outBat) { outBat.retiredHurt = true; outBat.dismissalType = 'retiredhurt'; }
      } else {
        wicketFell = true;
        state.wickets++;
        if (BOWLER_WICKET_TYPES[w.type]) bowl.wickets++;
        if (outBat) {
          outBat.out = true; outBat.dismissalType = w.type;
          outBat.dismissalBowlerId = ball.bowlerId; outBat.dismissalFielderId = w.fielderId || null;
        }
        state.fallOfWickets.push({ wicket: state.wickets, score: state.totalRuns,
          overs: oversString(state.legalBalls), playerId: outId });
      }
      // Vacate the out end, then apply crossed-runs swap (replacement takes out end first).
      if (outId === state.strikerId) state.strikerId = null; else state.nonStrikerId = null;
      if (crossed % 2 === 1) swapEnds(state);
      state.pendingBatterEnd = state.strikerId === null ? 'striker' : 'nonstriker';
      state.partnership = { runs: 0, balls: 0 };
    } else if (crossed % 2 === 1) {
      swapEnds(state);
    }

    // Free hit for next ball
    if (ball.extraType === 'noball' && s.freeHitEnabled) state.freeHitNext = true;
    else if (ball.extraType === 'wide') state.freeHitNext = wasFreeHit; // wide keeps free hit alive
    else state.freeHitNext = false;
    state.lastBallWasFreeHit = wasFreeHit;

    // Over completion
    var overCompleted = false;
    if (isLegal && state.currentOver.legalBalls === 6) {
      overCompleted = true;
      if (state.currentOver.bowlerRuns === 0) bowl.maidens++; // byes/leg-byes don't break a maiden
      state.overRunsList.push(state.currentOver.teamRuns);
      state.lastBowlerId = ball.bowlerId;
      swapEnds(state);
      if (state.pendingBatterEnd) state.pendingBatterEnd = state.strikerId === null ? 'striker' : 'nonstriker';
      state.currentOver = { bowlerId: null, legalBalls: 0, bowlerRuns: 0, teamRuns: 0, descriptions: [] };
      state.bowlerId = null;
      state.pendingBowler = true;
    }

    // Record event with computed fields
    var computed = { totalRuns: total, isLegal: isLegal, wasFreeHit: wasFreeHit, penalty: penalty,
      description: '' };
    computed.description = ballDescription(ball, computed);
    ball.computed = computed;
    if (!overCompleted) state.currentOver.descriptions.push(computed.description);
    state.balls.push(ball);

    // Innings end
    var maxW = maxWicketsOf(state);
    var oversLimit = s.oversPerInnings;
    if (state.target != null && state.totalRuns >= state.target) {
      state.inningsEnded = true; state.endReason = 'target';
    } else if (state.wickets >= maxW) {
      state.inningsEnded = true; state.endReason = 'allout';
    } else if (oversLimit != null && isFinite(oversLimit) && state.legalBalls >= oversLimit * 6) {
      state.inningsEnded = true; state.endReason = 'overs';
    } else if (state.pendingBatterEnd && getAvailableBatters(state).length === 0) {
      state.inningsEnded = true; state.endReason = 'allout';
    }
    if (state.inningsEnded) { state.pendingBatterEnd = null; state.pendingBowler = false; }

    return { ok: true, state: state, computed: computed };
  }

  function replay(config, balls) {
    var state = createState(config);
    var errors = [];
    (balls || []).forEach(function (b, i) {
      var r = isSwapEvent(b) ? applySwap(state, b) : applyBall(state, b);
      if (!r.ok) errors.push({ index: i, error: r.error });
    });
    state.replayErrors = errors;
    return state;
  }

  function battingCard(state) {
    var names = state.config.playerNames || {};
    return Object.keys(state.batting).map(function (id) { return state.batting[id]; })
      .filter(function (b) { return b.batted; })
      .sort(function (a, b) { return (a.battingPos || 99) - (b.battingPos || 99); })
      .map(function (b) {
        return { playerId: b.playerId, name: names[b.playerId] || b.playerId,
          runs: b.runs, balls: b.balls, fours: b.fours, sixes: b.sixes,
          strikeRate: b.balls ? (b.runs * 100 / b.balls) : 0,
          out: b.out, retiredHurt: b.retiredHurt,
          dismissal: dismissalText(state, b),
          isStriker: b.playerId === state.strikerId, isNonStriker: b.playerId === state.nonStrikerId };
      });
  }

  function dismissalText(state, b) {
    var names = state.config.playerNames || {};
    var nm = function (id) { return names[id] || id || ''; };
    if (!b.out && !b.retiredHurt) return (b.playerId === state.strikerId || b.playerId === state.nonStrikerId) ? 'not out' : '';
    switch (b.dismissalType) {
      case 'bowled': return 'b ' + nm(b.dismissalBowlerId);
      case 'caught': return 'c ' + nm(b.dismissalFielderId) + ' b ' + nm(b.dismissalBowlerId);
      case 'lbw': return 'lbw b ' + nm(b.dismissalBowlerId);
      case 'stumped': return 'st ' + nm(b.dismissalFielderId) + ' b ' + nm(b.dismissalBowlerId);
      case 'hitwicket': return 'hit wicket b ' + nm(b.dismissalBowlerId);
      case 'runout': return 'run out' + (b.dismissalFielderId ? ' (' + nm(b.dismissalFielderId) + ')' : '');
      case 'retiredhurt': return 'retired hurt';
      default: return b.out ? 'out' : '';
    }
  }

  function bowlingCard(state) {
    var names = state.config.playerNames || {};
    return Object.keys(state.bowling).map(function (id) { return state.bowling[id]; })
      .filter(function (b) { return b.legalBalls > 0 || b.runs > 0 || b.wickets > 0; })
      .map(function (b) {
        return { playerId: b.playerId, name: names[b.playerId] || b.playerId,
          overs: oversString(b.legalBalls), legalBalls: b.legalBalls,
          maidens: b.maidens, runs: b.runs, wickets: b.wickets,
          economy: b.legalBalls ? (b.runs / (b.legalBalls / 6)) : 0 };
      });
  }

  function lastFiveOversRuns(state) {
    var list = state.overRunsList.slice(-5);
    var sum = list.reduce(function (a, b) { return a + b; }, 0);
    // Include current partial over if fewer than 5 completed overs exist after it? Standard
    // "last 5 overs" = last 30 legal balls. Approximate with completed overs + current over runs
    // when total overs < 5; otherwise sum of last 5 completed overs plus current partial is
    // misleading, so use last 30 legal balls from events.
    var legalSeen = 0, runs = 0;
    for (var i = state.balls.length - 1; i >= 0 && legalSeen < 30; i--) {
      var b = state.balls[i];
      runs += b.computed ? b.computed.totalRuns : 0;
      if (b.computed && b.computed.isLegal) legalSeen++;
    }
    return runs;
  }

  function summary(state) {
    var maxW = maxWicketsOf(state);
    var oversLimit = state.settings.oversPerInnings;
    var crr = state.legalBalls ? state.totalRuns / (state.legalBalls / 6) : 0;
    var rrr = null, ballsRemaining = null, runsNeeded = null;
    if (state.target != null && oversLimit != null && isFinite(oversLimit)) {
      ballsRemaining = oversLimit * 6 - state.legalBalls;
      runsNeeded = state.target - state.totalRuns;
      rrr = ballsRemaining > 0 ? runsNeeded / (ballsRemaining / 6) : null;
    }
    return { runs: state.totalRuns, wickets: state.wickets, legalBalls: state.legalBalls,
      overs: oversString(state.legalBalls), oversDecimal: oversDecimal(state.legalBalls),
      allOut: state.wickets >= maxW, maxWickets: maxW,
      oversQuota: (oversLimit == null ? null : oversLimit),
      crr: crr, rrr: rrr, runsNeeded: runsNeeded, ballsRemaining: ballsRemaining,
      target: state.target, inningsEnded: state.inningsEnded, endReason: state.endReason,
      partnership: clone(state.partnership), extras: clone(state.extras),
      fallOfWickets: clone(state.fallOfWickets), lastFiveOversRuns: lastFiveOversRuns(state),
      freeHitNext: state.freeHitNext };
  }

  /*
   * computeResult(inn1, inn2, meta)
   * inn1/inn2: summary() objects (inn2 may be null for no-result).
   * meta: { team1Id, team2Id, team1Name, team2Name, maxWickets }
   */
  function computeResult(inn1, inn2, meta) {
    if (!inn2) return { type: 'nr', winnerTeamId: null, marginType: null, margin: null,
      text: 'No result' };
    var maxW = meta.maxWickets;
    if (inn2.runs > inn1.runs) {
      var wktsInHand = maxW - inn2.wickets;
      var ballsLeft = (inn2.oversQuota != null) ? (inn2.oversQuota * 6 - inn2.legalBalls) : null;
      return { type: 'win', winnerTeamId: meta.team2Id, loserTeamId: meta.team1Id,
        marginType: 'wickets', margin: wktsInHand, ballsRemaining: ballsLeft,
        text: meta.team2Name + ' won by ' + wktsInHand + ' wicket' + (wktsInHand === 1 ? '' : 's') +
          (ballsLeft != null ? ' (' + ballsLeft + ' balls remaining)' : '') };
    }
    if (inn2.runs < inn1.runs) {
      var diff = inn1.runs - inn2.runs;
      return { type: 'win', winnerTeamId: meta.team1Id, loserTeamId: meta.team2Id,
        marginType: 'runs', margin: diff,
        text: meta.team1Name + ' won by ' + diff + ' run' + (diff === 1 ? '' : 's') };
    }
    return { type: 'tie', winnerTeamId: null, marginType: null, margin: 0, text: 'Match tied' };
  }

  var api = { createState: createState, applyBall: applyBall, replay: replay,
    applySwap: applySwap, validateSwap: validateSwap, isSwapEvent: isSwapEvent,
    validateBall: validateBall, setIncomingBatter: setIncomingBatter, setBowler: setBowler,
    getAvailableBatters: getAvailableBatters, getEligibleBowlers: getEligibleBowlers,
    battingCard: battingCard, bowlingCard: bowlingCard, summary: summary,
    computeResult: computeResult, oversString: oversString, oversDecimal: oversDecimal,
    maxOversForBowler: maxOversForBowler, maxWicketsOf: maxWicketsOf, playersPerTeamOf: playersPerTeamOf };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.Scoring = api;
})(typeof window !== 'undefined' ? window : globalThis);

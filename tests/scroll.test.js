/*
 * tests/scroll.test.js — Node tests for js/scrollkeeper.js: the helper
 * that keeps the scorer's place on the page across re-renders.
 * Run: node tests/scroll.test.js   (exit code 0 = all pass)
 */
'use strict';

const ScrollKeeper = require('../js/scrollkeeper.js');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok - ' + name); }
  catch (e) { failed++; console.log('  FAIL - ' + name + '\n       ' + e.message); }
}
function eq(actual, expected, msg) {
  if (actual !== expected) throw new Error((msg || '') + ' expected ' + JSON.stringify(expected) + ' got ' + JSON.stringify(actual));
}
function ok(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

// Stub window: records scrollTo calls; requestAnimationFrame runs sync.
function stubWindow(initialY) {
  const calls = [];
  const win = {
    scrollY: initialY,
    scrollTo(x, y) { win.scrollY = y; calls.push([x, y]); },
    requestAnimationFrame(cb) { cb(); return 1; }
  };
  return { win, calls };
}

test('capture/restore round-trip returns to the saved position', () => {
  const { win, calls } = stubWindow(640);
  const keeper = ScrollKeeper.create(win);
  const y = keeper.capture();
  eq(y, 640, 'captured scrollY');
  win.scrollY = 0; // innerHTML replacement reset the scroll
  keeper.restore(y);
  eq(win.scrollY, 640, 'scroll restored');
  ok(calls.length >= 1 && calls[0][1] === 640, 'scrollTo called with saved Y');
});

test('withPreserved restores scroll after the render function mutates it', () => {
  const { win } = stubWindow(1234);
  const keeper = ScrollKeeper.create(win);
  const out = keeper.withPreserved(() => { win.scrollY = 0; return 'rendered'; });
  eq(out, 'rendered', 'withPreserved returns fn result');
  eq(win.scrollY, 1234, 'scroll back where the scorer was');
});

test('restore(0) is a no-op position but still safe', () => {
  const { win } = stubWindow(0);
  const keeper = ScrollKeeper.create(win);
  keeper.restore(keeper.capture());
  eq(win.scrollY, 0, 'stays at top');
});

test('shouldPreserve: same route key preserves, navigation does not', () => {
  const a = ScrollKeeper.routeKey(['match', 'm1', 'score'], null);
  const b = ScrollKeeper.routeKey(['match', 'm1', 'score'], null);
  const c = ScrollKeeper.routeKey(['match', 'm1'], null);
  const d = ScrollKeeper.routeKey(['tournament', 't1'], 'stats');
  const e = ScrollKeeper.routeKey(['tournament', 't1'], 'teams');
  eq(ScrollKeeper.shouldPreserve(a, b), true, 'same scoring page -> preserve');
  eq(ScrollKeeper.shouldPreserve(a, c), false, 'scorecard -> preserve off (navigation)');
  eq(ScrollKeeper.shouldPreserve(d, e), false, 'tab change -> navigation');
  eq(ScrollKeeper.shouldPreserve(null, a), false, 'first render -> no preserve');
  ok(a.indexOf('score') !== -1, 'route key includes the view segment');
  ok(d.indexOf('stats') !== -1, 'route key includes the tab');
});

test('works without requestAnimationFrame (immediate restore only)', () => {
  const win = { scrollY: 300, scrollTo(x, y) { win.scrollY = y; } };
  const keeper = ScrollKeeper.create(win);
  keeper.withPreserved(() => { win.scrollY = 0; });
  eq(win.scrollY, 300, 'restored without rAF');
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);

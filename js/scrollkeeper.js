/*
 * scrollkeeper.js — Scroll preservation across re-renders.
 *
 * The SPA re-renders views by replacing the app container's innerHTML,
 * which resets the page scroll to the top. During live scoring that made
 * the page jump away from the scoring pad after every ball. This helper
 * captures window.scrollY before a same-route re-render and restores it
 * immediately after (synchronously, then once more in
 * requestAnimationFrame to catch late layout shifts), so ball entry,
 * undo/redo, and live refreshes never move the viewport. Genuine
 * navigation to a different route still starts at the top.
 *
 * UMD: usable in the browser (window.ScrollKeeper) and in Node tests
 * with a stubbed window object.
 */
(function (global) {
  'use strict';

  // Identity of "which view is on screen". Same key => same view =>
  // preserve scroll. The tournament tab is part of the key so switching
  // tabs counts as navigation (starts at top), while ball entry, undo,
  // redo, and polling refreshes keep the key and keep the scroll.
  function routeKey(segments, tab) {
    return (segments || []).join('/') + '|' + (tab || '');
  }

  function shouldPreserve(previousKey, nextKey) {
    return !!previousKey && previousKey === nextKey;
  }

  function create(win) {
    win = win || (typeof window !== 'undefined' ? window : null);
    function capture() {
      return win ? (win.scrollY || 0) : 0;
    }
    function restore(y) {
      if (!win || y == null) return;
      win.scrollTo(0, y);
      if (win.requestAnimationFrame) {
        win.requestAnimationFrame(function () { win.scrollTo(0, y); });
      }
    }
    // Run fn() (typically a DOM replacement) with scroll preserved.
    function withPreserved(fn) {
      var y = capture();
      var result = fn();
      restore(y);
      return result;
    }
    return { capture: capture, restore: restore, withPreserved: withPreserved };
  }

  var api = { create: create, routeKey: routeKey, shouldPreserve: shouldPreserve };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.ScrollKeeper = api;
})(typeof window !== 'undefined' ? window : globalThis);

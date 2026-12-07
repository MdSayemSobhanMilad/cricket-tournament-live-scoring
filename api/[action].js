/* api/[action].js — Single-segment API routes (health, setup, state,
 * changes, settings, export, import, reset, activity, users POST).
 * Thin entry; routing lives in _lib/dispatch.js. */
'use strict';
module.exports = require('./_lib/dispatch.js').singleAction;

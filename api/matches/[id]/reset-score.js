/* api/matches/[id]/reset-score.js — POST reset a match score.
 * Thin entry; routing lives in ../../_lib/dispatch.js. */
'use strict';
module.exports = require('../../_lib/dispatch.js').matchResetScore;

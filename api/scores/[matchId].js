/* api/scores/[matchId].js — GET/PUT one match score
 * (version-checked). Thin entry; routing lives in
 * ../_lib/dispatch.js. */
'use strict';
module.exports = require('../_lib/dispatch.js').score;

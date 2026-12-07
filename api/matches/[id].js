/* api/matches/[id].js — PUT/DELETE one match (PUT also creates,
 * including standalone matches). Thin entry; routing lives in
 * ../_lib/dispatch.js. */
'use strict';
module.exports = require('../_lib/dispatch.js').match;

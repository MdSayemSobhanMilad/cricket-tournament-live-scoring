/* api/tournaments/[id].js — PUT/DELETE one tournament (PUT also
 * creates). Thin entry; routing lives in ../_lib/dispatch.js. */
'use strict';
module.exports = require('../_lib/dispatch.js').tournament;

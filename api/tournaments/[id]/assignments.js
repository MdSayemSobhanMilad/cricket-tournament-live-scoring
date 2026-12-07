/* api/tournaments/[id]/assignments.js — POST a tournament
 * assignment. Thin entry; routing lives in ../../_lib/dispatch.js. */
'use strict';
module.exports = require('../../_lib/dispatch.js').tournamentAssignments;

/* api/tournaments/[id]/assignments/[userId].js — DELETE a
 * tournament assignment. Thin entry; routing lives in
 * ../../../_lib/dispatch.js. */
'use strict';
module.exports = require('../../../_lib/dispatch.js').tournamentAssignmentUser;

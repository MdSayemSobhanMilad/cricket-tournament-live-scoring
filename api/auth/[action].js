/* api/auth/[action].js — Auth routes (login, me, change-password).
 * Thin entry; routing lives in ../_lib/dispatch.js. */
'use strict';
module.exports = require('../_lib/dispatch.js').authAction;

/* api/users/[id].js — PUT/DELETE one user (admin). Thin entry;
 * routing lives in ../_lib/dispatch.js. */
'use strict';
module.exports = require('../_lib/dispatch.js').user;

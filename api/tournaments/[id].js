'use strict';
var http = require('../_lib/http.js');
var handlers = require('../_lib/handlers.js');
module.exports = http.route({ PUT: handlers.putTournament, DELETE: handlers.deleteTournament });

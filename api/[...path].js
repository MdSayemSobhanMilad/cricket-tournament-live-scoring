/*
 * api/[...path].js — Single catch-all Vercel serverless function for
 * the whole cloud API.
 *
 * Why one function: Vercel's Hobby plan allows at most 12 Serverless
 * Functions per deployment; the previous one-file-per-route layout
 * (~20 files) exceeded that. This dispatcher routes every /api/*
 * request to the same handlers in _lib/handlers.js via the same
 * _lib/http.js adapter, so URLs, status codes, and bodies are
 * unchanged. Files under _lib/ are helpers, not functions.
 *
 * Routing input, in order of preference:
 *   1. req.query.path — array of segments Vercel sets for catch-all
 *      routes (already URL-decoded by Vercel).
 *   2. req.url pathname — fallback for direct calls (tests, local
 *      servers), parsed and decoded here.
 * Route params (:id, :userId, :matchId) are merged into req.query,
 * exactly as Vercel's file routing did, so handlers reading
 * ctx.params / ctx.query behave identically. Query-string values
 * (?since=, ?token=, ?tournamentId=, ?epoch=) are preserved.
 * Unknown paths return 404 JSON; a known path with an unsupported
 * method returns the adapter's 405, as before.
 */
'use strict';

var http = require('./_lib/http.js');
var handlers = require('./_lib/handlers.js');

/* pattern segments; ':name' captures one segment into params. */
var ROUTES = [
  { pattern: ['health'], methods: { GET: handlers.health }, opts: { noSetupCheck: true } },
  { pattern: ['setup'], methods: { GET: handlers.setup, POST: handlers.setup }, opts: { noSetupCheck: true } },
  { pattern: ['state'], methods: { GET: handlers.state } },
  { pattern: ['changes'], methods: { GET: handlers.changes } },
  { pattern: ['settings'], methods: { PUT: handlers.putSettings } },
  { pattern: ['export'], methods: { GET: handlers.exportData } },
  { pattern: ['import'], methods: { POST: handlers.importData } },
  { pattern: ['reset'], methods: { POST: handlers.resetData } },
  { pattern: ['activity'], methods: { GET: handlers.getActivity, POST: handlers.postActivity } },
  { pattern: ['auth', 'login'], methods: { POST: handlers.login } },
  { pattern: ['auth', 'me'], methods: { GET: handlers.me } },
  { pattern: ['auth', 'change-password'], methods: { POST: handlers.changePassword } },
  { pattern: ['tournaments', ':id'], methods: { PUT: handlers.putTournament, DELETE: handlers.deleteTournament } },
  { pattern: ['tournaments', ':id', 'assignments'], methods: { POST: handlers.postAssignment } },
  { pattern: ['tournaments', ':id', 'assignments', ':userId'], methods: { DELETE: handlers.deleteAssignment } },
  { pattern: ['matches', ':id'], methods: { PUT: handlers.putMatch, DELETE: handlers.deleteMatch } },
  { pattern: ['matches', ':id', 'reset-score'], methods: { POST: handlers.resetScore } },
  { pattern: ['scores', ':matchId'], methods: { GET: handlers.getScore, PUT: handlers.putScore } },
  { pattern: ['users'], methods: { POST: handlers.createUser } },
  { pattern: ['users', ':id'], methods: { PUT: handlers.updateUser, DELETE: handlers.deleteUser } }
];
ROUTES.forEach(function (r) { r._handler = http.route(r.methods, r.opts); });

function safeDecode(s) {
  try { return decodeURIComponent(s); } catch (e) { return s; }
}

function segmentsFromReq(req) {
  var raw = null;
  if (req.query && Array.isArray(req.query.path)) {
    raw = req.query.path.map(function (s) { return String(s); });
  } else if (req.query && typeof req.query.path === 'string' && req.query.path) {
    raw = req.query.path.split('/');
  } else {
    var pathname = '/';
    try { pathname = new URL(req.url || '/', 'http://localhost').pathname; }
    catch (e) { pathname = String(req.url || '/').split('?')[0]; }
    if (pathname === '/api') pathname = '/';
    else if (pathname.indexOf('/api/') === 0) pathname = pathname.slice(5);
    raw = pathname.split('/');
  }
  return raw.filter(function (s) { return s !== ''; }).map(safeDecode);
}

function matchRoute(segments) {
  for (var i = 0; i < ROUTES.length; i++) {
    var route = ROUTES[i];
    if (route.pattern.length !== segments.length) continue;
    var params = {};
    var ok = true;
    for (var j = 0; j < route.pattern.length; j++) {
      var p = route.pattern[j];
      if (p.charAt(0) === ':') params[p.slice(1)] = segments[j];
      else if (p !== segments[j]) { ok = false; break; }
    }
    if (ok) return { route: route, params: params };
  }
  return null;
}

/* Merge query-string values with route params into req.query,
 * mirroring what Vercel file routing provided to http.route. */
function mergedQuery(req, params) {
  var merged = {};
  if (req.query && typeof req.query === 'object') {
    Object.keys(req.query).forEach(function (k) {
      if (k !== 'path') merged[k] = req.query[k];
    });
  } else {
    try {
      new URL(req.url || '/', 'http://localhost').searchParams.forEach(function (v, k) { merged[k] = v; });
    } catch (e) { /* no query string */ }
  }
  Object.keys(params).forEach(function (k) { merged[k] = params[k]; });
  return merged;
}

async function handler(req, res) {
  var matched = matchRoute(segmentsFromReq(req));
  if (!matched) return http.send(res, 404, { ok: false, error: 'not-found' });
  req.query = mergedQuery(req, matched.params);
  return matched.route._handler(req, res);
}

module.exports = handler;
module.exports._matchRoute = matchRoute;
module.exports._segmentsFromReq = segmentsFromReq;
module.exports._routes = ROUTES;

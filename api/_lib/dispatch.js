/*
 * api/_lib/dispatch.js — Shared routing for the grouped Vercel
 * serverless functions.
 *
 * Why grouped files instead of one catch-all: on Vercel's
 * non-framework (static + /api) routing, `api/[...path].js` only
 * matched SINGLE-segment paths in production — /api/health worked
 * but /api/auth/login and /api/tournaments/:id returned the
 * platform 404, breaking login. The API therefore ships as 9 thin
 * entry files (well under the Hobby 12-function limit), each
 * delegating here:
 *
 *   api/[action].js                              health, setup, state,
 *                                                changes, settings, export,
 *                                                import, reset, activity,
 *                                                users (POST create)
 *   api/auth/[action].js                         login, me, change-password
 *   api/tournaments/[id].js                      PUT/DELETE tournament
 *   api/tournaments/[id]/assignments.js          POST assignment
 *   api/tournaments/[id]/assignments/[userId].js DELETE assignment
 *   api/matches/[id].js                          PUT/DELETE match
 *   api/matches/[id]/reset-score.js              POST reset score
 *   api/scores/[matchId].js                      GET/PUT score
 *   api/users/[id].js                            PUT/DELETE user
 *
 * Every js/backend.js fetch URL maps to exactly one entry file under
 * Vercel file-routing precedence (a static segment beats [dynamic]
 * at the same level; segment counts differ, so [action] never
 * swallows /api/users/<id>). Match/tournament creation uses
 * PUT /api/matches/:id and PUT /api/tournaments/:id, so no
 * collection-level matches/tournaments file is needed.
 *
 * Params: Vercel populates req.query with the dynamic params
 * (action/id/userId/matchId, already URL-decoded) merged with the
 * query string. This dispatcher trusts those, falls back to parsing
 * req.url for direct calls (tests), and hands handlers the same
 * ctx.params/ctx.query shape the old file routing produced —
 * `action` is consumed here and removed, ids stay. Unknown actions
 * return 404 JSON; a known route with an unsupported method returns
 * the http adapter's 405. health/setup keep their noSetupCheck
 * exemption.
 */
'use strict';

var http = require('./http.js');
var handlers = require('./handlers.js');

function routeDef(methods, opts) {
  return { methods: methods, handler: http.route(methods, opts || {}) };
}

var SINGLE = {
  'health': routeDef({ GET: handlers.health }, { noSetupCheck: true }),
  'setup': routeDef({ GET: handlers.setup, POST: handlers.setup }, { noSetupCheck: true }),
  'state': routeDef({ GET: handlers.state }),
  'changes': routeDef({ GET: handlers.changes }),
  'settings': routeDef({ PUT: handlers.putSettings }),
  'export': routeDef({ GET: handlers.exportData }),
  'import': routeDef({ POST: handlers.importData }),
  'reset': routeDef({ POST: handlers.resetData }),
  'activity': routeDef({ GET: handlers.getActivity, POST: handlers.postActivity }),
  'users': routeDef({ POST: handlers.createUser })
};

var AUTH = {
  'login': routeDef({ POST: handlers.login }),
  'me': routeDef({ GET: handlers.me }),
  'change-password': routeDef({ POST: handlers.changePassword })
};

/* Fixed-shape routes: pattern segments after /api; ':name' captures. */
var FIXED = {
  tournament: { pattern: ['tournaments', ':id'],
    def: routeDef({ PUT: handlers.putTournament, DELETE: handlers.deleteTournament }) },
  tournamentAssignments: { pattern: ['tournaments', ':id', 'assignments'],
    def: routeDef({ POST: handlers.postAssignment }) },
  tournamentAssignmentUser: { pattern: ['tournaments', ':id', 'assignments', ':userId'],
    def: routeDef({ DELETE: handlers.deleteAssignment }) },
  match: { pattern: ['matches', ':id'],
    def: routeDef({ PUT: handlers.putMatch, DELETE: handlers.deleteMatch }) },
  matchResetScore: { pattern: ['matches', ':id', 'reset-score'],
    def: routeDef({ POST: handlers.resetScore }) },
  score: { pattern: ['scores', ':matchId'],
    def: routeDef({ GET: handlers.getScore, PUT: handlers.putScore }) },
  user: { pattern: ['users', ':id'],
    def: routeDef({ PUT: handlers.updateUser, DELETE: handlers.deleteUser }) }
};

function safeDecode(s) {
  try { return decodeURIComponent(s); } catch (e) { return s; }
}

function urlParts(req) {
  var pathname = '/', search = {};
  try {
    var u = new URL(req.url || '/', 'http://localhost');
    pathname = u.pathname;
    u.searchParams.forEach(function (v, k) { search[k] = v; });
  } catch (e) {
    pathname = String(req.url || '/').split('?')[0];
  }
  if (pathname === '/api') pathname = '/';
  else if (pathname.indexOf('/api/') === 0) pathname = pathname.slice(5);
  var segments = pathname.split('/').filter(function (s) { return s !== ''; }).map(safeDecode);
  return { segments: segments, search: search };
}

/* Build the req.query handlers see: URL query string first, then
 * Vercel's req.query (dynamic params + query string), then the route
 * params resolved by this dispatcher. `action` and the legacy
 * catch-all `path` are consumed by routing and removed. */
function mergedQuery(req, params) {
  var merged = {};
  var search = urlParts(req).search;
  Object.keys(search).forEach(function (k) { merged[k] = search[k]; });
  if (req.query && typeof req.query === 'object') {
    Object.keys(req.query).forEach(function (k) { merged[k] = req.query[k]; });
  }
  Object.keys(params).forEach(function (k) { merged[k] = params[k]; });
  delete merged.action;
  delete merged.path;
  return merged;
}

function notFound(res) {
  return http.send(res, 404, { ok: false, error: 'not-found' });
}

function run(def, params, req, res) {
  req.query = mergedQuery(req, params);
  return def.handler(req, res);
}

/* Action from Vercel's req.query.action, else from the URL. */
function actionOf(req, urlSegmentIndex, staticPrefix) {
  if (req.query && typeof req.query.action === 'string' && req.query.action) {
    return req.query.action;
  }
  var segments = urlParts(req).segments;
  if (staticPrefix && segments[0] !== staticPrefix) return null;
  return segments[urlSegmentIndex] || null;
}

async function singleAction(req, res) {
  var action = actionOf(req, 0, null);
  var def = action ? SINGLE[action] : null;
  if (!def) return notFound(res);
  return run(def, {}, req, res);
}

async function authAction(req, res) {
  var action = actionOf(req, 1, 'auth');
  var def = action ? AUTH[action] : null;
  if (!def) return notFound(res);
  return run(def, {}, req, res);
}

/* Resolve fixed-route params: prefer Vercel's req.query values
 * (already decoded); fill any missing param from the URL pattern. */
function fixedParams(route, req) {
  var required = route.pattern.filter(function (p) { return p.charAt(0) === ':'; })
    .map(function (p) { return p.slice(1); });
  var params = {};
  var haveAll = true;
  required.forEach(function (name) {
    var v = req.query ? req.query[name] : undefined;
    if (v == null || v === '') haveAll = false;
    else params[name] = String(v);
  });
  if (haveAll) return params;
  var segments = urlParts(req).segments;
  if (segments.length !== route.pattern.length) return null;
  params = {};
  for (var i = 0; i < route.pattern.length; i++) {
    var p = route.pattern[i];
    if (p.charAt(0) === ':') params[p.slice(1)] = segments[i];
    else if (p !== segments[i]) return null;
  }
  return params;
}

function fixedHandler(key) {
  var route = FIXED[key];
  return async function (req, res) {
    var params = fixedParams(route, req);
    if (!params) return notFound(res);
    return run(route.def, params, req, res);
  };
}

module.exports = {
  singleAction: singleAction,
  authAction: authAction,
  tournament: fixedHandler('tournament'),
  tournamentAssignments: fixedHandler('tournamentAssignments'),
  tournamentAssignmentUser: fixedHandler('tournamentAssignmentUser'),
  match: fixedHandler('match'),
  matchResetScore: fixedHandler('matchResetScore'),
  score: fixedHandler('score'),
  user: fixedHandler('user'),
  _single: SINGLE,
  _auth: AUTH,
  _fixed: FIXED,
  _fixedParams: fixedParams,
  _actionOf: actionOf
};

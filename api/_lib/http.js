/*
 * api/_lib/http.js — Thin HTTP adapter between Vercel route files and
 * the handlers in _lib/handlers.js. Resolves the JWT caller, parses
 * the JSON body, enforces the "database not set up yet" state (503
 * until /api/setup has run), and maps handler results to responses.
 */
'use strict';

var Db = require('./db.js');
var Auth = require('./auth.js');

function send(res, status, json) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(json));
}

function readBody(req) {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'string') {
      try { return Promise.resolve(req.body ? JSON.parse(req.body) : {}); }
      catch (e) { return Promise.resolve({}); }
    }
    return Promise.resolve(req.body);
  }
  return new Promise(function (resolve) {
    var chunks = [];
    req.on('data', function (c) { chunks.push(c); });
    req.on('end', function () {
      var text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve({});
      try { resolve(JSON.parse(text)); } catch (e) { resolve({}); }
    });
    req.on('error', function () { resolve({}); });
  });
}

function parseQuery(req) {
  if (req.query && typeof req.query === 'object') return req.query;
  try {
    var url = new URL(req.url, 'http://localhost');
    var q = {};
    url.searchParams.forEach(function (v, k) { q[k] = v; });
    return q;
  } catch (e) { return {}; }
}

/* methods: {GET: handler, POST: handler, ...}; opts: {noSetupCheck} */
function route(methods, opts) {
  opts = opts || {};
  return async function (req, res) {
    try {
      var handler = methods[req.method];
      if (!handler) return send(res, 405, { ok: false, error: 'method-not-allowed' });
      var db = Db.getDb();
      if (!opts.noSetupCheck && !(await db.isInitialized())) {
        return send(res, 503, { ok: false, error: 'not-setup',
          message: 'Cloud database is not set up yet. Visit /api/setup?token=YOUR_TOKEN once.' });
      }
      var body = (req.method === 'GET' || req.method === 'DELETE') ? {} : await readBody(req);
      var user = await Auth.userFromHeaders(db, req.headers || {});
      var ctx = { db: db, user: user, body: body,
        params: req.query || {}, query: parseQuery(req), headers: req.headers || {} };
      var result = await handler(ctx);
      return send(res, result.status, result.json);
    } catch (e) {
      console.error('API error:', e && e.stack || e);
      return send(res, 500, { ok: false, error: 'server-error' });
    }
  };
}

module.exports = { route: route, send: send, readBody: readBody, parseQuery: parseQuery };

/*
 * api/_lib/db.js — Database layer for the Vercel cloud mode.
 *
 * Two implementations of one semantic helper interface:
 *   - createNeonDb(sql): Neon Postgres via the @neondatabase/serverless
 *     HTTP driver (sql is the tagged-template function from neon()).
 *   - createMemoryDb():  in-memory Maps with identical semantics, used
 *     by tests/api.test.js (no HTTP, no real database).
 *
 * Schema (JSONB-document style mirroring the localStorage model):
 *   users(id, username UNIQUE, display_name, password_hash, role, active, created_at)
 *   tournaments(id, owner_id, data JSONB, updated_at)
 *   matches(id, tournament_id NULL, data JSONB, updated_at)
 *   scores(match_id PK, data JSONB, version INT, updated_by, updated_at)
 *   redo_stacks(match_id PK, data JSONB, updated_at)
 *   settings(id=1, data JSONB, updated_at)
 *   activity_log(id, at, user_id, action, details)   (pruned to latest 1000)
 *   tombstones(id, kind, at)                          (pruned after 7 days)
 *   meta(key, value)                                  (dataset epoch, seed flags)
 *
 * Score writes are version-checked (optimistic concurrency): putScore /
 * deleteScore only apply when expectedVersion matches the stored row
 * version (0 / null means "no score row expected"). Conflicts return
 * {ok:false, currentVersion} so the client can refetch + recompute.
 *
 * All timestamps are millisecond ISO strings generated here (now()) so
 * watermark comparisons behave identically on both implementations.
 */
'use strict';

function nowISO() { return new Date().toISOString(); }
function toISO(v) {
  if (v == null) return null;
  if (v instanceof Date) return v.toISOString();
  var d = new Date(v);
  return isNaN(d) ? String(v) : d.toISOString();
}
function clone(o) { return o == null ? o : JSON.parse(JSON.stringify(o)); }
function msOf(iso) { var t = Date.parse(iso || ''); return isNaN(t) ? 0 : t; }

/* Watermark / timestamp hardening.
 *
 * Root cause of the live /api/changes 500: JavaScript's Date.parse
 * accepts '0' (it yields 2000-01-01), so a raw client watermark of
 * '0' passed the handler's isNaN check and reached Postgres, which
 * rejects '0' as timestamptz input. Every watermark is therefore
 * canonicalized to an ISO string here before it can reach SQL, and
 * the Neon queries additionally cast with ::timestamptz. Client
 * input can never produce a 500: anything unparseable (or a
 * non-positive number) means "from the beginning" (epoch), which
 * the polling client reconciles like a full sync.
 */
var EPOCH_ISO = '1970-01-01T00:00:00.000Z';
function dateFromNumeric(n) {
  if (!isFinite(n) || n <= 0) return null;
  var ms = n >= 1e12 ? n : (n >= 1e9 ? n * 1000 : null);
  if (ms == null) return null;
  var d = new Date(ms);
  return isNaN(d) ? null : d;
}
function dateFromValue(value) {
  if (value == null || value === '') return null;
  if (value instanceof Date) return isNaN(value) ? null : value;
  if (typeof value === 'number') return dateFromNumeric(value);
  var s = String(value).trim();
  if (!s) return null;
  if (/^-?\d+(\.\d+)?$/.test(s)) return dateFromNumeric(Number(s));
  var t = Date.parse(s);
  return isNaN(t) ? null : new Date(t);
}
function normalizeSince(value) {
  var d = dateFromValue(value);
  return d ? d.toISOString() : EPOCH_ISO;
}
/* For writes: a valid timestamp keeps its instant (canonical ISO);
 * anything else falls back to now, so imported/malformed stamps
 * cannot fail a timestamptz column either. */
function normalizeTimestamp(value) {
  var d = dateFromValue(value);
  return d ? d.toISOString() : nowISO();
}
function safeVersion(v) {
  var n = Number(v);
  return isFinite(n) && n > 0 ? Math.floor(n) : 0;
}
function safeLimit(v, def) {
  var n = Number(v);
  if (!isFinite(n) || n <= 0) return def || 200;
  return Math.min(1000, Math.max(1, Math.floor(n)));
}
function hasId(v) { return v != null && v !== ''; }

/* ================= Neon implementation ================= */

function createNeonDb(sql) {
  var initialized = null; // cached promise

  function init() {
    if (!initialized) {
      initialized = (async function () {
        await sql`CREATE TABLE IF NOT EXISTS users (
          id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, display_name TEXT NOT NULL,
          password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'user',
          active BOOLEAN NOT NULL DEFAULT TRUE, created_at TIMESTAMPTZ NOT NULL)`;
        await sql`CREATE TABLE IF NOT EXISTS tournaments (
          id TEXT PRIMARY KEY, owner_id TEXT, data JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL)`;
        await sql`CREATE TABLE IF NOT EXISTS matches (
          id TEXT PRIMARY KEY, tournament_id TEXT, data JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL)`;
        await sql`CREATE TABLE IF NOT EXISTS scores (
          match_id TEXT PRIMARY KEY, data JSONB NOT NULL, version INT NOT NULL,
          updated_by TEXT, updated_at TIMESTAMPTZ NOT NULL)`;
        await sql`CREATE TABLE IF NOT EXISTS redo_stacks (
          match_id TEXT PRIMARY KEY, data JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL)`;
        await sql`CREATE TABLE IF NOT EXISTS settings (
          id INT PRIMARY KEY CHECK (id = 1), data JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL)`;
        await sql`CREATE TABLE IF NOT EXISTS activity_log (
          id TEXT PRIMARY KEY, at TIMESTAMPTZ NOT NULL, user_id TEXT, action TEXT NOT NULL, details TEXT)`;
        await sql`CREATE TABLE IF NOT EXISTS tombstones (
          id TEXT NOT NULL, kind TEXT NOT NULL, at TIMESTAMPTZ NOT NULL, PRIMARY KEY (id, kind))`;
        await sql`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)`;
        await sql`CREATE INDEX IF NOT EXISTS idx_matches_tournament ON matches (tournament_id)`;
        await sql`CREATE INDEX IF NOT EXISTS idx_activity_at ON activity_log (at DESC)`;
        return true;
      })();
    }
    return initialized;
  }

  async function isInitialized() {
    try {
      var rows = await sql`SELECT to_regclass('public.meta') AS t`;
      return !!(rows[0] && rows[0].t);
    } catch (e) { return false; }
  }

  function userRow(r) {
    return r ? { id: r.id, username: r.username, displayName: r.display_name,
      passwordHash: r.password_hash, role: r.role, active: !!r.active,
      createdAt: toISO(r.created_at) } : null;
  }
  function entityRow(r) {
    return r ? { id: r.id, ownerId: r.owner_id || null, tournamentId: r.tournament_id || null,
      data: r.data, updatedAt: toISO(r.updated_at) } : null;
  }
  function scoreRow(r) {
    return r ? { matchId: r.match_id, data: r.data, version: r.version,
      updatedBy: r.updated_by || null, updatedAt: toISO(r.updated_at) } : null;
  }

  return {
    init: init,
    isInitialized: isInitialized,
    now: nowISO,

    /* users */
    getUserById: async function (id) {
      var rows = await sql`SELECT * FROM users WHERE id = ${id}`;
      return userRow(rows[0]);
    },
    getUserByUsername: async function (username) {
      var rows = await sql`SELECT * FROM users WHERE lower(username) = lower(${String(username || '')})`;
      return userRow(rows[0]);
    },
    listUsers: async function () {
      var rows = await sql`SELECT * FROM users ORDER BY created_at ASC`;
      return rows.map(userRow);
    },
    insertUser: async function (u) {
      if (!u || !hasId(u.id)) return null;
      var username = String(u.username || '');
      await sql`INSERT INTO users (id, username, display_name, password_hash, role, active, created_at)
        VALUES (${u.id}, ${username}, ${String(u.displayName || username)}, ${String(u.passwordHash || '')}, ${u.role === 'admin' ? 'admin' : 'user'}, ${u.active !== false}, ${normalizeTimestamp(u.createdAt)}::timestamptz)`;
      return u;
    },
    updateUser: async function (id, fields) {
      var cur = await this.getUserById(id);
      if (!cur) return null;
      var next = { displayName: fields.displayName != null ? fields.displayName : cur.displayName,
        role: fields.role != null ? fields.role : cur.role,
        active: fields.active != null ? !!fields.active : cur.active,
        passwordHash: fields.passwordHash != null ? fields.passwordHash : cur.passwordHash };
      await sql`UPDATE users SET display_name = ${next.displayName}, role = ${next.role},
        active = ${next.active}, password_hash = ${next.passwordHash} WHERE id = ${id}`;
      return this.getUserById(id);
    },
    deleteUser: async function (id) {
      await sql`DELETE FROM users WHERE id = ${id}`;
    },

    /* tournaments / matches */
    getTournament: async function (id) {
      var rows = await sql`SELECT * FROM tournaments WHERE id = ${id}`;
      return entityRow(rows[0]);
    },
    listTournaments: async function () {
      var rows = await sql`SELECT * FROM tournaments ORDER BY updated_at ASC`;
      return rows.map(entityRow);
    },
    listTournamentsSince: async function (since) {
      var rows = await sql`SELECT * FROM tournaments WHERE updated_at >= ${normalizeSince(since)}::timestamptz ORDER BY updated_at ASC`;
      return rows.map(entityRow);
    },
    putTournament: async function (data, stamp) {
      if (!data || !hasId(data.id)) return null;
      var rows = await sql`INSERT INTO tournaments (id, owner_id, data, updated_at)
        VALUES (${data.id}, ${data.ownerId || null}, ${JSON.stringify(data)}::jsonb, ${normalizeTimestamp(stamp)}::timestamptz)
        ON CONFLICT (id) DO UPDATE SET owner_id = EXCLUDED.owner_id, data = EXCLUDED.data, updated_at = EXCLUDED.updated_at
        RETURNING *`;
      return entityRow(rows[0]);
    },
    deleteTournament: async function (id) {
      await sql`DELETE FROM tournaments WHERE id = ${id}`;
    },
    getMatch: async function (id) {
      var rows = await sql`SELECT * FROM matches WHERE id = ${id}`;
      return entityRow(rows[0]);
    },
    listMatches: async function () {
      var rows = await sql`SELECT * FROM matches ORDER BY updated_at ASC`;
      return rows.map(entityRow);
    },
    listMatchesSince: async function (since) {
      var rows = await sql`SELECT * FROM matches WHERE updated_at >= ${normalizeSince(since)}::timestamptz ORDER BY updated_at ASC`;
      return rows.map(entityRow);
    },
    listMatchesByTournament: async function (tournamentId) {
      var rows = await sql`SELECT * FROM matches WHERE tournament_id = ${tournamentId} ORDER BY updated_at ASC`;
      return rows.map(entityRow);
    },
    putMatch: async function (data, stamp) {
      if (!data || !hasId(data.id)) return null;
      var rows = await sql`INSERT INTO matches (id, tournament_id, data, updated_at)
        VALUES (${data.id}, ${data.tournamentId || null}, ${JSON.stringify(data)}::jsonb, ${normalizeTimestamp(stamp)}::timestamptz)
        ON CONFLICT (id) DO UPDATE SET tournament_id = EXCLUDED.tournament_id, data = EXCLUDED.data, updated_at = EXCLUDED.updated_at
        RETURNING *`;
      return entityRow(rows[0]);
    },
    deleteMatch: async function (id) {
      await sql`DELETE FROM matches WHERE id = ${id}`;
    },

    /* scores (version-checked) */
    getScore: async function (matchId) {
      var rows = await sql`SELECT * FROM scores WHERE match_id = ${matchId}`;
      return scoreRow(rows[0]);
    },
    putScore: async function (matchId, data, expectedVersion, updatedBy, stamp) {
      if (!hasId(matchId)) return { ok: false, currentVersion: 0 };
      var expected = safeVersion(expectedVersion);
      var stampIso = normalizeTimestamp(stamp);
      var cur = await this.getScore(matchId);
      if (!cur) {
        if (expected > 0) return { ok: false, currentVersion: 0 };
        try {
          var ins = await sql`INSERT INTO scores (match_id, data, version, updated_by, updated_at)
            VALUES (${matchId}, ${JSON.stringify(data)}::jsonb, 1, ${updatedBy || null}, ${stampIso}::timestamptz)
            RETURNING version, updated_at`;
          return { ok: true, version: ins[0].version, updatedAt: toISO(ins[0].updated_at) };
        } catch (e) { // lost an insert race
          var now1 = await this.getScore(matchId);
          return { ok: false, currentVersion: now1 ? now1.version : 0 };
        }
      }
      if (cur.version !== expected) return { ok: false, currentVersion: cur.version };
      var upd = await sql`UPDATE scores SET data = ${JSON.stringify(data)}::jsonb,
        version = version + 1, updated_by = ${updatedBy || null}, updated_at = ${stampIso}::timestamptz
        WHERE match_id = ${matchId} AND version = ${expected}
        RETURNING version, updated_at`;
      if (!upd.length) {
        var now2 = await this.getScore(matchId);
        return { ok: false, currentVersion: now2 ? now2.version : 0 };
      }
      return { ok: true, version: upd[0].version, updatedAt: toISO(upd[0].updated_at) };
    },
    deleteScore: async function (matchId, expectedVersion) {
      if (!hasId(matchId)) return { ok: false, currentVersion: 0 };
      var expected = safeVersion(expectedVersion);
      var cur = await this.getScore(matchId);
      if (!cur) return expected > 0 ? { ok: false, currentVersion: 0 } : { ok: true, version: 0 };
      if (cur.version !== expected) return { ok: false, currentVersion: cur.version };
      var del = await sql`DELETE FROM scores WHERE match_id = ${matchId} AND version = ${expected} RETURNING version`;
      if (!del.length) {
        var now3 = await this.getScore(matchId);
        return { ok: false, currentVersion: now3 ? now3.version : 0 };
      }
      return { ok: true, version: 0 };
    },
    /* Score metadata for every match that has a score row and/or a redo
     * stack: [{matchId, version, updatedAt, updatedBy, redoCount}]. */
    listScoreMeta: async function () {
      var scores = await sql`SELECT match_id, version, updated_by, updated_at FROM scores`;
      var redos = await sql`SELECT match_id, data, updated_at FROM redo_stacks`;
      return mergeScoreMeta(scores.map(function (r) {
        return { matchId: r.match_id, version: r.version, updatedBy: r.updated_by || null, updatedAt: toISO(r.updated_at) };
      }), redos.map(function (r) {
        return { matchId: r.match_id, redoCount: redoStackOf(r.data).length, updatedAt: toISO(r.updated_at) };
      }));
    },
    /* Full score payloads ({matchId, data|null, redo, version, updatedAt,
     * updatedBy}) for matches whose score or redo changed since `since`,
     * including score deletions (data null). */
    listScoreChangesSince: async function (since) {
      var sinceIso = normalizeSince(since);
      var changed = await sql`SELECT * FROM scores WHERE updated_at >= ${sinceIso}::timestamptz`;
      var redoChanged = await sql`SELECT * FROM redo_stacks WHERE updated_at >= ${sinceIso}::timestamptz`;
      var tombs = await sql`SELECT * FROM tombstones WHERE kind = 'score' AND at >= ${sinceIso}::timestamptz`;
      var ids = {};
      changed.forEach(function (r) { ids[r.match_id] = true; });
      redoChanged.forEach(function (r) { ids[r.match_id] = true; });
      tombs.forEach(function (r) { ids[r.id] = true; });
      var out = [];
      for (var matchId of Object.keys(ids)) {
        var s = await this.getScore(matchId);
        var redo = await this.getRedo(matchId);
        out.push({ matchId: matchId, data: s ? s.data : null, redo: redo,
          version: s ? s.version : 0, updatedAt: s ? s.updatedAt : null,
          updatedBy: s ? s.updatedBy : null });
      }
      return out;
    },

    /* redo stacks */
    getRedo: async function (matchId) {
      var rows = await sql`SELECT data FROM redo_stacks WHERE match_id = ${matchId}`;
      return rows.length ? redoStackOf(rows[0].data) : [];
    },
    putRedo: async function (matchId, stack, stamp) {
      if (!hasId(matchId)) return;
      if (!stack || !stack.length) { await this.deleteRedo(matchId); return; }
      await sql`INSERT INTO redo_stacks (match_id, data, updated_at)
        VALUES (${matchId}, ${JSON.stringify({ matchId: matchId, stack: stack })}::jsonb, ${normalizeTimestamp(stamp)}::timestamptz)
        ON CONFLICT (match_id) DO UPDATE SET data = EXCLUDED.data, updated_at = EXCLUDED.updated_at`;
    },
    deleteRedo: async function (matchId) {
      await sql`DELETE FROM redo_stacks WHERE match_id = ${matchId}`;
    },

    /* settings */
    getSettings: async function () {
      var rows = await sql`SELECT data, updated_at FROM settings WHERE id = 1`;
      return rows.length ? { data: rows[0].data, updatedAt: toISO(rows[0].updated_at) } : null;
    },
    putSettings: async function (data, stamp) {
      var rows = await sql`INSERT INTO settings (id, data, updated_at)
        VALUES (1, ${JSON.stringify(data)}::jsonb, ${normalizeTimestamp(stamp)}::timestamptz)
        ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = EXCLUDED.updated_at
        RETURNING updated_at`;
      return { data: data, updatedAt: toISO(rows[0].updated_at) };
    },

    /* activity */
    insertActivity: async function (entry) {
      entry = entry || {};
      var id = hasId(entry.id) ? String(entry.id)
        : 'act_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 9);
      await sql`INSERT INTO activity_log (id, at, user_id, action, details)
        VALUES (${id}, ${normalizeTimestamp(entry.at)}::timestamptz, ${entry.userId || null}, ${String(entry.action || '')}, ${String(entry.details || '')})
        ON CONFLICT (id) DO NOTHING`;
      await sql`DELETE FROM activity_log WHERE id IN
        (SELECT id FROM activity_log ORDER BY at DESC OFFSET 1000)`;
      return entry;
    },
    listActivity: async function (limit) {
      var rows = await sql`SELECT * FROM activity_log ORDER BY at DESC LIMIT ${safeLimit(limit, 200)}`;
      return rows.map(activityRow);
    },
    listActivitySince: async function (since) {
      var rows = await sql`SELECT * FROM activity_log WHERE at >= ${normalizeSince(since)}::timestamptz ORDER BY at ASC`;
      return rows.map(activityRow);
    },

    /* tombstones */
    addTombstone: async function (id, kind, stamp) {
      if (!hasId(id) || !hasId(kind)) return;
      await sql`INSERT INTO tombstones (id, kind, at) VALUES (${id}, ${kind}, ${normalizeTimestamp(stamp)}::timestamptz)
        ON CONFLICT (id, kind) DO UPDATE SET at = EXCLUDED.at`;
      var cutoff = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
      await sql`DELETE FROM tombstones WHERE at < ${cutoff}::timestamptz`;
    },
    listTombstonesSince: async function (since) {
      var rows = await sql`SELECT * FROM tombstones WHERE at >= ${normalizeSince(since)}::timestamptz ORDER BY at ASC`;
      return rows.map(function (r) { return { id: r.id, kind: r.kind, at: toISO(r.at) }; });
    },

    /* meta */
    getMeta: async function (key) {
      var rows = await sql`SELECT value FROM meta WHERE key = ${key}`;
      return rows.length ? rows[0].value : null;
    },
    setMeta: async function (key, value) {
      await sql`INSERT INTO meta (key, value) VALUES (${key}, ${value})
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    },

    wipeAll: async function () {
      await sql`DELETE FROM scores`;
      await sql`DELETE FROM redo_stacks`;
      await sql`DELETE FROM matches`;
      await sql`DELETE FROM tournaments`;
      await sql`DELETE FROM users`;
      await sql`DELETE FROM settings`;
      await sql`DELETE FROM activity_log`;
      await sql`DELETE FROM tombstones`;
    }
  };
}

function redoStackOf(data) {
  if (Array.isArray(data)) return data;
  return (data && Array.isArray(data.stack)) ? data.stack : [];
}
function activityRow(r) {
  return { id: r.id, at: toISO(r.at), userId: r.user_id || null, action: r.action, details: r.details || '' };
}
function mergeScoreMeta(scores, redos) {
  var byId = {};
  scores.forEach(function (s) {
    byId[s.matchId] = { matchId: s.matchId, version: s.version, updatedAt: s.updatedAt, updatedBy: s.updatedBy, redoCount: 0 };
  });
  redos.forEach(function (r) {
    if (!byId[r.matchId]) byId[r.matchId] = { matchId: r.matchId, version: 0, updatedAt: r.updatedAt, updatedBy: null, redoCount: 0 };
    byId[r.matchId].redoCount = r.redoCount;
  });
  return Object.keys(byId).map(function (k) { return byId[k]; });
}

/* ================= In-memory implementation (tests) ================= */

function createMemoryDb() {
  var initialized = false;
  var users = new Map(), tournaments = new Map(), matches = new Map(),
      scores = new Map(), redos = new Map(), activity = [], tombstones = new Map(),
      meta = new Map(), settingsRow = null;

  function ent(m, id) { var r = m.get(id); return r ? clone(r) : null; }
  function sinceList(map, since) {
    var t = msOf(normalizeSince(since));
    return Array.from(map.values()).filter(function (r) { return msOf(r.updatedAt) >= t; })
      .sort(function (a, b) { return msOf(a.updatedAt) - msOf(b.updatedAt); }).map(clone);
  }

  var db = {
    init: async function () { initialized = true; return true; },
    isInitialized: async function () { return initialized; },
    now: nowISO,

    getUserById: async function (id) { return ent(users, id); },
    getUserByUsername: async function (username) {
      var un = String(username || '').toLowerCase();
      var found = null;
      users.forEach(function (u) { if (u.username.toLowerCase() === un) found = u; });
      return found ? clone(found) : null;
    },
    listUsers: async function () {
      return Array.from(users.values()).sort(function (a, b) { return msOf(a.createdAt) - msOf(b.createdAt); }).map(clone);
    },
    insertUser: async function (u) {
      if (!u || !hasId(u.id)) return null;
      var username = String(u.username || '');
      var dup = false;
      users.forEach(function (x) { if (String(x.username || '').toLowerCase() === username.toLowerCase()) dup = true; });
      if (dup) { var e = new Error('duplicate username'); e.code = '23505'; throw e; }
      var stored = clone(u);
      stored.username = username;
      stored.displayName = String(u.displayName || username);
      stored.passwordHash = String(u.passwordHash || '');
      stored.role = u.role === 'admin' ? 'admin' : 'user';
      stored.active = u.active !== false;
      stored.createdAt = normalizeTimestamp(u.createdAt);
      users.set(u.id, stored); return clone(stored);
    },
    updateUser: async function (id, fields) {
      var cur = users.get(id); if (!cur) return null;
      if (fields.displayName != null) cur.displayName = fields.displayName;
      if (fields.role != null) cur.role = fields.role;
      if (fields.active != null) cur.active = !!fields.active;
      if (fields.passwordHash != null) cur.passwordHash = fields.passwordHash;
      return clone(cur);
    },
    deleteUser: async function (id) { users.delete(id); },

    getTournament: async function (id) { return ent(tournaments, id); },
    listTournaments: async function () { return Array.from(tournaments.values()).map(clone); },
    listTournamentsSince: async function (since) { return sinceList(tournaments, since); },
    putTournament: async function (data, stamp) {
      if (!data || !hasId(data.id)) return null;
      var row = { id: data.id, ownerId: data.ownerId || null, tournamentId: null, data: clone(data), updatedAt: normalizeTimestamp(stamp) };
      tournaments.set(data.id, row); return clone(row);
    },
    deleteTournament: async function (id) { tournaments.delete(id); },

    getMatch: async function (id) { return ent(matches, id); },
    listMatches: async function () { return Array.from(matches.values()).map(clone); },
    listMatchesSince: async function (since) { return sinceList(matches, since); },
    listMatchesByTournament: async function (tid) {
      return Array.from(matches.values()).filter(function (m) { return m.tournamentId === tid; }).map(clone);
    },
    putMatch: async function (data, stamp) {
      if (!data || !hasId(data.id)) return null;
      var row = { id: data.id, ownerId: null, tournamentId: data.tournamentId || null, data: clone(data), updatedAt: normalizeTimestamp(stamp) };
      matches.set(data.id, row); return clone(row);
    },
    deleteMatch: async function (id) { matches.delete(id); },

    getScore: async function (matchId) { return ent(scores, matchId); },
    putScore: async function (matchId, data, expectedVersion, updatedBy, stamp) {
      if (!hasId(matchId)) return { ok: false, currentVersion: 0 };
      var expected = safeVersion(expectedVersion);
      var stampIso = normalizeTimestamp(stamp);
      var cur = scores.get(matchId);
      if (!cur) {
        if (expected > 0) return { ok: false, currentVersion: 0 };
        scores.set(matchId, { matchId: matchId, data: clone(data), version: 1, updatedBy: updatedBy || null, updatedAt: stampIso });
        return { ok: true, version: 1, updatedAt: stampIso };
      }
      if (cur.version !== expected) return { ok: false, currentVersion: cur.version };
      cur.data = clone(data); cur.version += 1; cur.updatedBy = updatedBy || null; cur.updatedAt = stampIso;
      return { ok: true, version: cur.version, updatedAt: stampIso };
    },
    deleteScore: async function (matchId, expectedVersion) {
      if (!hasId(matchId)) return { ok: false, currentVersion: 0 };
      var expected = safeVersion(expectedVersion);
      var cur = scores.get(matchId);
      if (!cur) return expected > 0 ? { ok: false, currentVersion: 0 } : { ok: true, version: 0 };
      if (cur.version !== expected) return { ok: false, currentVersion: cur.version };
      scores.delete(matchId);
      return { ok: true, version: 0 };
    },
    listScoreMeta: async function () {
      return mergeScoreMeta(
        Array.from(scores.values()).map(function (s) {
          return { matchId: s.matchId, version: s.version, updatedAt: s.updatedAt, updatedBy: s.updatedBy };
        }),
        Array.from(redos.values()).map(function (r) {
          return { matchId: r.matchId, redoCount: redoStackOf(r.data).length, updatedAt: r.updatedAt };
        }));
    },
    listScoreChangesSince: async function (since) {
      var t = msOf(normalizeSince(since)), ids = {};
      scores.forEach(function (s) { if (msOf(s.updatedAt) >= t) ids[s.matchId] = true; });
      redos.forEach(function (r) { if (msOf(r.updatedAt) >= t) ids[r.matchId] = true; });
      tombstones.forEach(function (tb) { if (tb.kind === 'score' && msOf(tb.at) >= t) ids[tb.id] = true; });
      var out = [];
      for (var matchId of Object.keys(ids)) {
        var s = scores.get(matchId);
        out.push({ matchId: matchId, data: s ? clone(s.data) : null,
          redo: await db.getRedo(matchId), version: s ? s.version : 0,
          updatedAt: s ? s.updatedAt : null, updatedBy: s ? s.updatedBy : null });
      }
      return out;
    },

    getRedo: async function (matchId) {
      var r = redos.get(matchId);
      return r ? clone(redoStackOf(r.data)) : [];
    },
    putRedo: async function (matchId, stack, stamp) {
      if (!hasId(matchId)) return;
      if (!stack || !stack.length) { redos.delete(matchId); return; }
      redos.set(matchId, { matchId: matchId, data: { matchId: matchId, stack: clone(stack) }, updatedAt: normalizeTimestamp(stamp) });
    },
    deleteRedo: async function (matchId) { redos.delete(matchId); },

    getSettings: async function () { return settingsRow ? clone(settingsRow) : null; },
    putSettings: async function (data, stamp) {
      settingsRow = { data: clone(data), updatedAt: normalizeTimestamp(stamp) };
      return clone(settingsRow);
    },

    insertActivity: async function (entry) {
      if (!activity.some(function (e) { return e.id === entry.id; })) activity.push(clone(entry));
      activity.sort(function (a, b) { return msOf(b.at) - msOf(a.at); });
      activity = activity.slice(0, 1000);
      return clone(entry);
    },
    listActivity: async function (limit) {
      return activity.slice().sort(function (a, b) { return msOf(b.at) - msOf(a.at); })
        .slice(0, safeLimit(limit, 200)).map(clone);
    },
    listActivitySince: async function (since) {
      var t = msOf(normalizeSince(since));
      return activity.filter(function (e) { return msOf(e.at) >= t; })
        .sort(function (a, b) { return msOf(a.at) - msOf(b.at); }).map(clone);
    },

    addTombstone: async function (id, kind, stamp) {
      if (!hasId(id) || !hasId(kind)) return;
      tombstones.set(id + '|' + kind, { id: id, kind: kind, at: normalizeTimestamp(stamp) });
      var cutoff = Date.now() - 7 * 24 * 3600 * 1000;
      tombstones.forEach(function (tb, k) { if (msOf(tb.at) < cutoff) tombstones.delete(k); });
    },
    listTombstonesSince: async function (since) {
      var t = msOf(normalizeSince(since));
      return Array.from(tombstones.values()).filter(function (tb) { return msOf(tb.at) >= t; })
        .sort(function (a, b) { return msOf(a.at) - msOf(b.at); }).map(clone);
    },

    getMeta: async function (key) { return meta.has(key) ? meta.get(key) : null; },
    setMeta: async function (key, value) { meta.set(key, value); },

    wipeAll: async function () {
      users.clear(); tournaments.clear(); matches.clear(); scores.clear();
      redos.clear(); activity = []; tombstones.clear(); settingsRow = null;
    }
  };
  return db;
}

/* Default DB (Neon) built lazily from DATABASE_URL. */
var _defaultDb = null;
function defaultDb() {
  if (_defaultDb) return _defaultDb;
  var url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
  var neon = require('@neondatabase/serverless').neon;
  _defaultDb = createNeonDb(neon(url));
  return _defaultDb;
}
var _testDb = null;
function setDbForTests(db) { _testDb = db; }
function getDb() { return _testDb || defaultDb(); }

module.exports = { createNeonDb: createNeonDb, createMemoryDb: createMemoryDb,
  getDb: getDb, setDbForTests: setDbForTests, nowISO: nowISO, toISO: toISO, clone: clone,
  normalizeSince: normalizeSince, normalizeTimestamp: normalizeTimestamp };

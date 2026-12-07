/*
 * api/_lib/auth.js — Server-side authentication for cloud mode.
 *
 * Passwords are hashed with bcrypt (bcryptjs). Datasets imported from
 * local mode carry legacy FNV hashes (fnv$...); those still verify (the
 * FNV algorithm is ported below) and are transparently re-hashed to
 * bcrypt on the next successful login, so a local export imports into
 * the cloud without breaking anyone's password.
 *
 * Sessions are stateless JWTs (HS256, JWT_SECRET env) carrying the
 * dataset epoch: importing a backup or factory-resetting bumps the
 * epoch, which invalidates every outstanding token (mirrors local
 * mode's "log in again after import").
 */
'use strict';

var bcrypt = require('bcryptjs');
var jwt = require('jsonwebtoken');

function hashPassword(pw) { return bcrypt.hashSync(String(pw), 10); }

/* Legacy local-mode hash (FNV-1a + mixing), ported from js/storage.js
 * so imported local datasets keep working until re-hashed. */
function legacyHash(pw) {
  var h1 = 0x811c9dc5, h2 = 0x01000193, s = 'cricket::' + String(pw);
  for (var i = 0; i < s.length; i++) {
    h1 ^= s.charCodeAt(i); h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 = (Math.imul(h2 ^ s.charCodeAt(i), 31) + i) >>> 0;
  }
  return 'fnv$' + h1.toString(16) + '$' + h2.toString(16);
}

/* Returns {ok, needsRehash}. */
function verifyPassword(pw, hash) {
  if (!hash) return { ok: false, needsRehash: false };
  if (hash.indexOf('fnv$') === 0) {
    var ok = legacyHash(pw) === hash;
    return { ok: ok, needsRehash: ok };
  }
  try { return { ok: bcrypt.compareSync(String(pw), hash), needsRehash: false }; }
  catch (e) { return { ok: false, needsRehash: false }; }
}

function secret() {
  var s = process.env.JWT_SECRET;
  if (!s) throw new Error('JWT_SECRET is not set');
  return s;
}

function signToken(user, epoch) {
  return jwt.sign({ sub: user.id, username: user.username, role: user.role, ep: epoch || '0' },
    secret(), { expiresIn: '24h' });
}

function verifyToken(token) {
  if (!token) return null;
  try { return jwt.verify(token, secret()); } catch (e) { return null; }
}

function bearerToken(headers) {
  var h = (headers && (headers.authorization || headers.Authorization)) || '';
  var m = /^Bearer\s+(.+)$/i.exec(h);
  return m ? m[1].trim() : null;
}

/*
 * Resolve the caller from the Authorization header. Returns the full
 * user record (internal use) or null for public/anonymous/invalid.
 * A token is rejected when the user no longer exists, is deactivated,
 * or was issued under an older dataset epoch.
 */
async function userFromHeaders(db, headers) {
  var payload = verifyToken(bearerToken(headers));
  if (!payload || !payload.sub) return null;
  var user = await db.getUserById(payload.sub);
  if (!user || !user.active) return null;
  var epoch = (await db.getMeta('epoch')) || '0';
  if (String(payload.ep == null ? '0' : payload.ep) !== String(epoch)) return null;
  return user;
}

/* User shape safe to send to clients (never includes the hash). */
function publicUser(u) {
  if (!u) return null;
  return { id: u.id, username: u.username, displayName: u.displayName,
    role: u.role, active: !!u.active, createdAt: u.createdAt };
}

module.exports = { hashPassword: hashPassword, verifyPassword: verifyPassword,
  legacyHash: legacyHash, signToken: signToken, verifyToken: verifyToken,
  bearerToken: bearerToken, userFromHeaders: userFromHeaders, publicUser: publicUser };

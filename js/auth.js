/*
 * auth.js — Users, login/logout, sessionStorage session.
 *
 * There is NO public sign-up: only an admin creates users. The session is
 * {userId} in sessionStorage under 'cricket_session' (cleared when the tab
 * session ends). Passwords use Storage.hashPassword (demo-grade; see README).
 * Deactivated users cannot log in.
 */
(function (global) {
  'use strict';
  var Storage = global.Storage;

  function getSession() {
    try {
      var raw = sessionStorage.getItem(Storage.KEYS.session);
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }
  function setSession(userId) {
    try { sessionStorage.setItem(Storage.KEYS.session, JSON.stringify({ userId: userId })); } catch (e) {}
  }
  function clearSession() { try { sessionStorage.removeItem(Storage.KEYS.session); } catch (e) {} }

  function findUser(userId) {
    return Storage.loadUsers().filter(function (u) { return u.id === userId; })[0] || null;
  }
  function findByUsername(username) {
    var un = String(username || '').trim().toLowerCase();
    return Storage.loadUsers().filter(function (u) { return u.username.toLowerCase() === un; })[0] || null;
  }
  function currentUser() {
    var s = getSession();
    if (!s || !s.userId) return null;
    var u = findUser(s.userId);
    if (!u || !u.active) return null;
    return u;
  }

  function login(username, password) {
    var u = findByUsername(username);
    if (!u) return { ok: false, error: 'User not found.' };
    if (!u.active) return { ok: false, error: 'This account is deactivated. Contact the admin.' };
    if (u.passwordHash !== Storage.hashPassword(password)) return { ok: false, error: 'Incorrect password.' };
    setSession(u.id);
    Storage.logActivity(u.id, 'login', u.username + ' logged in');
    return { ok: true, user: u };
  }
  function logout() {
    var u = currentUser();
    clearSession();
    if (u) Storage.logActivity(u.id, 'logout', u.username + ' logged out');
  }

  /* Admin user management (UI gates these behind can('users.manage')). */
  function createUser(actor, data) {
    var username = String(data.username || '').trim();
    if (!username) return { ok: false, error: 'Username is required.' };
    if (findByUsername(username)) return { ok: false, error: 'Username already exists.' };
    if (!data.password || String(data.password).length < 6) return { ok: false, error: 'Password must be at least 6 characters.' };
    var user = { id: Storage.uid('u'), username: username,
      displayName: String(data.displayName || username).trim() || username,
      passwordHash: Storage.hashPassword(data.password),
      role: data.role === 'admin' ? 'admin' : 'user', active: true, createdAt: Storage.nowISO() };
    var users = Storage.loadUsers(); users.push(user); Storage.saveUsers(users);
    Storage.logActivity(actor && actor.id, 'user.create', 'Created user ' + username);
    return { ok: true, user: user };
  }
  function updateUser(actor, userId, patch) {
    var users = Storage.loadUsers();
    var i = users.findIndex(function (u) { return u.id === userId; });
    if (i === -1) return { ok: false, error: 'User not found.' };
    if (patch.displayName != null) users[i].displayName = String(patch.displayName).trim() || users[i].displayName;
    if (patch.role != null) users[i].role = patch.role === 'admin' ? 'admin' : 'user';
    if (patch.active != null) users[i].active = !!patch.active;
    Storage.saveUsers(users);
    Storage.logActivity(actor && actor.id, 'user.update', 'Updated user ' + users[i].username);
    return { ok: true, user: users[i] };
  }
  function resetPassword(actor, userId, newPassword) {
    if (!newPassword || String(newPassword).length < 6) return { ok: false, error: 'Password must be at least 6 characters.' };
    var users = Storage.loadUsers();
    var i = users.findIndex(function (u) { return u.id === userId; });
    if (i === -1) return { ok: false, error: 'User not found.' };
    users[i].passwordHash = Storage.hashPassword(newPassword);
    Storage.saveUsers(users);
    Storage.logActivity(actor && actor.id, 'user.resetPassword', 'Reset password for ' + users[i].username);
    return { ok: true };
  }
  function deleteUser(actor, userId) {
    var users = Storage.loadUsers();
    var target = users.filter(function (u) { return u.id === userId; })[0];
    if (!target) return { ok: false, error: 'User not found.' };
    if (actor && actor.id === userId) return { ok: false, error: 'You cannot delete your own account.' };
    Storage.saveUsers(users.filter(function (u) { return u.id !== userId; }));
    Storage.logActivity(actor && actor.id, 'user.delete', 'Deleted user ' + target.username);
    return { ok: true };
  }
  function changeOwnPassword(user, currentPassword, newPassword) {
    if (!user) return { ok: false, error: 'Not logged in.' };
    if (user.passwordHash !== Storage.hashPassword(currentPassword)) return { ok: false, error: 'Current password is incorrect.' };
    return resetPassword(user, user.id, newPassword);
  }

  global.Auth = { getSession: getSession, currentUser: currentUser, findUser: findUser,
    findByUsername: findByUsername, login: login, logout: logout,
    createUser: createUser, updateUser: updateUser, resetPassword: resetPassword,
    deleteUser: deleteUser, changeOwnPassword: changeOwnPassword };
})(typeof window !== 'undefined' ? window : globalThis);

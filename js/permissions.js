/*
 * permissions.js — Central permission helper. EVERY action button in the UI
 * is gated through can(action, resource); buttons the viewer cannot use are
 * hidden (or disabled with a reason), never left broken.
 *
 * PERMISSION MATRIX (hierarchy: Admin > Owner > Co-organizer > Scorer > Viewer > Public)
 *
 * Action              Public  Viewer  Scorer  Co-org  Owner  Admin
 * tournament.view*      ✓       ✓       ✓       ✓       ✓      ✓    (*private: assignees/owner/admin only)
 * match.view*           ✓       ✓       ✓       ✓       ✓      ✓
 * tournament.create     –       –       ✓†      ✓†      ✓†     ✓    (†any logged-in user; becomes owner)
 * tournament.edit       –       –       –       ✓       ✓      ✓
 * tournament.settings   –       –       –       ✓       ✓      ✓
 * team/player.manage    –       –       –       ✓       ✓      ✓
 * fixtures.generate     –       –       –       ✓       ✓      ✓
 * match.create          –       –       –       ✓       ✓      ✓
 * match.edit (pre-live) –       –       –       ✓       ✓      ✓    (live/completed: admin only)
 * match.delete          –       –       –       ✓       ✓      ✓    (any status; confirm modal required)
 * score.reset           –       –       –       ✓       ✓      ✓    (clears score, match back to upcoming)
 * match.score           –       –       ✓       ✓       ✓      ✓    (scorer = tournament scorer OR match scorer list;
 *                                                                       includes unlimited Undo/Redo while live — locked once completed)
 * match.award           –       –       –       ✓       ✓      ✓    (override Man of the Match on a completed match)
 * tournament.assign     –       –       –       ✓       ✓      ✓
 * match.assignScorer    –       –       –       ✓       ✓      ✓
 * tournament.export     –       –       –       ✓       ✓      ✓
 * tournament.delete     –       –       –       –       ✓      ✓
 * users.manage          –       –       –       –       –      ✓
 * settings.global       –       –       –       –       –      ✓
 * activity.view         –       –       –       –       –      ✓
 * data.export/import    –       –       –       –       –      ✓    (full dataset)
 * data.reset            –       –       –       –       –      ✓    (factory reset to fresh seed; type RESET)
 *
 * STANDALONE MATCHES (no tournament; match.standalone carries teams/players):
 * any logged-in user may create one ('match.createStandalone') and becomes
 * its owner. Standalone matches are public (match.view for everyone).
 * Owner = organizer-level for that match (edit pre-live, setup, score,
 * assign scorers, MoM override, delete, reset score); assigned scorers
 * score; admin has full control. match.edit locks once live (admin only),
 * exactly like tournament matches.
 *
 * Resource shapes:
 *   can('tournament.create')                       -> logged-in check
 *   can('tournament.edit', { tournament })         -> tournament-scoped
 *   can('match.score', { match, tournament })      -> match-scoped
 *   can('users.manage')                            -> global/admin
 * The current user defaults to Auth.currentUser(); pass user explicitly in tests.
 */
(function (global) {
  'use strict';

  function isAdmin(user) { return !!user && user.role === 'admin' && user.active; }

  // Role of a user within a tournament: 'admin'|'owner'|'co-organizer'|'scorer'|'viewer'|null
  function tournamentRole(user, tournament) {
    if (!tournament) return null;
    if (isAdmin(user)) return 'admin';
    if (!user) return null;
    if (tournament.ownerId === user.id) return 'owner';
    var a = (tournament.assignments || []).filter(function (x) { return x.userId === user.id; })[0];
    return a ? a.role : null;
  }

  function canViewTournament(user, tournament) {
    if (!tournament) return false;
    if (tournament.visibility === 'public') return true;
    return !!tournamentRole(user, tournament); // private: owner/assignees/admin
  }

  function isMatchScorer(user, match, tournament) {
    if (!user || !match) return false;
    if ((match.scorers || []).indexOf(user.id) !== -1) return true;
    return tournamentRole(user, tournament) === 'scorer';
  }

  function isStandaloneMatch(match) {
    return !!match && !match.tournamentId && !!match.standalone;
  }
  // Role of a user for a standalone match: 'admin'|'owner'|'scorer'|null
  function standaloneRole(user, match) {
    if (!isStandaloneMatch(match)) return null;
    if (isAdmin(user)) return 'admin';
    if (!user) return null;
    if (match.standalone.ownerId === user.id) return 'owner';
    if ((match.scorers || []).indexOf(user.id) !== -1) return 'scorer';
    return null;
  }

  function can(action, resource, user) {
    if (user === undefined) user = global.Auth ? global.Auth.currentUser() : null;
    resource = resource || {};
    var tournament = resource.tournament || null;
    var match = resource.match || null;
    if (match && !tournament && global.Storage) tournament = global.Storage.getTournament(match.tournamentId);
    var role = tournament ? tournamentRole(user, tournament)
      : (match ? standaloneRole(user, match) : null);
    var organizer = role === 'admin' || role === 'owner' || role === 'co-organizer';

    switch (action) {
      case 'tournament.view': return canViewTournament(user, tournament);
      case 'match.view':
        if (isStandaloneMatch(match)) return true; // standalone matches are public
        return tournament ? canViewTournament(user, tournament) : false;
      case 'tournament.create': return !!user && user.active;
      case 'match.createStandalone': return !!user && user.active;
      case 'tournament.edit':
      case 'tournament.settings':
      case 'team.manage':
      case 'player.manage':
      case 'fixtures.generate':
      case 'match.create':
      case 'tournament.assign':
      case 'match.assignScorer':
      case 'tournament.export':
        return organizer;
      case 'tournament.delete':
        return role === 'admin' || role === 'owner';
      case 'match.edit':
        if (!match) return organizer;
        if (match.status === 'upcoming') return organizer;
        return role === 'admin'; // locked once live, except admin
      case 'match.delete':
        // Organizers (owner / co-organizer / admin) may delete a match in
        // any state — e.g. removing a wrongly-created or demo match. The UI
        // always requires a confirmation first.
        return organizer;
      case 'score.reset':
        // Clear a match's score and send it back to 'upcoming' (toss/XI kept).
        return organizer;
      case 'match.award':
        // Override the auto-computed Man of the Match on a completed match.
        return organizer;
      case 'match.score':
        if (!match) return false;
        if (organizer) return true;
        return isMatchScorer(user, match, tournament);
      case 'match.setup': // toss / XI / start innings: scorers + organizers, pre-live or live setup steps
        if (!match) return false;
        if (organizer) return true;
        return isMatchScorer(user, match, tournament);
      case 'users.manage':
      case 'settings.global':
      case 'activity.view':
      case 'data.export':
      case 'data.import':
      case 'data.reset':
        return isAdmin(user);
      default:
        return false;
    }
  }

  function visibleTournaments(user, tournaments) {
    return (tournaments || []).filter(function (t) { return canViewTournament(user, t); });
  }

  function roleLabel(user, tournament) {
    var r = tournamentRole(user, tournament);
    if (r === 'admin') return 'Admin';
    if (r === 'owner') return 'Owner';
    if (r === 'co-organizer') return 'Co-organizer';
    if (r === 'scorer') return 'Scorer';
    if (r === 'viewer') return 'Viewer';
    return user ? 'Public viewer' : 'Visitor';
  }

  function matchRoleLabel(user, match, tournament) {
    if (isStandaloneMatch(match)) {
      var sr = standaloneRole(user, match);
      if (sr === 'admin') return 'Admin';
      if (sr === 'owner') return 'Owner (standalone)';
      if (sr === 'scorer') return 'Scorer';
      return user ? 'Public viewer' : 'Visitor';
    }
    return roleLabel(user, tournament);
  }

  global.Permissions = { can: can, isAdmin: isAdmin, tournamentRole: tournamentRole,
    canViewTournament: canViewTournament, isMatchScorer: isMatchScorer,
    isStandaloneMatch: isStandaloneMatch, standaloneRole: standaloneRole,
    visibleTournaments: visibleTournaments, roleLabel: roleLabel, matchRoleLabel: matchRoleLabel };
})(typeof window !== 'undefined' ? window : globalThis);

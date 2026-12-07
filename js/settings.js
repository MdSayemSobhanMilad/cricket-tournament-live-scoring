/*
 * settings.js — Configurable rules with three-level inheritance:
 *
 *   Global (cricket_settings, admin-editable)
 *     -> Tournament overrides (tournament.settings, owner/co-owner/co-organizer)
 *       -> Match overrides (match.settings; only match-allowed keys)
 *
 * resolveSettings() returns effective values AND the source level of each
 * value ('global' | 'tournament' | 'match' | 'default') so the UI can show
 * a badge per setting. "Reset to global" simply deletes the override key.
 *
 * Special case: playersPerTeam = null means "inherit squadSize". The
 * effective playersPerTeam therefore falls back to the effective squadSize
 * when no level sets a number.
 * oversPerInnings = null means unlimited (Test-style custom).
 */
(function (global) {
  'use strict';

  var DEFAULT_SETTINGS = {
    squadSize: 11,
    oversPerInnings: 20,
    playersPerTeam: null,
    ballType: 'white',
    widePenaltyRuns: 1,
    noBallPenaltyRuns: 1,
    freeHitEnabled: true,
    boundaryFourRuns: 4,
    boundarySixRuns: 6,
    maxOversPerBowlerMode: 'auto', // 'auto' | 'custom' | 'off'
    maxOversPerBowler: 4,
    extrasEnabled: { byes: true, legByes: true, overthrows: true },
    pointsWin: 2,
    pointsTie: 1,
    pointsNoResult: 1,
    bonusPointEnabled: false,
    tiebreakers: ['nrr', 'headToHead', 'wins']
  };

  var FORMAT_PRESETS = {
    'T20': { oversPerInnings: 20 },
    'ODI': { oversPerInnings: 50 },
    'Test': { oversPerInnings: null },
    'Custom': {}
  };

  // Keys allowed at match level (others resolve Global -> Tournament only).
  var MATCH_ALLOWED = ['oversPerInnings', 'playersPerTeam', 'ballType'];

  // UI metadata. type: number | select | checkbox | tiebreakers | extras
  var SETTING_DEFS = [
    { key: 'squadSize', label: 'Squad size', type: 'number', min: 2, max: 30, help: 'Max players per team squad.' },
    { key: 'playersPerTeam', label: 'Players per team (match)', type: 'numberOrNull', min: 2, max: 30, help: 'Blank = inherit squad size.' },
    { key: 'oversPerInnings', label: 'Overs per innings', type: 'numberOrNull', min: 1, max: 200, help: 'Blank = unlimited (Test).' },
    { key: 'ballType', label: 'Ball type', type: 'select', options: ['white', 'red', 'pink'], help: 'Cosmetic; shown on match pages.' },
    { key: 'widePenaltyRuns', label: 'Wide penalty (runs)', type: 'number', min: 0, max: 5 },
    { key: 'noBallPenaltyRuns', label: 'No-ball penalty (runs)', type: 'number', min: 0, max: 5 },
    { key: 'freeHitEnabled', label: 'Free hit after no-ball', type: 'checkbox' },
    { key: 'boundaryFourRuns', label: 'Four value', type: 'number', min: 1, max: 10 },
    { key: 'boundarySixRuns', label: 'Six value', type: 'number', min: 1, max: 12 },
    { key: 'maxOversPerBowlerMode', label: 'Max overs per bowler', type: 'select', options: ['auto', 'custom', 'off'], help: 'Auto = ceil(overs/5).' },
    { key: 'maxOversPerBowler', label: 'Custom max overs', type: 'number', min: 1, max: 50 },
    { key: 'extrasEnabled', label: 'Extras enabled', type: 'extras' },
    { key: 'pointsWin', label: 'Points: win', type: 'number', min: 0, max: 10 },
    { key: 'pointsTie', label: 'Points: tie', type: 'number', min: 0, max: 10 },
    { key: 'pointsNoResult', label: 'Points: no result', type: 'number', min: 0, max: 10 },
    { key: 'bonusPointEnabled', label: 'Bonus point (winner RR ≥ 1.25× loser RR)', type: 'checkbox' },
    { key: 'tiebreakers', label: 'Tiebreaker order', type: 'tiebreakers', help: 'Comma order of: nrr, headToHead, wins.' }
  ];

  function clone(o) { return o == null ? o : JSON.parse(JSON.stringify(o)); }

  function has(obj, key) { return obj && Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined; }

  /*
   * resolveSettings(globalSettings, tournament, match)
   * tournament/match may be null. Returns { values, sources }.
   */
  function resolveSettings(globalSettings, tournament, match) {
    var g = globalSettings || {};
    var t = tournament ? (tournament.settings || {}) : {};
    var m = match ? (match.settings || {}) : {};
    var values = {}, sources = {};
    SETTING_DEFS.forEach(function (def) {
      var key = def.key;
      if (MATCH_ALLOWED.indexOf(key) !== -1 && has(m, key)) { values[key] = clone(m[key]); sources[key] = 'match'; }
      else if (has(t, key)) { values[key] = clone(t[key]); sources[key] = 'tournament'; }
      else if (has(g, key)) { values[key] = clone(g[key]); sources[key] = 'global'; }
      else { values[key] = clone(DEFAULT_SETTINGS[key]); sources[key] = 'default'; }
    });
    // playersPerTeam null -> inherit squadSize (source follows squadSize when inherited)
    if (values.playersPerTeam == null) {
      values.playersPerTeam = values.squadSize;
      sources.playersPerTeam = sources.squadSize === 'default' ? 'default' : sources.squadSize;
      values._playersPerTeamInherited = true;
    }
    return { values: values, sources: sources };
  }

  function effective(globalSettings, tournament, match) {
    return resolveSettings(globalSettings, tournament, match).values;
  }

  // Parse a raw form value for a def. Returns {ok, value, error}.
  function parseValue(def, raw) {
    if (def.type === 'checkbox') return { ok: true, value: !!raw };
    if (def.type === 'select') return { ok: true, value: String(raw) };
    if (def.type === 'number') {
      var n = Number(raw);
      if (!isFinite(n)) return { ok: false, error: def.label + ' must be a number.' };
      return { ok: true, value: n };
    }
    if (def.type === 'numberOrNull') {
      if (raw === '' || raw == null) return { ok: true, value: null };
      var n2 = Number(raw);
      if (!isFinite(n2)) return { ok: false, error: def.label + ' must be a number or blank.' };
      return { ok: true, value: n2 };
    }
    if (def.type === 'tiebreakers') {
      var parts = String(raw).split(',').map(function (x) { return x.trim(); }).filter(Boolean);
      var allowed = ['nrr', 'headToHead', 'wins'];
      for (var i = 0; i < parts.length; i++) {
        if (allowed.indexOf(parts[i]) === -1) return { ok: false, error: 'Unknown tiebreaker: ' + parts[i] };
      }
      return { ok: true, value: parts.length ? parts : clone(DEFAULT_SETTINGS.tiebreakers) };
    }
    return { ok: true, value: raw };
  }

  var api = { DEFAULT_SETTINGS: DEFAULT_SETTINGS, FORMAT_PRESETS: FORMAT_PRESETS,
    MATCH_ALLOWED: MATCH_ALLOWED, SETTING_DEFS: SETTING_DEFS,
    resolveSettings: resolveSettings, effective: effective, parseValue: parseValue, clone: clone };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.Settings = api;
})(typeof window !== 'undefined' ? window : globalThis);

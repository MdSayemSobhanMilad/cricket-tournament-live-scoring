# Cricket Tournament & Live Scoring — Browser-Only Web App

A fully client-side cricket tournament management and live ball-by-ball scoring
app built with plain HTML, CSS, and vanilla JavaScript. No backend, no
database, no frameworks, no build tools, no external/CDN resources. All data
lives in the browser's `localStorage` (session in `sessionStorage`).

## How to run

1. Unzip/copy this folder anywhere.
2. Open **`index.html`** in any modern browser (double-click works — the app
   runs from `file://`).
3. That's it. The app starts **completely fresh** — no demo tournaments or
   matches. Log in as the default admin (below) and create your first
   tournament.

> **Important:** `localStorage` is per-browser, per-device. Score and watch in
> the **same browser**: open the scoring page in one tab and the public
> scorecard in another tab of the same browser — the public view updates live
> (via the `storage` event + 2-second polling). To move data to another
> device/browser, use Export/Import (below).

## Default account (seeded on first load)

A fresh install seeds **only** the default admin account, the global
settings defaults, and empty tournaments/matches — no demo data:

| Username | Password | Role |
|---|---|---|
| `admin` | `admin123` | Administrator |

⚠️ **Change this password immediately** (Dashboard → Change password, or
Admin → Users → Reset password) before using the app for a real tournament.
There is no public sign-up — only an admin creates accounts (Admin → Users),
so create scorer/organizer accounts there as needed.

> **Upgrading from the earlier demo-seeded version?** On first load after
> updating, the app automatically clears the old demo data (Demo Premier
> League, demo users, and the pre-built Fronture draft **if you never edited
> it**) so your page starts fresh. Anything you created or edited yourself
> is kept — and can be deleted with the delete buttons below.

## Public viewing (no account needed)

Visitors land on the public home page — there is no login wall. Anyone can
browse ongoing tournaments, fixtures, points tables, player lists, live
matches (scorecard updates in real time while a scorer works in another tab
of the same browser), and completed scorecards. Write actions are hidden for
visitors; a **Login** button is in the header.

## What each role can do

Hierarchy: **Admin > Owner > Co-organizer > Scorer > Viewer > Public**.
Every button is gated by the central `can(action, resource)` helper in
`js/permissions.js`, and write handlers re-check it.

| Action | Public | Viewer | Scorer | Co-organizer | Owner | Admin |
|---|---|---|---|---|---|---|
| View public tournament/match | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| View private tournament | – | ✓ (assigned) | ✓ | ✓ | ✓ | ✓ |
| Create tournament (becomes owner) | – | – | ✓* | ✓* | ✓* | ✓ |
| Edit tournament / settings / teams / players / fixtures | – | – | – | ✓ | ✓ | ✓ |
| Create / edit matches (pre-live) | – | – | – | ✓ | ✓ | ✓ |
| Score matches (incl. unlimited undo while live) | – | – | ✓ | ✓ | ✓ | ✓ |
| Assign co-organizers/scorers/viewers | – | – | – | ✓ | ✓ | ✓ |
| Delete match / reset a match's score | – | – | – | ✓ | ✓ | ✓ |
| Delete tournament | – | – | – | – | ✓ | ✓ |
| Manage users, global settings, activity log, full backup | – | – | – | – | – | ✓ |
| Factory reset (erase everything, fresh start) | – | – | – | – | – | ✓ |

\* Any logged-in user can create a tournament and becomes its owner — no
assignment or approval needed. Assignments matter only for working on
*someone else's* tournament. Assignments pick only from existing
(admin-created) users. Private tournaments are visible only to the owner,
assignees, and admins. Matches lock once live (admins can still edit;
scoring corrections use Undo while live — undo locks once the result is
final, after which Reset score is the correction path).

## Deleting & resetting

Everything destructive asks for confirmation first and writes an
activity-log entry:

- **Delete tournament** (owner/admin) — Tournament → **Settings** tab →
  Danger zone (also in Organizer actions on the Overview tab and the Edit
  tournament form). You must type the tournament's name to confirm. Deleting
  permanently removes the tournament, **all its matches, and all their
  scores**. Export the tournament JSON first if you might need it.
- **Delete match** (owner/co-organizer/admin) — Fixtures tab or the match
  page. Removes the match and its score; the points table updates
  automatically.
- **Reset score** (owner/co-organizer/admin) — Fixtures tab, match page, or
  scoring page. Clears the ball-by-ball record and returns the match to
  *upcoming* (toss and playing XIs are kept; any result is discarded), so
  you can re-score from scratch. This is the only correction path after a
  match is completed, since Undo locks once the result is final.
- **Factory reset** (admin only) — Admin → **Data** → Danger zone. Type
  `RESET` to confirm: every user, tournament, match, and score in this
  browser is erased and the app reseeds fresh with only the default admin
  account. This is the guaranteed path to a completely clean page.

## Scoring a match (end-to-end)

1. Create/open a tournament → **Teams & Players**: add teams and players
   (squad-size limit enforced).
2. **Fixtures**: generate round-robin (circle method) or a knockout bracket,
   or add matches manually.
3. Match → **Setup**: record the toss, pick playing XIs (players-per-team
   limit enforced), order the batting line-up with ↑/↓, choose opening
   batters + bowler, **Start innings 1**.
4. **Scoring**: big run buttons (0/1/2/3/4/6), extras (wide, no-ball, bye,
   leg-bye, overthrow), wickets (bowled, caught, LBW, run-out, stumped,
   hit-wicket, retired hurt). Strike rotation, over completion, free hits
   (only run-out/retired-hurt allowed; a wide keeps the free hit alive),
   bowler consecutive-over and max-overs rules, maidens, partnerships, CRR/
   RRR, fall of wickets, and extras are handled by the engine. **Undo**
   removes one ball per tap with **no limit** while the match is live —
   it can go all the way back to the start of the match, crossing innings
   boundaries (undoing past innings 2's first ball reopens innings 1) and
   resetting the match to *upcoming* with setup kept at ball zero. The
   button shows how many balls are currently scored. Undo **locks once
   the result is final** (match completed) — after that, corrections need
   **Reset score** (admin/owner/co-organizer) and a re-score. Every ball
   is saved immediately — refresh mid-match and you resume exactly.
5. Innings end automatically (overs / all-out / target). At the break, set
   the chasing batting order and start innings 2. On completion the result
   (win by runs/wickets, tie, or no-result) is computed and the points table
   updates. Use **End innings** for declarations/shortened innings and
   **No result** for washouts.
6. Multi-scorer safety: the score record stores `updatedBy`/`updatedAt`. If
   another tab/user scored since you loaded, your next ball triggers a
   reload warning instead of overwriting. "Last updated by/at" is shown on
   scoring and public scorecards.

## Settings inheritance

Rules resolve **Global → Tournament → Match**:

- **Global** defaults (Admin → Settings): squad size, overs, ball type,
  wide/no-ball penalties, free hit, boundary values, max overs per bowler
  (auto = ⌈overs/5⌉, custom, or off), extras toggles, points (win/tie/
  no-result), bonus point (winner's run rate ≥ 1.25× loser's), tiebreaker
  order (NRR, head-to-head, wins).
- **Tournament** overrides (Tournament → Settings tab): same fields, each
  with a source badge (global/tournament/match) and **Reset to global**.
- **Match** overrides (Edit match → Match settings): overs, players per
  team, ball type. `playersPerTeam` blank inherits squad size; overs blank
  means unlimited (Test-style). Format presets: T20 = 20, ODI = 50,
  Test = unlimited, Custom = any number.

Points/NRR: NRR = (runsFor/oversFaced − runsAgainst/oversBowled); an
all-out innings is charged the **full overs quota** (and the bowling side
credited the same). No-result matches are excluded from NRR. Sorting is
points, then your configured tiebreakers (head-to-head = points earned in
matches between the tied teams).

## Backup: Export / Import JSON

- **Full backup** (Admin → Data): *Export full dataset JSON* downloads every
  `cricket_*` key. *Import & replace dataset* validates the file, asks for
  confirmation, replaces all data in this browser, and logs you out (log in
  with an account from the backup).
- **Per-tournament export** (Tournament → Overview, or Admin → Data):
  downloads one tournament with its matches and scores.
- To migrate devices: export on the old device, open the app on the new
  device, log in as admin, import.

## localStorage schema

| Key | Contents |
|---|---|
| `cricket_users` | `[{id, username, displayName, passwordHash, role:'admin'\|'user', active, createdAt}]` |
| `cricket_tournaments` | `[{id, name, format, visibility, status:'draft'\|'ongoing'\|'completed'\|'archived', ownerId, settings:{overrides}, teams:[{id,name}], players:[{id,name,teamId,role}], assignments:[{userId, role}], startDate, endDate, createdAt, updatedAt}]` |
| `cricket_matches` | `[{id, tournamentId, teamAId, teamBId (null = TBD), label, venue, date, overs, status:'upcoming'\|'live'\|'completed', toss:{winnerTeamId, decision}, playingXI:{teamId:[playerIds]}, battingFirstTeamId, scorers:[userIds], settings:{overrides}, result, createdAt, updatedAt}]` |
| `cricket_scores_<matchId>` | `{matchId, innings:[{battingTeamId, bowlingTeamId, battingOrder, bowlingXI, openingStrikerId, openingNonStrikerId, openingBowlerId, target, balls:[ballEvent…]}], currentInnings, status, updatedAt, updatedBy}` — derived state is recomputed by replaying `balls` through the engine |
| `cricket_settings` | Global defaults object (see `js/settings.js`) |
| `cricket_activity_log` | `[{id, at, userId, action, details}]` (latest 1000) |
| `cricket_meta` | `{seedVersion, seededAt?, migratedAt?}` — seed generation marker (v2 = fresh start; drives the one-time demo-data cleanup on upgrade) |
| `cricket_session` (sessionStorage) | `{userId}` |

Ball event: `{batRuns, extraType: null|'wide'|'noball'|'bye'|'legbye'|'overthrow', extraRuns, wicket: null|{type, outPlayerId, outEnd, fielderId}, bowlerId, strikerId, nonStrikerId}`.

## File structure

```
index.html                  Hash-routed SPA shell (loads CSS/JS relatively)
css/styles.css              Mobile-first styles + print scorecard styles
js/scoring.js               Pure scoring engine (no DOM; Node-testable via UMD)
js/points.js                Points table + NRR (pure, Node-testable)
js/settings.js              Settings inheritance Global → Tournament → Match
js/storage.js               localStorage schema, seed data, export/import
js/auth.js                  Login/logout, session, admin user management
js/permissions.js           Central can(action, resource) + permission matrix
js/app.js                   Router, all views, scoring UI, toasts/modals
tests/scoring.test.js       Node tests for the engine + points (run: node tests/scoring.test.js)
tests/storage.test.js       Node tests for seed/migration/reset (run: node tests/storage.test.js)
README.md                   This file
```

Routes: `#/` home · `#/tournaments` · `#/tournament/:id?tab=overview|fixtures|points|teams|settings|assignments` ·
`#/match/:id` public scorecard · `#/match/:id/score` scoring · `#/match/:id/setup` ·
`#/login` · `#/dashboard` · `#/tournament/new` · `#/match/new?tournament=ID` ·
`#/admin/users|settings|activity|data`.

## Tests

```
node tests/scoring.test.js
node tests/storage.test.js
```

Scoring tests cover legal-ball counting (wides/no-balls), strike rotation,
run-out replacement end, free-hit restrictions, bowler consecutive/max-overs
blocking, maidens with byes, all-out in an 8-player match (7 wickets),
target chase by wickets, ties, retired hurt, undo-by-replay, NRR full-quota
rule, bonus points, head-to-head tiebreakers, and settings inheritance.
Storage tests cover the fresh v2 seed (admin only), the one-time v1 demo-data
migration (including preserving an edited Fronture draft), migration
idempotency, factory reset, score reset, delete cascades, and unlimited
undo (exact state restoration per ball, undo to ball zero resetting the
match to upcoming, crossing innings boundaries, lock after completion,
permission/conflict guards, manually-ended innings reopening).

## Known limitations (read before real use)

- **Client-side auth is demo-grade, not real security.** Passwords are
  stored as a simple synchronous hash in localStorage; anyone with access to
  the browser/device can read or alter the data. Use this for friendly/
  office tournaments, not for anything adversarial. Change the default
  admin password.
- **Data lives in one browser.** Clearing site data deletes it — export
  backups regularly. There is no sync between devices except manual
  export/import. Live cross-tab updates work within one browser; viewers on
  other devices will not see updates until data is exported/imported.
- One innings pair per match (limited-overs style). Test matches are
  supported only as unlimited-overs single-innings-per-side games.
- Super overs / DLS are not implemented; ties stand as ties (points per
  settings). Knockout TBD slots are filled manually by editing the match.
- Ball-by-ball corrections are via Undo (re-enter the ball); there is no
  arbitrary ball editing, by design, to keep the event log consistent.
  Undo is unlimited while the match is live but locks once the result is
  final — completed matches are corrected with Reset score + re-score.

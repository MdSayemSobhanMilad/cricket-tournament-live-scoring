# Cricket Tournament & Live Scoring

**Version:** v8.2.2 (cloud live-sync polling every ~5 seconds; SRS v2.0.4)

Cricket tournament management and live ball-by-ball scoring, built with plain
HTML, CSS, and vanilla JavaScript — no frontend frameworks, no build tools,
no external/CDN resources. The app runs in **two modes**, auto-detected at
load (the footer badge shows which one you are in):

- **☁ Cloud mode (recommended for real tournaments):** deployed on **Vercel**
  with data saved server-side in **Neon Postgres**. Every browser and phone
  sees the same live data — scorers score from their own devices, spectators
  watch from anywhere, and co-owners/co-organizers work from their own
  phones. Real server-side logins (bcrypt passwords + JWT sessions) and
  server-enforced permissions. See **Deploy on Vercel** below.
- **Local mode:** open `index.html` from disk (`file://`) or any static host
  without the API. Everything runs in the browser with data in
  `localStorage` — fully offline, but per-device (the original behavior).

## Deploy on Vercel (shared cloud data)

One-time setup, about five minutes:

1. **Import the repo:** in [Vercel](https://vercel.com), *Add New → Project*,
   import this GitHub repository. Framework preset: **Other**. Root
   directory: the repo root. No build command, no output directory — Vercel
   serves the static site as-is and picks up the `api/` serverless
   functions automatically.
2. **Add the database:** in the project, *Storage → Marketplace → Neon
   Serverless Postgres* → free plan → **Connect** to the project. This
   provisions Postgres and injects `DATABASE_URL` automatically.
3. **Add two environment variables:** *Settings → Environment Variables*:
   - `JWT_SECRET` — a long random string (signs login tokens). Generate one:
     `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
   - `SETUP_TOKEN` — any random string (guards the one-time setup endpoint).
4. **Deploy** (or redeploy, if the first deploy happened before steps 2–3).
5. **Initialize the database once:** visit
   `https://<your-project>.vercel.app/api/setup?token=YOUR_SETUP_TOKEN` in
   your browser. It creates the tables and seeds the admin account. It is
   safe to call again (idempotent) — you may delete `SETUP_TOKEN` afterwards
   if you prefer.
6. **Log in** as `admin` / `admin123`, change the password immediately
   (Dashboard → Change password), then create accounts for your scorers and
   co-owners (Admin → Users). They log in from their own phones — assignments
   and scoring now work across devices.
7. **Migrating existing local data?** In local mode, Admin → Data → *Export
   full dataset JSON*; then in cloud mode, log in as admin → Admin → Data →
   *Import & replace dataset*. Passwords keep working (legacy local hashes
   are upgraded to bcrypt on first login).

The whole API ships as **nine grouped** serverless functions
(`api/[action].js`, `api/auth/[action].js`, `api/tournaments/[id].js`,
`api/tournaments/[id]/assignments.js`,
`api/tournaments/[id]/assignments/[userId].js`, `api/matches/[id].js`,
`api/matches/[id]/reset-score.js`, `api/scores/[matchId].js`,
`api/users/[id].js`), each a thin entry delegating to the shared
dispatcher in `api/_lib/dispatch.js` over `api/_lib/handlers.js`.
Nine functions stay within Vercel's Hobby-plan limit of 12 Serverless
Functions per deployment — no paid plan needed. (An earlier
single catch-all, `api/[...path].js`, was replaced after production
showed Vercel's non-framework catch-all only matching
single-segment paths, which broke `/api/auth/login`.) All `/api/*`
URLs behave exactly as listed below.

Cloud notes: live updates poll every ~5 seconds, so spectators see a new
ball within a few seconds. Two scorers can score the same match from
different phones: score writes are version-checked, and a ball entered
against a stale view is recomputed against the fresh state (or refused with
a "refreshed — re-enter" message if the batters changed) — balls are never
lost or double-counted. The Neon free tier pauses compute after ~5 minutes
idle, so the first request after a quiet spell can take a second or two;
during a match it stays warm. Cloud mode needs an internet connection.

## How to run (local mode)

1. Unzip/copy this folder anywhere.
2. Open **`index.html`** in any modern browser (double-click works — the app
   runs from `file://`).
3. That's it. The app starts **completely fresh** — no demo tournaments or
   matches. Log in as the default admin (below) and create your first
   tournament.

> **Important (local mode):** `localStorage` is per-browser, per-device.
> Score and watch in the **same browser**: open the scoring page in one tab
> and the public scorecard in another tab of the same browser — the public
> view updates live (via the `storage` event + 2-second polling). To move
> data to another device/browser, use Export/Import (below) — or deploy the
> cloud version and import once.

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
of the same browser), and completed scorecards. Standalone matches (one-off
matches arranged without a tournament) are public too and appear on the
home page labelled "Standalone". Write actions are hidden for
visitors; a **Login** button is in the header.

## What each role can do

Hierarchy: **Admin > Owner = Co-owner > Co-organizer > Scorer > Viewer > Public**.
Every button is gated by the central `can(action, resource)` helper in
`js/permissions.js`, and write handlers re-check it.

| Action | Public | Viewer | Scorer | Co-organizer | Co-owner | Owner | Admin |
|---|---|---|---|---|---|---|---|
| View public tournament/match | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| View private tournament | – | ✓ (assigned) | ✓ | ✓ | ✓ | ✓ | ✓ |
| Create tournament (becomes owner) | – | – | ✓* | ✓* | ✓* | ✓* | ✓ |
| Create standalone match (becomes owner) | – | ✓* | ✓* | ✓* | ✓* | ✓* | ✓ |
| Edit tournament / settings / teams / players / fixtures | – | – | – | ✓ | ✓ | ✓ | ✓ |
| Create / edit matches (pre-live) | – | – | – | ✓ | ✓ | ✓ | ✓ |
| Score matches (incl. unlimited undo/redo while live) | – | – | ✓ | ✓ | ✓ | ✓ | ✓ |
| Override Man of the Match | – | – | – | ✓ | ✓ | ✓ | ✓ |
| Assign tournament roles | – | – | – | ✓‡ | ✓ | ✓ | ✓ |
| Delete match / reset a match's score | – | – | – | ✓ | ✓ | ✓ | ✓ |
| Delete tournament | – | – | – | – | ✓ | ✓ | ✓ |
| Manage users, global settings, activity log, full backup | – | – | – | – | – | – | ✓ |
| Factory reset (erase everything, fresh start) | – | – | – | – | – | – | ✓ |

\* Any logged-in user can create a tournament and becomes its owner — no
assignment or approval needed. Assignments matter only for working on
*someone else's* tournament. Assignments pick only from existing
(admin-created) users. Private tournaments are visible only to the owner,
assignees, and admins.

‡ Co-organizers can assign co-organizer/scorer/viewer roles, but granting,
changing, or removing the **Co-owner** role is owner-level only (owner,
co-owner, or admin).

**Co-owners** have full owner parity: a co-owner can score and do
everything the tournament owner can, including editing settings, managing
teams/players/fixtures/matches, assigning people, overriding Man of the
Match, exporting, and deleting the tournament (typed-name confirmation
still required). To add one, go to Tournament → **Assignments**, pick the
user, and choose **"Co-owner — full owner access"** (or change an existing
assignee's role with the role dropdown in their row). The original owner
is shown pinned as **Owner (creator)** and can never be removed or demoted
through assignments. Any assignee can leave a tournament with **Leave
tournament**, which immediately removes their access. Co-owned
tournaments appear under **My tournaments** on the co-owner's dashboard,
labelled Co-owner. Matches lock once live (admins can still edit;
scoring corrections use Undo/Redo while live — both lock once the result is
final, after which Reset score is the correction path).

**Standalone matches** (no tournament) follow the same matrix with the
match creator as Owner: the owner edits/sets up/scores/assigns scorers/
overrides MoM/deletes, assigned scorers score, admins have full control,
and everyone (including public visitors) can watch — standalone matches
are always public. See "Standalone matches" below.

## Deleting & resetting

Everything destructive asks for confirmation first and writes an
activity-log entry:

- **Delete tournament** (owner/co-owner/admin) — Tournament → **Settings** tab →
  Danger zone (also in Organizer actions on the Overview tab and the Edit
  tournament form). You must type the tournament's name to confirm. Deleting
  permanently removes the tournament, **all its matches, and all their
  scores**. Export the tournament JSON first if you might need it.
- **Delete match** (owner/co-owner/co-organizer/admin; standalone: match owner/admin) —
  a clearly labelled **Delete match** button appears on **every row of the
  tournament Fixtures tab** (upcoming, live, and completed matches alike)
  and in the organizer actions on the match page (standalone match pages
  included). It always asks for confirmation first — deleting a **live**
  match warns that its in-progress score will be permanently removed.
  Deleting removes the match, its score record, and its redo stack; the
  points table and stats recompute automatically, and an activity-log
  entry is written.
- **Reset score** (owner/co-owner/co-organizer/admin) — Fixtures tab, match page, or
  scoring page. Clears the ball-by-ball record and returns the match to
  *upcoming* (toss and playing XIs are kept; any result is discarded), so
  you can re-score from scratch. This is the only correction path after a
  match is completed, since Undo/Redo lock once the result is final.
- **Factory reset** (admin only) — Admin → **Data** → Danger zone. Type
  `RESET` to confirm: every user, tournament, match, and score is erased
  (this browser in local mode; the server database in cloud mode) and the
  app reseeds fresh with only the default admin account. This is the
  guaranteed path to a completely clean page.

## Standalone matches (no tournament needed)

Arrange a one-off match without creating a tournament: **+ New standalone
match** on the Home page or Dashboard (any logged-in user). Enter the two
team names, venue, date, overs and players-per-team (blank = global
defaults), and ball type. You become the match owner.

- The match carries its own two teams and player pool. On the **Setup**
  page, a **Teams & Players** card lets you rename teams, add players one
  by one (with roles) or **in bulk** (comma/newline names, added as
  All-rounder, capped at players-per-team), and remove players. The match
  page shows the same Teams & Players section.
- Toss, playing XIs, batting order, live scoring, undo/redo, swap batters,
  result, Man of the Match, and PDF scorecard all work exactly like
  tournament matches. Settings resolve **Global → Match** (no tournament
  level).
- Assign scorers from existing users on the match/setup page, exactly like
  tournament matches. Standalone matches are **public** — they appear on
  the Home page (labelled "Standalone") and in your Dashboard under
  **My standalone matches**. There is no private option for standalone
  matches.
- Standalone matches never enter any tournament's points table or stats.
  Full-dataset export/import includes them; per-tournament export does not.
  **Delete match** on the match page removes a standalone match with its
  score (owner/admin, confirmation required).

## Scoring a match (end-to-end)

1. Create/open a tournament → **Teams & Players**: add teams and players
   (squad-size limit enforced). Players can be added one by one (with a
   role) or **in bulk**: paste names separated by commas and/or new lines
   into "Add multiple players", pick the team, and add — duplicates are
   skipped and anything past the squad limit is reported back, not added.
   Bulk-added players are set as **All-rounder**; edit individual roles
   afterwards.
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
   button shows how many balls are currently scored. **Redo** sits beside
   it and restores undone balls the same way (across innings boundaries
   and from a zero-ball reset, restarting the match live); scoring a new
   ball — or manually starting an innings — clears the redo stack, since
   the match has diverged from the undone timeline. Undo and redo both
   **lock once the result is final** (match completed) — after that,
   corrections need **Reset score** (admin/owner/co-owner/co-organizer) and a
   re-score. Any player in the XI can bowl, **including the
   wicket-keeper** — roles are descriptive labels only; the only bowling
   restrictions are the consecutive-overs and max-overs rules. Every ball
   is saved immediately — refresh mid-match and you resume exactly. The
   scoring page keeps your place: ball entry, undo/redo, and live
   refreshes never scroll the view away from the pad.
   **Swap batters**: the **⇄ Swap batters** button (next to the
   striker/non-striker display) exchanges the two batters' ends
   immediately — the other batter faces the next ball. Use it when the
   batters crossed incorrectly or the scorer tapped the wrong end. A swap
   is recorded in the innings event log (it is not a ball: the over,
   bowler, partnership, and stats are unaffected), so **Undo** removes it
   like any other event (ends restored, ball count unchanged) and
   **Redo** reapplies it; scoring a new ball or swapping again clears the
   redo stack. Swap is available while an innings is in progress with
   both batters at the crease — including while choosing the next bowler —
   but not while a new-batter pick is pending or after the innings ends.
   The multi-scorer conflict guard applies to swaps exactly like ball
   entry, and each swap is activity-logged.
5. Innings end automatically (overs / all-out / target). At the break, set
   the chasing batting order and start innings 2. On completion the result
   (win by runs/wickets, tie, or no-result) is computed and the points table
   updates. Use **End innings** for declarations/shortened innings and
   **No result** for washouts.
6. Multi-scorer safety: the score record stores `updatedBy`/`updatedAt`.
   In **local mode**, if another tab scored since you loaded, your next ball
   triggers a reload warning instead of overwriting. In **cloud mode**,
   score writes are version-checked on the server: if another scorer's ball
   landed first, your ball is recomputed against the fresh state and saved
   on top (or, if the batters at the crease changed, refused with a
   "refreshed — re-enter the ball" message so runs are never credited to
   the wrong batter). Undo/redo/swap and innings starts follow the same
   rule. "Last updated by/at" is shown on scoring and public scorecards.

## Scorecard PDF download

Every match page (including the public scorecard) has a prominent
**⬇ Download PDF scorecard** button. It generates a real PDF file in the
browser and downloads it directly — no print dialog, no printer selection,
and it works fully offline from `file://`. The PDF is built by a small
hand-written generator (`js/pdf.js`, no libraries) using standard PDF
fonts, so a few special characters in names (emoji, some symbols) may be
simplified. It contains the match header, result and Man of the Match
lines, full batting/bowling cards, extras, fall of wickets, did-not-bat
players, and playing XIs, with page numbers in the footer. It works for
live matches too (scorecard so far). A secondary **🖨 Print** button
remains for anyone who prefers the browser's print dialog. Files are
named like `scorecard-alpha-vs-beta-2026-12-16.pdf`.

## Tournament stats & Man of the Match

Every tournament has a **Stats** tab (visible to anyone who can view the
tournament), computed from **completed matches only**:

- **Orange Cap** — most runs (ties: fewer innings, then higher strike rate).
- **Purple Cap** — most wickets (ties: better average, then better economy).
- Batting table (Mat, Inns, NO, Runs, HS, Ave, BF, SR, 100s, 50s, 4s, 6s),
  bowling table (Mat, Inns, Overs, Mdns, Runs, Wkts, BBI, Ave, Econ, SR),
  fielding leaders, and the list of Man of the Match awards. Before the
  first completed match the tab shows an empty state.

**Man of the Match** is computed automatically when a match finishes and
shown on the match page and public scorecard with a points breakdown and
the top-3 impact table. Points (see `js/stats.js`):

- **Batting:** 1 per run; +1 per four; +2 per six; +10 at 50 runs and +15
  more at 100; strike-rate bonus with at least 10 balls faced (SR ≥ 150 →
  +10, SR ≥ 200 → +20, highest tier only); +5 for finishing not out.
- **Bowling:** 25 per wicket; haul bonus (3 wickets → +10, 5 → +20,
  highest tier only); +5 per maiden; economy bonus with at least 2 overs
  bowled (econ ≤ 6 → +10, econ ≤ 4 → +20, highest tier only).
- **Fielding:** +10 per catch, stumping, or run-out credited to the fielder.
- **Winning-team bonus:** +10 to every player on the winning team (none
  for a tie or no-result).

Highest total wins; ties break by winning team, then more wickets, more
runs, fewer balls faced, then earlier batting order. A no-result with no
play has no MoM. Admins, the owner, co-owners, and co-organizers can **override**
the award from a dropdown of playing-XI players on the match page (the
computed points stay visible as reference; the override is logged).
Resetting and re-completing a match recomputes the award.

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

- **Full backup** (Admin → Data): *Export full dataset JSON* downloads the
  complete dataset (every `cricket_*` key locally; the same JSON shape from
  the server in cloud mode). *Import & replace dataset* validates the file,
  asks for confirmation, replaces all data, and logs you out (log in with an
  account from the backup). The format is identical in both modes, so a
  local export imports cleanly into the cloud and vice versa.
- **Per-tournament export** (Tournament → Overview, or Admin → Data):
  downloads one tournament with its matches and scores.
- To migrate devices (local mode): export on the old device, open the app
  on the new device, log in as admin, import. To move to the cloud: export
  locally, then import once in cloud mode as admin.

## localStorage schema

| Key | Contents |
|---|---|
| `cricket_users` | `[{id, username, displayName, passwordHash, role:'admin'\|'user', active, createdAt}]` |
| `cricket_tournaments` | `[{id, name, format, visibility, status:'draft'\|'ongoing'\|'completed'\|'archived', ownerId, settings:{overrides}, teams:[{id,name}], players:[{id,name,teamId,role}], assignments:[{userId, role:'co-owner'|'co-organizer'|'scorer'|'viewer'}], startDate, endDate, createdAt, updatedAt}]` |
| `cricket_matches` | `[{id, tournamentId (null = standalone), teamAId, teamBId (null = TBD), label, venue, date, overs, status:'upcoming'\|'live'\|'completed', toss:{winnerTeamId, decision}, playingXI:{teamId:[playerIds]}, battingFirstTeamId, scorers:[userIds], settings:{overrides}, standalone?:{ownerId, teams:[{id,name}], players:[{id,name,teamId,role}]}, result, createdAt, updatedAt}]` |
| `cricket_scores_<matchId>` | `{matchId, innings:[{battingTeamId, bowlingTeamId, battingOrder, bowlingXI, openingStrikerId, openingNonStrikerId, openingBowlerId, target, balls:[event…]}], currentInnings, status, updatedAt, updatedBy}` — derived state is recomputed by replaying the event log (`balls`) through the engine; events are ball events plus swap events (below) |
| `cricket_redo_<matchId>` | Undo/redo stack for a live match: undone events (balls and swaps) with innings context (cleared when a new ball or swap is recorded, an innings is started manually, the match completes, or the score is reset/deleted) |
| `cricket_settings` | Global defaults object (see `js/settings.js`) |
| `cricket_activity_log` | `[{id, at, userId, action, details}]` (latest 1000) |
| `cricket_meta` | `{seedVersion, seededAt?, migratedAt?}` — seed generation marker (v2 = fresh start; drives the one-time demo-data cleanup on upgrade) |
| `cricket_session` (sessionStorage) | `{userId}` |

Ball event: `{batRuns, extraType: null|'wide'|'noball'|'bye'|'legbye'|'overthrow', extraRuns, wicket: null|{type, outPlayerId, outEnd, fielderId}, bowlerId, strikerId, nonStrikerId}`.
Swap event (Swap batters button): `{type:'swap', at}` — exchanges striker/non-striker ends on replay; not a legal ball. `ballCount` counts balls only; undo resets the match to *upcoming* only when no events (balls or swaps) remain.

## File structure

```
index.html                  Hash-routed SPA shell (loads CSS/JS relatively)
css/styles.css              Mobile-first styles + print scorecard styles
js/scoring.js               Pure scoring engine (no DOM; Node-testable via UMD)
js/points.js                Points table + NRR (pure, Node-testable)
js/settings.js              Settings inheritance Global → Tournament → Match
js/stats.js                 Man of the Match impact points + tournament stats (pure, Node-testable)
js/storage.js               localStorage schema, seed data, export/import, undo/redo, bulk add, standalone matches, swap events, pure scoreOps
js/auth.js                  Local-mode login/logout, session, admin user management
js/permissions.js           Central can(action, resource) + permission matrix (shared by browser and API)
js/scrollkeeper.js          Scroll preservation across re-renders (pure helper, Node-testable)
js/pdf.js                   Hand-written PDF scorecard generator (pure, Node-testable)
js/config.js                Backend config (API base, probe timeout, poll interval)
js/backend.js               Local/cloud data backend: mode detect, cloud cache + polling, version-checked score writes with 409 recompute
js/app.js                   Router, all views, scoring UI, toasts/modals
api/[action].js             Single-segment routes (health/setup/state/changes/settings/export/import/reset/activity/users)
api/auth/[action].js        Auth routes (login/me/change-password)
api/tournaments/[id].js     PUT/DELETE tournament (+ assignments.js, assignments/[userId].js)
api/matches/[id].js         PUT/DELETE match (+ [id]/reset-score.js)
api/scores/[matchId].js     GET/PUT score (version-checked)
api/users/[id].js           PUT/DELETE user (admin)
api/                        Vercel serverless API (Node, CommonJS) — 9 functions, Hobby-limit safe
api/_lib/dispatch.js        Shared routing for the grouped entry files (params, 404/405, setup exemptions)
api/_lib/db.js              Neon Postgres + in-memory test double (JSONB documents, version-checked scores, tombstones)
api/_lib/auth.js            bcrypt passwords (legacy FNV upgrade), JWT sessions with dataset epoch
api/_lib/handlers.js        All endpoint logic; re-checks permissions via js/permissions.js
api/_lib/http.js            Thin HTTP adapter (auth, body, not-setup guard)
tests/scoring.test.js       Node tests for the engine + points (run: node tests/scoring.test.js)
tests/storage.test.js       Node tests for seed/migration/reset/undo/redo/bulk add (run: node tests/storage.test.js)
tests/stats.test.js         Node tests for MoM points + tournament stats (run: node tests/stats.test.js)
tests/scroll.test.js        Node tests for scroll preservation (run: node tests/scroll.test.js)
tests/pdf.test.js           Node tests for the PDF generator (run: node tests/pdf.test.js)
tests/api.test.js           Node tests for the cloud API handlers vs in-memory DB (run: node tests/api.test.js)
package.json                API dependencies (@neondatabase/serverless, bcryptjs, jsonwebtoken) + npm test
vercel.json                 Vercel function config + no-store API headers
.env.example                DATABASE_URL / JWT_SECRET / SETUP_TOKEN reference
docs/SRS.md                 Software Requirements Specification (v2.0.4, incl. cloud API)
README.md                   This file
```

Cloud API (all JSON; `Authorization: Bearer <JWT>` for mutations; public
reads where the app is public): `GET /api/health`, `POST|GET /api/setup`
(token-guarded, idempotent), `POST /api/auth/login`, `GET /api/auth/me`,
`POST /api/auth/change-password`, `GET /api/state` (bootstrap: settings,
visible tournaments/matches, score index + live scores, users-lite),
`GET /api/changes?since=` (watermark sync + tombstones), `GET|PUT
/api/scores/:matchId` (version-checked), `PUT|DELETE /api/tournaments/:id`,
`POST|DELETE /api/tournaments/:id/assignments[/:userId]`, `PUT|DELETE
/api/matches/:id`, `POST /api/matches/:id/reset-score`, `PUT /api/settings`,
`POST /api/users`, `PUT|DELETE /api/users/:id`, `GET /api/export`,
`POST /api/import`, `POST /api/reset`, `GET|POST /api/activity`.

Routes: `#/` home · `#/tournaments` · `#/tournament/:id?tab=overview|fixtures|points|stats|teams|settings|assignments` ·
`#/match/:id` public scorecard · `#/match/:id/score` scoring · `#/match/:id/setup` ·
`#/login` · `#/dashboard` · `#/tournament/new` · `#/match/new?tournament=ID` ·
`#/match/new-standalone` · `#/admin/users|settings|activity|data`.

## Tests

```
npm test
```

runs all seven suites (230 tests): scoring (20), storage (36), stats (7),
scroll (5), pdf (7), the cloud API (147, including grouped
file-routing simulation and watermark-robustness regression tests), and
backend session-race regressions (8). Individual suites:
`node tests/<name>.test.js`.

API tests run the real handlers against an in-memory database: setup
idempotency, login/JWT (including epoch invalidation after reset/import),
permission enforcement (scorer cannot delete a tournament, co-owner can,
co-organizer cannot grant co-owner, owner protected), score version
conflicts (409 + retry), changes watermark + tombstones, private-tournament
visibility, match diff-authorization (edit/setup/score/award/scorers field
groups), export/import round-trip, legacy FNV password upgrade to bcrypt,
user-delete reference stripping, and factory reset reseeding.

Stats tests cover the Man of the Match points arithmetic (milestones,
strike-rate and economy tiers, hauls, fielding, winning bonus), MoM
selection and tie-breaks, and tournament aggregates (averages with
not-outs, HS*, BBI, Orange/Purple Cap leaders). Storage tests additionally
cover the undo/redo round-trip across innings boundaries, redo divergence
and completion locks, bulk-add parsing and squad limits, wicket-keeper
bowling eligibility, swap-event undo/redo (ball-count semantics, swap-only
reset to upcoming, divergence), delete-match cascades for live and
completed matches, the standalone-match flow (creation, permissions,
bulk players, scoring to a result with MoM, exclusion from tournament
points/stats, delete cascade, export/import tolerance), and the co-owner
role (full owner parity, owner protection, co-owner grant restrictions,
self-removal, storage guards for undo/redo/reset/delete). Scoring tests
cover swap-batters (ends exchange, next-ball credit, non-legal-ball
semantics, free-hit survival, double-swap identity, replay exactness,
rejection states). Scroll tests cover the save/restore helper that keeps
the scorer's place across re-renders. PDF tests verify the generated
file structure (header/EOF, xref offsets pointing at each object),
scorecard content and footers, multi-page pagination, WinAnsi
sanitization of emoji/symbols/parentheses, model assembly lines
(extras/total/status), and filename generation.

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

- **Local-mode auth is demo-grade, not real security.** In local mode,
  passwords are stored as a simple synchronous hash in localStorage; anyone
  with access to the browser/device can read or alter the data. **Cloud
  mode** uses real server-side auth (bcrypt + JWT) and enforces every
  permission on the server, so it is suitable for a real shared tournament —
  still change the default admin password and use strong `JWT_SECRET` /
  `SETUP_TOKEN` values.
- **Local-mode data lives in one browser.** Clearing site data deletes it —
  export backups regularly. There is no sync between devices except manual
  export/import. Live cross-tab updates work within one browser; viewers on
  other devices will not see updates until data is exported/imported.
  **Cloud mode** removes this limitation: data lives in Neon Postgres and
  every device sees the same live state (polling ~5 s). Keep exporting
  backups before big changes anyway.
- **Cloud mode needs internet and a Vercel + Neon account** (free tiers are
  enough for a tournament). Neon's free compute pauses after ~5 idle
  minutes, so the first request after a quiet spell is slower. If the
  network drops mid-match, scoring pauses until it returns — keep the paper
  scoresheet as backup for important matches.
- One innings pair per match (limited-overs style). Test matches are
  supported only as unlimited-overs single-innings-per-side games.
- Super overs / DLS are not implemented; ties stand as ties (points per
  settings). Knockout TBD slots are filled manually by editing the match.
- Ball-by-ball corrections are via Undo (re-enter the ball); there is no
  arbitrary ball editing, by design, to keep the event log consistent.
  Undo is unlimited while the match is live but locks once the result is
  final — completed matches are corrected with Reset score + re-score.

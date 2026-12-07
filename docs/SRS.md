# Software Requirements Specification (SRS)

## Cricket Tournament & Live Scoring Web Application (Browser-Only)

| Field | Detail |
|---|---|
| Project | Cricket Tournament & Live Scoring — static, browser-only web app |
| Author / Owner | Md Sayem Sobhan Milad |
| Repository | https://github.com/MdSayemSobhanMilad/cricket-tournament-live-scoring |
| Document version | 1.2 |
| Date | 7 December 2026 |
| Application version | v7 (v6 commit `53ff1c9` + co-owner role with full owner parity) |
| Technology | Plain HTML5, CSS3, vanilla JavaScript (ES5-style, UMD modules); no backend, no database server, no frameworks, no build tools, no external/CDN resources |
| Data storage | Browser `localStorage` (session in `sessionStorage`) |

---

## Table of Contents

1. Introduction
2. Overall Description
3. Functional Requirements
4. External Interface Requirements
5. Data Requirements
6. Non-Functional Requirements
7. Permission Matrix
8. Business Rules Summary
9. Verification & Validation
10. Limitations & Future Enhancements
11. Appendices

---

## 1. Introduction

### 1.1 Purpose

This document specifies the complete software requirements of the Cricket Tournament & Live Scoring web application. It describes what the system does, who may do what, the configurable cricket rules it enforces, the data it stores, and the quality constraints it satisfies. It serves as the reference for users (tournament organizers, scorers, spectators), maintainers, and future enhancement work.

### 1.2 Scope

The system is a fully client-side web application for managing cricket tournaments and scoring matches ball-by-ball in real time. It runs by opening `index.html` in any modern browser (including from `file://`, fully offline). In scope:

- Public, no-login browsing of tournaments, fixtures, points tables, statistics, live and completed scorecards.
- Authenticated tournament creation and management (teams, players, fixtures, settings).
- Standalone matches: one-off matches arranged without a tournament, with their own teams and players.
- Delegation: owners assign co-owners (full owner parity), co-organizers, scorers, and viewers; per-match scorer assignment.
- Ball-by-ball live scoring with a complete cricket rules engine, unlimited undo/redo while a match is live, a swap-batters control, and cross-tab live updates.
- Points tables with Net Run Rate (NRR), tournament statistics (most runs / most wickets), and automatic Man of the Match calculation.
- Downloadable PDF scorecards generated in the browser.
- JSON export/import for backup and device migration; deletion and factory-reset facilities.

Out of scope: any server component, multi-device real-time synchronization, payments, messaging, and ball-tracking/video features.

### 1.3 Definitions & Abbreviations

| Term | Meaning |
|---|---|
| SRS | Software Requirements Specification (this document) |
| SPA | Single-Page Application (hash-routed) |
| XI | The playing eleven (or configured players-per-team) selected for a match |
| CRR / RRR | Current Run Rate / Required Run Rate |
| NRR | Net Run Rate |
| MoM | Man of the Match (Player of the Match) |
| TBD | To Be Decided (knockout slot whose teams are not yet known) |
| NR | No Result (match abandoned, e.g. washout) |
| FoW | Fall of Wickets |
| BBI | Best Bowling in an Innings (e.g. 4/18) |
| HS | Highest Score (HS* = not out) |
| Owner | The user who created a tournament (or a standalone match) |
| Assignee | A user assigned to a tournament as co-owner, co-organizer, scorer, or viewer |
| Co-owner | An assignee with full owner parity: every tournament-scoped action the owner can perform, including deleting the tournament |
| Standalone match | A one-off match arranged without a tournament; carries its own two teams and player pool |
| Swap event | A non-ball event-log entry recording that the scorer swapped the striker/non-striker ends |

### 1.4 References

1. Project repository: https://github.com/MdSayemSobhanMilad/cricket-tournament-live-scoring
2. `README.md` in the repository (run instructions, schema, permission matrix).
3. Source modules: `js/scoring.js`, `js/points.js`, `js/settings.js`, `js/stats.js`, `js/storage.js`, `js/auth.js`, `js/permissions.js`, `js/scrollkeeper.js`, `js/pdf.js`, `js/app.js`.
4. Test suites: `tests/scoring.test.js`, `tests/storage.test.js`, `tests/stats.test.js`, `tests/scroll.test.js`, `tests/pdf.test.js` (75 automated tests).

### 1.5 Document Conventions

- Functional requirements are numbered `FR-<AREA>-<NN>`; non-functional requirements `NFR-<AREA>-<NN>`.
- "Shall" denotes a mandatory requirement. All requirements in Section 3 are implemented in application v7 unless explicitly marked as a limitation in Section 10.
- Priority is uniform (all requirements are core to the delivered product); ordering within a subsection is logical, not priority-based.

---

## 2. Overall Description

### 2.1 Product Perspective

The product is a self-contained static web application. It has no server tier: the browser is the runtime, `localStorage` is the database, and JSON export/import is the data-exchange mechanism. The architecture is modular:

- **Pure engines** (no DOM access, independently testable in Node): scoring engine, points/NRR calculator, statistics/MoM calculator, settings resolver, PDF generator, scroll-preservation helper.
- **Storage layer**: schema, seeding/migration, CRUD, undo/redo stacks, export/import, activity logging.
- **Auth & permissions layer**: session handling and a central `can(action, resource)` authorization helper.
- **Presentation layer**: hash-routed SPA views, scoring pad UI, toasts/modals, cross-tab live refresh.

### 2.2 Product Functions (Summary)

1. Browse tournaments/matches publicly; watch live scorecards update in real time across tabs of the same browser.
2. Log in (admin-created accounts only); create and own tournaments; configure rules at global/tournament/match level.
3. Manage teams and players (one-by-one or bulk comma entry), fixtures (round-robin, knockout, manual).
4. Set up matches (toss, playing XIs, batting order) and score ball-by-ball with full cricket rules, undo/redo, and instant persistence.
5. Compute results, points tables with NRR, tournament statistics, and Man of the Match automatically.
6. Download PDF scorecards; export/import JSON backups; delete data; factory reset.
7. Administer users, global settings, and view the activity log (admin).

### 2.3 User Classes & Characteristics

| Class | Description | Technical level |
|---|---|---|
| Public visitor | Anyone with the app files/URL; no account. Read-only spectator. | Basic |
| Viewer (assigned) | Logged-in user assigned read-only access to a tournament, including private ones. | Basic |
| Scorer | Logged-in user assigned to score matches (tournament-level or per-match). Operates the scoring pad under time pressure, often on a phone. | Basic–intermediate |
| Co-organizer | Trusted helper: edits tournament content, creates matches, assigns scorers. | Intermediate |
| Co-owner | Added by the owner (or another co-owner/admin) with full owner parity: scores, edits, assigns people, deletes the tournament. | Intermediate |
| Owner | Tournament creator; full control of their tournament including assignments and deletion. | Intermediate |
| Admin | System administrator: user management, global settings, all data, activity log, backups, factory reset. | Intermediate |

Permission hierarchy: **Admin > Owner = Co-owner > Co-organizer > Scorer > Viewer > Public** (Section 7).

### 2.4 Operating Environment

- Any modern desktop or mobile browser with JavaScript and `localStorage` enabled (Chrome, Edge, Firefox, Safari, Android browsers).
- Runs from `file://` (double-click `index.html`) or any static host; no internet connection required at runtime.
- Responsive, mobile-first layout; scoring pad is thumb-operated.
- Development/test environment: Node.js (test suites run with `node tests/<suite>.test.js`).

### 2.5 Design & Implementation Constraints

- C-1: Only plain HTML, CSS, and vanilla JavaScript. No frameworks, bundlers, transpilers, or external/CDN resources.
- C-2: No backend, database server, or network calls at runtime. All state persists in `localStorage`; the login session persists in `sessionStorage`.
- C-3: Every ball event shall be persisted immediately, so a refresh or crash mid-match loses nothing.
- C-4: The scoring/points/stats/settings/PDF logic shall be pure (DOM-free) and unit-testable under Node.
- C-5: Every write action shall be permission-gated through the central `can(action, resource)` helper, and write handlers shall re-check permission before mutating data.

### 2.6 Assumptions & Dependencies

- A-1: One browser profile holds the authoritative dataset; scorers and spectators who need live sync use tabs of the same browser (see NFR limitations, Section 10).
- A-2: Limited-overs cricket: one innings per side per match. "Test" format means unlimited overs, still one innings per side.
- A-3: Users are trusted within their roles (client-side authentication is demo-grade; see Section 6.4).
- A-4: Player identity is by name within a tournament; there is no global player registry across tournaments.

---

## 3. Functional Requirements

### 3.1 Authentication & User Management (FR-AUTH)

- **FR-AUTH-01** — The system shall seed exactly one default administrator account on first load (username `admin`, password `admin123`) and no other accounts or demo data.
- **FR-AUTH-02** — The system shall provide login by username/password; there shall be no public sign-up.
- **FR-AUTH-03** — The system shall store the session in `sessionStorage` (`cricket_session`) so login survives page reloads within the browser session and ends when the browser session ends or the user logs out.
- **FR-AUTH-04** — Deactivated users shall not be able to log in.
- **FR-AUTH-05** — Admins shall be able to create, edit, and delete users; reset passwords; set role (`admin`/`user`); and activate/deactivate accounts (Admin → Users).
- **FR-AUTH-06** — Any logged-in user shall be able to change their own password.
- **FR-AUTH-07** — Passwords shall be stored only as a hash (`passwordHash`), never in plain text (see security limitation, Section 6.4).

### 3.2 Access Control & Assignments (FR-ACC)

- **FR-ACC-01** — The system shall enforce a three-tier access model: Public (not logged in), User (logged in), Admin; plus per-tournament roles Owner (creator), Co-owner, Co-organizer, Scorer, Viewer.
- **FR-ACC-02** — A user who creates a tournament shall automatically become its owner, with no approval step. Any logged-in user may create tournaments.
- **FR-ACC-03** — Owners, co-owners, and co-organizers (within their remit) shall assign existing users to a tournament as co-owner, co-organizer, scorer, or viewer, and shall change an existing assignee's role from the Assignments tab. Granting, changing to/from, or removing the Co-owner role shall be owner-level only (owner/co-owner/admin); co-organizers manage non-co-owner roles only. Assignment shall select only from existing admin-created users; assigning a non-existent user shall be impossible.
- **FR-ACC-04** — Owners/co-owners/co-organizers shall assign one or more scorers per match; assigned scorers may open the live scoring UI for that match.
- **FR-ACC-05** — The Assignments tab ("Assigned to" panel) shall list the Owner (creator) pinned first with no controls, then assignees with role badges (Co-owner, Co-organizer, Scorer, Viewer). Add, role-change, and remove controls shall be visible only to users permitted to manage that assignment; the Co-owner option shall be labelled "Co-owner — full owner access" with a hint that a co-owner can do everything the owner can, including deleting the tournament.
- **FR-ACC-06** — Every action button shall be permission-gated via `can(action, resource)`; actions the viewer cannot perform shall be hidden (never rendered as broken controls).
- **FR-ACC-07** — Private tournaments shall be visible only to their owner, assignees, and admins. Public tournaments shall be visible to everyone.
- **FR-ACC-08** — The permission hierarchy Admin > Owner = Co-owner > Co-organizer > Scorer > Viewer > Public shall be enforced on every write (Section 7).
- **FR-ACC-09** — A co-owner shall have full owner parity for every tournament-scoped action: tournament edit/settings, team/player management, fixture generation, match create/edit/setup/score/delete, scorer assignment, score reset, Man of the Match override, tournament assignment management (including other co-owners), tournament export, and tournament deletion (typed-name confirmation still required). Parity shall be enforced centrally in `can()` and re-checked by write handlers and storage guards (undo/redo, score reset, tournament delete), not only in button visibility.
- **FR-ACC-10** — The original owner (`tournament.ownerId`) shall never be removable or demotable through assignments: assignment add/remove/change operations targeting the owner shall be rejected, and the owner shall not appear as an assignment row. Any assignee (co-owner, co-organizer, scorer, viewer) may remove their own assignment (leave the tournament), immediately losing tournament access. Ownership transfer is out of scope.
- **FR-ACC-11** — Co-owned tournaments shall appear under "My tournaments" on the co-owner's dashboard, labelled Co-owner; other assignments appear under "Assigned to me".

### 3.3 Settings & Rules Configuration (FR-SET)

- **FR-SET-01** — The system shall support three-level settings inheritance: **Global → Tournament → Match**. Effective values resolve from the most specific level that defines them. Standalone matches resolve **Global → Match** (no tournament level).
- **FR-SET-02** — The Settings UI shall show, for each setting, a source badge indicating which level supplied the effective value (global / tournament / match), and a "Reset to global" action that deletes the override.
- **FR-SET-03** — Global defaults shall be editable by admins only (Admin → Settings). Tournament overrides shall be editable by owner/co-owner/co-organizer/admin (Tournament → Settings). Match overrides (overs, players per team, ball type only) shall be editable on the match edit form.
- **FR-SET-04** — Configurable settings and defaults shall be:

| Setting | Default | Notes |
|---|---|---|
| Squad size | 11 | Max players per team squad; enforced on player add |
| Overs per innings | 20 | Blank/null = unlimited (Test-style); presets T20=20, ODI=50, Test=unlimited, Custom=any |
| Players per team (match) | null (inherit squad size) | Match-level override allowed |
| Ball type | white | white / red / pink; cosmetic, shown on match pages |
| Wide penalty | 1 run | 0–5 |
| No-ball penalty | 1 run | 0–5 |
| Free hit after no-ball | On | Toggle |
| Boundary values | 4 and 6 | Editable (four 1–10, six 1–12) |
| Max overs per bowler | Auto = ⌈overs/5⌉ | Modes: auto / custom (default 4) / off |
| Extras enabled | Byes, leg-byes, overthrows all on | Individually toggleable |
| Points: win / tie / no-result | 2 / 1 / 1 | Each 0–10 |
| Bonus point | Off | When on: winner's run rate ≥ 1.25× loser's earns +1 |
| Tiebreaker order | NRR, head-to-head, wins | Reorderable |

- **FR-SET-05** — Changing a setting shall affect subsequently computed behaviour (scoring rules, points table) without corrupting already-recorded ball events; derived state is always recomputed by replaying ball events under the effective settings.
- **FR-SET-06** — The system shall support cloning a tournament's settings into a new tournament (with optional copy of teams/players) for quick reuse.

### 3.4 Tournament Management (FR-TOR)

- **FR-TOR-01** — Authorized users shall create tournaments with: name, format (T20/ODI/Test/Custom), overs, ball type, squad size, start/end dates, points rules (via settings), and visibility (public/private).
- **FR-TOR-02** — Tournaments shall follow the lifecycle **draft → ongoing → completed → archived**, controllable by owner/co-owner/co-organizer/admin.
- **FR-TOR-03** — The tournament page shall provide tabs: Overview, Fixtures, Points Table, Stats, Teams & Players, Settings, Assignments.
- **FR-TOR-04** — The Overview shall summarize status, teams, matches (live/upcoming/completed), and organizer actions permitted for the viewer.
- **FR-TOR-05** — Owners/co-owners/admins shall delete a tournament only after typing its exact name in a confirmation dialog; deletion shall cascade to all its matches, scores, and redo stacks, and write an activity-log entry.

### 3.5 Teams & Players (FR-PLY)

- **FR-PLY-01** — Teams shall be created within a tournament (add/edit/remove) by owner/co-owner/co-organizer/admin.
- **FR-PLY-02** — Players belong to a tournament's player pool and are assigned to a team, with fields: name, team, role (e.g. Batter, Bowler, All-rounder, Wicket-keeper).
- **FR-PLY-03** — The system shall enforce squad size when adding players to a team.
- **FR-PLY-04** — Players shall be addable one by one with an explicit role.
- **FR-PLY-05** — Players shall also be addable in bulk: names separated by commas and/or new lines pasted into a textarea with a team selector. Parsing shall trim whitespace, drop empties, and skip case-insensitive duplicates (within the input and against existing team members). Bulk-added players shall be assigned role **All-rounder** (editable afterwards).
- **FR-PLY-06** — Bulk add shall respect squad size: it adds only up to the limit and reports the outcome precisely (added count, duplicates skipped, names not added due to squad limit).
- **FR-PLY-07** — Player roles are descriptive labels only; in particular, **a wicket-keeper (by role or designation) shall be allowed to bowl**, subject only to the bowling rules in FR-SCO-09.

### 3.6 Fixtures (FR-FIX)

- **FR-FIX-01** — The system shall auto-generate round-robin fixtures using the circle method.
- **FR-FIX-02** — The system shall generate knockout brackets (semi-finals/final) with TBD team slots (null team, labelled e.g. "TBD (A1)"); TBD slots are filled by editing the match once qualifiers are known.
- **FR-FIX-03** — Fixtures shall also be addable, editable, and deletable manually (owner/co-owner/co-organizer/admin), with match date, venue, and overs override.

### 3.7 Match Management & Setup (FR-MAT)

- **FR-MAT-01** — Matches shall have: Team A vs Team B (either may be TBD), venue, date, overs (override or inherited), tournament link, and assigned scorer(s).
- **FR-MAT-02** — Match states shall be **upcoming → live → completed**. Matches are editable before going live; once live they lock for editing except by admin (scoring corrections use undo/redo/reset per FR-UND).
- **FR-MAT-03** — Match setup shall record the toss (winner + decision), derive the batting-first team, select playing XIs per team (enforcing players-per-team), order the batting line-up (reorderable), and choose opening batters and opening bowler before starting innings 1.
- **FR-MAT-04** — At the innings break, setup shall allow ordering the chasing side's batting line-up and choosing openers/bowler before starting innings 2; the target shall be computed and displayed.
- **FR-MAT-05** — The system shall support ending an innings manually (declaration/shortened innings) and marking a match No Result (washout).
- **FR-MAT-06** — On completion the system shall compute the result: win by runs, win by wickets (wickets in hand = maxWickets − wickets lost), tie, or no-result; and shall update the points table and statistics automatically.

### 3.8 Live Scoring Engine (FR-SCO)

- **FR-SCO-01** — The scoring UI shall provide run buttons 0/1/2/3/4/6 (boundary values from settings), extras (wide, no-ball, bye, leg-bye, overthrow — each respecting its settings toggle), and wickets (bowled, caught, LBW, run-out, stumped, hit-wicket, retired hurt).
- **FR-SCO-02** — Each ball shall be recorded as a ball event (Section 5.3) and persisted to `localStorage` immediately. Reopening the scoring page shall restore the exact state by replaying events.
- **FR-SCO-03** — Legal-ball counting: wides and no-balls are not legal balls; byes/leg-byes are. An over completes at 6 legal balls.
- **FR-SCO-04** — Runs accounting: wide = penalty + additional runs run; no-ball = penalty + bat runs (+ byes/leg-byes as extra runs); bye/leg-bye = extra runs; overthrow = bat runs + extra runs. Penalty runs shall not count as runs crossed for strike rotation; strike swaps when runs completed off the ball are odd, and at over end.
- **FR-SCO-05** — The engine shall track striker, non-striker, and bowler; on a wicket the incoming batter takes the out batter's end (run-out uses the recorded out-end, then crossed-runs swap applies). Retired-hurt batters may return as incoming batters later.
- **FR-SCO-06** — Free hit (when enabled): the delivery after a no-ball is a free hit; on a free-hit ball only run-out and retired-hurt dismissals are permitted; a wide on a free hit keeps the free hit alive.
- **FR-SCO-07** — Wicket credit: the bowler is credited for bowled, caught, LBW, stumped, and hit-wicket; not for run-out or retired hurt.
- **FR-SCO-08** — Maidens: an over with zero runs charged to the bowler is a maiden. Byes/leg-byes do not break a maiden and are not charged to the bowler; bat runs, overthrows, wides, and no-ball penalties are charged to the bowler.
- **FR-SCO-09** — Bowling restrictions: a bowler shall not bowl consecutive overs; max-overs-per-bowler (auto ⌈overs/5⌉ / custom / off) shall block ineligible bowlers with the reason shown. No role-based restriction shall apply (FR-PLY-07).
- **FR-SCO-10** — The live scorecard shall display: score, overs, CRR, RRR and target (innings 2), current partnership, last-5-overs runs, batting card (runs, balls, 4s, 6s, strike rate, dismissal), bowling card (overs, maidens, runs, wickets, economy), fall of wickets, and extras breakdown.
- **FR-SCO-11** — Innings shall end automatically on overs exhaustion, all-out (wickets = playersPerTeam − 1, with retired-hurt handling per FR-SCO-05), or target reached in innings 2; the system shall then switch innings or complete the match.
- **FR-SCO-12** — Multi-scorer safety: the score record stores `updatedBy`/`updatedAt`. If the stored record changed since the scorer loaded it, the next ball/undo/redo shall be refused with a reload warning instead of overwriting. "Last updated by/at" shall be shown on scoring and public scorecards.
- **FR-SCO-13** — The scoring page shall preserve the user's scroll position across ball entry, undo/redo, and live refreshes (the pad stays under the thumb); genuine navigation still starts at the top. Refreshes shall not destroy an open modal/picker.

### 3.9 Undo & Redo (FR-UND)

- **FR-UND-01** — While a match is live, the scorer shall be able to undo events one tap at a time with **no limit**, back to the very start of the match (event zero). The Undo button shall show how many **balls** are currently scored (swap events are undoable but do not add to the ball count — FR-SWP-04).
- **FR-UND-02** — Undo shall cross innings boundaries: undoing past innings 2's first ball reopens innings 1 (clearing its ended state) and continues undoing there. Undoing the ball that ended an innings reopens that innings with exact replayed state.
- **FR-UND-03** — Undoing to zero total events shall return the match to **upcoming** with toss/playing-XI setup preserved; the scoring page then shows the start-innings step again. Further undo shall report nothing-to-undo.
- **FR-UND-04** — A **Redo** button shall restore undone events one at a time, across innings boundaries and from a zero-event reset (restarting the match live), showing the redo depth.
- **FR-UND-05** — Scoring a new ball, recording a swap, or manually starting an innings shall clear the redo stack (history has diverged).
- **FR-UND-06** — Undo and redo shall **lock once the match is completed** (result final) for every role, including the match-winning ball after finalization. Post-completion correction is via Reset score + re-score (FR-DAT-03). The finish screen shall warn that undo/redo lock on completion.
- **FR-UND-07** — Undo/redo shall enforce scoring permission and the multi-scorer conflict check (FR-SCO-12), persist immediately, and write activity-log entries.

### 3.10 Scorecard & PDF (FR-PDF)

- **FR-PDF-01** — Every match page (including the public scorecard) shall provide a prominent **Download PDF scorecard** button that generates a real PDF file in the browser and downloads it directly — no print dialog.
- **FR-PDF-02** — The PDF shall be A4, generated without libraries (hand-written PDF 1.4, standard fonts), containing: tournament and match header, venue/date, result and Man of the Match lines, per-innings batting tables, extras/total/did-not-bat/fall-of-wickets lines, bowling tables, playing XIs, and "Generated … · Page X of Y" footers, with automatic pagination and repeated table headers.
- **FR-PDF-03** — PDF generation shall work for live matches (scorecard so far, with live status line) and completed matches, for all viewers including public visitors, fully offline.
- **FR-PDF-04** — The downloaded file shall be named `scorecard-<teamA>-vs-<teamB>-<yyyy-mm-dd>.pdf` (sanitized).
- **FR-PDF-05** — A secondary Print button using the browser print dialog and print stylesheet shall remain available.
- **FR-PDF-06** — PDF text encoding shall be WinAnsi-safe: unsupported characters (emoji, some symbols) are mapped or dropped without corrupting the file; the taka sign maps to "Tk".

### 3.11 Points Table & NRR (FR-PTS)

- **FR-PTS-01** — The points table shall be auto-calculated from completed matches using the configured points system, with columns P, W, L, T, NR, Pts, NRR.
- **FR-PTS-02** — NRR = (runsFor / oversFaced) − (runsAgainst / oversBowled). An all-out innings is charged the full overs quota (and the bowling side credited the same). No-result matches are excluded from NRR.
- **FR-PTS-03** — Bonus point (when enabled): the winning team earns +1 if its run rate is at least 1.25× the loser's.
- **FR-PTS-04** — Table ordering: points descending, then the configured tiebreaker order (NRR; head-to-head = points earned in matches among tied teams; wins).
- **FR-PTS-05** — Deleting or resetting a match shall update the points table automatically (the table is always derived, never cached).

### 3.12 Statistics & Man of the Match (FR-STA)

- **FR-STA-01** — Each tournament shall have a Stats tab, visible to anyone who can view the tournament, computed from **completed matches only**, with an empty state before the first completed match.
- **FR-STA-02** — The Stats tab shall show: Orange Cap (most runs; ties broken by fewer innings, then higher strike rate), Purple Cap (most wickets; ties by better average, then better economy), a full batting table (Mat, Inns, NO, Runs, HS, Ave, BF, SR, 100s, 50s, 4s, 6s), a full bowling table (Mat, Inns, Overs, Mdns, Runs, Wkts, BBI, Ave, Econ, SR), fielding leaders, and Man of the Match awards.
- **FR-STA-03** — On match completion the system shall compute Man of the Match by impact points and store it on the result (`result.mom = {playerId, points, breakdown, auto:true}`); re-completing after a reset shall recompute it. A no-result with no play shall have no MoM.
- **FR-STA-04** — Impact points formula:
  - *Batting:* 1 per run; +1 per four; +2 per six; +10 at 50 runs and +15 more at 100; strike-rate bonus with ≥10 balls faced (SR ≥ 150 → +10; SR ≥ 200 → +20; highest tier only); +5 for finishing not out.
  - *Bowling:* 25 per wicket; haul bonus (3 wickets → +10; 5 → +20; highest tier only); +5 per maiden; economy bonus with ≥2 overs bowled (econ ≤ 6 → +10; econ ≤ 4 → +20; highest tier only).
  - *Fielding:* +10 per catch, stumping, or run-out credited to the fielder.
  - *Winning-team bonus:* +10 to every player on the winning team (none for tie/NR).
  - *Tie-breaks:* winning team → more wickets → more runs → fewer balls faced → earlier batting order.
- **FR-STA-05** — The match page and public scorecard shall display the MoM with a points breakdown and a top-3 impact table; match cards shall show a one-line MoM summary.
- **FR-STA-06** — Admins, the owner, co-owners, and co-organizers shall be able to override the MoM from a dropdown of playing-XI players (stored with `auto:false`; computed points remain visible as reference; override is activity-logged).

### 3.13 Public Viewing & Live Updates (FR-PUB)

- **FR-PUB-01** — The public home page shall be the landing view with no login wall, listing live matches, ongoing tournaments, and recent results.
- **FR-PUB-02** — Public visitors shall browse tournaments, fixtures, points tables, stats, player lists, live matches, and completed scorecards read-only; write actions shall be hidden; a Login button shall be present in the header.
- **FR-PUB-03** — Live scorecards shall update in real time in other tabs of the same browser via the `storage` event plus 2-second polling, without scroll jumps (FR-SCO-13).

### 3.14 Data Management (FR-DAT)

- **FR-DAT-01** — Admins shall export the full dataset (all `cricket_*` keys) as a JSON file and import a JSON backup to replace the dataset after validation and confirmation (import logs the user out; they log in with an account from the backup).
- **FR-DAT-02** — Owners/co-owners/co-organizers/admins shall export a single tournament (with its matches and scores) as JSON.
- **FR-DAT-03** — Delete/reset operations: delete tournament (FR-TOR-05); delete match (see FR-DEL; removes match + score + redo stack); reset score (owner/co-owner/co-organizer/admin; clears ball-by-ball record, match returns to upcoming, toss/XIs kept, result discarded); factory reset (admin only; typed `RESET` confirmation; erases all `cricket_*` data and reseeds fresh with only the default admin).
- **FR-DAT-04** — All destructive operations shall require confirmation and write activity-log entries.
- **FR-DAT-05** — On upgrade from the earlier demo-seeded version, the system shall perform a one-time migration clearing seeded demo data (demo tournament, demo users, unedited seeded draft) while preserving user-created/edited data; the migration shall be idempotent (seed-version marker `cricket_meta`).

### 3.15 Activity Log (FR-LOG)

- **FR-LOG-01** — The system shall log significant actions with timestamp, user, action, and details (creation/editing/deletion of tournaments, matches, players, and standalone matches; assignment add/remove/role-change (naming the role); scoring milestones; undo/redo; batter swaps; MoM overrides; imports; resets), retaining the latest 1000 entries.
- **FR-LOG-02** — Admins shall view the activity log (Admin → Activity).

### 3.16 Admin Console (FR-ADM)

- **FR-ADM-01** — Admins shall access: User Management, Global Settings, All Tournaments/Matches (across all users), Activity Log, and Data (export/import/factory reset).
- **FR-ADM-02** — Admins shall be able to override/assign on any tournament or match and edit live matches' metadata.

### 3.17 Delete Match (FR-DEL)

- **FR-DEL-01** — Every match row in the tournament Fixtures tab shall show a clearly labelled **Delete match** button to users holding `match.delete` permission (owner/co-owner/co-organizer/admin), in all match states (upcoming, live, completed).
- **FR-DEL-02** — The match page organizer actions shall include a clearly labelled **Delete match** button under the same permission, including on standalone match pages (owner/admin).
- **FR-DEL-03** — Deletion shall require a confirmation dialog; for a live match the confirmation shall warn that the in-progress score will be permanently removed.
- **FR-DEL-04** — Deletion shall cascade: the match record, its score record, and its redo stack are removed; points tables and statistics recompute automatically (they are always derived); an activity-log entry is written. Deleting one match shall not affect other matches or the tournament.

### 3.18 Standalone Matches (FR-STD)

- **FR-STD-01** — Any logged-in user shall be able to arrange a standalone match (route `#/match/new-standalone`, buttons on Home and Dashboard) with: Team A name, Team B name, venue, date, overs (blank = global default), players per team (blank = global default), and ball type. The creator becomes the match owner.
- **FR-STD-02** — A standalone match shall store `tournamentId: null` and `standalone: {ownerId, teams:[{id,name}×2], players:[{id,name,teamId,role}]}`. A single context resolver (`resolveMatchContext`) shall supply teams/players/owner/settings base for both tournament and standalone matches everywhere match data is read.
- **FR-STD-03** — The standalone setup page shall provide a Teams & Players card: rename teams; add players one-by-one with a role; bulk-add by comma/newline (All-rounder default, case-insensitive dedupe, capped at effective players-per-team with an exact added/skipped/overflow report); remove players. The standalone match page shall show the Teams & Players section with a manage link while upcoming.
- **FR-STD-04** — Setup (toss, playing XIs, batting order), live scoring, undo/redo, swap batters, result computation, Man of the Match (including organizer override), and PDF scorecard download shall behave identically to tournament matches. Settings shall resolve Global → Match.
- **FR-STD-05** — Permissions: the standalone owner has organizer-level control (edit pre-live, setup, score, assign scorers from existing users, MoM override, reset score, delete); assigned scorers may score; admins have full control; the public may view. Standalone matches are always public (no private option). Live-match editing locks for non-admins exactly as for tournament matches.
- **FR-STD-06** — Standalone matches shall appear on the Home page (live/upcoming/recent, labelled "Standalone") and in the owner's Dashboard ("My standalone matches"); match cards link to `#/match/:id` as usual.
- **FR-STD-07** — Standalone matches shall be excluded from every tournament's points table and statistics. Full-dataset export/import shall include them and tolerate `tournamentId: null`; per-tournament export shall exclude them. Creation and deletion shall write activity-log entries.

### 3.19 Swap Batters (FR-SWP)

- **FR-SWP-01** — The scoring pad shall provide a **⇄ Swap batters** button near the striker/non-striker display that exchanges the two batters' ends immediately; the other batter faces the next ball. The UI shall confirm with a toast naming the new striker and preserve scroll position.
- **FR-SWP-02** — A swap shall be recorded in the innings event log as a non-ball swap event `{type:'swap', at}`. It shall not count as a legal ball or a ball faced, and shall not affect the over, bowler figures, partnership, extras, free-hit state, or statistics — only who faces next. Replay shall apply swaps deterministically.
- **FR-SWP-03** — Swap shall be available only while an innings is in progress with both batters at the crease (including while choosing the next bowler); it shall be refused before openers are set, while a new-batter selection is pending, and after the innings/match ends.
- **FR-SWP-04** — Undo shall remove the last event (ball or swap): undoing a swap restores the ends without changing the ball count shown on the Undo button. Redo shall restore events in order. The match returns to *upcoming* only when no events (balls or swaps) remain. Scoring a new ball or recording a new swap shall clear the redo stack (divergence), as shall the existing divergence triggers.
- **FR-SWP-05** — Swap shall require `match.score` permission and the multi-scorer conflict guard (FR-SCO-12), persist immediately, and write an activity-log entry.

---

## 4. External Interface Requirements

### 4.1 User Interface (Routes)

The SPA is hash-routed. Principal routes:

| Route | View | Access |
|---|---|---|
| `#/` | Home: live matches, ongoing tournaments, recent results | Public |
| `#/tournaments` | Tournament list | Public |
| `#/tournament/:id?tab=overview\|fixtures\|points\|stats\|teams\|settings\|assignments` | Tournament detail tabs | Public (public tournaments) / assignees (private) |
| `#/match/:id` | Public scorecard (live auto-refresh) | Public |
| `#/match/:id/score` | Live scoring pad | Scorer+ |
| `#/match/:id/setup` | Toss / XIs / batting order / start innings | Co-organizer+ |
| `#/login` | Login | Public |
| `#/dashboard` | User dashboard, my tournaments | User |
| `#/tournament/new` | Create tournament | User |
| `#/match/new?tournament=ID` | Create match | Co-organizer+ |
| `#/match/new-standalone` | Create standalone match | User |
| `#/admin/users\|settings\|activity\|data` | Admin console | Admin |

UI conventions: mobile-first responsive layout; large thumb-friendly scoring buttons; toast notifications for outcomes; confirmation modals for destructive actions (typed confirmation for tournament delete and factory reset); empty states on every list; scroll position preserved across in-place updates.

### 4.2 Software Interfaces

- Browser APIs only: `localStorage`, `sessionStorage`, `storage` event, Blob/ObjectURL downloads, hash routing. No network APIs.
- Node.js is used only to run the automated test suites; the app itself needs no Node.

### 4.3 Communications Interfaces

None at runtime. Cross-tab communication uses the browser `storage` event within one browser profile. Device-to-device transfer is manual JSON export/import (FR-DAT-01).

---

## 5. Data Requirements

### 5.1 Storage Keys

| Key | Contents |
|---|---|
| `cricket_users` | `[{id, username, displayName, passwordHash, role:'admin'\|'user', active, createdAt}]` |
| `cricket_tournaments` | `[{id, name, format, visibility, status, ownerId, settings, teams:[{id,name}], players:[{id,name,teamId,role}], assignments:[{userId,role:'co-owner'|'co-organizer'|'scorer'|'viewer'}], startDate, endDate, createdAt, updatedAt}]` |
| `cricket_matches` | `[{id, tournamentId (null=standalone), teamAId, teamBId (null=TBD), label, venue, date, overs, status, toss, playingXI, battingFirstTeamId, scorers, settings, standalone?:{ownerId, teams, players}, result, createdAt, updatedAt}]` |
| `cricket_scores_<matchId>` | Score record (Section 5.2) |
| `cricket_redo_<matchId>` | Redo stack with innings context (Section 5.2) |
| `cricket_settings` | Global settings defaults |
| `cricket_activity_log` | `[{id, at, userId, action, details}]`, latest 1000 |
| `cricket_meta` | `{seedVersion, seededAt?, migratedAt?}` |
| `cricket_session` (sessionStorage) | `{userId}` |

### 5.2 Score Record

`{matchId, innings:[{battingTeamId, bowlingTeamId, battingOrder, bowlingXI, openingStrikerId, openingNonStrikerId, openingBowlerId, target, balls:[event…]}], currentInnings, status, updatedAt, updatedBy}`. All derived state (score, cards, partnerships, result) is recomputed by replaying the event log (`balls`) through the scoring engine; the event log is the single source of truth. The redo stack stores undone events (balls and swaps) with innings context so redo can restore innings setups exactly; it is cleared on divergence (FR-UND-05, FR-SWP-04), completion, reset, or deletion. `ballCount` counts ball events only; `eventCount` counts all events and drives the undo-to-upcoming reset.

### 5.3 Ball Event & Swap Event

Ball event: `{batRuns, extraType: null|'wide'|'noball'|'bye'|'legbye'|'overthrow', extraRuns, wicket: null|{type, outPlayerId, outEnd, fielderId}, bowlerId, strikerId, nonStrikerId}` — striker/non-striker snapshot the crease state at ball start, enabling exact replay and undo.

Swap event: `{type:'swap', at}` — recorded by the Swap batters control (FR-SWP); replay exchanges the striker/non-striker ends. It carries no runs and is not a legal ball.

### 5.4 Data Retention & Integrity

- Data persists until deleted by an authorized action, factory reset, or browser site-data clearing. Users are responsible for JSON backups (FR-DAT-01).
- Referential integrity is maintained by cascade rules: deleting a tournament deletes its matches/scores/redo stacks; deleting a match deletes its score/redo stack; removing users strips their assignments/scorer references (migration and user deletion paths).

---

## 6. Non-Functional Requirements

### 6.1 Performance

- **NFR-PERF-01** — Ball entry, undo, and redo shall update the UI effectively instantly (local computation only; no network latency).
- **NFR-PERF-02** — Public live views shall reflect a scored ball within ~2 seconds (polling bound) and immediately on `storage` events.
- **NFR-PERF-03** — PDF generation for a full two-innings scorecard shall complete in well under a second and produce a small file (reference: ~8.4 KB).

### 6.2 Usability

- **NFR-USE-01** — Mobile-first responsive design; scoring controls shall be operable one-handed on a phone.
- **NFR-USE-02** — The scoring view shall never scroll away from the pad during scoring (FR-SCO-13).
- **NFR-USE-03** — Every destructive action shall be confirmable and its outcome toasted; every empty list shall show a helpful empty state.
- **NFR-USE-04** — Settings shall display their inheritance source so users can tell global values from overrides.

### 6.3 Reliability

- **NFR-REL-01** — A refresh, tab close, or browser crash mid-match shall lose no scored ball (per-ball persistence, FR-SCO-02).
- **NFR-REL-02** — Concurrent scoring from two tabs/users shall never silently overwrite: stale writers are detected and warned (FR-SCO-12).
- **NFR-REL-03** — Derived views (points table, stats) shall always be recomputed from source events, so deletions/resets cannot leave stale aggregates.

### 6.4 Security

- **NFR-SEC-01** — Authorization shall be enforced centrally on every write (C-5). UI hiding is a usability aid; handler re-checks are the enforcement.
- **NFR-SEC-02** — Passwords shall be stored hashed, never plain text.
- **NFR-SEC-03 (limitation)** — Client-side authentication is demo-grade: anyone with access to the browser/device can read or alter `localStorage`. The system is intended for friendly/office tournaments, not adversarial environments. The default admin password shall be changed before real use.

### 6.5 Portability & Maintainability

- **NFR-PORT-01** — The app shall run from `file://` and from any static host with identical behaviour; no installation step.
- **NFR-MAINT-01** — Core logic shall live in pure, documented modules with inline comments covering the storage schema, permission matrix, and settings inheritance; each module shall be covered by Node tests (Section 9).

---

## 7. Permission Matrix

Hierarchy: **Admin > Owner = Co-owner > Co-organizer > Scorer > Viewer > Public**. Enforcement: central `can(action, resource)` in `js/permissions.js` (actions include `tournament.create/edit/delete/settings/assign/export/view`, `team.manage`, `player.manage`, `fixtures.generate`, `match.create/edit/setup/score/delete/assignScorer/award/view`, `score.reset`, `settings.global`, `users.manage`, `activity.view`, `data.export/import/reset`).

| Action | Public | Viewer | Scorer | Co-organizer | Co-owner | Owner | Admin |
|---|---|---|---|---|---|---|---|
| View public tournament/match | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| View private tournament | – | ✓ (assigned) | ✓ | ✓ | ✓ | ✓ | ✓ |
| Create tournament (becomes owner) | – | – | ✓* | ✓* | ✓* | ✓* | ✓ |
| Edit tournament / settings / teams / players / fixtures | – | – | – | ✓ | ✓ | ✓ | ✓ |
| Create / edit matches (pre-live) | – | – | – | ✓ | ✓ | ✓ | ✓ |
| Create standalone match (becomes owner) | – | ✓* | ✓* | ✓* | ✓* | ✓* | ✓ |
| Score matches (incl. unlimited undo/redo + swap batters while live) | – | – | ✓ | ✓ | ✓ | ✓ | ✓ |
| Override Man of the Match | – | – | – | ✓ | ✓ | ✓ | ✓ |
| Assign tournament roles | – | – | – | ✓‡ | ✓ | ✓ | ✓ |
| Delete match / reset a match's score | – | – | – | ✓ | ✓ | ✓ | ✓ |
| Delete tournament | – | – | – | – | ✓ | ✓ | ✓ |
| Manage users, global settings, activity log, full backup | – | – | – | – | – | – | ✓ |
| Factory reset | – | – | – | – | – | – | ✓ |

\* Any logged-in user can create a tournament (or a standalone match) and becomes its owner; assignments matter only for working on someone else's tournament. Matches lock once live (admins may still edit metadata); undo/redo lock once the result is final. For standalone matches the creator is Owner in this matrix (organizer-level for that match), assigned scorers are Scorer, and match viewing is public for everyone (FR-STD-05). The Delete match action is surfaced on every Fixtures row and match page for permitted users (FR-DEL). ‡ Co-organizers manage non-co-owner roles only; granting/changing/removing Co-owner is owner-level (FR-ACC-03). The Owner (creator) can never be removed or demoted through assignments, and any assignee may leave the tournament (FR-ACC-10).

---

## 8. Business Rules Summary

1. An over is 6 legal balls; wides/no-balls are illegal deliveries and add their penalty runs.
2. Strike rotates on odd runs completed and at over end; penalty runs never cross the batters.
3. Free hit follows a no-ball (if enabled); only run-out/retired-hurt can dismiss on a free hit; a wide keeps it alive.
4. A bowler cannot bowl consecutive overs and is capped by max-overs-per-bowler (auto ⌈overs/5⌉ default). Any XI player may bowl, including the wicket-keeper.
5. All-out occurs at playersPerTeam − 1 wickets (e.g. 7 wickets in an 8-a-side match); retired-hurt batters may return.
6. Innings end on overs, all-out, or target reached; results are win-by-runs, win-by-wickets, tie, or no-result.
7. NRR charges an all-out side the full overs quota; no-result matches are excluded from NRR.
8. Undo/redo are unlimited while live (to event zero, across innings) and locked after the result is final.
9. Man of the Match is decided by the impact-points formula in FR-STA-04, with organizer override.
10. Every ball is saved immediately; the event log is the source of truth and all cards/tables are derived by replay.
11. Swap batters exchanges ends without counting as a ball; it is an undoable event-log entry (FR-SWP).
12. Standalone matches are self-contained (own teams/players, Global → Match settings) and never affect tournament points or stats (FR-STD).
13. A co-owner can do everything the tournament owner can, including deleting the tournament; the Owner (creator) can never be removed or demoted through assignments, and any assignee may leave (FR-ACC-09/10).

---

## 9. Verification & Validation

Automated Node test suites (run: `node tests/<suite>.test.js`), 75 tests total, all passing at v7, plus a jsdom UI smoke test of the v6 flows (standalone creation → players → setup → scoring → swap/undo → delete-match prominence and cascades):

| Suite | Tests | Coverage |
|---|---|---|
| `tests/scoring.test.js` | 20 | Legal-ball counting, strike rotation, run-out ends, free-hit restrictions, bowler limits, maidens with byes, 8-player all-out, target chase, ties, retired hurt, undo-by-replay, NRR full-quota, bonus points, head-to-head tiebreakers, settings inheritance, swap batters (ends exchange, next-ball credit, non-legal semantics, free-hit survival, double-swap identity, replay exactness, rejection states, bowler-pick interplay) |
| `tests/storage.test.js` | 36 | Fresh seed, v1→v2 migration (+ edited-draft preservation, idempotency), factory reset, score reset, delete cascades (tournament; live + completed match with points recompute), unlimited undo (exact per-ball state restoration, zero-ball reset, boundary crossing, completion lock, guards), redo (round-trip, boundary/zero-ball restore, divergence, locks), bulk-add parsing/limits, wicket-keeper bowling eligibility, swap undo/redo (ball-count semantics, swap-only reset, divergence), standalone matches (create/context/settings, permissions, full flow to result + MoM, tournament exclusion, delete cascade, export/import), co-owner role (owner parity across all actions, assignment add/promote/remove with role-named logging, owner protection, co-owner grant restrictions, self-removal, storage guards for undo/redo/reset/delete) |
| `tests/stats.test.js` | 7 | MoM points arithmetic and tiers, bowler-beats-batter, tie-breaks, NR/tie handling, tournament aggregates (averages, HS*, BBI, caps) |
| `tests/scroll.test.js` | 5 | Scroll save/restore round-trip, route-key preservation logic |
| `tests/pdf.test.js` | 7 | PDF structure and xref offsets, content/footers, multi-page pagination, WinAnsi sanitization, model assembly, filenames |

Acceptance criteria (all met at v7): a scorer can run a full match end-to-end (setup → score → result → points/stats/MoM → PDF) on a phone browser offline, in a tournament or as a standalone match; a refresh mid-match restores exact state; a public tab shows live updates; undo/redo/swap behave per FR-UND/FR-SWP; Delete match is findable on every Fixtures row and match page (FR-DEL); a co-owner can score, manage, and delete the tournament exactly like the owner while the Owner (creator) remains protected (FR-ACC-09/10); generated PDFs open in standard readers (`pdfinfo`-validated).

---

## 10. Limitations & Future Enhancements

Known limitations (by design or constraint):

- L-1: Client-side auth is not real security (NFR-SEC-03).
- L-2: Data is confined to one browser profile; no cross-device live sync (manual JSON transfer only). Clearing site data deletes the dataset — export backups regularly.
- L-3: One innings pair per match; Test format is unlimited-overs single-innings-per-side. No super overs or DLS; ties stand. Knockout TBD slots are filled manually.
- L-4: No arbitrary ball editing (corrections are undo + re-enter, keeping the event log consistent).
- L-5: PDF uses standard Latin fonts; names in non-Latin scripts (e.g. Bengali) degrade to placeholders in the PDF (the app UI itself handles them normally).

Candidate future enhancements: hosted multi-device sync backend; super-over tie resolution; DLS rain adjustments; wagon-wheel/manhattan charts; player career profiles across tournaments; shareable public links per match; Bangla UI localization.

---

## 11. Appendices

### Appendix A — First Run

1. Open `index.html`. The app starts fresh (no demo data).
2. Log in as `admin` / `admin123`; change the password immediately.
3. Create scorer/organizer accounts (Admin → Users) as needed.
4. Create a tournament → add teams/players → generate fixtures → set up and score matches.

### Appendix B — Man of the Match Formula (Quick Reference)

Batting: runs + 1/four + 2/six + milestones (50:+10, 100:+15 more) + SR bonus (≥10 balls: SR≥150:+10, SR≥200:+20) + not-out:+5.
Bowling: 25/wicket + haul (3W:+10, 5W:+20) + 5/maiden + economy bonus (≥2 overs: ≤6:+10, ≤4:+20).
Fielding: +10 per catch/stumping/run-out. Winning team: +10 each. Ties: winning team → wickets → runs → fewer balls → batting order.

### Appendix C — File Structure

```
index.html                  Hash-routed SPA shell
css/styles.css              Mobile-first styles + print scorecard styles
js/scoring.js               Pure scoring engine (Node-testable)
js/points.js                Points table + NRR (pure)
js/settings.js              Settings inheritance Global -> Tournament -> Match
js/stats.js                 MoM impact points + tournament stats (pure)
js/storage.js               Schema, seed/migration, export/import, undo/redo, bulk add
js/auth.js                  Login/logout, session, user management
js/permissions.js           Central can(action, resource) + matrix
js/scrollkeeper.js          Scroll preservation across re-renders
js/pdf.js                   Hand-written PDF scorecard generator (pure)
js/app.js                   Router, views, scoring UI, toasts/modals
tests/*.test.js             75 Node tests (5 suites)
docs/SRS.md                 This document
README.md                   Run guide, schema, matrix, limitations
```

*End of SRS v1.2.*

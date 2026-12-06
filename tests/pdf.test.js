/*
 * tests/pdf.test.js — Node tests for js/pdf.js: hand-written PDF 1.4
 * writer (structure, xref offsets, pagination, WinAnsi sanitization),
 * scorecard model assembly, and filename generation.
 * Run: node tests/pdf.test.js   (exit code 0 = all pass)
 */
'use strict';

const Pdf = require('../js/pdf.js');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok - ' + name); }
  catch (e) { failed++; console.log('  FAIL - ' + name + '\n       ' + e.message); }
}
function eq(actual, expected, msg) {
  if (actual !== expected) throw new Error((msg || '') + ' expected ' + JSON.stringify(expected) + ' got ' + JSON.stringify(actual));
}
function ok(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

function latin1(bytes) { return Buffer.from(bytes).toString('latin1'); }

function assertXrefValid(bytes) {
  const s = latin1(bytes);
  const xrefAt = s.lastIndexOf('\nxref\n');
  ok(xrefAt !== -1, 'xref table present');
  const lines = s.slice(xrefAt + 1).split('\n');
  eq(lines[0], 'xref', 'xref keyword');
  const count = Number(lines[1].split(' ')[1]);
  ok(count >= 2, 'xref count sane');
  for (let n = 1; n < count; n++) {
    const entry = lines[2 + n]; // lines[2] is the free entry for object 0
    const off = Number(entry.slice(0, 10));
    eq(s.slice(off, off + String(n).length + 6), n + ' 0 obj', 'object ' + n + ' at xref offset');
  }
  const sx = s.match(/startxref\n(\d+)\n%%EOF/);
  ok(sx, 'startxref + EOF present');
  eq(Number(sx[1]), xrefAt + 1, 'startxref points at xref');
}
function pageCount(bytes) {
  return (latin1(bytes).match(/\/Type \/Page[^s]/g) || []).length;
}

function sampleSummary(over) {
  return Object.assign({
    runs: 186, wickets: 7, overs: '20.0', crr: 9.3, target: null,
    extras: { total: 12, wides: { count: 3, runs: 5 }, noballs: { count: 2, runs: 2 },
      byes: { count: 2, runs: 3 }, legbyes: { count: 1, runs: 2 }, overthrows: { count: 0, runs: 0 } },
    fallOfWickets: [
      { wicket: 1, score: 12, overs: '1.3', playerId: 'a1' },
      { wicket: 2, score: 54, overs: '6.2', playerId: 'a2' }
    ],
    inningsEnded: true, runsNeeded: null, ballsRemaining: null
  }, over || {});
}
function sampleModel() {
  return Pdf.assembleScorecardModel({
    tournamentName: 'Fronture Short Pitch Cricket Tournament Season 2',
    matchTitle: 'Red Tigers vs Blue Sharks',
    teamAName: 'Red Tigers', teamBName: 'Blue Sharks',
    venue: 'Dhaka Turf', date: '2026-12-16', status: 'completed',
    resultText: 'Red Tigers won by 34 runs',
    mom: { name: 'A. Rahman', teamName: 'Red Tigers', points: 112, auto: true },
    playerNames: { a1: 'A. Rahman', a2: 'B. Karim' },
    generatedAt: '7 Dec 2026, 1:47 AM',
    innings: [
      { battingTeamName: 'Red Tigers', summary: sampleSummary(),
        battingCard: [
          { name: 'A. Rahman', dismissal: 'c B1 b B2', runs: 72, balls: 41, fours: 8, sixes: 3, strikeRate: 175.6, out: true },
          { name: 'B. Karim', dismissal: 'b B3', runs: 18, balls: 12, fours: 2, sixes: 0, strikeRate: 150.0, out: true },
          { name: 'C. Das', dismissal: 'not out', runs: 44, balls: 20, fours: 4, sixes: 2, strikeRate: 220.0, out: false }
        ],
        bowlingCard: [
          { name: 'B2', overs: '4.0', maidens: 0, runs: 38, wickets: 2, economy: 9.5 },
          { name: 'B3', overs: '4.0', maidens: 1, runs: 29, wickets: 3, economy: 7.25 }
        ],
        didNotBat: ['D. Sen', 'E. Roy'] },
      { battingTeamName: 'Blue Sharks',
        summary: sampleSummary({ runs: 152, wickets: 9, overs: '20.0', target: 187, crr: 7.6,
          fallOfWickets: [{ wicket: 1, score: 9, overs: '0.5', playerName: 'B1' }] }),
        battingCard: [
          { name: 'B1', dismissal: 'lbw b A2', runs: 9, balls: 5, fours: 1, sixes: 0, strikeRate: 180.0, out: true }
        ],
        bowlingCard: [
          { name: 'A2', overs: '4.0', maidens: 0, runs: 31, wickets: 4, economy: 7.75 }
        ],
        didNotBat: [] }
    ]
  });
}

test('pdf structure: header, EOF, valid xref offsets', () => {
  const bytes = Pdf.buildScorecardPdf(sampleModel());
  const s = latin1(bytes);
  ok(s.startsWith('%PDF-1.4'), 'starts with %PDF-1.4');
  ok(s.trimEnd().endsWith('%%EOF'), 'ends with %%EOF');
  assertXrefValid(bytes);
  ok(bytes.length > 1500, 'non-trivial size, got ' + bytes.length);
});

test('pdf content: title, batter, MoM line, footer present', () => {
  const s = latin1(Pdf.buildScorecardPdf(sampleModel()));
  ok(s.includes('Red Tigers vs Blue Sharks'), 'match title in content');
  ok(s.includes('A. Rahman'), 'batter name in content');
  ok(s.includes('Man of the Match: A. Rahman \\(Red Tigers\\)'), 'MoM line in content (parens escaped in stream)');
  ok(s.includes('112 pts'), 'MoM points in content');
  ok(s.includes('Page 1 of '), 'footer page count in content');
  ok(s.includes('Generated 7 Dec 2026, 1:47 AM'), 'footer generated stamp');
  ok(s.includes('Fall of wickets: 1-12 \\(A. Rahman, 1.3 ov\\)'), 'FoW line with resolved names');
  ok(s.includes('Did not bat: D. Sen, E. Roy'), 'did-not-bat line');
});

test('model assembly: extras/total/status lines', () => {
  const m = sampleModel();
  eq(m.innings[0].extrasLine, 'Extras: 12 (w 5, nb 2, b 3, lb 2)', 'extras line');
  eq(m.innings[0].totalLine, 'Total: 186/7 (20.0 ov)  ·  CRR 9.30', 'total line');
  eq(m.innings[1].totalLine, 'Total: 152/9 (20.0 ov)  ·  CRR 7.60  ·  Target 187', 'chase total line');
  eq(m.innings[0].scoreLine, '186/7 (20.0 ov)', 'score line');
  eq(m.statusLine, 'Red Tigers won by 34 runs', 'status from result');
  eq(m.metaLine, '16 Dec 2026 · Dhaka Turf', 'meta line');
  eq(m.innings[0].batting[0].sr, '175.6', 'SR formatted');
  eq(m.innings[0].bowling[1].econ, '7.25', 'econ formatted');
});

test('model assembly: live + break status lines', () => {
  const live = Pdf.assembleScorecardModel({ status: 'live', innings: [
    { battingTeamName: 'Alpha', summary: sampleSummary({ runs: 120, wickets: 3, overs: '14.2', inningsEnded: false, target: 187, runsNeeded: 67, ballsRemaining: 34 }),
      battingCard: [], bowlingCard: [], didNotBat: [] }
  ] });
  eq(live.statusLine, 'Live — Alpha 120/3 (14.2 ov), need 67 off 34 balls', 'live chase line');
  const brk = Pdf.assembleScorecardModel({ status: 'live', innings: [
    { battingTeamName: 'Alpha', summary: sampleSummary(), battingCard: [], bowlingCard: [], didNotBat: [] }
  ] });
  eq(brk.statusLine, 'Innings break — Alpha 186/7 (20.0 ov)', 'break line');
  const none = Pdf.assembleScorecardModel({ status: 'upcoming', innings: [] });
  eq(none.statusLine, 'Match not started', 'not started line');
  eq(none.momLine, null, 'no MoM when absent');
});

test('multi-page: long scorecard paginates with repeated totals', () => {
  const rows = [];
  for (let i = 1; i <= 40; i++) {
    rows.push({ name: 'Batter Number ' + i, dismissal: 'c Fielder' + i + ' b Bowler' + i,
      runs: i, balls: i + 5, fours: 1, sixes: 0, strikeRate: 100, out: true });
  }
  const bowl = [];
  for (let i = 1; i <= 25; i++) bowl.push({ name: 'Bowler ' + i, overs: '4.0', maidens: 0, runs: 30, wickets: 1, economy: 7.5 });
  const m = Pdf.assembleScorecardModel({
    tournamentName: 'Big Tournament', matchTitle: 'Alpha vs Beta', status: 'completed',
    resultText: 'Alpha won by 10 runs', generatedAt: '7 Dec 2026, 1:47 AM',
    innings: [
      { battingTeamName: 'Alpha', summary: sampleSummary(), battingCard: rows, bowlingCard: bowl, didNotBat: [] },
      { battingTeamName: 'Beta', summary: sampleSummary(), battingCard: rows, bowlingCard: bowl, didNotBat: [] }
    ]
  });
  const bytes = Pdf.buildScorecardPdf(m);
  const pages = pageCount(bytes);
  ok(pages >= 2, 'at least 2 pages, got ' + pages);
  const s = latin1(bytes);
  ok(s.includes('Page 1 of ' + pages), 'page 1 footer total matches');
  ok(s.includes('Page ' + pages + ' of ' + pages), 'last page footer total matches');
  assertXrefValid(bytes);
});

test('sanitization: emoji, taka sign, parens, backslash stay valid', () => {
  const m = Pdf.assembleScorecardModel({
    tournamentName: 'Cup 🏏 ৳5000', matchTitle: 'A (XI) vs B\\C', status: 'live',
    generatedAt: '7 Dec 2026, 1:47 AM',
    innings: [{ battingTeamName: 'A (XI)', summary: sampleSummary({ inningsEnded: false }),
      battingCard: [{ name: 'Player (Test) \\ 🏏', dismissal: 'c X (sub) b Y', runs: 10, balls: 5, fours: 1, sixes: 0, strikeRate: 200, out: true }],
      bowlingCard: [], didNotBat: [] }]
  });
  const bytes = Pdf.buildScorecardPdf(m);
  const s = latin1(bytes);
  assertXrefValid(bytes);
  ok(!bytes.includes(0xF0), 'no UTF-8 emoji lead byte');
  ok(s.includes('Player \\(Test\\) \\\\'), 'parens and backslash escaped');
  ok(s.includes('Tk5000'), 'taka sign mapped to Tk');
  ok(s.includes('\x97') || s.includes('Live'), 'em dash mapped or live line present');
  eq(Pdf.sanitize('a—b'), 'a\x97b', 'em dash maps to WinAnsi 0x97');
  eq(Pdf.sanitize('x🏏y'), 'xy', 'emoji dropped');
  eq(Pdf.sanitize(Pdf.sanitize('a—b “q” •')), Pdf.sanitize('a—b “q” •'), 'sanitize is idempotent');
  const s2 = latin1(Pdf.buildScorecardPdf(sampleModel()));
  ok(s2.includes('Red Tigers \x97 1st innings'), 'innings title carries WinAnsi em dash byte, not ?');
});

test('filename: sanitized scorecard name', () => {
  eq(Pdf.scorecardFilename(sampleModel()), 'scorecard-red-tigers-vs-blue-sharks-2026-12-16.pdf', 'standard filename');
  eq(Pdf.scorecardFilename({ matchTitle: 'Team A! vs Team B?', date: '2026-01-05' }),
    'scorecard-team-a-vs-team-b-2026-01-05.pdf', 'from match title');
  const f = Pdf.scorecardFilename({ teamAName: 'A (XI)', teamBName: 'B\\C 🏏', date: '' });
  ok(/^scorecard-a-xi-vs-b-c-\d{4}-\d{2}-\d{2}\.pdf$/.test(f), 'unsafe chars stripped: ' + f);
});

console.log('\n' + passed + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
